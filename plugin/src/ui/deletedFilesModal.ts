import { App, Modal, ButtonComponent } from 'obsidian';
import { formatTime } from '../history/model';
import type { DeletedFileInfo, SyncEngine } from '../sync/engine';

export interface DeletedFilesModalOptions {
  engine: SyncEngine;
  /** 打开某个文件历史面板并触发恢复后的同步。 */
  onOpenHistory: (fileId: string, title: string) => void;
}

/** 已删除文件列表：点一行进入该文件的历史面板，可恢复最后一个版本。 */
export class DeletedFilesModal extends Modal {
  private readonly engine: SyncEngine;
  private readonly onOpenHistory: (fileId: string, title: string) => void;
  private items: DeletedFileInfo[] | null = null;
  private error: string | null = null;
  private listEl!: HTMLElement;

  constructor(app: App, options: DeletedFilesModalOptions) {
    super(app);
    this.engine = options.engine;
    this.onOpenHistory = options.onOpenHistory;
  }

  onOpen(): void {
    this.modalEl.addClass('obsremote-modal');
    this.contentEl.addClass('obsremote-deleted-modal');
    this.titleEl.setText('已删除文件');
    this.listEl = this.contentEl.createDiv({ cls: 'obsremote-history-list' });
    void this.load();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private render(): void {
    this.listEl.empty();
    if (this.error) {
      this.listEl.createDiv({ cls: 'obsremote-field-error', text: `加载失败：${this.error}` });
    } else if (this.items === null) {
      this.listEl.createDiv({ cls: 'obsremote-hint', text: '加载中…' });
    } else if (this.items.length === 0) {
      this.listEl.createDiv({ cls: 'obsremote-hint', text: '没有可恢复的已删除文件' });
    } else {
      for (const info of this.items) {
        const row = this.listEl.createDiv({ cls: 'obsremote-history-row' });
        row.createSpan({ text: info.path });
        row.createSpan({
          cls: 'obsremote-history-row-sub',
          text: `删除于 ${formatTime(info.deletedAt)} · ${info.heads.length} 个修订`,
        });
        row.addEventListener('click', () => {
          this.onOpenHistory(info.fileId, info.path);
          this.close();
        });
      }
    }
    const close = new ButtonComponent(this.contentEl.createDiv({ cls: 'obsremote-modal-actions' })).setButtonText('关闭');
    close.onClick(() => this.close());
  }

  private async load(): Promise<void> {
    this.error = null;
    this.items = null;
    this.render();
    try {
      this.items = await this.engine.listDeletedFiles();
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
    }
    this.render();
  }
}
