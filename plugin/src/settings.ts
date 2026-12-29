import { App, Notice, PluginSettingTab, Setting } from 'obsidian';
import type ObsremotePlugin from './main';

export interface ObsremoteSettings {
  hubUrl: string;
  vaultId: string;
  deviceName: string;
  debounceMs: number;
  excludePatterns: string;
}

export const DEFAULT_SETTINGS: ObsremoteSettings = {
  hubUrl: '',
  vaultId: '',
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
  private passphrase = '';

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
      .setName('vault_id')
      .setDesc('由 Hub 管理命令生成，只读')
      .addText((text) =>
        text.setValue(this.plugin.settings.vaultId).setDisabled(true),
      );

    new Setting(containerEl)
      .setName('配对码')
      .setDesc('一次性输入，M1 接入流程实现；当前不会保存')
      .addText((text) => text.setPlaceholder('XXXX-XXXX-XXXX'));

    new Setting(containerEl)
      .setName('口令')
      .setDesc('不落盘，仅解锁时输入；M1 实现')
      .addText((text) => {
        text.inputEl.type = 'password';
        text.setPlaceholder('至少 10 个字符').onChange((value) => {
          this.passphrase = value;
        });
      });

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

    new Setting(containerEl)
      .setName('连接')
      .setDesc('同步引擎将在 M2 实现')
      .addButton((button) =>
        button.setButtonText('测试连接').onClick(() => {
          new Notice('obsremote: 连接测试将在 M1 实现');
        }),
      );
  }
}
