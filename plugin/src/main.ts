import { Notice, Plugin } from 'obsidian';
import { DEFAULT_SETTINGS, ObsremoteSettingTab, type ObsremoteSettings } from './settings';

export default class ObsremotePlugin extends Plugin {
  settings: ObsremoteSettings = { ...DEFAULT_SETTINGS };

  async onload(): Promise<void> {
    await this.loadSettings();

    this.addStatusBarItem().setText('obsremote: 未连接');
    this.addSettingTab(new ObsremoteSettingTab(this.app, this));

    this.addRibbonIcon('refresh-cw', 'obsremote: 立即同步', () => {
      new Notice('obsremote: 同步引擎尚未实现（M0 骨架）');
    });

    this.addCommand({
      id: 'sync-now',
      name: '立即同步',
      callback: () => {
        new Notice('obsremote: 同步引擎尚未实现（M0 骨架）');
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

  async loadSettings(): Promise<void> {
    const data = (await this.loadData()) as Partial<ObsremoteSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, data ?? {});
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
