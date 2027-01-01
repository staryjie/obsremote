import { aadFor, blobIdFor, contentHash, decryptBlob, encryptBlob } from '../crypto/aead';
import type { VaultSubkeys } from '../crypto/keys';
import type { FileHeads, RevisionCreated, RevisionInfo, RevisionInput } from '../remote/api';
import { splitChunks } from './chunks';
import { conflictCopyPath } from './conflictNames';
import { isExcluded } from './exclude';
import { computeBase, findRevision } from './history';
import {
  HistoryEntry,
  buildHistoryEntry,
  buildUnavailableEntry,
  nextCursor,
} from '../history/model';
import { decodeUtf8, encodeUtf8, mergeText } from './merge';
import { isSafeVaultPath } from './paths';
import {
  FileState,
  StateAdapter,
  SyncState,
  emptyState,
  loadState,
  saveState,
} from './state';
import type { VaultIo } from './vaultIo';
import type { BlobCache } from './blobCache';

export type ManifestKind = 'text' | 'binary';

export interface ManifestChunk {
  blobId: string;
  size: number;
}

export interface Manifest {
  v: 1;
  path: string;
  kind: ManifestKind;
  size: number;
  contentHash: string;
  chunks: ManifestChunk[];
  deleted: boolean;
  mtime: number;
}

/** 引擎用到的 Hub 调用子集（HubClient 满足该接口）。 */
export interface SyncHubApi {
  listFiles(vaultId: string): Promise<FileHeads[]>;
  /** 单个文件的 head 修订（增量同步用；未实现时退化为全量列表筛选）。 */
  getFileHeads?(vaultId: string, fileId: string): Promise<FileHeads | null>;
  listRevisions(
    vaultId: string,
    fileId: string,
    opts?: { limit?: number; before?: number },
  ): Promise<RevisionInfo[]>;
  headBlob(vaultId: string, blobId: string): Promise<{ exists: boolean; size: number }>;
  getBlob(vaultId: string, blobId: string): Promise<Uint8Array | null>;
  putBlob(vaultId: string, blobId: string, bytes: Uint8Array): Promise<{ created: boolean; size: number }>;
  putRevision(vaultId: string, input: RevisionInput): Promise<RevisionCreated>;
}

/**
 * CRDT 协同桥（M8 §5.6）：引擎通过它判断协同文件并把文本层交还给 CRDT 协调器。
 * 没有桥或协同关闭时，引擎行为与 M7 一致。
 */
export interface CrdtBridge {
  isCrdtFile(fileId: string): boolean;
  /** 远端墓碑生效后通知协调器停止该文件拉取 */
  onFileDeleted?(fileId: string): void;
  onRemoteRenamed?(fileId: string, oldPath: string, newPath: string): void;
  /** 本地文件内容已变（不发布文本修订，交给 CRDT 层生成 update） */
  onLocalFileChanged?(fileId: string, path: string, bytes: Uint8Array): void;
  /** 历史恢复命中协同文件：由协调器把文本写成 Yjs update（取代发布文本修订） */
  onRestoreHistory?(fileId: string, text: string): Promise<void> | void;
}

export interface SyncConflict {
  path: string;
  reason: string;
}

export interface SyncSkipped {
  path: string;
  reason: string;
}

export interface SyncReport {
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  /** 完成冲突解决（发布 resolution 修订）的主文件数 */
  merged: number;
  /** 本轮生成的冲突副本相对路径 */
  copies: string[];
  conflicts: SyncConflict[];
  skipped: SyncSkipped[];
}

export interface SyncEngineOptions {
  api: SyncHubApi;
  vaultIo: VaultIo;
  vaultId: string;
  deviceId: string;
  deviceShortName: string;
  vaultDir: string;
  subkeys: VaultSubkeys;
  excludes: readonly string[];
  newUuid?: () => string;
  now?: () => number;
  crdt?: CrdtBridge;
  /** 本地密文缓存（可选）：读取 blob 时优先命中缓存 */
  blobCache?: BlobCache;
}

export interface ListHistoryOptions {
  limit?: number;
  before?: number;
  currentPath?: string;
}

export interface EngineHistoryPage {
  entries: HistoryEntry[];
  nextBefore: number | null;
  /** 该 fileId 当前全部 head 修订（含墓碑）。 */
  heads: RevisionInfo[];
}

export type ReadVersionResult = { ok: true; bytes: Uint8Array } | { ok: false; reason: string };

export interface RestoreHistoryEntryInput {
  fileId: string;
  entry: HistoryEntry;
  targetPath: string;
  heads: RevisionInfo[];
}

export interface DeletedFileInfo {
  fileId: string;
  /** 墓碑 manifest 里记录的（最后）路径；manifest 不可用时为空串。 */
  path: string;
  deletedAt: number;
  heads: RevisionInfo[];
}

export interface RestoreVersionInput {
  fileId: string;
  /** 要恢复的历史修订（非删除）。 */
  rev: RevisionInfo;
  /** 该修订已解密的 manifest。 */
  manifest: Manifest;
  /** 目标路径（当前 head 的 path；head 已删除用所选版本 path）。 */
  targetPath: string;
  /** 该 fileId 当前全部 heads。 */
  heads: RevisionInfo[];
}

export type RestoreVersionResult =
  | { ok: true; revId: string; path: string }
  | { ok: false; reason: string };

const TEXT_EXTENSIONS = new Set([
  'md', 'txt', 'json', 'canvas', 'css', 'js', 'ts', 'html', 'xml', 'yaml', 'yml', 'csv', 'toml', 'ini',
]);

/** 文本/二进制判定：小扩展名白名单（小写）。 */
export function kindOfPath(path: string): ManifestKind {
  const dot = path.lastIndexOf('.');
  const slash = path.lastIndexOf('/');
  if (dot === -1 || dot < slash) return 'binary';
  return TEXT_EXTENSIONS.has(path.slice(dot + 1).toLowerCase()) ? 'text' : 'binary';
}

export function encodeManifest(manifest: Manifest): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(manifest));
}

/** 解密后的 manifest 明文 → 校验后的对象；任何字段不合规都抛错。 */
export function parseManifest(bytes: Uint8Array): Manifest {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error('manifest 不是合法 JSON');
  }
  if (typeof raw !== 'object' || raw === null) throw new Error('manifest 结构不合法');
  const m = raw as Record<string, unknown>;
  if (m.v !== 1) throw new Error('不支持的 manifest 版本');
  if (typeof m.path !== 'string' || !isSafeVaultPath(m.path)) throw new Error('manifest 路径不合法');
  if (m.kind !== 'text' && m.kind !== 'binary') throw new Error('manifest kind 不合法');
  if (typeof m.size !== 'number' || !Number.isInteger(m.size) || m.size < 0) {
    throw new Error('manifest size 不合法');
  }
  if (typeof m.contentHash !== 'string') throw new Error('manifest contentHash 不合法');
  if (!Array.isArray(m.chunks)) throw new Error('manifest chunks 不合法');
  const chunks: ManifestChunk[] = m.chunks.map((chunk) => {
    const c = chunk as Partial<ManifestChunk> | null;
    if (!c || typeof c.blobId !== 'string' || typeof c.size !== 'number') {
      throw new Error('manifest chunk 不合法');
    }
    return { blobId: c.blobId, size: c.size };
  });
  if (typeof m.deleted !== 'boolean') throw new Error('manifest deleted 不合法');
  if (typeof m.mtime !== 'number') throw new Error('manifest mtime 不合法');
  return {
    v: 1,
    path: m.path,
    kind: m.kind,
    size: m.size,
    contentHash: m.contentHash,
    chunks,
    deleted: m.deleted,
    mtime: m.mtime,
  };
}

/** 把 VaultIo 适配成状态读写所需的最小接口。 */
export function stateAdapterFromVaultIo(vaultIo: VaultIo): StateAdapter {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  return {
    exists: (path) => vaultIo.exists(path),
    read: async (path) => decoder.decode(await vaultIo.read(path)),
    write: (path, data) => vaultIo.write(path, encoder.encode(data)),
  };
}

type LoadedManifest =
  | { ok: true; manifest: Manifest }
  | { ok: false; reason: 'manifest_missing' | 'manifest_invalid' };

type DownloadedContent =
  | { ok: true; bytes: Uint8Array }
  | { ok: false; reason: string };

type LiveHeadContent = { rev: RevisionInfo; manifest: Manifest; bytes: Uint8Array };

function emptyReport(): SyncReport {
  return {
    uploaded: 0,
    downloaded: 0,
    deletedLocal: 0,
    deletedRemote: 0,
    merged: 0,
    copies: [],
    conflicts: [],
    skipped: [],
  };
}

function dedupe(ids: readonly string[]): string[] {
  return Array.from(new Set(ids));
}

/** 历史条目 → 修订元数据（条目字段是 RevisionInfo 的超集）。 */
function entryToRevision(entry: HistoryEntry): RevisionInfo {
  return {
    revId: entry.revId,
    fileId: entry.fileId,
    deviceId: entry.deviceId,
    createdAt: entry.createdAt,
    seq: entry.seq,
    blobId: entry.blobId,
    manifestBlobId: entry.manifestBlobId,
    ciphertextBytes: entry.ciphertextBytes,
    parents: [...entry.parents],
  };
}

/** 受限并发 map：保持结果顺序；任一任务抛错则整体抛错。 */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = next;
      if (index >= items.length) return;
      next += 1;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/** 把三份字节做文本三方合并；不可合并（非 text / 非 UTF-8 / diff3 异常）返回 null。 */
async function tryMergeText(
  base: Uint8Array | null,
  baseKind: ManifestKind | null,
  current: Uint8Array,
  currentKind: ManifestKind,
  theirs: Uint8Array,
  theirsKind: ManifestKind,
): Promise<{ merged: Uint8Array; hash: string; conflicted: boolean } | null> {
  if (base === null || baseKind !== 'text' || currentKind !== 'text' || theirsKind !== 'text') return null;
  const baseText = decodeUtf8(base);
  const currentText = decodeUtf8(current);
  const theirsText = decodeUtf8(theirs);
  if (baseText === null || currentText === null || theirsText === null) return null;
  try {
    const result = mergeText(baseText, currentText, theirsText);
    const merged = encodeUtf8(result.content);
    return { merged, hash: await contentHash(merged), conflicted: result.conflicted };
  } catch {
    return null;
  }
}

export class SyncEngine {
  private readonly api: SyncHubApi;
  private readonly vaultIo: VaultIo;
  private readonly vaultId: string;
  private readonly deviceId: string;
  private readonly deviceShortName: string;
  private readonly vaultDir: string;
  private readonly subkeys: VaultSubkeys;
  private readonly excludes: readonly string[];
  private readonly newUuid: () => string;
  private readonly now: () => number;
  private readonly stateAdapter: StateAdapter;
  private readonly crdt: CrdtBridge | null;
  private readonly blobCache: BlobCache | null;

  constructor(options: SyncEngineOptions) {
    this.api = options.api;
    this.vaultIo = options.vaultIo;
    this.vaultId = options.vaultId;
    this.deviceId = options.deviceId;
    this.deviceShortName = options.deviceShortName;
    this.vaultDir = options.vaultDir;
    this.subkeys = options.subkeys;
    this.excludes = options.excludes;
    this.newUuid = options.newUuid ?? (() => crypto.randomUUID());
    this.now = options.now ?? (() => Date.now());
    this.stateAdapter = stateAdapterFromVaultIo(options.vaultIo);
    this.crdt = options.crdt ?? null;
    this.blobCache = options.blobCache ?? null;
  }

  async syncOnce(): Promise<SyncReport> {
    return this.reconcile(null);
  }

  /**
   * 按事件里的 file_id 做增量对账：只处理这些文件的远端→本地（含协同文件元数据），
   * 不扫描本地新增/修改/删除，也不做本地重命名推断。本地事件、周期对账、
   * 重连补齐与手动同步仍走全量 syncOnce() 兜底。
   */
  async syncFiles(fileIds: readonly string[]): Promise<SyncReport> {
    const unique = [...new Set(fileIds)].filter((id) => id.length > 0);
    if (unique.length === 0) return emptyReport();
    return this.reconcile(unique);
  }

  private async reconcile(fileIds: readonly string[] | null): Promise<SyncReport> {
    let state: SyncState;
    const loadedState = await loadState(this.stateAdapter, this.vaultDir, this.vaultId);
    if (loadedState) {
      if (loadedState.vaultId !== this.vaultId) throw new Error('本地同步状态与当前 vault 不一致');
      state = loadedState;
    } else {
      state = emptyState(this.vaultId, this.deviceId, this.deviceShortName);
    }
    state.deviceId = this.deviceId;
    state.deviceShortName = this.deviceShortName;

    const report = emptyReport();
    const persist = (): Promise<void> => saveState(this.stateAdapter, this.vaultDir, this.vaultId, state);
    // 本次同步开始前已跟踪的文件：只有它们才可能是「本地删除」；
    // 本次刚记录的远端协同文件（尚未物化、本地没有文件）不算删除。
    const initiallyTracked = new Set(Object.keys(state.files));

    const scoped = fileIds !== null;
    let remote: FileHeads[];
    if (fileIds === null) {
      remote = await this.api.listFiles(this.vaultId);
    } else if (typeof this.api.getFileHeads === 'function') {
      remote = [];
      for (const id of fileIds) {
        const fh = await this.api.getFileHeads(this.vaultId, id);
        if (fh && fh.heads.length > 0) remote.push(fh);
      }
    } else {
      // 没有单文件接口时退回全量列表再筛选（兼容旧实现）
      const wanted = new Set(fileIds);
      remote = (await this.api.listFiles(this.vaultId)).filter((fh) => wanted.has(fh.fileId));
    }
    const headsByFile = new Map<string, RevisionInfo[]>();
    for (const fh of remote) if (fh.heads.length > 0) headsByFile.set(fh.fileId, fh.heads);

    const remotePaths = new Set<string>();
    const remotePathInfo = new Map<string, { fileId: string; head: RevisionInfo; manifest: Manifest }>();
    const taken = new Set<string>();
    const initialEntries = await this.vaultIo.list();
    for (const entry of initialEntries) taken.add(entry.path);
    const initialLocalPaths = new Set(initialEntries.map((entry) => entry.path));

    // ── 本地重命名推断（§4.6）：按内容 hash 做唯一匹配 ──────────────
    const renamedTo = new Map<string, string>();
    if (!scoped) {
      const statePaths = new Set(Object.values(state.files).map((s) => s.path));
      const missingByHash = new Map<string, string[]>();
      const missingSizes = new Set<number>();
      for (const [fileId, st] of Object.entries(state.files)) {
        if (initialLocalPaths.has(st.path)) continue;
        const arr = missingByHash.get(st.hash) ?? [];
        arr.push(fileId);
        missingByHash.set(st.hash, arr);
        missingSizes.add(st.size);
      }
      if (missingByHash.size > 0) {
        const untrackedByHash = new Map<string, string[]>();
        for (const entry of initialEntries) {
          if (isExcluded(entry.path, this.excludes)) continue;
          if (!isSafeVaultPath(entry.path)) continue;
          if (statePaths.has(entry.path)) continue;
          if (!missingSizes.has(entry.size)) continue;
          try {
            const hash = await contentHash(await this.vaultIo.read(entry.path));
            const arr = untrackedByHash.get(hash) ?? [];
            arr.push(entry.path);
            untrackedByHash.set(hash, arr);
          } catch {
            // 读不了的文件不参与推断
          }
        }
        for (const [hash, fileIds] of missingByHash) {
          if (fileIds.length !== 1) continue;
          const paths = untrackedByHash.get(hash) ?? [];
          if (paths.length !== 1) continue;
          renamedTo.set(fileIds[0], paths[0]);
        }
      }
    }

    /** 读取一组非删除 head 的内容（失败的单独收集）。 */
    const loadLiveContents = async (
      liveHeads: { rev: RevisionInfo; manifest: Manifest }[],
    ): Promise<{ ok: LiveHeadContent[]; failed: { manifest: Manifest; reason: string }[] }> => {
      const ok: LiveHeadContent[] = [];
      const failed: { manifest: Manifest; reason: string }[] = [];
      for (const h of liveHeads) {
        const content = await this.downloadContent(h.manifest, h.rev);
        if (content.ok) ok.push({ rev: h.rev, manifest: h.manifest, bytes: content.bytes });
        else failed.push({ manifest: h.manifest, reason: content.reason });
      }
      return { ok, failed };
    };

    /**
     * 把远端单 head 文件挪到冲突副本路径（§4.5.4）：发布 path 变化修订（内容不变），
     * 本地写副本、更新状态、登记 report.copies 与 remotePaths。
     */
    const relocateRemoteToCopy = async (
      info: { fileId: string; head: RevisionInfo; manifest: Manifest },
      removeLocalPath: string | null,
    ): Promise<{ ok: true; copyPath: string } | { ok: false; reason: string }> => {
      const nowMs = this.now();
      const content = await this.downloadContent(info.manifest, info.head);
      if (!content.ok) return { ok: false, reason: content.reason };
      const copyPath = conflictCopyPath(info.manifest.path, nowMs, this.deviceShortName, taken);
      taken.add(copyPath);
      const res = await this.uploadRevision({
        fileId: info.fileId,
        parents: [info.head.revId],
        path: copyPath,
        bytes: content.bytes,
        hash: info.manifest.contentHash,
        deleted: false,
        mtime: nowMs,
      });
      await this.vaultIo.write(copyPath, content.bytes);
      if (removeLocalPath && removeLocalPath !== copyPath && (await this.vaultIo.exists(removeLocalPath))) {
        await this.vaultIo.remove(removeLocalPath);
      }
      state.files[info.fileId] = {
        path: copyPath,
        rev: res.revId,
        hash: info.manifest.contentHash,
        size: content.bytes.length,
        mtimeMs: nowMs,
      };
      report.copies.push(copyPath);
      remotePaths.delete(info.manifest.path);
      remotePaths.add(copyPath);
      remotePathInfo.delete(info.manifest.path);
      await persist();
      return { ok: true, copyPath };
    };

    /**
     * 冲突解决（§4.5.1/§4.5.2/§4.5.3）：按 seq 升序把 live heads 归并进起点内容，
     * 发布 resolution 修订（parents = 所有 heads + 必要的 st.rev），再上传冲突副本、落盘、更新状态。
     */
    const resolveWithMerge = async (args: {
      fileId: string;
      st: FileState | undefined;
      heads: RevisionInfo[];
      live: LiveHeadContent[];
      startFrom: 'local' | 'newest';
      mine: Uint8Array | null;
      mainPath: string;
      removeLocalPath: string | null;
      countMerged: boolean;
    }): Promise<void> => {
      const nowMs = this.now();
      const liveSorted = [...args.live].sort((a, b) => a.rev.seq - b.rev.seq);

      // 1. 取修订图求 base（失败一律降级为不可合并）
      let baseBytes: Uint8Array | null = null;
      let baseKind: ManifestKind | null = null;
      try {
        const graph = await this.fetchRevisionGraph(args.fileId);
        if (graph) {
          const candidates = liveSorted.map((l) => l.rev.revId);
          if (args.st) candidates.push(args.st.rev);
          const baseRevId = computeBase(graph, candidates);
          if (baseRevId) {
            const baseRev =
              findRevision(graph, baseRevId) ?? args.heads.find((h) => h.revId === baseRevId) ?? null;
            if (baseRev) {
              const loaded = await this.loadManifest(baseRev.manifestBlobId);
              if (loaded.ok && !loaded.manifest.deleted) {
                const content = await this.downloadContent(loaded.manifest, baseRev);
                if (content.ok) {
                  baseBytes = content.bytes;
                  baseKind = loaded.manifest.kind;
                }
              }
            }
          }
        }
      } catch {
        baseBytes = null;
        baseKind = null;
      }

      // 2. 归并起点
      let merged: Uint8Array;
      let mergedKind: ManifestKind;
      let mergedHash: string;
      if (args.startFrom === 'local' && args.mine) {
        merged = args.mine;
        mergedHash = await contentHash(merged);
        mergedKind = kindOfPath(args.mainPath);
      } else {
        const newest = liveSorted[liveSorted.length - 1];
        if (!newest) throw new Error('冲突解决缺少可用的远端内容');
        merged = newest.bytes;
        mergedHash = newest.manifest.contentHash;
        mergedKind = newest.manifest.kind;
      }

      // startFrom='newest' 时起点就是 seq 最大的 head 本身，不再把它和自己归并
      const startHead = args.startFrom === 'newest' ? liveSorted[liveSorted.length - 1] : null;
      const copyHeads: { manifest: Manifest; bytes: Uint8Array; hash: string }[] = [];
      for (const h of liveSorted) {
        if (h === startHead) continue;
        if (h.manifest.contentHash === mergedHash) continue;
        const m = await tryMergeText(baseBytes, baseKind, merged, mergedKind, h.bytes, h.manifest.kind);
        if (m === null) {
          copyHeads.push({ manifest: h.manifest, bytes: h.bytes, hash: h.manifest.contentHash });
          continue;
        }
        merged = m.merged;
        mergedKind = 'text';
        mergedHash = m.hash;
        if (m.conflicted) copyHeads.push({ manifest: h.manifest, bytes: h.bytes, hash: h.manifest.contentHash });
      }

      // 3. 发布 resolution 修订（先上传，后写盘）
      const parentIds = dedupe([
        ...args.heads.map((h) => h.revId),
        ...(args.st && !args.heads.some((h) => h.revId === args.st!.rev) ? [args.st.rev] : []),
      ]);
      const res = await this.uploadRevision({
        fileId: args.fileId,
        parents: parentIds,
        path: args.mainPath,
        bytes: merged,
        hash: mergedHash,
        deleted: false,
        mtime: nowMs,
      });

      // 4. 上传冲突副本（新 file_id，parents=[]）
      const uploadedCopies: {
        fileId: string;
        path: string;
        revId: string;
        bytes: Uint8Array;
        hash: string;
      }[] = [];
      for (const c of copyHeads) {
        const copyPath = conflictCopyPath(c.manifest.path, nowMs, this.deviceShortName, taken);
        taken.add(copyPath);
        const copyFileId = this.newUuid();
        const cres = await this.uploadRevision({
          fileId: copyFileId,
          parents: [],
          path: copyPath,
          bytes: c.bytes,
          hash: c.hash,
          deleted: false,
          mtime: nowMs,
        });
        uploadedCopies.push({ fileId: copyFileId, path: copyPath, revId: cres.revId, bytes: c.bytes, hash: c.hash });
      }

      // 5. 落盘 + 更新状态
      await this.vaultIo.write(args.mainPath, merged);
      if (
        args.removeLocalPath &&
        args.removeLocalPath !== args.mainPath &&
        (await this.vaultIo.exists(args.removeLocalPath))
      ) {
        await this.vaultIo.remove(args.removeLocalPath);
      }
      state.files[args.fileId] = {
        path: args.mainPath,
        rev: res.revId,
        hash: mergedHash,
        size: merged.length,
        mtimeMs: nowMs,
      };
      for (const c of uploadedCopies) {
        await this.vaultIo.write(c.path, c.bytes);
        state.files[c.fileId] = {
          path: c.path,
          rev: c.revId,
          hash: c.hash,
          size: c.bytes.length,
          mtimeMs: nowMs,
        };
        report.copies.push(c.path);
        remotePaths.add(c.path);
      }
      if (args.countMerged) report.merged += 1;
      await persist();
    };

    /**
     * 协同文件的远端处理（M8 §5.6）：只同步元数据（路径/rev/hash）与删除，
     * 文本由 CRDT 层负责；不下载内容、不做 diff3 合并、不产生冲突副本。
     */
    const syncCrdtFromRemote = async (
      fileId: string,
      st: FileState | undefined,
      heads: RevisionInfo[],
    ): Promise<void> => {
      const loadedHeads: { rev: RevisionInfo; manifest: Manifest }[] = [];
      for (const h of heads) {
        const loaded = await this.loadManifest(h.manifestBlobId);
        if (!loaded.ok) {
          report.skipped.push({ path: st?.path ?? fileId, reason: loaded.reason });
          return;
        }
        loadedHeads.push({ rev: h, manifest: loaded.manifest });
      }
      for (const h of loadedHeads) {
        remotePaths.add(h.manifest.path);
        taken.add(h.manifest.path);
      }
      const live = loadedHeads.filter((h) => !h.manifest.deleted).sort((a, b) => a.rev.seq - b.rev.seq);
      if (live.length === 0) {
        const lp = renamedTo.get(fileId) ?? st?.path ?? null;
        if (lp !== null && (await this.vaultIo.exists(lp))) {
          await this.vaultIo.remove(lp);
        }
        if (st) {
          delete state.files[fileId];
          report.deletedLocal += 1;
          await persist();
        }
        this.crdt?.onFileDeleted?.(fileId);
        return;
      }
      const newest = live[live.length - 1];
      const newPath = newest.manifest.path;
      const currentPath = renamedTo.get(fileId) ?? st?.path ?? null;
      if (st && currentPath !== null && (await this.vaultIo.exists(currentPath))) {
        let targetPath = currentPath;
        if (newPath !== currentPath) {
          if (await this.vaultIo.exists(newPath)) {
            report.skipped.push({ path: newPath, reason: 'path_collision' });
          } else {
            await this.vaultIo.rename(currentPath, newPath);
            targetPath = newPath;
            this.crdt?.onRemoteRenamed?.(fileId, currentPath, newPath);
          }
        }
        state.files[fileId] = {
          path: targetPath,
          rev: newest.rev.revId,
          hash: newest.manifest.contentHash,
          size: newest.manifest.size,
          // 不能把 mtime 写成当前本地 stat：阶段 C 靠「mtime/size 与上次记录是否一致」
          // 判断本地有没有改动；这里每轮都刷成最新会吞掉用户刚做的本地编辑。
          mtimeMs: st.mtimeMs,
        };
        await persist();
        return;
      }
      // 本地缺失或尚未跟踪：先记元数据，文本由协调器按 doc 物化
      state.files[fileId] = {
        path: currentPath ?? newPath,
        rev: newest.rev.revId,
        hash: newest.manifest.contentHash,
        size: newest.manifest.size,
        mtimeMs: this.now(),
      };
      await persist();
    };

    // ── 阶段 A：远端 → 本地 ─────────────────────────────────────────
    for (const fh of remote) {
      const fileId = fh.fileId;
      const st: FileState | undefined = state.files[fileId];
      const heads = fh.heads;
      if (heads.length === 0) continue;
      if (this.crdt?.isCrdtFile(fileId)) {
        await syncCrdtFromRemote(fileId, st, heads);
        continue;
      }

      // 单 head 且状态已同步（没有本地重命名待上传）→ 无变化
      if (heads.length === 1 && st && st.rev === heads[0].revId) {
        remotePaths.add(st.path);
        continue;
      }

      // 载入所有 head 的 manifest
      const loadedHeads: { rev: RevisionInfo; manifest: Manifest }[] = [];
      const loadErrors: { rev: RevisionInfo; reason: string }[] = [];
      for (const h of heads) {
        const loaded = await this.loadManifest(h.manifestBlobId);
        if (!loaded.ok) loadErrors.push({ rev: h, reason: loaded.reason });
        else loadedHeads.push({ rev: h, manifest: loaded.manifest });
      }
      if (loadErrors.length > 0) {
        report.skipped.push({ path: st?.path ?? fileId, reason: loadErrors[0].reason });
        if (st) remotePaths.add(st.path);
        if (heads.length > 1) report.conflicts.push({ path: st?.path ?? fileId, reason: 'multiple_heads' });
        continue;
      }

      const live = loadedHeads
        .filter((h) => !h.manifest.deleted)
        .sort((a, b) => a.rev.seq - b.rev.seq);
      for (const h of loadedHeads) {
        remotePaths.add(h.manifest.path);
        taken.add(h.manifest.path);
        if (heads.length === 1 && !h.manifest.deleted) {
          remotePathInfo.set(h.manifest.path, { fileId, head: h.rev, manifest: h.manifest });
        }
      }
      if (live.length > 0 && live.every((h) => isExcluded(h.manifest.path, this.excludes))) continue;

      // 本地侧（考虑重命名推断）
      const renamed = renamedTo.get(fileId) ?? null;
      const lp = renamed ?? st?.path ?? null;
      let localBytes: Uint8Array | null = null;
      let localHash: string | null = null;
      if (lp !== null && (await this.vaultIo.exists(lp))) {
        try {
          localBytes = await this.vaultIo.read(lp);
          localHash = await contentHash(localBytes);
        } catch {
          report.skipped.push({ path: lp, reason: 'read_failed' });
          continue;
        }
      }
      const localExists = localBytes !== null;

      // 本地重命名 + 远端前进（或分歧）→ 以本地新路径为结果路径做归并（§4.6）
      if (renamed !== null && live.length > 0 && localBytes !== null) {
        const liveContents = await loadLiveContents(live);
        for (const f of liveContents.failed) report.skipped.push({ path: f.manifest.path, reason: f.reason });
        await resolveWithMerge({
          fileId,
          st,
          heads,
          live: liveContents.ok,
          startFrom: 'local',
          mine: localBytes,
          mainPath: renamed,
          removeLocalPath: st!.path,
          countMerged: true,
        });
        continue;
      }

      if (!st) {
        // ── 无状态：远端新文件 ──
        if (live.length === 0) continue; // 全是墓碑，本地也没有该文件
        const newest = live[live.length - 1];
        const preferredPath = newest.manifest.path;

        if (live.length === 1) {
          if (await this.vaultIo.exists(preferredPath)) {
            // §4.5.4 path_occupied：同 hash 静默采纳，否则远端文件挪副本
            let occHash: string | null = null;
            try {
              occHash = await contentHash(await this.vaultIo.read(preferredPath));
            } catch {
              occHash = null;
            }
            if (occHash !== null && occHash === newest.manifest.contentHash) {
              state.files[fileId] = {
                path: preferredPath,
                rev: newest.rev.revId,
                hash: occHash,
                size: newest.manifest.size,
                mtimeMs: this.now(),
              };
              await persist();
              continue;
            }
            const relocated = await relocateRemoteToCopy(
              { fileId, head: newest.rev, manifest: newest.manifest },
              null,
            );
            if (!relocated.ok) report.skipped.push({ path: preferredPath, reason: relocated.reason });
            continue;
          }
          const content = await this.downloadContent(newest.manifest, newest.rev);
          if (!content.ok) {
            report.skipped.push({ path: preferredPath, reason: content.reason });
            continue;
          }
          await this.vaultIo.write(preferredPath, content.bytes);
          state.files[fileId] = {
            path: preferredPath,
            rev: newest.rev.revId,
            hash: newest.manifest.contentHash,
            size: content.bytes.length,
            mtimeMs: this.now(),
          };
          report.downloaded += 1;
          await persist();
          continue;
        }

        // 多个非删除 head：以 seq 最大 head 为起点归并
        const liveContents = await loadLiveContents(live);
        for (const f of liveContents.failed) report.skipped.push({ path: f.manifest.path, reason: f.reason });
        if (liveContents.ok.length === 0) {
          report.conflicts.push({ path: preferredPath, reason: 'multiple_heads' });
          continue;
        }
        let mainPath = preferredPath;
        if (await this.vaultIo.exists(mainPath)) {
          mainPath = conflictCopyPath(mainPath, this.now(), this.deviceShortName, taken);
          taken.add(mainPath);
          report.copies.push(mainPath);
          remotePaths.delete(preferredPath);
        }
        await resolveWithMerge({
          fileId,
          st: undefined,
          heads,
          live: liveContents.ok,
          startFrom: 'newest',
          mine: null,
          mainPath,
          removeLocalPath: null,
          countMerged: true,
        });
        if (mainPath !== preferredPath) remotePaths.add(mainPath);
        continue;
      }

      // ── 有状态：本地有该文件 ──
      if (live.length === 0) {
        // 全部墓碑
        if (!localExists) {
          delete state.files[fileId];
          report.deletedLocal += 1;
          await persist();
          continue;
        }
        if (localHash === st.hash) {
          await this.vaultIo.remove(lp!);
          delete state.files[fileId];
          report.deletedLocal += 1;
          await persist();
          continue;
        }
        // 本地已改 → 复活（修改优先，§4.5.3）
        await resolveWithMerge({
          fileId,
          st,
          heads,
          live: [],
          startFrom: 'local',
          mine: localBytes!,
          mainPath: lp!,
          removeLocalPath: null,
          countMerged: true,
        });
        continue;
      }

      if (!localExists) {
        // 本地文件缺失（本地删了），远端有非删除 head → 恢复 / 多 head 裁决
        const newest = live[live.length - 1];
        if (heads.length === 1) {
          const content = await this.downloadContent(newest.manifest, newest.rev);
          if (!content.ok) {
            report.skipped.push({ path: newest.manifest.path, reason: content.reason });
            continue;
          }
          await this.vaultIo.write(newest.manifest.path, content.bytes);
          state.files[fileId] = {
            path: newest.manifest.path,
            rev: newest.rev.revId,
            hash: newest.manifest.contentHash,
            size: content.bytes.length,
            mtimeMs: this.now(),
          };
          report.downloaded += 1;
          await persist();
          continue;
        }
        const liveContents = await loadLiveContents(live);
        for (const f of liveContents.failed) report.skipped.push({ path: f.manifest.path, reason: f.reason });
        if (liveContents.ok.length === 0) {
          report.conflicts.push({ path: st.path, reason: 'multiple_heads' });
          continue;
        }
        let mainPath = newest.manifest.path;
        if (await this.vaultIo.exists(mainPath)) {
          mainPath = conflictCopyPath(mainPath, this.now(), this.deviceShortName, taken);
          taken.add(mainPath);
          report.copies.push(mainPath);
          remotePaths.delete(newest.manifest.path);
        }
        await resolveWithMerge({
          fileId,
          st,
          heads,
          live: liveContents.ok,
          startFrom: 'newest',
          mine: null,
          mainPath,
          removeLocalPath: null,
          countMerged: true,
        });
        continue;
      }

      const dirty = localHash !== st.hash;
      const newest = live[live.length - 1];

      if (!dirty) {
        if (heads.length === 1) {
          const manifest = newest.manifest;
          if (manifest.path !== lp && (await this.vaultIo.exists(manifest.path))) {
            // §4.5.4：远端 rename 目标被本地文件占 → 远端文件挪副本，本地占用不动
            const relocated = await relocateRemoteToCopy(
              { fileId, head: newest.rev, manifest },
              lp,
            );
            if (!relocated.ok) report.skipped.push({ path: manifest.path, reason: relocated.reason });
            continue;
          }
          const content = await this.downloadContent(manifest, newest.rev);
          if (!content.ok) {
            report.skipped.push({ path: manifest.path, reason: content.reason });
            continue;
          }
          if (manifest.path !== lp) await this.vaultIo.rename(lp!, manifest.path);
          await this.vaultIo.write(manifest.path, content.bytes);
          state.files[fileId] = {
            path: manifest.path,
            rev: newest.rev.revId,
            hash: manifest.contentHash,
            size: content.bytes.length,
            mtimeMs: this.now(),
          };
          report.downloaded += 1;
          await persist();
          continue;
        }
        // 多个 head 且本地未改 → 多 head 裁决（§4.5.2）
        const liveContents = await loadLiveContents(live);
        for (const f of liveContents.failed) report.skipped.push({ path: f.manifest.path, reason: f.reason });
        if (liveContents.ok.length === 0) {
          report.conflicts.push({ path: st.path, reason: 'multiple_heads' });
          continue;
        }
        let mainPath = newest.manifest.path;
        if (mainPath !== lp && (await this.vaultIo.exists(mainPath))) {
          mainPath = conflictCopyPath(mainPath, this.now(), this.deviceShortName, taken);
          taken.add(mainPath);
          report.copies.push(mainPath);
          remotePaths.delete(newest.manifest.path);
        }
        await resolveWithMerge({
          fileId,
          st,
          heads,
          live: liveContents.ok,
          startFrom: 'newest',
          mine: null,
          mainPath,
          removeLocalPath: lp,
          countMerged: true,
        });
        continue;
      }

      // 本地已改 + 远端有 live head → 归并（§4.5.1）
      const liveContents = await loadLiveContents(live);
      for (const f of liveContents.failed) report.skipped.push({ path: f.manifest.path, reason: f.reason });
      let mainPath = renamed ?? newest.manifest.path;
      if (mainPath !== lp && (await this.vaultIo.exists(mainPath))) {
        // 远端新路径被本地其他文件占用 → 结果落到冲突副本路径
        mainPath = conflictCopyPath(mainPath, this.now(), this.deviceShortName, taken);
        taken.add(mainPath);
        report.copies.push(mainPath);
        remotePaths.delete(newest.manifest.path);
      }
      await resolveWithMerge({
        fileId,
        st,
        heads,
        live: liveContents.ok,
        startFrom: 'local',
        mine: localBytes!,
        mainPath,
        removeLocalPath: lp,
        countMerged: true,
      });
    }

    if (!scoped) {
    // ── 阶段 B：本地 → 远端 ─────────────────────────────────────────
    const entries = await this.vaultIo.list();
    const localPaths = new Set(entries.map((e) => e.path));
    const entryByPath = new Map(entries.map((e) => [e.path, e]));
    const stateByPath = new Map<string, string>();
    for (const [fileId, st] of Object.entries(state.files)) stateByPath.set(st.path, fileId);

    // B0：本地重命名（远端未前进）→ 发布 path 变化修订
    for (const [fileId, newPath] of renamedTo) {
      const st = state.files[fileId];
      if (!st) continue;
      if (st.path === newPath) continue; // 阶段 A 已处理（合并/恢复等）
      const entry = entryByPath.get(newPath);
      if (!entry) continue;
      const heads = headsByFile.get(fileId) ?? [];
      if (heads.length !== 1 || heads[0].revId !== st.rev) continue; // 远端前进/分歧：交由阶段 A
      let bytes: Uint8Array;
      let hash: string;
      try {
        bytes = await this.vaultIo.read(newPath);
        hash = await contentHash(bytes);
      } catch {
        report.skipped.push({ path: newPath, reason: 'read_failed' });
        continue;
      }
      const res = await this.uploadRevision({
        fileId,
        parents: [st.rev],
        path: newPath,
        bytes,
        hash,
        deleted: false,
        mtime: entry.mtimeMs,
      });
      state.files[fileId] = {
        path: newPath,
        rev: res.revId,
        hash,
        size: bytes.length,
        mtimeMs: entry.mtimeMs,
      };
      stateByPath.delete(st.path);
      stateByPath.set(newPath, fileId);
      report.uploaded += 1;
      await persist();
    }

    for (const entry of entries) {
      if (isExcluded(entry.path, this.excludes)) continue;
      if (!isSafeVaultPath(entry.path)) {
        report.skipped.push({ path: entry.path, reason: 'invalid_path' });
        continue;
      }
      const fileIdForPath = stateByPath.get(entry.path);
      if (fileIdForPath !== undefined) {
        const st = state.files[fileIdForPath];
        if (entry.mtimeMs === st.mtimeMs && entry.size === st.size) continue;
        let bytes: Uint8Array;
        let hash: string;
        try {
          bytes = await this.vaultIo.read(entry.path);
          hash = await contentHash(bytes);
        } catch {
          report.skipped.push({ path: entry.path, reason: 'read_failed' });
          continue;
        }
        if (this.crdt?.isCrdtFile(fileIdForPath)) {
          if (hash === st.hash) {
            st.mtimeMs = entry.mtimeMs;
            st.size = entry.size;
            await persist();
            continue;
          }
          // 协同文件的文本变化交给 CRDT 层（不发布文本修订）
          st.mtimeMs = entry.mtimeMs;
          st.size = entry.size;
          await persist();
          this.crdt.onLocalFileChanged?.(fileIdForPath, entry.path, bytes);
          continue;
        }
        if (hash === st.hash) {
          st.mtimeMs = entry.mtimeMs;
          st.size = entry.size;
          await persist();
          continue;
        }
        const heads = headsByFile.get(fileIdForPath);
        if (heads && (heads.length !== 1 || heads[0].revId !== st.rev)) {
          report.conflicts.push({ path: entry.path, reason: 'remote_ahead' });
          continue;
        }
        const res = await this.uploadRevision({
          fileId: fileIdForPath,
          parents: [st.rev],
          path: entry.path,
          bytes,
          hash,
          deleted: false,
          mtime: entry.mtimeMs,
        });
        state.files[fileIdForPath] = {
          path: entry.path,
          rev: res.revId,
          hash,
          size: bytes.length,
          mtimeMs: entry.mtimeMs,
        };
        report.uploaded += 1;
        await persist();
        continue;
      }

      // 无状态：本地新文件
      if (remotePaths.has(entry.path) || stateByPath.has(entry.path)) {
        // §4.5.4：先把远端文件挪到冲突副本，再继续上传本地文件
        const info = remotePathInfo.get(entry.path);
        let relocated = false;
        if (info) {
          const res = await relocateRemoteToCopy(info, null);
          if (res.ok) {
            relocated = true;
            remotePaths.delete(entry.path);
          }
        }
        if (!relocated) {
          report.conflicts.push({ path: entry.path, reason: 'path_collision' });
          continue;
        }
      }
      let bytes: Uint8Array;
      let hash: string;
      try {
        bytes = await this.vaultIo.read(entry.path);
        hash = await contentHash(bytes);
      } catch {
        report.skipped.push({ path: entry.path, reason: 'read_failed' });
        continue;
      }
      const fileId = this.newUuid();
      const res = await this.uploadRevision({
        fileId,
        parents: [],
        path: entry.path,
        bytes,
        hash,
        deleted: false,
        mtime: entry.mtimeMs,
      });
      state.files[fileId] = {
        path: entry.path,
        rev: res.revId,
        hash,
        size: bytes.length,
        mtimeMs: entry.mtimeMs,
      };
      report.uploaded += 1;
      await persist();
    }

    // ── 阶段 C：本地删除 → 远端墓碑 ─────────────────────────────────
    for (const [fileId, st] of Object.entries(state.files)) {
      if (localPaths.has(st.path)) continue;
      if (!initiallyTracked.has(fileId)) continue;
      const isCrdt = this.crdt?.isCrdtFile(fileId) ?? false;
      const heads = headsByFile.get(fileId) ?? [];
      const singleHead = heads.length === 1 ? heads[0] : null;
      // 协同文件：协调器 index 有条目说明该文件已被物化（写盘后才记 index），
      // 本地缺失即视为用户删除 → 发布墓碑（parents 取全部 heads）并通知协调器暂停该文件（设计 A9）。
      if (!isCrdt && singleHead && singleHead.revId !== st.rev) {
        report.conflicts.push({ path: st.path, reason: 'remote_changed_while_local_deleted' });
        continue;
      }
      await this.uploadRevision({
        fileId,
        parents: isCrdt && heads.length > 0 ? heads.map((h) => h.revId) : [st.rev],
        path: st.path,
        bytes: new Uint8Array(0),
        hash: '',
        deleted: true,
        mtime: this.now(),
      });
      delete state.files[fileId];
      report.deletedRemote += 1;
      this.crdt?.onFileDeleted?.(fileId);
      await persist();
    }
    }

    return report;
  }

  /** 按文件拉修订图：一页 200 条，最多 2 页（400 条）；失败返回 null。 */
  private async fetchRevisionGraph(fileId: string): Promise<RevisionInfo[] | null> {
    try {
      const all: RevisionInfo[] = [];
      let before: number | undefined;
      for (let page = 0; page < 2; page += 1) {
        const opts = before === undefined ? { limit: 200 } : { limit: 200, before };
        const batch = await this.api.listRevisions(this.vaultId, fileId, opts);
        if (batch.length === 0) break;
        all.push(...batch);
        if (batch.length < 200) break;
        before = Math.min(...batch.map((r) => r.seq));
      }
      return all;
    } catch {
      return null;
    }
  }

  /** 一页历史：拉修订列表、补充 heads、解密各修订 manifest 得元数据（受限并发 ≤4）。 */
  async listHistory(fileId: string, opts: ListHistoryOptions = {}): Promise<EngineHistoryPage> {
    const limit = opts.limit ?? 20;
    const revisions = await this.api.listRevisions(
      this.vaultId,
      fileId,
      opts.before === undefined ? { limit } : { limit, before: opts.before },
    );
    if (revisions.length === 0) return { entries: [], nextBefore: null, heads: [] };

    let heads: RevisionInfo[] = [];
    try {
      const files = await this.api.listFiles(this.vaultId);
      heads = files.find((f) => f.fileId === fileId)?.heads ?? [];
    } catch {
      // 拿不到 heads 不影响列表展示，只是无法标记「当前」
      heads = [];
    }
    const ctx = { heads, localDeviceId: this.deviceId, currentPath: opts.currentPath };
    const entries = await mapLimit(revisions, 4, async (rev) => {
      const loaded = await this.loadManifest(rev.manifestBlobId);
      return loaded.ok
        ? buildHistoryEntry(rev, loaded.manifest, ctx)
        : buildUnavailableEntry(rev, ctx, loaded.reason);
    });
    return { entries, nextBefore: revisions.length >= limit ? nextCursor(revisions) : null, heads };
  }

  /** 读取某个历史修订的内容（单 blob 或 CDC 逐块校验，失败 reason 沿用下载语义）。 */
  readVersion(rev: RevisionInfo, manifest: Manifest): Promise<ReadVersionResult> {
    return this.downloadContent(manifest, rev);
  }

  /** 供界面使用：按条目 id 重新取 manifest 再读内容。 */
  async readHistoryVersion(entry: HistoryEntry): Promise<ReadVersionResult> {
    const loaded = await this.loadManifest(entry.manifestBlobId);
    if (!loaded.ok) return { ok: false, reason: loaded.reason };
    return this.downloadContent(loaded.manifest, entryToRevision(entry));
  }

  /** 供界面使用：按条目 id 重新取 manifest 再恢复。 */
  async restoreHistoryVersion(input: RestoreHistoryEntryInput): Promise<RestoreVersionResult> {
    const loaded = await this.loadManifest(input.entry.manifestBlobId);
    if (!loaded.ok) return { ok: false, reason: loaded.reason };
    return this.restoreVersion({
      fileId: input.fileId,
      rev: entryToRevision(input.entry),
      manifest: loaded.manifest,
      targetPath: input.targetPath,
      heads: input.heads,
    });
  }

  /** 本地目标文件相对同步状态是否有未同步改动（用于恢复前警告）。 */
  async isHistoryTargetDirty(fileId: string, targetPath: string): Promise<boolean> {
    const loadedState = await loadState(this.stateAdapter, this.vaultDir, this.vaultId);
    const tracked = loadedState?.files[fileId];
    if (!tracked) return false;
    if (tracked.path !== targetPath) return true;
    if (!(await this.vaultIo.exists(targetPath))) return false;
    try {
      return (await contentHash(await this.vaultIo.read(targetPath))) !== tracked.hash;
    } catch {
      return true;
    }
  }

  /** 列出 head 全部为墓碑的已同步文件（已删除文件历史入口）。 */
  async listDeletedFiles(): Promise<DeletedFileInfo[]> {
    const files = await this.api.listFiles(this.vaultId);
    const result = await mapLimit(files, 4, async (fh): Promise<DeletedFileInfo | null> => {
      if (fh.heads.length === 0) return null;
      let anyLive = false;
      let anyKnown = false;
      let path = '';
      let deletedAt = 0;
      for (const head of fh.heads) {
        const loaded = await this.loadManifest(head.manifestBlobId);
        if (!loaded.ok) continue;
        anyKnown = true;
        if (!loaded.manifest.deleted) {
          anyLive = true;
          break;
        }
        path = loaded.manifest.path;
        deletedAt = Math.max(deletedAt, loaded.manifest.mtime);
      }
      if (!anyKnown || anyLive) return null;
      return { fileId: fh.fileId, path, deletedAt, heads: fh.heads };
    });
    return result.filter((item): item is DeletedFileInfo => item !== null);
  }

  /** 在远端各 head 的 manifest 中按路径查找 fileId（状态里找不到时的退化匹配）。 */
  async findFileByPath(path: string): Promise<string | null> {
    const files = await this.api.listFiles(this.vaultId);
    for (const fh of files) {
      for (const head of fh.heads) {
        const loaded = await this.loadManifest(head.manifestBlobId);
        if (loaded.ok && !loaded.manifest.deleted && loaded.manifest.path === path) return fh.fileId;
      }
    }
    return null;
  }

  /**
   * 把历史版本恢复为同一 fileId 的一次新修订：先上传 → 再写本地 → 最后写状态。
   * parents 用当前全部 heads（无 heads 时回退到状态里的 last rev）。
   */
  async restoreVersion(input: RestoreVersionInput): Promise<RestoreVersionResult> {
    const { fileId, rev, manifest, targetPath, heads } = input;
    if (!isSafeVaultPath(targetPath)) return { ok: false, reason: 'invalid_path' };

    if (this.crdt?.isCrdtFile(fileId)) {
      const downloaded = await this.readVersion(rev, manifest);
      if (!downloaded.ok) return downloaded;
      const text = decodeUtf8(downloaded.bytes);
      if (text === null) return { ok: false, reason: 'integrity_mismatch' };
      await this.crdt.onRestoreHistory?.(fileId, text);
      const materialized = await this.materialize({ fileId, path: targetPath, text });
      return { ok: true, revId: materialized?.revId ?? rev.revId, path: targetPath };
    }

    const loadedState = await loadState(this.stateAdapter, this.vaultDir, this.vaultId);
    let state: SyncState;
    if (loadedState) {
      if (loadedState.vaultId !== this.vaultId) throw new Error('本地同步状态与当前 vault 不一致');
      state = loadedState;
    } else {
      state = emptyState(this.vaultId, this.deviceId, this.deviceShortName);
    }
    state.deviceId = this.deviceId;
    state.deviceShortName = this.deviceShortName;
    for (const [otherId, other] of Object.entries(state.files)) {
      if (otherId !== fileId && other.path === targetPath) return { ok: false, reason: 'path_occupied' };
    }

    const downloaded = await this.readVersion(rev, manifest);
    if (!downloaded.ok) return downloaded;
    const bytes = downloaded.bytes;
    const parents =
      heads.length > 0 ? heads.map((h) => h.revId) : state.files[fileId] ? [state.files[fileId].rev] : [];
    const hash = await contentHash(bytes);

    const uploaded = await this.uploadRevision({
      fileId,
      parents,
      path: targetPath,
      bytes,
      hash,
      deleted: false,
      mtime: this.now(),
    });
    await this.vaultIo.write(targetPath, bytes);
    const stat = await this.vaultIo.stat(targetPath);
    state.files[fileId] = {
      path: targetPath,
      rev: uploaded.revId,
      hash,
      size: bytes.length,
      mtimeMs: stat?.mtimeMs ?? this.now(),
    };
    await saveState(this.stateAdapter, this.vaultDir, this.vaultId, state);
    return { ok: true, revId: uploaded.revId, path: targetPath };
  }

  /** 供 CRDT 协调器查询当前同步状态里的文件（file_id → 状态）。 */
  async trackedFiles(): Promise<Record<string, FileState>> {
    const loaded = await loadState(this.stateAdapter, this.vaultDir, this.vaultId);
    return loaded?.files ?? {};
  }

  /**
   * 供 CRDT 协调器物化：把 doc 文本上传为一个修订（parents = 当前全部 heads）。
   * 内容 hash 与某个现有 head 一致时只刷新本地状态，不发布新修订。
   */
  async materialize(input: {
    fileId: string;
    path: string;
    text: string;
  }): Promise<{ revId: string } | null> {
    if (!isSafeVaultPath(input.path)) return null;
    const loadedState = await loadState(this.stateAdapter, this.vaultDir, this.vaultId);
    let state: SyncState;
    if (loadedState) {
      if (loadedState.vaultId !== this.vaultId) throw new Error('本地同步状态与当前 vault 不一致');
      state = loadedState;
    } else {
      state = emptyState(this.vaultId, this.deviceId, this.deviceShortName);
    }
    state.deviceId = this.deviceId;
    state.deviceShortName = this.deviceShortName;

    const files = await this.api.listFiles(this.vaultId);
    const entry = files.find((f) => f.fileId === input.fileId);
    const heads = entry?.heads ?? [];
    if (heads.length === 0) return null;

    const bytes = encodeUtf8(input.text);
    const hash = await contentHash(bytes);
    for (const head of heads) {
      const loaded = await this.loadManifest(head.manifestBlobId);
      if (loaded.ok && !loaded.manifest.deleted && loaded.manifest.contentHash === hash) {
        state.files[input.fileId] = {
          path: input.path,
          rev: head.revId,
          hash,
          size: bytes.length,
          mtimeMs: this.now(),
        };
        await saveState(this.stateAdapter, this.vaultDir, this.vaultId, state);
        return { revId: head.revId };
      }
    }

    const res = await this.uploadRevision({
      fileId: input.fileId,
      parents: heads.map((h) => h.revId),
      path: input.path,
      bytes,
      hash,
      deleted: false,
      mtime: this.now(),
    });
    state.files[input.fileId] = {
      path: input.path,
      rev: res.revId,
      hash,
      size: bytes.length,
      mtimeMs: this.now(),
    };
    await saveState(this.stateAdapter, this.vaultDir, this.vaultId, state);
    return { revId: res.revId };
  }

  private async loadManifest(manifestBlobId: string): Promise<LoadedManifest> {
    const frame = await this.fetchBlobFrame(manifestBlobId);
    if (frame === null) return { ok: false, reason: 'manifest_missing' };
    try {
      const plain = await decryptBlob(
        frame,
        this.subkeys.manifestKey,
        aadFor('manifest', this.vaultId, manifestBlobId),
      );
      return { ok: true, manifest: parseManifest(plain) };
    } catch {
      return { ok: false, reason: 'manifest_invalid' };
    }
  }

  private async downloadContent(manifest: Manifest, head: RevisionInfo): Promise<DownloadedContent> {
    if (!head.blobId) return { ok: false, reason: 'blob_missing' };
    const chunks = manifest.chunks;
    if (chunks.length === 0) return { ok: false, reason: 'blob_missing' };
    // 单块且 chunk blobId 等于修订的内容身份 → 旧式单 blob 路径，保留原有失败原因名。
    const legacy = chunks.length === 1 && chunks[0].blobId === head.blobId;
    const parts: Uint8Array[] = [];
    for (const chunk of chunks) {
      const frame = await this.fetchBlobFrame(chunk.blobId);
      if (frame === null) return { ok: false, reason: legacy ? 'blob_missing' : 'chunk_missing' };
      let plain: Uint8Array;
      try {
        plain = await decryptBlob(frame, this.subkeys.contentKey, aadFor('blob', this.vaultId, chunk.blobId));
      } catch {
        return { ok: false, reason: legacy ? 'decrypt_failed' : 'chunk_corrupt' };
      }
      if (plain.length !== chunk.size) {
        return { ok: false, reason: legacy ? 'integrity_mismatch' : 'chunk_corrupt' };
      }
      if ((await blobIdFor(plain, this.subkeys.blobIdKey)) !== chunk.blobId) {
        return { ok: false, reason: legacy ? 'integrity_mismatch' : 'chunk_corrupt' };
      }
      parts.push(plain);
    }
    const total = parts.reduce((acc, part) => acc + part.length, 0);
    if (total !== manifest.size) return { ok: false, reason: 'integrity_mismatch' };
    let bytes: Uint8Array;
    if (parts.length === 1) {
      bytes = parts[0];
    } else {
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
      }
    }
    if ((await contentHash(bytes)) !== manifest.contentHash) {
      return { ok: false, reason: 'integrity_mismatch' };
    }
    return { ok: true, bytes };
  }

  private async uploadRevision(input: {
    fileId: string;
    parents: string[];
    path: string;
    bytes: Uint8Array;
    hash: string;
    deleted: boolean;
    mtime: number;
  }): Promise<{ revId: string; seq: number }> {
    const { fileId, parents, path, deleted } = input;
    let blobId: string | null = null;
    let chunks: ManifestChunk[] = [];
    let chunkBlobIds: string[] = [];
    let size = 0;
    let contentHashValue = await contentHash(new Uint8Array(0));
    let ciphertextBytes = 0;

    if (!deleted) {
      size = input.bytes.length;
      contentHashValue = input.hash;
      blobId = await blobIdFor(input.bytes, this.subkeys.blobIdKey);
      const slices = splitChunks(input.bytes);
      if (slices.length <= 1) {
        // 旧式路径：整个内容一个 blob（chunk 列表只有一项，blobId 即内容身份）。
        const existing = await this.api.headBlob(this.vaultId, blobId);
        if (existing.exists) {
          ciphertextBytes = existing.size;
        } else {
          const frame = await encryptBlob(
            input.bytes,
            this.subkeys.contentKey,
            aadFor('blob', this.vaultId, blobId),
          );
          await this.api.putBlob(this.vaultId, blobId, frame);
          await this.blobCache?.put(blobId, frame);
          ciphertextBytes = frame.length;
        }
        chunks = [{ blobId, size }];
      } else {
        // CDC 路径：每块独立加密/按块 id 去重；内容身份 blobId 不落库，只作修订字段。
        for (const slice of slices) {
          const part = input.bytes.subarray(slice.offset, slice.offset + slice.length);
          const id = await blobIdFor(part, this.subkeys.blobIdKey);
          chunkBlobIds.push(id);
          const existing = await this.api.headBlob(this.vaultId, id);
          if (existing.exists) {
            ciphertextBytes += existing.size;
          } else {
            const frame = await encryptBlob(part, this.subkeys.contentKey, aadFor('blob', this.vaultId, id));
            await this.api.putBlob(this.vaultId, id, frame);
            await this.blobCache?.put(id, frame);
            ciphertextBytes += frame.length;
          }
          chunks.push({ blobId: id, size: slice.length });
        }
      }
    }

    const manifest: Manifest = {
      v: 1,
      path,
      kind: kindOfPath(path),
      size,
      contentHash: contentHashValue,
      chunks,
      deleted,
      mtime: input.mtime,
    };
    const manifestPlain = encodeManifest(manifest);
    const manifestBlobId = await blobIdFor(manifestPlain, this.subkeys.blobIdKey);
    const existingManifest = await this.api.headBlob(this.vaultId, manifestBlobId);
    if (!existingManifest.exists) {
      const frame = await encryptBlob(
        manifestPlain,
        this.subkeys.manifestKey,
        aadFor('manifest', this.vaultId, manifestBlobId),
      );
      await this.api.putBlob(this.vaultId, manifestBlobId, frame);
      await this.blobCache?.put(manifestBlobId, frame);
    }

    const revId = this.newUuid();
    const created = await this.api.putRevision(this.vaultId, {
      revId,
      fileId,
      parents: dedupe(parents),
      blobId: deleted ? null : blobId,
      manifestBlobId,
      ciphertextBytes: deleted ? 0 : ciphertextBytes,
      ...(chunkBlobIds.length > 0 ? { chunkBlobIds: dedupe(chunkBlobIds) } : {}),
    });
    return { revId, seq: created.seq };
  }

  /** 取 blob 密文帧：先查本地缓存，未命中再请求 Hub 并回填缓存。 */
  private async fetchBlobFrame(blobId: string): Promise<Uint8Array | null> {
    if (this.blobCache) {
      const cached = await this.blobCache.get(blobId);
      if (cached) return cached;
    }
    const frame = await this.api.getBlob(this.vaultId, blobId);
    if (frame !== null) await this.blobCache?.put(blobId, frame);
    return frame;
  }
}
