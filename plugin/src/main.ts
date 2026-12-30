import { Notice, Plugin, TFile } from 'obsidian';
import { deriveSubkeys, wipeBytes, type VaultSubkeys } from './crypto/keys';
import { HubClient } from './remote/api';
import { obsidianBinaryTransport, obsidianTransport } from './remote/obsidianTransport';
import { HubEventSocket, type WsState } from './remote/wsClient';
import { connectVault } from './session';
import { DEFAULT_SETTINGS, ObsremoteSettingTab, type ObsremoteSettings } from './settings';
import { connectionState, type ConnectionState } from './status';
import { allExcludes, isExcluded } from './sync/exclude';
import { SyncEngine } from './sync/engine';
import { describeSyncReport, syncNoticeDuration } from './sync/report';
import { SyncScheduler, type SchedulerState } from './sync/scheduler';
import { deviceShortNameOf, loadState, saveState } from './sync/state';
import { createObsidianVaultIo } from './sync/vaultIo';
import { confirmAction } from './ui/confirmModal';
import { DeletedFilesModal } from './ui/deletedFilesModal';
import { HistoryModal } from './ui/historyModal';
import { promptPassphrase } from './ui/passphraseModal';
import { normalizePairingCode } from './util/pairingCode';
import { normalizeServerUrl } from './util/url';

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default class ObsremotePlugin extends Plugin {
  settings: ObsremoteSettings = { ...DEFAULT_SETTINGS };
  private statusBarEl: HTMLElement | null = null;
  private settingTab: ObsremoteSettingTab | null = null;
  private vdk: Uint8Array | null = null;
  private subkeys: VaultSubkeys | null = null;
  private busy = false;
  private lastError: string | null = null;
  private socket: HubEventSocket | null = null;
  private scheduler: SyncScheduler | null = null;
  private wsState: WsState = 'idle';
  private schedulerState: SchedulerState = 'idle';
  private lastSyncAt: number | null = null;
  private syncError: string | null = null;
  private manualSyncNotice = false;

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

    this.addCommand({
      id: 'open-file-history',
      name: '查看当前文件历史',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) this.openFileHistory(file.path);
        return true;
      },
    });

    this.addCommand({
      id: 'open-deleted-files',
      name: '查看已删除文件',
      callback: () => {
        this.openDeletedFiles();
      },
    });

    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.workspace.on('file-menu', (menu, file) => {
          if (!(file instanceof TFile)) return;
          menu.addItem((item) =>
            item
              .setTitle('查看版本历史')
              .setIcon('history')
              .onClick(() => this.openFileHistory(file.path)),
          );
        }),
      );
      this.registerEvent(
        this.app.vault.on('create', (file) => {
          this.onVaultLocalChange(false, file.path);
        }),
      );
      this.registerEvent(
        this.app.vault.on('modify', (file) => {
          this.onVaultLocalChange(false, file.path);
        }),
      );
      this.registerEvent(
        this.app.vault.on('delete', (file) => {
          this.onVaultLocalChange(true, file.path);
        }),
      );
      this.registerEvent(
        this.app.vault.on('rename', (file) => {
          this.onVaultLocalChange(true, file.path);
        }),
      );
    });
  }

  onunload(): void {
    this.stopAutoSync();
    this.dropKeysSync();
  }

  isUnlocked(): boolean {
    return this.vdk !== null;
  }

  isBusy(): boolean {
    return this.busy;
  }

  isSyncing(): boolean {
    return this.schedulerState === 'syncing' || this.schedulerState === 'pending';
  }

  getConnectionState(): ConnectionState {
    return connectionState({
      unlocked: this.vdk !== null,
      paired: Boolean(this.settings.deviceToken),
      hubUrl: this.settings.hubUrl,
      vaultId: this.settings.vaultId,
      deviceId: this.settings.deviceId,
      busy: this.busy,
      schedulerState: this.schedulerState,
      wsState: this.wsState,
      syncError: this.syncError,
      lastSyncAt: this.lastSyncAt,
      nowMs: Date.now(),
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
    this.stopAutoSync();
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

    this.stopAutoSync();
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

  /** 打开某个文件的版本历史（需要已解锁且该文件已在远端有修订）。 */
  openFileHistory(path: string): void {
    if (!this.vdk || !this.subkeys) {
      new Notice('obsremote: 请先解锁 vault');
      return;
    }
    void (async () => {
      try {
        const engine = this.buildEngine();
        const fileId = await engine.findFileByPath(path);
        if (!fileId) {
          new Notice('obsremote: 该文件尚未同步到远端，暂无历史');
          return;
        }
        this.openHistoryModal(fileId, path, path);
      } catch (e) {
        new Notice(`obsremote: 读取历史失败：${describeError(e)}`, 8000);
      }
    })();
  }

  private openHistoryModal(fileId: string, title: string, currentPath?: string): void {
    const engine = this.buildEngine();
    new HistoryModal(this.app, {
      fileId,
      title,
      engine,
      currentPath,
      onRestored: () => void this.syncNow(),
    }).open();
  }

  /** 打开已删除文件列表，可进入历史面板恢复最后一个版本。 */
  openDeletedFiles(): void {
    if (!this.vdk || !this.subkeys) {
      new Notice('obsremote: 请先解锁 vault');
      return;
    }
    const engine = this.buildEngine();
    new DeletedFilesModal(this.app, {
      engine,
      onOpenHistory: (fileId, title) => this.openHistoryModal(fileId, title, undefined),
    }).open();
  }

  /** 手动同步：自动同步开启时走调度器（单飞），关闭时按 M2 的方式跑一轮。 */
  async syncNow(): Promise<void> {
    if (!this.vdk || !this.subkeys) {
      new Notice('obsremote: 请先解锁 vault');
      await this.connectAndUnlock();
      return;
    }
    if (this.busy || this.isSyncing()) return;
    const hubUrl = normalizeServerUrl(this.settings.hubUrl);
    if (!hubUrl) {
      new Notice('obsremote: 请先在设置里填写合法的 Hub 地址');
      return;
    }
    if (!this.settings.deviceToken || !this.settings.vaultId) {
      new Notice('obsremote: 请先完成配对并解锁');
      return;
    }

    if (this.scheduler) {
      this.manualSyncNotice = true;
      try {
        await this.scheduler.flushNow();
      } finally {
        this.manualSyncNotice = false;
      }
      if (this.schedulerState === 'error') {
        new Notice(`obsremote: 同步失败：${this.syncError ?? '未知原因'}`, 8000);
      }
      return;
    }

    this.schedulerState = 'syncing';
    this.syncError = null;
    this.updateStatus();
    this.refreshSettings();
    try {
      const report = await this.buildEngine().syncOnce();
      this.lastSyncAt = Date.now();
      new Notice(describeSyncReport(report), syncNoticeDuration(report));
    } catch (e) {
      this.syncError = describeError(e);
      new Notice(`obsremote: 同步失败：${this.syncError}`, 8000);
    } finally {
      this.schedulerState = 'idle';
      this.updateStatus();
      this.refreshSettings();
    }
  }

  /** 自动同步开关或周期对账设置变化后调用：解锁状态下重建连接与调度器。 */
  applyAutoSyncSettings(): void {
    if (!this.isUnlocked()) return;
    this.startAutoSync();
  }

  private buildEngine(): SyncEngine {
    if (!this.subkeys) throw new Error('vault 尚未解锁');
    const hubUrl = normalizeServerUrl(this.settings.hubUrl) ?? this.settings.hubUrl;
    const api = new HubClient(
      hubUrl,
      obsidianTransport,
      this.settings.deviceToken,
      obsidianBinaryTransport,
    );
    return new SyncEngine({
      api,
      vaultIo: createObsidianVaultIo(this.app),
      vaultId: this.settings.vaultId,
      deviceId: this.settings.deviceId,
      deviceShortName: deviceShortNameOf(this.settings.deviceName, this.settings.deviceId),
      vaultDir: this.manifest.dir ?? '.obsidian/plugins/obsremote',
      subkeys: this.subkeys,
      excludes: allExcludes(this.settings.excludePatterns),
    });
  }

  /** 解锁后建立事件通道与同步调度器；自动同步关闭或未配对时不启动。 */
  private startAutoSync(): void {
    this.stopAutoSync();
    if (!this.vdk || !this.subkeys) return;
    if (!this.settings.autoSyncEnabled) return;
    const hubUrl = normalizeServerUrl(this.settings.hubUrl);
    if (!hubUrl || !this.settings.deviceToken || !this.settings.vaultId) return;

    const vaultDir = this.manifest.dir ?? '.obsidian/plugins/obsremote';
    const vaultId = this.settings.vaultId;
    this.manualSyncNotice = false;
    this.syncError = null;

    this.socket = new HubEventSocket({
      hubUrl,
      vaultId,
      token: this.settings.deviceToken,
      transport: obsidianTransport,
      handlers: {
        onHello: (seq, resyncRequired) => {
          void this.handleHello(seq, resyncRequired, vaultDir, vaultId);
        },
        onEvent: (ev) => {
          this.scheduler?.notifyRemote(ev.seq);
        },
        onStateChange: (state, _retryInMs, error) => {
          this.wsState = state;
          if (error) {
            this.lastError = error;
            new Notice(`obsremote: ${error}`, 8000);
          }
          this.updateStatus();
          this.refreshSettings();
        },
      },
    });

    this.scheduler = new SyncScheduler({
      engine: this.buildEngine(),
      debounceMs: this.settings.debounceMs,
      remoteDebounceMs: 500,
      reconcileMs: this.settings.reconcileSeconds * 1000,
      saveCursor: async (seq) => {
        const adapter = this.app.vault.adapter;
        const state = await loadState(adapter, vaultDir, vaultId);
        if (!state || seq <= state.cursor) return;
        state.cursor = seq;
        await saveState(adapter, vaultDir, vaultId, state);
      },
      onReport: (report) => {
        this.lastSyncAt = Date.now();
        this.syncError = null;
        this.updateStatus();
        this.refreshSettings();
        if (this.manualSyncNotice) {
          new Notice(describeSyncReport(report), syncNoticeDuration(report));
        }
      },
      onState: (state, error) => {
        this.schedulerState = state;
        this.syncError = state === 'error' ? (error ?? '未知原因') : null;
        this.updateStatus();
        this.refreshSettings();
      },
    });

    this.socket.start();
    this.scheduler.start();
  }

  private stopAutoSync(): void {
    if (this.socket) {
      this.socket.stop();
      this.socket = null;
    }
    if (this.scheduler) {
      this.scheduler.stop();
      this.scheduler = null;
    }
    this.wsState = 'idle';
    this.schedulerState = 'idle';
  }

  /** hello 帧：游标落后或服务端要求重同步时立即对账。 */
  private async handleHello(
    seq: number,
    resyncRequired: boolean,
    vaultDir: string,
    vaultId: string,
  ): Promise<void> {
    let cursor = 0;
    try {
      const state = await loadState(this.app.vault.adapter, vaultDir, vaultId);
      cursor = state?.cursor ?? 0;
    } catch {
      // 状态文件损坏时由引擎报错，这里直接触发对账
      this.scheduler?.notifyRemote(seq, true);
      return;
    }
    if (resyncRequired || seq > cursor) {
      this.scheduler?.notifyRemote(seq, true);
    }
  }

  private onVaultLocalChange(immediate: boolean, path?: string): void {
    if (!this.scheduler) return;
    if (path && isExcluded(path, allExcludes(this.settings.excludePatterns))) return;
    this.scheduler.notifyLocal(immediate);
  }

  private async onStatusClick(): Promise<void> {
    if (this.busy || this.isSyncing()) return;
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
    this.startAutoSync();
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
