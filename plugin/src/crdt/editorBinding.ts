import { editorInfoField, type Plugin } from 'obsidian';
import { Compartment, Transaction, type Extension } from '@codemirror/state';
import { EditorView, ViewPlugin, type PluginValue, type ViewUpdate } from '@codemirror/view';
import { yCollab } from 'y-codemirror.next';
import type * as Y from 'yjs';
import type { Awareness } from 'y-protocols/awareness';
import { cm6SupportProblems } from './cm6Support';

/** 编辑器绑定宿主（由 main.ts 注入，避免本模块依赖协调器内部细节）。 */
export interface EditorBindingHost {
  /** 解析某路径对应的协同 Y.Text（必要时初始化协同文档）；不在协同范围返回 null。 */
  editorTarget(path: string): Promise<{ fileId: string; ytext: Y.Text; awareness?: Awareness } | null>;
  /** 绑定状态变化（main 用它在 isEditorBound 回调里告诉协调器「这个路径由编辑器持有，不要写盘」） */
  onBoundChange(path: string, bound: boolean, fileId?: string): void;
  /** 绑定不可用或失败：宿主据此提示用户（已降级为文件同步） */
  onBindingError?(path: string, message: string): void;
}

const supportProblems = cm6SupportProblems({ EditorView, ViewPlugin, Compartment, Transaction, editorInfoField, yCollab });

/** 所有编辑器视图共享的装填槽：空槽 = 普通编辑，否则为 yCollab 扩展。 */
const crdtCompartment: Compartment | null = supportProblems.length === 0 ? new Compartment() : null;

function currentPath(view: EditorView): string | null {
  try {
    const info = view.state.field(editorInfoField, false) as { file?: { path?: string } | null } | undefined;
    return info?.file?.path ?? null;
  } catch {
    // Obsidian 编辑器 API 变化时按未绑定处理
    return null;
  }
}

class CrdtBindingPlugin implements PluginValue {
  private path: string | null = null;
  private mountedPath: string | null = null;
  private mountedText: Y.Text | null = null;
  private token = 0;
  private failedPath: string | null = null;

  constructor(
    private readonly view: EditorView,
    private readonly binding: CrdtEditorBinding,
  ) {
    this.path = currentPath(view);
    this.binding.addPlugin(this);
    void this.evaluate();
  }

  update(update: ViewUpdate): void {
    const path = currentPath(update.view);
    if (path === this.path) return;
    this.path = path;
    void this.evaluate();
  }

  destroy(): void {
    this.token += 1;
    this.binding.removePlugin(this);
    this.detach(true);
  }

  /** 外部条件变化（重新解锁、协同开关、文件被墓碑删除）时重新评估绑定。 */
  recheck(): void {
    void this.evaluate();
  }

  private detach(notify: boolean): void {
    if (this.mountedPath === null) return;
    const path = this.mountedPath;
    this.mountedPath = null;
    this.mountedText = null;
    try {
      if (crdtCompartment) this.view.dispatch({ effects: crdtCompartment.reconfigure([]) });
    } catch {
      // 视图正在销毁时 dispatch 可能失败，忽略
    }
    if (notify) this.binding.notifyUnbound(path);
  }

  private async evaluate(): Promise<void> {
    const token = ++this.token;
    const path = this.path;
    if (this.failedPath !== null && this.failedPath !== path) this.failedPath = null;
    if (this.failedPath === path) return;
    let target: { fileId: string; ytext: Y.Text; awareness?: Awareness } | null = null;
    try {
      target = path !== null ? await this.binding.resolve(path) : null;
    } catch (error) {
      console.warn('[obsremote] 协同编辑器绑定失败', error);
    }
    if (token !== this.token) return;
    if (this.mountedPath === path && this.mountedText === (target?.ytext ?? null)) return;
    this.detach(true);
    if (path === null || target === null || !crdtCompartment) return;
    const text = target.ytext.toString();
    const current = this.view.state.doc.toString();
    try {
      if (current !== text) {
        // ySync 不做首次同步：挂载前把编辑器内容对齐到 doc 文本（不进撤销栈）
        this.view.dispatch({
          changes: { from: 0, to: current.length, insert: text },
          annotations: Transaction.addToHistory.of(false),
        });
      }
      this.view.dispatch({
        effects: crdtCompartment.reconfigure(yCollab(target.ytext, target.awareness ?? null, { undoManager: false })),
      });
    } catch (error) {
      console.warn('[obsremote] 协同编辑器绑定不可用，降级为文件同步', error);
      this.detach(false);
      this.failedPath = path;
      this.binding.reportError(path, error);
      return;
    }
    this.mountedPath = path;
    this.mountedText = target.ytext;
    this.binding.notifyBound(path, target.fileId);
  }
}

/**
 * 全局编辑器绑定（M8 §5.7）：每个 Markdown 视图挂一个 ViewPlugin，
 * 打开协同文件时把 yCollab 装进共享 Compartment，切走/未就绪时清空。
 */
export class CrdtEditorBinding {
  private readonly plugins = new Set<CrdtBindingPlugin>();
  private readonly boundPaths = new Set<string>();
  private readonly boundFileIds = new Map<string, string>();
  private readonly reportedPaths = new Set<string>();
  /** 初始化时检测出的能力缺失；非 null 表示编辑器绑定已禁用（降级为文件同步）。 */
  readonly disabledReason: string | null;
  readonly compartment: Compartment | null;
  /** 传给 plugin.registerEditorExtension 的扩展数组 */
  readonly extensions: Extension[];

  constructor(private readonly host: EditorBindingHost) {
    if (supportProblems.length > 0 || !crdtCompartment) {
      this.disabledReason = `编辑器绑定不可用（缺少 ${supportProblems.join('、')}），已降级为文件同步`;
      this.compartment = null;
      this.extensions = [];
      return;
    }
    this.disabledReason = null;
    this.compartment = crdtCompartment;
    const binding = this;
    this.extensions = [
      crdtCompartment.of([]),
      ViewPlugin.fromClass(
        class extends CrdtBindingPlugin {
          constructor(view: EditorView) {
            super(view, binding);
          }
        },
      ),
    ];
  }

  register(plugin: Plugin): void {
    plugin.registerEditorExtension(this.extensions);
  }

  /** 重新评估所有打开视图的绑定（协同开关、解锁、文件删除后调用）。 */
  refreshAll(): void {
    for (const plugin of this.plugins) plugin.recheck();
  }

  isBound(path: string): boolean {
    return this.boundPaths.has(path);
  }

  boundCount(): number {
    return this.boundPaths.size;
  }

  /** 清空所有绑定（插件卸载/锁定）。 */
  unbindAll(): void {
    for (const plugin of this.plugins) plugin.recheck();
  }

  // ── 供 ViewPlugin 使用（公共是为了同一模块的类能调用） ──
  addPlugin(plugin: CrdtBindingPlugin): void {
    this.plugins.add(plugin);
  }

  removePlugin(plugin: CrdtBindingPlugin): void {
    this.plugins.delete(plugin);
  }

  resolve(path: string): Promise<{ fileId: string; ytext: Y.Text; awareness?: Awareness } | null> {
    return this.host.editorTarget(path);
  }

  notifyBound(path: string, fileId?: string): void {
    this.boundPaths.add(path);
    if (fileId) this.boundFileIds.set(path, fileId);
    this.host.onBoundChange(path, true, fileId);
  }

  notifyUnbound(path: string): void {
    if (!this.boundPaths.has(path)) return;
    this.boundPaths.delete(path);
    const fileId = this.boundFileIds.get(path);
    this.boundFileIds.delete(path);
    this.host.onBoundChange(path, false, fileId);
  }

  /** 绑定失败时通知宿主（每个路径只报一次，避免刷屏）。 */
  reportError(path: string, error: unknown): void {
    if (this.reportedPaths.has(path)) return;
    this.reportedPaths.add(path);
    const message = error instanceof Error ? error.message : String(error);
    this.host.onBindingError?.(path, message);
  }
}
