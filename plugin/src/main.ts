import { Notice, Plugin } from 'obsidian';
import { deriveSubkeys, wipeBytes, type VaultSubkeys } from './crypto/keys';
import { obsidianTransport } from './remote/obsidianTransport';
import { connectVault } from './session';
import { DEFAULT_SETTINGS, ObsremoteSettingTab, type ObsremoteSettings } from './settings';
import { promptPassphrase } from './ui/passphraseModal';
import { normalizeServerUrl } from './util/url';

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export default class ObsremotePlugin extends Plugin {
  settings: ObsremoteSettings = { ...DEFAULT_SETTINGS };
  private statusBarEl: HTMLElement | null = null;
  private vdk: Uint8Array | null = null;
  private subkeys: VaultSubkeys | null = null;

  async onload(): Promise<void> {
    await this.loadSettings();

    this.statusBarEl = this.addStatusBarItem();
    this.updateStatus();
    this.addSettingTab(new ObsremoteSettingTab(this.app, this));

    this.addRibbonIcon('refresh-cw', 'obsremote: 立即同步', () => {
      new Notice('obsremote: 同步引擎将在 M2 实现');
    });

    this.addCommand({
      id: 'sync-now',
      name: '立即同步',
      callback: () => {
        new Notice('obsremote: 同步引擎将在 M2 实现');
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
          // 事件接入与去抖上传在 M2/M3 实现
        }),
      );
    });
  }

  onunload(): void {
    this.dropKeysSync();
  }

  /** 连接并解锁：校验 Hub 地址 → 弹口令框 → 配对/解封 → 保存设置。 */
  async connectAndUnlock(): Promise<void> {
    if (!normalizeServerUrl(this.settings.hubUrl)) {
      new Notice('obsremote: 请先填写合法的 Hub 地址');
      return;
    }
    const passphrase = await promptPassphrase(this.app);
    if (passphrase === null) return;

    try {
      this.setStatusText('obsremote: 连接中…');
      const result = await connectVault({
        hubUrl: this.settings.hubUrl,
        pairingCode: this.settings.pairingCode,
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
      new Notice(`obsremote: 连接失败：${describeError(e)}`);
      this.updateStatus();
    }
  }

  /** 锁定：擦除内存中的 VDK 与子密钥。 */
  async lock(): Promise<void> {
    if (this.vdk) {
      await wipeBytes(this.vdk);
      this.vdk = null;
    }
    this.dropSubkeys();
    this.updateStatus();
    new Notice('obsremote: 已锁定');
  }

  private async adoptVdk(vdk: Uint8Array): Promise<void> {
    if (this.vdk) await wipeBytes(this.vdk);
    this.dropSubkeys();
    this.vdk = vdk;
    this.subkeys = await deriveSubkeys(vdk);
    this.updateStatus();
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

  private setStatusText(text: string): void {
    this.statusBarEl?.setText(text);
  }

  private updateStatus(): void {
    if (!this.statusBarEl) return;
    const text = this.vdk
      ? 'obsremote: 已解锁'
      : this.settings.deviceToken
        ? 'obsremote: 已锁定'
        : 'obsremote: 未连接';
    this.statusBarEl.setText(text);
  }

  async loadSettings(): Promise<void> {
    const data = (await this.loadData()) as Partial<ObsremoteSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data ?? {});
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
