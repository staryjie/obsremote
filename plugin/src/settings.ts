import { App, PluginSettingTab, Setting } from 'obsidian';
import type { VaultKeyBundle } from './remote/api';
import { shortId, type ConnectionState } from './status';
import type ObsremotePlugin from './main';
import { formatPairingCodeInput, normalizePairingCode } from './util/pairingCode';
import { normalizeServerUrl } from './util/url';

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
  /** 解锁后自动同步：WebSocket 事件 + 本机事件去抖 + 周期对账。 */
  autoSyncEnabled: boolean;
  /** 周期对账间隔（秒）；0 = 关闭周期对账。 */
  reconcileSeconds: number;
  excludePatterns: string;
  /** 笔记级 CRDT 协同（Yjs）；默认关闭，开启后已同步的 Markdown 笔记走协同文档。 */
  crdtEnabled: boolean;
  /** 协同排除规则：一行一个 glob/路径；命中则该笔记退回普通同步（M4 文件级）。 */
  crdtExcludePatterns: string[];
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
  autoSyncEnabled: true,
  reconcileSeconds: 300,
  crdtEnabled: false,
  crdtExcludePatterns: [],
  excludePatterns: [
    '.obsidian/workspace*.json',
    '.obsidian/cache',
    '.trash/',
    '.git/',
    'node_modules/',
  ].join('\n'),
};

function describeHubError(raw: string): string {
  if (!raw.trim()) return '';
  return normalizeServerUrl(raw)
    ? ''
    : '地址不合法：只支持 http/https，且不能带账号信息、查询参数或 # 片段';
}

export class ObsremoteSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: ObsremotePlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    const state = this.plugin.getConnectionState();
    containerEl.empty();
    containerEl.addClass('obsremote-settings');
    containerEl.createEl('h2', { text: 'Obsidian Remote Sync' });

    this.renderStatusCard(containerEl, state);

    const hubBlock = containerEl.createDiv();
    new Setting(hubBlock)
      .setName('Hub 地址')
      .setDesc('例如 https://sync.example.com（不能带查询参数和账号信息）')
      .addText((text) => {
        text.setPlaceholder('https://').setValue(this.plugin.settings.hubUrl).onChange(async (value) => {
          this.plugin.settings.hubUrl = value;
          hubError.setText(describeHubError(value));
          await this.plugin.saveSettings();
        });
        text.inputEl.addEventListener('blur', () => {
          const normalized = normalizeServerUrl(text.getValue());
          if (!normalized || normalized === this.plugin.settings.hubUrl) return;
          this.plugin.settings.hubUrl = normalized;
          text.setValue(normalized);
          hubError.setText('');
          void this.plugin.saveSettings();
        });
      });
    const hubError = hubBlock.createDiv({ cls: 'obsremote-field-error' });
    hubError.setText(describeHubError(this.plugin.settings.hubUrl));

    const pairingBlock = containerEl.createDiv();
    new Setting(pairingBlock)
      .setName('配对码')
      .setDesc('由 Hub 管理命令生成（XXXXX-XXXXX）；一次性使用，配对成功后自动清空')
      .addText((text) => {
        text.inputEl.addClass('obsremote-code-input');
        text
          .setPlaceholder('XXXXX-XXXXX')
          .setValue(formatPairingCodeInput(this.plugin.settings.pairingCode))
          .onChange(async (value) => {
            const formatted = formatPairingCodeInput(value);
            if (formatted !== value) text.setValue(formatted);
            this.plugin.settings.pairingCode = normalizePairingCode(formatted);
            await this.plugin.saveSettings();
          });
        text.setDisabled(
          Boolean(this.plugin.settings.deviceToken) || this.plugin.isBusy() || this.plugin.isSyncing(),
        );
      });
    pairingBlock.createDiv({
      cls: 'obsremote-hint',
      text: this.plugin.settings.deviceToken
        ? '本机已配对；如需使用新的配对码，请先点击下方“解除配对”。'
        : '首台设备点击“连接并解锁”时会创建 vault 密钥；后续设备用口令解锁同一个 vault。',
    });

    new Setting(containerEl)
      .setName('解锁')
      .setDesc('口令不会被保存；重启或锁定后需要重新输入口令')
      .addButton((button) => {
        button
          .setButtonText(
            this.plugin.isUnlocked()
              ? '重新解锁'
              : this.plugin.settings.deviceToken
                ? '解锁'
                : '连接并解锁',
          )
          .setCta()
          .setDisabled(this.plugin.isBusy() || this.plugin.isSyncing())
          .onClick(() => {
            void this.plugin.connectAndUnlock();
          });
      })
      .addButton((button) => {
        button
          .setButtonText('锁定')
          .setDisabled(!this.plugin.isUnlocked() || this.plugin.isBusy() || this.plugin.isSyncing())
          .onClick(() => {
            void this.plugin.lock();
          });
      });

    new Setting(containerEl)
      .setName('同步')
      .setDesc('手动触发一次双向同步；开启自动同步时等待当前一轮完成。发现冲突只报告与跳过，不覆盖本地文件')
      .addButton((button) => {
        button
          .setButtonText('立即同步')
          .setDisabled(
            !this.plugin.isUnlocked() || this.plugin.isBusy() || this.plugin.isSyncing(),
          )
          .onClick(() => {
            void this.plugin.syncNow();
        });
      });

    containerEl.createEl('h3', { text: '版本历史' });
    new Setting(containerEl)
      .setName('当前文件历史')
      .setDesc('查看当前打开文件的修订历史并恢复任意保留版本')
      .addButton((button) => {
        button
          .setButtonText('查看历史')
          .setDisabled(
            !this.plugin.isUnlocked() ||
              !this.app.workspace.getActiveFile() ||
              this.plugin.isBusy(),
          )
          .onClick(() => {
            const file = this.app.workspace.getActiveFile();
            if (file) this.plugin.openFileHistory(file.path);
          });
      });
    new Setting(containerEl)
      .setName('已删除文件')
      .setDesc('列出远端可恢复的已删除文件，恢复会写入最后一个版本并保留历史')
      .addButton((button) => {
        button
          .setButtonText('查看已删除')
          .setDisabled(!this.plugin.isUnlocked() || this.plugin.isBusy())
          .onClick(() => {
            this.plugin.openDeletedFiles();
          });
      });

    new Setting(containerEl)
      .setName('自动同步')
      .setDesc('解锁后通过事件通道实时同步本机与远端改动；只在解锁期间生效')
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.autoSyncEnabled).onChange(async (value) => {
          this.plugin.settings.autoSyncEnabled = value;
          await this.plugin.saveSettings();
          this.plugin.applyAutoSyncSettings();
        }),
      );

    containerEl.createEl('h3', { text: '协同编辑（实验）' });
    containerEl.createDiv({
      cls: 'obsremote-hint',
      text:
        '开启后，已同步的 Markdown 笔记由 Yjs 在字符级合并多端编辑：文本 update 加密上传（Hub 零知识），' +
        '历史仍按物化快照记录（不是每次字符编辑）。二进制、非 .md 与命中排除规则的路径不受影响。' +
        '开关是 vault 级设置，保存在 Hub，解锁后各设备自动沿用同一状态。',
    });
    new Setting(containerEl)
      .setName('协同编辑')
      .setDesc('vault 级开关，保存在 Hub、所有设备共享；默认关闭，关闭时不发任何协同请求')
      .addToggle((toggle) =>
        toggle
          .setValue(this.plugin.settings.crdtEnabled)
          .setDisabled(!this.plugin.isUnlocked())
          .onChange(async (value) => {
            await this.plugin.changeVaultCrdtEnabled(value);
          }),
      );
    new Setting(containerEl)
      .setName('协同排除规则')
      .setDesc('一行一个 glob 路径；命中的笔记不参与协同（仍按普通文件同步）')
      .addTextArea((text) =>
        text
          .setPlaceholder('例如 templates/')
          .setValue(this.plugin.settings.crdtExcludePatterns.join('\n'))
          .onChange(async (value) => {
            this.plugin.settings.crdtExcludePatterns = value
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.length > 0);
            await this.plugin.saveSettings();
            this.plugin.applyCrdtSettings();
          }),
      );
    const crdtHint = containerEl.createDiv({ cls: 'obsremote-crdt-status' });
    if (!this.plugin.isUnlocked()) {
      crdtHint.setText('先解锁 vault，协同编辑才会启动');
    } else if (!this.plugin.settings.crdtEnabled) {
      crdtHint.setText('协同编辑已关闭');
    } else {
      const count = this.plugin.crdtFileCount();
      const problem = this.plugin.editorBindingProblem();
      const online = this.plugin.onlineDeviceCount();
      const lines = [`当前参与协同的文件数：${count}`, `在线设备：${online}`];
      if (problem) lines.push(problem);
      crdtHint.setText(lines.join('\n'));
    }

    new Setting(containerEl)
      .setName('周期对账（秒）')
      .setDesc('兜底全量对账间隔，默认 300；填 0 关闭')
      .addText((text) =>
        text.setValue(String(this.plugin.settings.reconcileSeconds)).onChange(async (value) => {
          const n = Number.parseInt(value, 10);
          if (!Number.isFinite(n) || n < 0) return;
          this.plugin.settings.reconcileSeconds = n;
          await this.plugin.saveSettings();
          this.plugin.applyAutoSyncSettings();
        }),
      );

    new Setting(containerEl)
      .setName('解除本机配对')
      .setDesc('清除本机保存的设备令牌与密钥包裹；Hub 上的 vault、设备记录与数据不受影响')
      .addButton((button) => {
        button
          .setButtonText('解除配对')
          .setWarning()
          .setDisabled(
            (!this.plugin.settings.deviceToken && !this.plugin.settings.keyBundle) ||
              this.plugin.isBusy() ||
              this.plugin.isSyncing(),
          )
          .onClick(() => {
            void this.plugin.unpair();
          });
      });

    new Setting(containerEl)
      .setName('vault_id')
      .setDesc('由 Hub 管理命令生成；配对后自动填入，只读')
      .addText((text) => text.setValue(this.plugin.settings.vaultId).setDisabled(true));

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
        text.setValue(String(this.plugin.settings.debounceMs)).onChange(async (value) => {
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

  private renderStatusCard(containerEl: HTMLElement, state: ConnectionState): void {
    const settings = this.plugin.settings;
    const card = containerEl.createDiv({ cls: `obsremote-card obsremote-tone-${state.tone}` });
    const head = card.createDiv({ cls: 'obsremote-card-head' });
    head.createSpan({ cls: 'obsremote-dot' });
    head.createSpan({ cls: 'obsremote-card-label', text: state.label });
    card.createDiv({ cls: 'obsremote-card-detail', text: state.detail });

    const meta = card.createDiv({ cls: 'obsremote-meta' });
    meta.createSpan({ text: `Hub: ${settings.hubUrl.trim() || '—'}` });
    if (settings.vaultId) {
      meta.createSpan({ text: ' · ' });
      const vault = meta.createSpan({ text: `vault: ${shortId(settings.vaultId)}` });
      vault.title = settings.vaultId;
    }
    if (settings.deviceId) {
      meta.createSpan({ text: ' · ' });
      const device = meta.createSpan({ text: `设备: ${shortId(settings.deviceId)}` });
      device.title = settings.deviceId;
    }
  }
}
