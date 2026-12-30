import { App, Modal } from 'obsidian';
import { validatePassphrase, validatePassphraseConfirm } from '../util/passphrase';

export interface PassphrasePromptOptions {
  /** 首次创建/加入 vault 时要求输入两次，避免口令打错后无法恢复。 */
  confirm?: boolean;
}

/** 弹出密码输入框，返回输入的口令；取消则返回 null。 */
export function promptPassphrase(app: App, options: PassphrasePromptOptions = {}): Promise<string | null> {
  return new Promise((resolve) => {
    new PassphraseModal(app, options.confirm ?? false, resolve).open();
  });
}

class PassphraseModal extends Modal {
  private passphrase = '';
  private confirmation = '';
  private inputs: HTMLInputElement[] = [];
  private revealButton!: HTMLButtonElement;
  private submitButton!: HTMLButtonElement;
  private errorEl!: HTMLElement;
  private revealed = false;
  private resolved = false;

  constructor(app: App, private readonly requireConfirm: boolean, private readonly resolve: (value: string | null) => void) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.addClass('obsremote-passphrase-modal');
    contentEl.createEl('h3', { text: '输入 vault 口令' });
    contentEl.createEl('p', {
      cls: 'obsremote-hint',
      text: '口令只在本机用于解锁 vault 数据密钥，不会被保存或上传。忘记口令将无法解密云端数据。',
    });
    if (this.requireConfirm) {
      contentEl.createEl('p', {
        cls: 'obsremote-hint obsremote-hint-strong',
        text: '这是本机首次连接该 vault：口令将成为之后所有设备解锁所用的口令，请仔细输入并确认。',
      });
    }

    this.inputs.push(
      this.createField(contentEl, '口令', '至少 10 个字符'),
      ...(this.requireConfirm ? [this.createField(contentEl, '确认口令', '再输入一次同样的口令')] : []),
    );

    this.revealButton = contentEl.createEl('button', { cls: 'obsremote-reveal', text: '显示口令' });
    this.revealButton.type = 'button';
    this.revealButton.addEventListener('click', () => this.toggleReveal());

    const actions = contentEl.createDiv({ cls: 'obsremote-modal-actions' });
    const cancel = actions.createEl('button', { text: '取消' });
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.finish(null));

    this.submitButton = actions.createEl('button', { cls: 'mod-cta', text: '解锁' });
    this.submitButton.type = 'button';
    this.submitButton.addEventListener('click', () => this.submit());

    this.errorEl = contentEl.createEl('p', { cls: 'obsremote-modal-error' });

    window.setTimeout(() => {
      this.inputs[0]?.focus();
      this.validate();
    }, 0);
  }

  private createField(parent: HTMLElement, label: string, placeholder: string): HTMLInputElement {
    const field = parent.createDiv({ cls: 'obsremote-modal-field' });
    field.createSpan({ cls: 'obsremote-modal-label', text: label });
    const row = field.createDiv({ cls: 'obsremote-modal-input-row' });
    const input = row.createEl('input', { cls: 'obsremote-passphrase' });
    input.type = 'password';
    input.placeholder = placeholder;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.addEventListener('input', () => {
      this.passphrase = this.inputs[0]?.value ?? '';
      this.confirmation = this.inputs[1]?.value ?? '';
      this.validate();
    });
    input.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        this.submit();
      }
    });
    return input;
  }

  private toggleReveal(): void {
    this.revealed = !this.revealed;
    for (const input of this.inputs) input.type = this.revealed ? 'text' : 'password';
    this.revealButton.setText(this.revealed ? '隐藏口令' : '显示口令');
  }

  private currentError(): string | null {
    const passphrase = this.inputs[0]?.value ?? '';
    if (this.requireConfirm) {
      return validatePassphraseConfirm(passphrase, this.inputs[1]?.value ?? '');
    }
    return validatePassphrase(passphrase);
  }

  private validate(): void {
    const passphrase = this.inputs[0]?.value ?? '';
    const touched = passphrase.length > 0 || (this.requireConfirm && (this.inputs[1]?.value ?? '').length > 0);
    const error = this.currentError();
    this.submitButton.disabled = error !== null;
    this.errorEl.setText(touched && error ? error : '');
  }

  private submit(): void {
    if (this.resolved) return;
    const error = this.currentError();
    if (error) {
      this.errorEl.setText(error);
      this.inputs[0]?.focus();
      return;
    }
    this.finish(this.inputs[0]?.value ?? '');
  }

  private finish(value: string | null): void {
    if (this.resolved) return;
    this.resolved = true;
    this.resolve(value);
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
    this.inputs = [];
    if (!this.resolved) {
      this.resolved = true;
      this.resolve(null);
    }
  }
}
