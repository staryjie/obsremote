import * as Y from 'yjs';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import { aadFor, blobIdFor, decryptBlob, encryptBlob } from '../crypto/aead';
import type { VaultSubkeys } from '../crypto/keys';
import type {
  DocInfo,
  DocSnapshotInfo,
  DocSnapshotInput,
  DocUpdateInput,
  DocUpdatePage,
} from '../remote/api';
import { isExcluded } from '../sync/exclude';
import { decodeUtf8, encodeUtf8 } from '../sync/merge';
import type { FileState } from '../sync/state';
import type { VaultIo } from '../sync/vaultIo';
import type { BlobCache } from '../sync/blobCache';
import {
  TEXT_KEY,
  applyTextChanges,
  applyUpdateBytes,
  diffTextToOps,
  docText,
  encodeFullState,
  mergeUpdateBytes,
  newDocFromBytes,
  replaceDocText,
  seedDoc,
} from './doc';
import {
  emptyCrdtIndex,
  loadCrdtDocBytes,
  loadCrdtIndex,
  saveCrdtDocBytes,
  saveCrdtIndex,
  type CrdtFileState,
  type CrdtIndex,
} from './store';

/** 协调器需要的 Hub 子集（HubClient 满足它）。 */
export interface CrdtHubApi {
  getDocInfo(vaultId: string, fileId: string): Promise<DocInfo>;
  initDoc(vaultId: string, fileId: string, input: DocSnapshotInput): Promise<{ snapshotId: string; coveredSeq: number }>;
  listDocUpdates(vaultId: string, fileId: string, opts?: { since?: number; limit?: number }): Promise<DocUpdatePage>;
  putDocUpdate(vaultId: string, fileId: string, input: DocUpdateInput): Promise<{ updateId: string; seq: number }>;
  putDocSnapshot(vaultId: string, fileId: string, input: DocSnapshotInput): Promise<{ snapshotId: string }>;
  headBlob(vaultId: string, blobId: string): Promise<{ exists: boolean; size: number }>;
  getBlob(vaultId: string, blobId: string): Promise<Uint8Array | null>;
  putBlob(vaultId: string, blobId: string, bytes: Uint8Array): Promise<{ created: boolean; size: number }>;
}

/** 协调器需要的同步引擎能力（避免循环依赖）。 */
export interface CrdtEngineBridge {
  trackedFiles(): Promise<Record<string, FileState>>;
  materialize(input: { fileId: string; path: string; text: string }): Promise<{ revId: string } | null>;
}

export interface CrdtSettings {
  enabled: boolean;
  excludes: readonly string[];
  crdtExcludes: readonly string[];
}

export interface CrdtCoordinatorOptions {
  api: CrdtHubApi;
  vaultIo: VaultIo;
  vaultId: string;
  deviceId: string;
  deviceShortName: string;
  vaultDir: string;
  subkeys: VaultSubkeys;
  engine: CrdtEngineBridge;
  settings: () => CrdtSettings;
  notify?: (message: string) => void;
  newUuid?: () => string;
  now?: () => number;
  pullDelayMs?: number;
  uploadDelayMs?: number;
  materializeDelayMs?: number;
  isEditorBound?: (path: string) => boolean;
  /** 本地密文缓存（可选）：读取 snapshot/update blob 时优先命中缓存 */
  blobCache?: BlobCache;
  /** 发送 awareness 密文帧到 Hub（未连接时忽略） */
  sendAwareness?: (fileId: string, payload: Uint8Array) => void;
  /** awareness 心跳间隔（毫秒），默认 15000；0 关闭 */
  awarenessHeartbeatMs?: number;
  /** awareness 本地更新合并间隔（毫秒），默认 60 */
  awarenessThrottleMs?: number;
}

const REMOTE_ORIGIN = 'remote';
const REMOTE_AWARENESS_ORIGIN = 'remote-awareness';
const DEFAULT_PULL_DELAY = 150;
const DEFAULT_UPLOAD_DELAY = 300;
const DEFAULT_MATERIALIZE_DELAY = 3000;
const DEFAULT_AWARENESS_HEARTBEAT = 15_000;
const DEFAULT_AWARENESS_THROTTLE = 60;
const SNAPSHOT_UPDATES = 64;
const SNAPSHOT_BYTES = 512 * 1024;

type TimerKind = 'pull' | 'upload' | 'materialize';

/**
 * 文档协同协调器（M8 §5.2–§5.6）：
 * - 本地 Y.Doc 与 Hub doc_updates/doc_snapshots 之间同步（Hub 零知识，内容走加密 blob）；
 * - 与 SyncEngine 配合：协同文件的文本只在 CRDT 层流动，修订层只记元数据/物化快照。
 */
export class CrdtCoordinator {
  private index: CrdtIndex | null = null;
  private indexErrorNotified = false;
  private readonly docs = new Map<string, Y.Doc>();
  /** 每个已加载文档的 Yjs awareness（协作者光标 / 用户状态） */
  private readonly awarenesses = new Map<string, Awareness>();
  private readonly awarenessPending = new Map<string, Set<number>>();
  private readonly awarenessTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  /** 远端墓碑删除后暂停的文件（停止拉取/上传，index 与本地 doc 保留） */
  private readonly suspended = new Set<string>();
  private readonly pending = new Map<string, Uint8Array[]>();
  private readonly pendingUpdateIds = new Map<string, string>();
  /** 每个文件当前在途/排队的上传链，保证同一文件的 uploadPending 串行执行 */
  private readonly uploading = new Map<string, Promise<void>>();
  private readonly timers = new Map<string, Partial<Record<TimerKind, ReturnType<typeof setTimeout>>>>();
  private enabledOverride: boolean | null = null;
  private excludesOverride: string[] | null = null;
  private disposed = false;

  private readonly newUuid: () => string;
  private readonly now: () => number;

  constructor(private readonly opts: CrdtCoordinatorOptions) {
    this.newUuid = opts.newUuid ?? (() => crypto.randomUUID());
    this.now = opts.now ?? (() => Date.now());
    const heartbeat = opts.awarenessHeartbeatMs ?? DEFAULT_AWARENESS_HEARTBEAT;
    if (opts.sendAwareness && heartbeat > 0) {
      this.heartbeatTimer = setInterval(() => this.resendAwareness(), heartbeat);
      const holder = this.heartbeatTimer as unknown as { unref?: () => void };
      holder.unref?.();
    }
  }

  setEnabled(enabled: boolean): void {
    this.enabledOverride = enabled;
    if (!enabled) {
      this.clearAllTimers();
      for (const awareness of this.awarenesses.values()) {
        if (awareness.getLocalState() !== null) awareness.setLocalState(null);
      }
    } else {
      this.resendAwareness();
    }
  }

  setExcludes(excludes: readonly string[]): void {
    this.excludesOverride = [...excludes];
  }

  isEnabled(): boolean {
    return this.enabledOverride ?? this.opts.settings().enabled;
  }

  private currentExcludes(): string[] {
    const settings = this.opts.settings();
    return [
      ...settings.excludes,
      ...(this.excludesOverride ?? [...settings.crdtExcludes]),
    ];
  }

  /** 本地 index 里已有该 fileId 且协同开启（Engine 的判定依据）。 */
  isCrdtFile(fileId: string): boolean {
    return this.isEnabled() && this.index !== null && this.index.files[fileId] !== undefined;
  }

  /** 当前参与协同的文件数（设置页状态展示）。 */
  crdtFileCount(): number {
    return this.index ? Object.keys(this.index.files).length : 0;
  }

  /** 当前待上传的本地协同更新数（状态上报用）。 */
  pendingUploadCount(): number {
    let total = 0;
    for (const list of this.pending.values()) total += list.length;
    return total;
  }

  private isEligiblePath(path: string): boolean {
    if (!path.endsWith('.md')) return false;
    if (!this.isEnabled()) return false;
    return !isExcluded(path, this.currentExcludes());
  }

  private async ensureIndex(): Promise<CrdtIndex> {
    if (this.index !== null) return this.index;
    try {
      this.index = (await loadCrdtIndex(this.opts.vaultIo, this.opts.vaultDir, this.opts.vaultId)) ??
        emptyCrdtIndex(this.opts.vaultId);
    } catch (error) {
      this.index = emptyCrdtIndex(this.opts.vaultId);
      if (!this.indexErrorNotified) {
        this.indexErrorNotified = true;
        this.notify(`本地协同状态损坏，已按无本地状态重建：${describe(error)}`);
      }
      await this.saveIndex();
    }
    return this.index;
  }

  private async saveIndex(): Promise<void> {
    if (this.index) await saveCrdtIndex(this.opts.vaultIo, this.opts.vaultDir, this.opts.vaultId, this.index);
  }

  private async persistEntry(fileId: string): Promise<void> {
    const index = await this.ensureIndex();
    const entry = index.files[fileId];
    if (!entry) return;
    await this.saveIndex();
    const doc = this.docs.get(fileId);
    if (doc) {
      await saveCrdtDocBytes(this.opts.vaultIo, this.opts.vaultDir, this.opts.vaultId, fileId, encodeFullState(doc));
    }
  }

  private notify(message: string): void {
    this.opts.notify?.(message);
  }

  private schedule(fileId: string, kind: TimerKind, fn: () => Promise<void> | void, delayMs: number): Promise<void> | void {
    const existing = this.timers.get(fileId)?.[kind];
    if (existing !== undefined) clearTimeout(existing);
    if (delayMs <= 0) {
      return Promise.resolve(fn());
    }
    const bucket = this.timers.get(fileId) ?? {};
    bucket[kind] = setTimeout(() => {
      const current = this.timers.get(fileId);
      if (current) delete current[kind];
      void Promise.resolve(fn()).catch((error) => this.notify(describe(error)));
    }, delayMs);
    this.timers.set(fileId, bucket);
  }

  private clearTimers(fileId: string): void {
    const bucket = this.timers.get(fileId);
    if (!bucket) return;
    for (const timer of Object.values(bucket)) if (timer !== undefined) clearTimeout(timer);
    this.timers.delete(fileId);
  }

  private clearAllTimers(): void {
    for (const fileId of [...this.timers.keys()]) this.clearTimers(fileId);
    for (const timer of this.awarenessTimers.values()) clearTimeout(timer);
    this.awarenessTimers.clear();
    this.awarenessPending.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.clearAllTimers();
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    for (const fileId of [...new Set([...this.docs.keys(), ...this.awarenesses.keys()])]) {
      this.destroyDocRuntime(fileId);
    }
    this.pending.clear();
    this.pendingUpdateIds.clear();
  }

  /** 拉取所有符合条件的协同文件的文档状态（解锁后/事件驱动/周期对账）。 */
  async pullAll(): Promise<void> {
    if (this.disposed || !this.isEnabled()) return;
    const tracked = await this.opts.engine.trackedFiles();
    for (const [fileId, st] of Object.entries(tracked)) {
      if (!this.isEligiblePath(st.path)) continue;
      try {
        await this.ensureDoc(fileId, st.path);
        await this.pull(fileId);
      } catch (error) {
        this.notify(`协同同步失败（${st.path}）：${describe(error)}`);
      }
    }
  }

  /** WS 收到 doc_update 事件（150ms 去抖，按 file 合并）。 */
  onDocEvent(fileId: string): Promise<void> | void {
    if (this.disposed || !this.isCrdtFile(fileId)) return;
    return this.schedule(fileId, 'pull', () => this.pull(fileId), this.opts.pullDelayMs ?? DEFAULT_PULL_DELAY);
  }

  /** 本地文件文本变化（外部工具/未打开编辑器/绑定提交），把差异转成 Yjs update 并上传。 */
  onLocalFileTextChange(fileId: string, path: string, text: string): Promise<void> | void {
    if (this.disposed || !this.isCrdtFile(fileId) || !this.isEligiblePath(path)) return;
    return this.schedule(fileId, 'upload', () => this.applyLocalText(fileId, path, text), this.opts.uploadDelayMs ?? DEFAULT_UPLOAD_DELAY);
  }

  /** 立即处理一次本地文本变化（不走去抖；供保存事件/测试）。 */
  async applyLocalText(fileId: string, path: string, text: string): Promise<void> {
    const doc = await this.runtimeDoc(fileId, path);
    if (!doc) return;
    if (docText(doc) === text) {
      // 编辑器绑定时 yCollab 已经把改动写进 Y.Doc，磁盘文件只是它的镜像；
      // 待上传 update 仍需发出去，否则远端永远收不到这次修改。
      if ((this.pending.get(fileId) ?? []).length > 0) await this.flushPendingUpload(fileId);
      return;
    }
    applyTextChanges(doc, diffTextToOps(docText(doc), text), 'local');
    await this.flushPendingUpload(fileId);
  }

  /** 编辑器绑定场景：Y.Doc 的 update 回调直接入队（origin 为绑定标记，不是 'remote'）。 */
  noteLocalUpdate(fileId: string, update: Uint8Array): Promise<void> | void {
    this.enqueueUpdate(fileId, update);
    return this.schedule(fileId, 'upload', () => this.uploadPending(fileId), this.opts.uploadDelayMs ?? DEFAULT_UPLOAD_DELAY);
  }

  onVaultRename(fileId: string, _oldPath: string, _newPath: string): void {
    // index 以 file_id 为键，路径变化只影响写盘/绑定查找，无需搬状态
    if (this.disposed) return;
    const bucket = this.timers.get(fileId);
    if (bucket?.pull !== undefined) clearTimeout(bucket.pull);
  }

  /** 远端删除：停止拉取/绑定/上传（保留本地 index 与 doc 字节）。 */
  onFileDeleted(fileId: string): void {
    this.suspended.add(fileId);
    this.pending.delete(fileId);
    this.pendingUpdateIds.delete(fileId);
    this.destroyDocRuntime(fileId);
  }

  /** 恢复一个被墓碑暂停的文件（历史恢复 / 重新开启） */
  resumeFile(fileId: string): void {
    this.suspended.delete(fileId);
  }

  /** 历史恢复命中协同文件：用 replaceDocText 生成 update（所有设备经 update 收敛）。 */
  async onRestoreHistory(fileId: string, oldText: string): Promise<void> {
    this.suspended.delete(fileId);
    const tracked = await this.opts.engine.trackedFiles();
    const path = tracked[fileId]?.path;
    if (!path || !this.isCrdtFile(fileId)) return;
    const doc = await this.runtimeDoc(fileId, path);
    if (!doc) return;
    replaceDocText(doc, oldText, 'local');
    await this.flushPendingUpload(fileId);
    if (!this.opts.isEditorBound?.(path)) {
      const local = (await this.opts.vaultIo.exists(path))
        ? decodeUtf8(await this.opts.vaultIo.read(path))
        : null;
      if (local !== oldText) await this.opts.vaultIo.write(path, encodeUtf8(oldText));
    }
  }

  /**
   * 手动恢复：丢弃本地协作文档与未上传的 update，用 Hub 最新快照重建，
   * 并把游标推进到快照 coveredSeq 后拉取后续 updates。
   * 只应在该文件因 update 乱序/损坏无法收敛时使用；远端已删除（暂停）的文件不支持。
   */
  async resetFromSnapshot(fileId: string): Promise<boolean> {
    if (this.disposed || !this.isCrdtFile(fileId)) return false;
    if (this.suspended.has(fileId)) {
      this.notify('该笔记已被远端删除，协同已暂停，无法重置');
      return false;
    }
    const tracked = await this.opts.engine.trackedFiles();
    const path = tracked[fileId]?.path;
    if (!path || !this.isEligiblePath(path)) return false;

    let info: DocInfo;
    try {
      info = await this.opts.api.getDocInfo(this.opts.vaultId, fileId);
    } catch (error) {
      if (isNotFound(error)) {
        this.notify('服务端还没有该笔记的协同文档，无法重置');
        return false;
      }
      throw error;
    }
    const latest = info.latestSnapshot;
    if (!info.initialized || !latest) {
      this.notify('服务端还没有可用于重置的协同快照');
      return false;
    }

    const snapshotPlain = await this.fetchPlain(latest.blobId);
    const doc = newDocFromBytes(snapshotPlain);
    const { cursor } = await this.pullUpdatesInto(fileId, doc, latest.coveredSeq);

    // 丢弃旧的本地状态：定时器、待上传 update（及幂等 updateId）、旧 Y.Doc
    this.pending.delete(fileId);
    this.pendingUpdateIds.delete(fileId);
    this.destroyDocRuntime(fileId);
    this.attachDoc(fileId, doc);

    const index = await this.ensureIndex();
    index.files[fileId] = {
      cursor,
      snapshotId: latest.snapshotId,
      coveredSeq: latest.coveredSeq,
      updatesSinceSnapshot: 0,
      bytesSinceSnapshot: 0,
      initializedAt: this.now(),
    };
    await this.persistEntry(fileId);

    const text = docText(doc);
    if (!this.opts.isEditorBound?.(path)) {
      if (await this.opts.vaultIo.exists(path)) {
        const local = decodeUtf8(await this.opts.vaultIo.read(path));
        if (local !== text) await this.opts.vaultIo.write(path, encodeUtf8(text));
      } else {
        await this.opts.vaultIo.write(path, encodeUtf8(text));
      }
    }
    await this.schedule(
      fileId,
      'materialize',
      () => this.materializeRevision(fileId),
      this.opts.materializeDelayMs ?? DEFAULT_MATERIALIZE_DELAY,
    );
    this.notify(`已从最新快照重置协作文档（seq=${cursor}）`);
    return true;
  }

  /** 手动把 doc 文本物化为修订快照。 */
  async materializeRevision(fileId: string): Promise<void> {
    if (this.suspended.has(fileId)) return;
    const doc = this.docs.get(fileId);
    if (!doc) return;
    const tracked = await this.opts.engine.trackedFiles();
    const path = tracked[fileId]?.path;
    if (!path) return;
    try {
      await this.opts.engine.materialize({ fileId, path, text: docText(doc) });
    } catch (error) {
      this.notify(`协同快照物化失败（${path}）：${describe(error)}`);
    }
  }

  private enqueueUpdate(fileId: string, update: Uint8Array): void {
    const list = this.pending.get(fileId) ?? [];
    list.push(update);
    this.pending.set(fileId, list);
    this.schedule(fileId, 'materialize', () => this.materializeRevision(fileId), this.opts.materializeDelayMs ?? DEFAULT_MATERIALIZE_DELAY);
  }

  /** 等待/立即执行当前待上传的 update。 */
  async flushPendingUpload(fileId: string): Promise<void> {
    if (this.opts.uploadDelayMs === undefined || this.opts.uploadDelayMs <= 0) {
      await this.uploadPending(fileId);
      return;
    }
    await this.uploadPending(fileId);
  }

  private async ensureDoc(fileId: string, path: string): Promise<Y.Doc | null> {
    if (this.suspended.has(fileId)) return null;
    await this.ensureIndex();
    const index = this.index!;
    if (!this.isEnabled() || !this.isEligiblePath(path)) return null;
    const tracked = await this.opts.engine.trackedFiles();
    if (!tracked[fileId]) return null;

    const existingDoc = this.docs.get(fileId);
    if (existingDoc && index.files[fileId]) return existingDoc;

    let info: DocInfo;
    try {
      info = await this.opts.api.getDocInfo(this.opts.vaultId, fileId);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    if (info.initialized && info.latestSnapshot) {
      const snapshotText = info.latestSnapshot;
      const snapshotPlain = await this.fetchPlain(snapshotText.blobId);
      const doc = newDocFromBytes(snapshotPlain);
      const { cursor } = await this.pullUpdatesInto(fileId, doc, snapshotText.coveredSeq);
      const entry: CrdtFileState = {
        cursor,
        snapshotId: snapshotText.snapshotId,
        coveredSeq: snapshotText.coveredSeq,
        updatesSinceSnapshot: 0,
        bytesSinceSnapshot: 0,
        initializedAt: this.now(),
      };
      index.files[fileId] = entry;
      // 本地文件与 doc 文本不一致（离线编辑）→ 作为本地 diff 生成 update；文件不存在则物化写盘
      if (await this.opts.vaultIo.exists(path)) {
        const localText = decodeUtf8(await this.opts.vaultIo.read(path));
        if (localText !== null && localText !== docText(doc)) {
          this.attachDoc(fileId, doc);
          applyTextChanges(doc, diffTextToOps(docText(doc), localText), 'local');
          await this.uploadPending(fileId);
        } else {
          this.attachDoc(fileId, doc);
        }
      } else {
        await this.opts.vaultIo.write(path, encodeUtf8(docText(doc)));
        this.attachDoc(fileId, doc);
      }
      await this.persistEntry(fileId);
      return doc;
    }

    // 未初始化：首个设备以本地文件文本种入文档
    if (!(await this.opts.vaultIo.exists(path))) return null;
    const text = decodeUtf8(await this.opts.vaultIo.read(path)) ?? '';
    const doc = seedDoc(text);
    const snapshotPlain = encodeFullState(doc);
    const blobId = await blobIdFor(snapshotPlain, this.opts.subkeys.blobIdKey);
    let ciphertextBytes: number;
    const existing = await this.opts.api.headBlob(this.opts.vaultId, blobId);
    if (existing.exists) {
      ciphertextBytes = existing.size;
    } else {
      const frame = await encryptBlob(
        snapshotPlain,
        this.opts.subkeys.contentKey,
        aadFor('blob', this.opts.vaultId, blobId),
      );
      await this.opts.api.putBlob(this.opts.vaultId, blobId, frame);
      await this.opts.blobCache?.put(blobId, frame);
      ciphertextBytes = frame.length;
    }
    const snapshotId = this.newUuid();
    try {
      await this.opts.api.initDoc(this.opts.vaultId, fileId, {
        snapshotId,
        blobId,
        coveredSeq: 0,
        ciphertextBytes,
      });
      index.files[fileId] = {
        cursor: 0,
        snapshotId,
        coveredSeq: 0,
        updatesSinceSnapshot: 0,
        bytesSinceSnapshot: 0,
        initializedAt: this.now(),
      };
      this.attachDoc(fileId, doc);
      await this.persistEntry(fileId);
      return doc;
    } catch (error) {
      if (isConflict(error)) {
        // 409 doc_exists：已有文档，走加入分支
        for (const [id, candidate] of Object.entries(index.files)) {
          if (id === fileId) delete index.files[fileId];
        }
        return this.ensureDoc(fileId, path);
      }
      throw error;
    }
  }

  private attachDoc(fileId: string, doc: Y.Doc): void {
    this.docs.set(fileId, doc);
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE_ORIGIN) return;
      // 本地文本 diff（applyLocalText / ensureDoc）由调用方随后显式 flush，这里只入队
      if (origin === 'local') {
        this.enqueueUpdate(fileId, update);
        return;
      }
      // 编辑器绑定（yCollab）产生的 update：入队并安排上传
      void Promise.resolve(this.noteLocalUpdate(fileId, update)).catch(() => {
        // 失败已在 uploadPending 内 notify，这里只吞掉拒绝避免未处理的 Promise 拒绝
      });
    });
    const awareness = new Awareness(doc);
    awareness.on('update', (changes: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => {
      if (origin === REMOTE_AWARENESS_ORIGIN || origin === REMOTE_ORIGIN) return;
      if (!this.awarenesses.has(fileId)) return;
      const changed = [...(changes.added ?? []), ...(changes.updated ?? []), ...(changes.removed ?? [])];
      if (changed.length === 0) return;
      this.queueAwareness(fileId, changed);
    });
    this.awarenesses.set(fileId, awareness);
  }

  /** 销毁某文件运行时的 doc 与 awareness（不动本地 index / 字节）。 */
  private destroyDocRuntime(fileId: string): void {
    this.clearTimers(fileId);
    const awarenessTimer = this.awarenessTimers.get(fileId);
    if (awarenessTimer !== undefined) clearTimeout(awarenessTimer);
    this.awarenessTimers.delete(fileId);
    this.awarenessPending.delete(fileId);
    const awareness = this.awarenesses.get(fileId);
    this.awarenesses.delete(fileId);
    const doc = this.docs.get(fileId);
    this.docs.delete(fileId);
    if (doc) {
      // y-protocols 的 Awareness 监听 doc 的 destroy 并随之销毁
      doc.destroy();
    } else if (awareness) {
      awareness.destroy();
    }
  }

  private queueAwareness(fileId: string, clientIds: number[]): void {
    if (this.disposed || !this.isEnabled() || !this.opts.sendAwareness) return;
    let pending = this.awarenessPending.get(fileId);
    if (!pending) {
      pending = new Set<number>();
      this.awarenessPending.set(fileId, pending);
    }
    for (const id of clientIds) pending.add(id);
    if (this.awarenessTimers.has(fileId)) return;
    const delay = Math.max(0, this.opts.awarenessThrottleMs ?? DEFAULT_AWARENESS_THROTTLE);
    const timer = setTimeout(() => {
      this.awarenessTimers.delete(fileId);
      const ids = this.awarenessPending.get(fileId);
      this.awarenessPending.delete(fileId);
      if (!ids || ids.size === 0) return;
      void this.sendAwarenessNow(fileId, [...ids]).catch(() => undefined);
    }, delay);
    this.awarenessTimers.set(fileId, timer);
  }

  private async sendAwarenessNow(fileId: string, clientIds: number[]): Promise<void> {
    const awareness = this.awarenesses.get(fileId);
    const send = this.opts.sendAwareness;
    if (!awareness || !send || this.disposed || !this.isEnabled()) return;
    const plain = encodeAwarenessUpdate(awareness, clientIds);
    const frame = await encryptBlob(
      plain,
      this.opts.subkeys.contentKey,
      aadFor('awareness', this.opts.vaultId, fileId),
    );
    send(fileId, frame);
  }

  /** WS 收到 awareness 密文帧：解密后合并进对应文档的 awareness。 */
  async handleAwarenessFrame(fileId: string, payload: Uint8Array): Promise<void> {
    if (this.disposed || !this.isEnabled()) return;
    const awareness = this.awarenesses.get(fileId);
    if (!awareness) return;
    try {
      const plain = await decryptBlob(
        payload,
        this.opts.subkeys.contentKey,
        aadFor('awareness', this.opts.vaultId, fileId),
      );
      applyAwarenessUpdate(awareness, plain, REMOTE_AWARENESS_ORIGIN);
    } catch {
      // 忽略来自其他 vault/密钥的帧或损坏帧；光标状态是尽力而为的展示
    }
  }

  /** 重发当前本地 awareness（WS 重连、presence 变化、心跳时调用）。 */
  resendAwareness(): void {
    if (this.disposed || !this.isEnabled() || !this.opts.sendAwareness) return;
    for (const [fileId, awareness] of this.awarenesses) {
      if (awareness.getLocalState() === null) continue;
      void this.sendAwarenessNow(fileId, [awareness.clientID]).catch(() => undefined);
    }
  }

  /** 编辑器绑定/解绑时设置本地 awareness 用户状态（协作者光标显示名称 / 颜色）。 */
  setEditorPresence(fileId: string, active: boolean): void {
    if (this.disposed || !this.isEnabled()) return;
    const awareness = this.awarenesses.get(fileId);
    if (!awareness) return;
    if (active) {
      const state = awareness.getLocalState() as { user?: unknown } | null;
      if (!state?.user) {
        awareness.setLocalState({
          ...(state ?? {}),
          user: {
            name: this.opts.deviceShortName || this.opts.deviceId.slice(0, 6),
            color: colorForDevice(this.opts.deviceId),
          },
        });
      }
    } else if (awareness.getLocalState() !== null) {
      awareness.setLocalState(null);
    }
  }

  private async runtimeDoc(fileId: string, path: string): Promise<Y.Doc | null> {
    const existing = this.docs.get(fileId);
    if (existing) return existing;
    const loaded = await this.ensureDoc(fileId, path);
    if (loaded) return loaded;
    const index = await this.ensureIndex();
    if (!index.files[fileId]) return null;
    const bytes = await loadCrdtDocBytes(this.opts.vaultIo, this.opts.vaultDir, this.opts.vaultId, fileId);
    if (!bytes) return null;
    const doc = newDocFromBytes(bytes);
    this.attachDoc(fileId, doc);
    return doc;
  }

  private async fetchPlain(blobId: string): Promise<Uint8Array> {
    let frame = await this.opts.blobCache?.get(blobId);
    if (!frame) {
      frame = await this.opts.api.getBlob(this.opts.vaultId, blobId);
      if (frame !== null) await this.opts.blobCache?.put(blobId, frame);
    }
    if (frame === null) throw new Error(`doc blob 缺失：${blobId}`);
    return decryptBlob(
      frame,
      this.opts.subkeys.contentKey,
      aadFor('blob', this.opts.vaultId, blobId),
    );
  }

  private async pullUpdatesInto(
    fileId: string,
    doc: Y.Doc,
    since: number,
  ): Promise<{ cursor: number }> {
    let cursor = since;
    for (let page = 0; page < 1000; page += 1) {
      const result = await this.opts.api.listDocUpdates(this.opts.vaultId, fileId, {
        since: cursor,
        limit: 200,
      });
      for (const update of result.updates) {
        if (update.seq <= cursor) continue;
        const plain = await this.fetchPlain(update.blobId);
        applyUpdateBytes(doc, plain, REMOTE_ORIGIN);
        cursor = update.seq;
      }
      if (!result.hasMore || result.updates.length === 0) break;
    }
    return { cursor };
  }

  /** 拉取远端 doc updates 并推进游标（150ms 去抖触发；也可直接调用）。 */
  async pull(fileId: string): Promise<void> {
    if (this.disposed || this.suspended.has(fileId) || !this.isCrdtFile(fileId)) return;
    const tracked = await this.opts.engine.trackedFiles();
    const path = tracked[fileId]?.path;
    if (!path || !this.isEligiblePath(path)) return;
    const doc = await this.runtimeDoc(fileId, path);
    if (!doc) return;
    const index = await this.ensureIndex();
    const entry = index.files[fileId];
    if (!entry) return;

    const beforeText = docText(doc);

    // 服务端 GC 可能已裁剪掉旧的 doc_updates（D8）：若本地游标落后于最新快照的
    // coveredSeq，先把最新快照的完整状态合并进来（保留本地尚未上传的改动），
    // 再把游标推进到 coveredSeq，避免从被裁剪区间开始拉取。
    let info: DocInfo;
    try {
      info = await this.opts.api.getDocInfo(this.opts.vaultId, fileId);
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    const latest = info.latestSnapshot;
    if (latest && entry.cursor < latest.coveredSeq) {
      const snapshotPlain = await this.fetchPlain(latest.blobId);
      applyUpdateBytes(doc, snapshotPlain, REMOTE_ORIGIN);
      entry.cursor = latest.coveredSeq;
      entry.snapshotId = latest.snapshotId;
      entry.coveredSeq = latest.coveredSeq;
      entry.updatesSinceSnapshot = 0;
      entry.bytesSinceSnapshot = 0;
      await this.persistEntry(fileId);
    }

    const { cursor } = await this.pullUpdatesInto(fileId, doc, entry.cursor);
    entry.cursor = Math.max(entry.cursor, cursor);
    await this.persistEntry(fileId);

    const afterText = docText(doc);
    if (afterText !== beforeText && !this.opts.isEditorBound?.(path)) {
      if (await this.opts.vaultIo.exists(path)) {
        const local = decodeUtf8(await this.opts.vaultIo.read(path));
        if (local !== afterText) await this.opts.vaultIo.write(path, encodeUtf8(afterText));
      } else {
        await this.opts.vaultIo.write(path, encodeUtf8(afterText));
      }
    }
    if (afterText !== beforeText) {
      this.schedule(fileId, 'materialize', () => this.materializeRevision(fileId), this.opts.materializeDelayMs ?? DEFAULT_MATERIALIZE_DELAY);
      // 远端更新后本地文件文本改变 → 引擎可能把它当作本地改动；这里不改修订层，由物化负责
    }
  }

  /** 上传所有待上传 update（同一文件串行：排队到前一次上传之后再执行）。 */
  async uploadPending(fileId: string): Promise<void> {
    const prev = this.uploading.get(fileId) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(() => this.drainPending(fileId));
    this.uploading.set(fileId, run);
    try {
      await run;
    } finally {
      if (this.uploading.get(fileId) === run) this.uploading.delete(fileId);
    }
  }

  private async drainPending(fileId: string): Promise<void> {
    if (this.suspended.has(fileId)) return;
    const pending = this.pending.get(fileId);
    const doc = this.docs.get(fileId);
    if (!pending || pending.length === 0 || !doc) return;
    const plain = mergeUpdateBytes(pending);
    this.pending.set(fileId, []);
    try {
      const blobId = await blobIdFor(plain, this.opts.subkeys.blobIdKey);
      const existing = await this.opts.api.headBlob(this.opts.vaultId, blobId);
      let ciphertextBytes: number;
      if (existing.exists) {
        ciphertextBytes = existing.size;
      } else {
        const frame = await encryptBlob(
          plain,
          this.opts.subkeys.contentKey,
          aadFor('blob', this.opts.vaultId, blobId),
        );
        await this.opts.api.putBlob(this.opts.vaultId, blobId, frame);
        await this.opts.blobCache?.put(blobId, frame);
        ciphertextBytes = frame.length;
      }
      const updateId = this.pendingUpdateIds.get(fileId) ?? this.newUuid();
      this.pendingUpdateIds.set(fileId, updateId);
      await this.opts.api.putDocUpdate(this.opts.vaultId, fileId, { updateId, blobId, ciphertextBytes });
      this.pendingUpdateIds.delete(fileId);
      const entry = (await this.ensureIndex()).files[fileId];
      if (entry) {
        entry.updatesSinceSnapshot += 1;
        entry.bytesSinceSnapshot += plain.length;
        await this.persistEntry(fileId);
        await this.maybeSnapshot(fileId);
      }
    } catch (error) {
      // 保留待上传（同一 updateId 下次重试）
      const rest = this.pending.get(fileId) ?? [];
      this.pending.set(fileId, [plain, ...rest]);
      this.notify(`协同更新上传失败：${describe(error)}`);
      throw error;
    }
  }

  private async maybeSnapshot(fileId: string): Promise<void> {
    const index = await this.ensureIndex();
    const entry = index.files[fileId];
    const doc = this.docs.get(fileId);
    if (!entry || !doc) return;
    if (entry.updatesSinceSnapshot < SNAPSHOT_UPDATES && entry.bytesSinceSnapshot < SNAPSHOT_BYTES) return;
    await this.writeSnapshot(fileId);
  }

  /** 写一份协同快照（自动阈值触发或手动命令调用）。 */
  private async writeSnapshot(fileId: string): Promise<boolean> {
    const index = await this.ensureIndex();
    const entry = index.files[fileId];
    const doc = this.docs.get(fileId);
    if (!entry || !doc) return false;
    const snapshotPlain = encodeFullState(doc);
    const blobId = await blobIdFor(snapshotPlain, this.opts.subkeys.blobIdKey);
    const existing = await this.opts.api.headBlob(this.opts.vaultId, blobId);
    let ciphertextBytes: number;
    if (existing.exists) {
      ciphertextBytes = existing.size;
    } else {
      const frame = await encryptBlob(
        snapshotPlain,
        this.opts.subkeys.contentKey,
        aadFor('blob', this.opts.vaultId, blobId),
      );
      await this.opts.api.putBlob(this.opts.vaultId, blobId, frame);
      await this.opts.blobCache?.put(blobId, frame);
      ciphertextBytes = frame.length;
    }
    const snapshotId = this.newUuid();
    try {
      await this.opts.api.putDocSnapshot(this.opts.vaultId, fileId, {
        snapshotId,
        blobId,
        coveredSeq: entry.cursor,
        ciphertextBytes,
      });
    } catch (error) {
      if (!isConflict(error)) {
        this.notify(`协同快照上传失败：${describe(error)}`);
        return false;
      }
    }
    entry.snapshotId = snapshotId;
    entry.coveredSeq = entry.cursor;
    entry.updatesSinceSnapshot = 0;
    entry.bytesSinceSnapshot = 0;
    await this.persistEntry(fileId);
    return true;
  }

  /** 手动命令：立即把当前协同文档写成 Hub 快照（先拉齐远端更新），减少恢复到旧快照后的追赶量。 */
  async snapshotNow(fileId: string): Promise<boolean> {
    if (this.disposed || this.suspended.has(fileId)) return false;
    await this.ensureIndex();
    if (!this.isCrdtFile(fileId)) return false;
    const tracked = await this.opts.engine.trackedFiles();
    const path = tracked[fileId]?.path;
    if (!path || !this.isEligiblePath(path)) return false;
    const doc = await this.ensureDoc(fileId, path);
    if (!doc) return false;
    await this.pull(fileId);
    return this.writeSnapshot(fileId);
  }

  /** 设置/维护：当前协同文件 index 快照（只读，供状态展示与测试）。 */
  async snapshotIndex(): Promise<CrdtIndex> {
    return this.ensureIndex();
  }

  /** 只读查询：给界面用（绑定查找）。 */
  async boundText(fileId: string): Promise<string | null> {
    const doc = this.docs.get(fileId);
    return doc ? docText(doc) : null;
  }

  /** 只读：给定路径是否是当前已初始化的协同文档。 */
  async hasDocForPath(path: string): Promise<boolean> {
    const tracked = await this.opts.engine.trackedFiles();
    for (const [fileId, st] of Object.entries(tracked)) {
      if (st.path === path && this.isCrdtFile(fileId)) return this.docs.has(fileId);
    }
    return false;
  }

  /** 读取某路径对应的 fileId（绑定查找用）。 */
  async fileIdForPath(path: string): Promise<string | null> {
    const tracked = await this.opts.engine.trackedFiles();
    for (const [fileId, st] of Object.entries(tracked)) {
      if (st.path === path) return fileId;
    }
    return null;
  }

  /** 确保某 file 的 doc 就绪（供编辑器绑定/测试）。 */
  async bindFile(fileId: string, path: string): Promise<Y.Doc | null> {
    return this.ensureDoc(fileId, path);
  }

  /** 编辑器绑定用：解析路径对应的 Y.Text（必要时初始化协同文档）。 */
  async editorTarget(path: string): Promise<{ fileId: string; ytext: Y.Text; awareness: Awareness } | null> {
    if (this.disposed || !this.isEnabled()) return null;
    let fileId: string | null = null;
    const tracked = await this.opts.engine.trackedFiles();
    for (const [id, st] of Object.entries(tracked)) {
      if (st.path === path) {
        fileId = id;
        break;
      }
    }
    if (fileId === null) return null;
    // 重启/解锁后首次评估绑定时内存索引仍为空：先载入本地索引（isCrdtFile 依赖它），
    // 否则绑定会被判为「不在协同范围」而静默放弃，直到用户切换文件才会再次评估。
    await this.ensureIndex();
    if (!this.isCrdtFile(fileId)) return null;
    const doc = await this.runtimeDoc(fileId, path);
    if (!doc) return null;
    const awareness = this.awarenesses.get(fileId);
    if (!awareness) return null;
    return { fileId, ytext: doc.getText(TEXT_KEY), awareness };
  }
}

const AWARENESS_COLORS = [
  '#e5484d',
  '#f76b15',
  '#e8a201',
  '#30a46c',
  '#12a594',
  '#0091ff',
  '#3e63dd',
  '#8e4ec6',
  '#d6409f',
  '#ad7f58',
] as const;

function colorForDevice(deviceId: string): string {
  let hash = 0;
  for (let i = 0; i < deviceId.length; i++) hash = (hash * 31 + deviceId.charCodeAt(i)) >>> 0;
  return AWARENESS_COLORS[hash % AWARENESS_COLORS.length];
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorStatus(error: unknown): number | null {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : null;
}

function isNotFound(error: unknown): boolean {
  return errorStatus(error) === 404;
}

function isConflict(error: unknown): boolean {
  return errorStatus(error) === 409;
}
