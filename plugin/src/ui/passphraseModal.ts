import { App, Modal } from 'obsidian';

/** 弹出密码输入框，返回输入的口令；取消则返回 null。 */
export function promptPassphrase(app: App): Promise<string | null> {
  return new Promise((resolve) => {
    new PassphraseModal(app, resolve).open();
  });
}

class PassphraseModal extends Modal {
  private inputEl!: HTMLInputElement;
  private resolved = false;

  constructor(app: App, private readonly resolve: (value: string | null) => void) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.createEl('h3', { text: '输入 vault 口令' });
    contentEl.createEl('p', {
      text: '口令只在本地用于解锁 vault 数据密钥，不会被保存或上传。',
    });
    this.inputEl = contentEl.createEl('input', { cls: 'obsremote-passphrase' });
    this.inputEl.type = 'password';
    this.inputEl.placeholder = '口令（至少 10 个字符）';
    this.inputEl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        this.finish(this.inputEl.value);
      }
    });
    const button = contentEl.createEl('button', { text: '解锁', cls: 'mod-cta' });
    button.addEventListener('click', () => this.finish(this.inputEl.value));
    window.setTimeout(() => this.inputEl.focus(), 0);
  }

  private finish(value: string): void {
    if (this.resolved) return;
    this.resolved = true;
    this.resolve(value);
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.resolved) {
      this.resolved = true;
      this.resolve(null);
    }
  }
}
