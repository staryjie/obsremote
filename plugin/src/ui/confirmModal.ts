import { App, Modal } from 'obsidian';

export interface ConfirmOptions {
  title: string;
  body: string;
  cta: string;
  cancelText?: string;
  danger?: boolean;
}

/** 通用确认弹窗；确认返回 true，取消或关闭返回 false。 */
export function confirmAction(app: App, options: ConfirmOptions): Promise<boolean> {
  return new Promise((resolve) => {
    new ConfirmModal(app, options, resolve).open();
  });
}

class ConfirmModal extends Modal {
  private resolved = false;

  constructor(app: App, private readonly options: ConfirmOptions, private readonly resolve: (ok: boolean) => void) {
    super(app);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.addClass('obsremote-confirm-modal');
    contentEl.createEl('h3', { text: this.options.title });
    contentEl.createEl('p', { text: this.options.body });

    const actions = contentEl.createDiv({ cls: 'obsremote-modal-actions' });
    const cancel = actions.createEl('button', { text: this.options.cancelText ?? '取消' });
    cancel.type = 'button';
    cancel.addEventListener('click', () => this.finish(false));

    const cta = actions.createEl('button', {
      text: this.options.cta,
      cls: this.options.danger ? 'mod-warning' : 'mod-cta',
    });
    cta.type = 'button';
    cta.addEventListener('click', () => this.finish(true));

    window.setTimeout(() => cancel.focus(), 0);
  }

  private finish(ok: boolean): void {
    if (this.resolved) return;
    this.resolved = true;
    this.resolve(ok);
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
    if (!this.resolved) {
      this.resolved = true;
      this.resolve(false);
    }
  }
}
