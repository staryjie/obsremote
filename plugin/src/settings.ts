import { App, PluginSettingTab, Setting } from 'obsidian';
import type { VaultKeyBundle } from './remote/api';
import type ObsremotePlugin from './main';

export interface ObsremoteSettings {
  hubUrl: string;
  vaultId: string;
  /** 一次性配对码：只在首次配对时使用，成功后清空。 */
  pairingCode: string;
  deviceId: string;
  deviceToken: string;
  /** Hub 上的密钥包裹（含 salt/参数），可安全落盘；不含口令与 VDK。 */
  keyBundle: VaultKeyBundle | null;
  deviceName: string;
  debounceMs: number;
  excludePatterns: string;
}

export const DEFAULT_SETTINGS: ObsremoteSettings = {
  hubUrl: '',
  vaultId: '',
  pairingCode: '',
  deviceId: '',
  deviceToken: '',
  keyBundle: null,
  deviceName: '',
  debounceMs: 800,
  excludePatterns: [
    '.obsidian/workspace*.json',
    '.obsidian/cache',
    '.trash/',
    '.git/',
    'node_modules/',
  ].join('\n'),
};

export class ObsremoteSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: ObsremotePlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Obsidian Remote Sync 设置' });

    new Setting(containerEl)
      .setName('Hub 地址')
      .setDesc('例如 https://sync.example.com（不能带查询参数和账号信息）')
      .addText((text) =>
        text
          .setPlaceholder('https://')
          .setValue(this.plugin.settings.hubUrl)
          .onChange(async (value) => {
            this.plugin.settings.hubUrl = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('连接状态')
      .setDesc(
        this.plugin.settings.deviceId
          ? `已配对，设备 ID：${this.plugin.settings.deviceId}`
          : '尚未配对，填写配对码后点击“连接并解锁”',
      );

    new Setting(containerEl)
      .setName('vault_id')
      .setDesc('由 Hub 管理命令生成；配对后自动填入，只读')
      .addText((text) =>
        text.setValue(this.plugin.settings.vaultId).setDisabled(true),
      );

    new Setting(containerEl)
      .setName('配对码')
      .setDesc('仅首台设备配对时需要；一次性有效，配对成功后自动清空')
      .addText((text) =>
        text
          .setPlaceholder('XXXXX-XXXXX')
          .setValue(this.plugin.settings.pairingCode)
          .onChange(async (value) => {
            this.plugin.settings.pairingCode = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('解锁')
      .setDesc('口令不会被保存；每次启动后都需要重新解锁')
      .addButton((button) =>
        button
          .setButtonText('连接并解锁')
          .setCta()
          .onClick(() => {
            void this.plugin.connectAndUnlock();
          }),
      )
      .addButton((button) =>
        button.setButtonText('锁定').onClick(() => {
          void this.plugin.lock();
        }),
      );

    new Setting(containerEl)
      .setName('设备名')
      .setDesc('只保存在本机，不上送服务端')
      .addText((text) =>
        text
          .setPlaceholder('例如 家里台式机')
          .setValue(this.plugin.settings.deviceName)
          .onChange(async (value) => {
            this.plugin.settings.deviceName = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('事件去抖（毫秒）')
      .setDesc('本地文件 modify 事件后等待多久上传，默认 800')
      .addText((text) =>
        text
          .setValue(String(this.plugin.settings.debounceMs))
          .onChange(async (value) => {
            const n = Number.parseInt(value, 10);
            if (!Number.isFinite(n) || n < 0) return;
            this.plugin.settings.debounceMs = n;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName('排除规则')
      .setDesc('一行一个 glob 路径，命中则不同步')
      .addTextArea((text) =>
        text
          .setPlaceholder('一行一个')
          .setValue(this.plugin.settings.excludePatterns)
          .onChange(async (value) => {
            this.plugin.settings.excludePatterns = value;
            await this.plugin.saveSettings();
          }),
      );
  }
}
