import { Notice, Plugin } from 'obsidian';
import { deriveSubkeys, wipeBytes, type VaultSubkeys } from './crypto/keys';
import { HubClient } from './remote/api';
import { obsidianBinaryTransport, obsidianTransport } from './remote/obsidianTransport';
import { connectVault } from './session';
import { DEFAULT_SETTINGS, ObsremoteSettingTab, type ObsremoteSettings } from './settings';
import { connectionState, type ConnectionState } from './status';
import { allExcludes } from './sync/exclude';
import { SyncEngine, type SyncReport } from './sync/engine';
import { deviceShortNameOf } from './sync/state';
import { createObsidianVaultIo } from './sync/vaultIo';
import { confirmAction } from './ui/confirmModal';
import { promptPassphrase } from './ui/passphraseModal';
import { normalizePairingCode } from './util/pairingCode';
import { normalizeServerUrl } from './util/url';

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeSyncReport(report: SyncReport): string {
  const lines = [
    `obsremote: 同步完成：上传 ${report.uploaded} · 下载 ${report.downloaded} · 本地删除 ${report.deletedLocal} · 远端删除 ${report.deletedRemote}`,
  ];
  if (report.conflicts.length > 0) {
    lines.push(`${report.conflicts.length} 个文件存在冲突，已在 M4 处理`);
    for (const conflict of report.conflicts.slice(0, 3)) {
      lines.push(`- ${conflict.path}（${conflict.reason}）`);
    }
    if (report.conflicts.length > 3) lines.push(`… 其余 ${report.conflicts.length - 3} 个`);
  }
  if (report.skipped.length > 0) lines.push(`${report.skipped.length} 个文件被跳过`);
  return lines.join('\n');
}

export default class ObsremotePlugin extends Plugin {
  settings: ObsremoteSettings = { ...DEFAULT_SETTINGS };
  private statusBarEl: HTMLElement | null = null;
  private settingTab: ObsremoteSettingTab | null = null;
  private vdk: Uint8Array | null = null;
  private subkeys: VaultSubkeys | null = null;
  private busy = false;
  private syncing = false;
  private lastError: string | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.statusBarEl = this.addStatusBarItem();
    this.statusBarEl.addClass('obsremote-status');
    this.registerDomEvent(this.statusBarEl, 'click', () => {
      void this.onStatusClick();
    });
    this.updateStatus();

    this.settingTab = new ObsremoteSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    this.addRibbonIcon('refresh-cw', 'obsremote: 立即同步', () => {
      void this.syncNow();
    });

    this.addCommand({
      id: 'sync-now',
      name: '立即同步',
      callback: () => {
        void this.syncNow();
      },
    });

    this.addCommand({
      id: 'connect-and-unlock',
      name: '连接并解锁',
      callback: () => {
        void this.connectAndUnlock();
      },
    });

    this.addCommand({
      id: 'lock',
      name: '锁定',
      callback: () => {
        void this.lock();
      },
    });

    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.vault.on('modify', () => {
          // 事件接入与去抖上传在 M3 实现
        }),
      );
    });
  }

  onunload(): void {
    this.dropKeysSync();
  }

  isUnlocked(): boolean {
    return this.vdk !== null;
  }

  isBusy(): boolean {
    return this.busy;
  }

  isSyncing(): boolean {
    return this.syncing;
  }

  getConnectionState(): ConnectionState {
    return connectionState({
      unlocked: this.vdk !== null,
      paired: Boolean(this.settings.deviceToken),
      hubUrl: this.settings.hubUrl,
      vaultId: this.settings.vaultId,
      deviceId: this.settings.deviceId,
      busy: this.busy,
      syncing: this.syncing,
      error: this.lastError,
    });
  }

  /** 连接并解锁：校验 Hub 地址 → 弹口令框 → 配对/解封 → 保存设置。 */
  async connectAndUnlock(): Promise<void> {
    if (this.busy) return;

    const hubUrl = normalizeServerUrl(this.settings.hubUrl);
    if (!hubUrl) {
      this.lastError = 'Hub 地址不合法';
      new Notice('obsremote: 请先在设置里填写合法的 Hub 地址');
      this.updateStatus();
      this.refreshSettings();
      return;
    }
    if (!this.settings.deviceToken && !normalizePairingCode(this.settings.pairingCode)) {
      new Notice('obsremote: 请先在设置里填写配对码');
      return;
    }

    // 本机还没有密钥包裹时，口令会直接决定 vault 的数据密钥，必须输入两次确认。
    const requireConfirm = !this.settings.keyBundle;
    const passphrase = await promptPassphrase(this.app, { confirm: requireConfirm });
    if (passphrase === null) return;

    this.busy = true;
    this.lastError = null;
    this.updateStatus();
    this.refreshSettings();

    try {
      const result = await connectVault({
        hubUrl,
        pairingCode: normalizePairingCode(this.settings.pairingCode),
        passphrase,
        vaultId: this.settings.vaultId,
        deviceId: this.settings.deviceId,
        deviceToken: this.settings.deviceToken,
        transport: obsidianTransport,
      });
      this.settings.vaultId = result.vaultId;
      this.settings.deviceId = result.deviceId;
      this.settings.deviceToken = result.deviceToken;
      this.settings.keyBundle = result.keyBundle;
      this.settings.pairingCode = '';
      await this.saveSettings();
      await this.adoptVdk(result.vdk);
      new Notice(
        result.created ? 'obsremote: 已创建 vault 数据密钥并解锁' : 'obsremote: 已解锁',
      );
    } catch (e) {
      this.lastError = describeError(e);
      new Notice(`obsremote: 连接失败：${this.lastError}`, 8000);
    } finally {
      this.busy = false;
      this.updateStatus();
      this.refreshSettings();
    }
  }

  /** 锁定：擦除内存中的 VDK 与子密钥。 */
  async lock(): Promise<void> {
    if (!this.vdk) return;
    await wipeBytes(this.vdk);
    this.vdk = null;
    this.dropSubkeys();
    this.lastError = null;
    this.updateStatus();
    this.refreshSettings();
    new Notice('obsremote: 已锁定');
  }

  /** 解除本机配对：清除设备令牌与密钥包裹，Hub 上的 vault 与设备记录不受影响。 */
  async unpair(): Promise<void> {
    if (this.busy) return;
    const ok = await confirmAction(this.app, {
      title: '解除本机配对？',
      body: '将清除本机保存的设备令牌、vault_id 与密钥包裹，之后需要用新的配对码重新连接。Hub 上的 vault 与设备记录不受影响（可用管理命令清理）。',
      cta: '解除配对',
      danger: true,
    });
    if (!ok) return;

    this.dropKeysSync();
    this.settings.vaultId = '';
    this.settings.pairingCode = '';
    this.settings.deviceId = '';
    this.settings.deviceToken = '';
    this.settings.keyBundle = null;
    this.lastError = null;
    await this.saveSettings();
    this.updateStatus();
    this.refreshSettings();
    new Notice('obsremote: 已清除本机配对信息');
  }

  /** 手动同步：构造一次性引擎执行一轮双向同步；锁定/未配对时给出提示。 */
  async syncNow(): Promise<void> {
    if (!this.vdk || !this.subkeys) {
      new Notice('obsremote: 请先解锁 vault');
      await this.connectAndUnlock();
      return;
    }
    if (this.syncing) return;
    const hubUrl = normalizeServerUrl(this.settings.hubUrl);
    if (!hubUrl) {
      new Notice('obsremote: 请先在设置里填写合法的 Hub 地址');
      return;
    }
    if (!this.settings.deviceToken || !this.settings.vaultId) {
      new Notice('obsremote: 请先完成配对并解锁');
      return;
    }

    this.syncing = true;
    this.updateStatus();
    this.refreshSettings();
    try {
      const api = new HubClient(
        hubUrl,
        obsidianTransport,
        this.settings.deviceToken,
        obsidianBinaryTransport,
      );
      const engine = new SyncEngine({
        api,
        vaultIo: createObsidianVaultIo(this.app),
        vaultId: this.settings.vaultId,
        deviceId: this.settings.deviceId,
        deviceShortName: deviceShortNameOf(this.settings.deviceName, this.settings.deviceId),
        vaultDir: this.manifest.dir ?? '.obsidian/plugins/obsremote',
        subkeys: this.subkeys,
        excludes: allExcludes(this.settings.excludePatterns),
      });
      const report = await engine.syncOnce();
      new Notice(describeSyncReport(report), report.conflicts.length > 0 ? 10000 : 5000);
    } catch (e) {
      new Notice(`obsremote: 同步失败：${describeError(e)}`, 8000);
    } finally {
      this.syncing = false;
      this.updateStatus();
      this.refreshSettings();
    }
  }

  private async onStatusClick(): Promise<void> {
    if (this.busy || this.syncing) return;
    if (!this.isUnlocked()) {
      await this.connectAndUnlock();
      return;
    }
    this.openSettings();
  }

  private openSettings(): void {
    const setting = (this.app as unknown as { setting?: { openTabById?: (id: string) => void } }).setting;
    if (setting?.openTabById) {
      setting.openTabById(this.manifest.id);
      return;
    }
    new Notice(`obsremote: ${this.getConnectionState().detail}`);
  }

  private async adoptVdk(vdk: Uint8Array): Promise<void> {
    if (this.vdk) await wipeBytes(this.vdk);
    this.dropSubkeys();
    this.vdk = vdk;
    this.subkeys = await deriveSubkeys(vdk);
    this.lastError = null;
    this.updateStatus();
    this.refreshSettings();
  }

  private dropSubkeys(): void {
    if (!this.subkeys) return;
    for (const key of Object.values(this.subkeys)) key.fill(0);
    this.subkeys = null;
  }

  private dropKeysSync(): void {
    if (this.vdk) {
      this.vdk.fill(0);
      this.vdk = null;
    }
    this.dropSubkeys();
  }

  /** 设置面板打开时重新渲染，刷新状态与按钮可用性。 */
  private refreshSettings(): void {
    const tab = this.settingTab;
    if (tab && tab.containerEl?.isConnected) tab.display();
  }

  private updateStatus(): void {
    if (!this.statusBarEl) return;
    const state = this.getConnectionState();
    this.statusBarEl.setText(state.text);
    this.statusBarEl.setAttribute('aria-label', state.tooltip);
    this.statusBarEl.dataset.tone = state.tone;
  }

  async loadSettings(): Promise<void> {
    const data = (await this.loadData()) as Partial<ObsremoteSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data ?? {});
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
