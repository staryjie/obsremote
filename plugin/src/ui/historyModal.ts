import { App, Modal, Notice, ButtonComponent } from 'obsidian';
import type { HistoryEntry } from '../history/model';
import { formatSize, formatTime } from '../history/model';
import type { RevisionInfo } from '../remote/api';
import { kindOfPath, type SyncEngine } from '../sync/engine';
import { confirmAction } from './confirmModal';

const PAGE_SIZE = 20;

export interface HistoryModalOptions {
  fileId: string;
  /** 标题里显示的文件名（当前路径，或已删除文件的最后路径）。 */
  title: string;
  engine: SyncEngine;
  currentPath?: string;
  /** 恢复成功后回调（由调用方触发同步）。 */
  onRestored?: () => void;
}

function reasonText(reason: string): string {
  switch (reason) {
    case 'manifest_missing':
      return '该版本元数据已被保留策略清理';
    case 'manifest_invalid':
      return '该版本元数据损坏';
    case 'blob_missing':
    case 'chunk_missing':
      return '内容已被保留策略清理（缺少内容块）';
    case 'chunk_corrupt':
    case 'decrypt_failed':
    case 'integrity_mismatch':
      return '内容块损坏或校验失败';
    case 'path_occupied':
      return '目标路径已被另一个已同步文件占用';
    case 'invalid_path':
      return '目标路径不合法';
    default:
      return reason;
  }
}

type PreviewState =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'text'; text: string }
  | { kind: 'binary'; size: number }
  | { kind: 'notice'; text: string }
  | { kind: 'error'; text: string };

export class HistoryModal extends Modal {
  private readonly fileId: string;
  private readonly engine: SyncEngine;
  private readonly currentPath: string | undefined;
  private readonly onRestored: (() => void) | undefined;
  private readonly title: string;

  private entries: HistoryEntry[] = [];
  private heads: RevisionInfo[] = [];
  private nextBefore: number | null = null;
  private selectedRevId: string | null = null;
  private preview: PreviewState = { kind: 'idle' };
  private loading = false;
  private loadingMore = false;
  private error: string | null = null;
  private busy = false;

  private listEl!: HTMLElement;
  private previewEl!: HTMLElement;
  private footerEl!: HTMLElement;

  constructor(app: App, options: HistoryModalOptions) {
    super(app);
    this.fileId = options.fileId;
    this.engine = options.engine;
    this.title = options.title;
    this.currentPath = options.currentPath;
    this.onRestored = options.onRestored;
  }

  onOpen(): void {
    this.modalEl.addClass('obsremote-modal');
    this.contentEl.addClass('obsremote-history-modal');
    this.titleEl.setText(`历史：${this.title}`);
    this.listEl = this.contentEl.createDiv({ cls: 'obsremote-history-list' });
    this.previewEl = this.contentEl.createDiv({ cls: 'obsremote-history-preview-wrap' });
    this.footerEl = this.contentEl.createDiv({ cls: 'obsremote-modal-actions' });
    this.renderShell();
    void this.loadFirstPage();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private renderShell(): void {
    this.listEl.empty();
    if (this.loading) {
      this.listEl.createDiv({ cls: 'obsremote-hint', text: '加载中…' });
    } else if (this.error) {
      this.listEl.createDiv({ cls: 'obsremote-field-error', text: `加载失败：${this.error}` });
    } else if (this.entries.length === 0) {
      this.listEl.createDiv({ cls: 'obsremote-hint', text: '没有历史记录' });
    } else {
      this.renderRows();
    }
    this.renderPreview();
    this.renderFooter();
  }

  private renderRows(): void {
    this.listEl.empty();
    for (const entry of this.entries) {
      const row = this.listEl.createDiv({ cls: 'obsremote-history-row' });
      row.toggleClass('is-selected', entry.revId === this.selectedRevId);
      row.toggleClass('is-deleted', entry.deleted);
      row.toggleClass('is-unavailable', !entry.available);
      const main = row.createDiv({ cls: 'obsremote-history-row-main' });
      main.createSpan({ text: `${formatTime(entry.createdAt)} · ${formatSize(entry.size)} · ${entry.isLocalDevice ? '本机' : entry.deviceShort}` });
      if (entry.current) {
        const badge = main.createSpan({ cls: 'obsremote-badge obsremote-badge-current', text: '当前' });
        badge.setAttribute('aria-label', '当前 head 修订');
      }
      if (entry.deleted) {
        main.createSpan({ cls: 'obsremote-badge obsremote-badge-deleted', text: '删除' });
      }
      if (!entry.available) {
        const badge = main.createSpan({ cls: 'obsremote-badge obsremote-badge-unavailable', text: '不可用' });
        badge.title = entry.manifestError ?? '';
      }
      if (entry.pathChanged) {
        row.createDiv({ cls: 'obsremote-history-row-sub', text: `原路径 ${entry.path}` });
      }
      row.addEventListener('click', () => {
        this.selectedRevId = entry.revId;
        this.renderRows();
        void this.selectEntry(entry);
      });
    }
    const allUnavailable = this.entries.length > 0 && this.entries.every((e) => !e.available);
    if (allUnavailable) {
      this.listEl.createDiv({ cls: 'obsremote-hint', text: '历史版本内容不可用（可能已被保留策略清理）' });
    }
  }

  private renderPreview(): void {
    this.previewEl.empty();
    const header = this.previewEl.createDiv({ cls: 'obsremote-history-preview-header' });
    const p = this.preview;
    if (p.kind === 'idle') {
      header.setText('选择一行查看该版本内容');
      return;
    }
    if (p.kind === 'loading') {
      header.setText('读取版本内容…');
      return;
    }
    if (p.kind === 'notice') {
      header.setText(p.text);
      return;
    }
    if (p.kind === 'error') {
      header.setText(`无法读取该版本内容：${p.text}`);
      header.addClass('obsremote-field-error');
      return;
    }
    if (p.kind === 'binary') {
      header.setText(`二进制文件（${formatSize(p.size)}），无法预览`);
      return;
    }
    header.setText('内容预览（只读）');
    const pre = this.previewEl.createEl('pre', { cls: 'obsremote-history-preview' });
    pre.textContent = p.text;
  }

  private renderFooter(): void {
    this.footerEl.empty();
    if (this.nextBefore !== null) {
      const more = new ButtonComponent(this.footerEl).setButtonText('加载更多');
      more.buttonEl.addClass('obsremote-history-more');
      more.setDisabled(this.loadingMore || this.loading);
      more.onClick(() => void this.loadMore());
    }
    if (this.error) {
      new ButtonComponent(this.footerEl).setButtonText('重试').onClick(() => void this.loadFirstPage());
    }
    const close = new ButtonComponent(this.footerEl).setButtonText('关闭');
    close.onClick(() => this.close());

    const selected = this.selectedEntry();
    const canRestore = Boolean(selected && selected.available && !selected.deleted) && !this.busy;
    new ButtonComponent(this.footerEl)
      .setButtonText(this.busy ? '恢复中…' : '恢复此版本')
      .setCta()
      .setDisabled(!canRestore)
      .onClick(() => void this.restoreSelected());
  }

  private selectedEntry(): HistoryEntry | undefined {
    if (this.selectedRevId === null) return undefined;
    return this.entries.find((e) => e.revId === this.selectedRevId);
  }

  private async loadFirstPage(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    this.error = null;
    this.entries = [];
    this.nextBefore = null;
    this.selectedRevId = null;
    this.preview = { kind: 'idle' };
    this.renderShell();
    try {
      const page = await this.engine.listHistory(this.fileId, {
        limit: PAGE_SIZE,
        currentPath: this.currentPath,
      });
      this.entries = page.entries;
      this.heads = page.heads;
      this.nextBefore = page.nextBefore;
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
    } finally {
      this.loading = false;
      this.renderShell();
    }
  }

  private async loadMore(): Promise<void> {
    if (this.nextBefore === null || this.loadingMore) return;
    this.loadingMore = true;
    this.error = null;
    this.renderFooter();
    try {
      const page = await this.engine.listHistory(this.fileId, {
        limit: PAGE_SIZE,
        before: this.nextBefore,
        currentPath: this.currentPath,
      });
      this.entries = [...this.entries, ...page.entries];
      this.nextBefore = page.nextBefore;
    } catch (e) {
      this.error = e instanceof Error ? e.message : String(e);
    } finally {
      this.loadingMore = false;
      this.renderShell();
    }
  }

  private async selectEntry(entry: HistoryEntry): Promise<void> {
    if (!entry.available) {
      this.preview = { kind: 'notice', text: `该版本不可用：${reasonText(entry.manifestError ?? '')}` };
      this.renderPreview();
      this.renderFooter();
      return;
    }
    if (entry.deleted) {
      this.preview = { kind: 'notice', text: '这是删除标记，没有可预览的内容' };
      this.renderPreview();
      this.renderFooter();
      return;
    }
    this.preview = { kind: 'loading' };
    this.renderPreview();
    const revId = entry.revId;
    try {
      const result = await this.engine.readHistoryVersion(entry);
      if (this.selectedRevId !== revId) return;
      if (!result.ok) {
        this.preview = { kind: 'error', text: reasonText(result.reason) };
      } else if (kindOfPath(entry.path) === 'binary') {
        this.preview = { kind: 'binary', size: entry.size };
      } else {
        this.preview = { kind: 'text', text: new TextDecoder().decode(result.bytes) };
      }
    } catch (e) {
      if (this.selectedRevId !== revId) return;
      this.preview = { kind: 'error', text: e instanceof Error ? e.message : String(e) };
    }
    this.renderPreview();
    this.renderFooter();
  }

  private async restoreSelected(): Promise<void> {
    if (this.busy) return;
    const entry = this.selectedEntry();
    if (!entry || !entry.available || entry.deleted) return;

    const liveHead = this.entries.find((e) => e.current && e.available && !e.deleted);
    const targetPath = liveHead?.path ?? entry.path;
    let dirty = false;
    try {
      dirty = await this.engine.isHistoryTargetDirty(this.fileId, targetPath);
    } catch {
      dirty = false;
    }

    const bodyParts = [
      `将把 ${formatTime(entry.createdAt)}（${formatSize(entry.size)}）的版本恢复为一次新修订。`,
      `目标路径：${targetPath}`,
    ];
    if (dirty) bodyParts.push('本地未同步修改将被覆盖（历史保留）。');
    const confirmed = await confirmAction(this.app, {
      title: '恢复历史版本',
      body: bodyParts.join('\n'),
      cta: '恢复此版本',
    });
    if (!confirmed) return;

    this.busy = true;
    this.renderFooter();
    try {
      const result = await this.engine.restoreHistoryVersion({
        fileId: this.fileId,
        entry,
        targetPath,
        heads: this.heads,
      });
      if (!result.ok) {
        new Notice(`obsremote: 恢复失败：${reasonText(result.reason)}`, 8000);
      } else {
        new Notice(`obsremote: 已恢复为 ${formatTime(entry.createdAt)} 的版本`);
        this.close();
        this.onRestored?.();
      }
    } catch (e) {
      new Notice(`obsremote: 恢复失败：${e instanceof Error ? e.message : String(e)}`, 8000);
    } finally {
      this.busy = false;
      this.renderFooter();
    }
  }
}
