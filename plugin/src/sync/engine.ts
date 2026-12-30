import { aadFor, blobIdFor, contentHash, decryptBlob, encryptBlob } from '../crypto/aead';
import type { VaultSubkeys } from '../crypto/keys';
import type { FileHeads, RevisionCreated, RevisionInfo, RevisionInput } from '../remote/api';
import { isExcluded } from './exclude';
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
  headBlob(vaultId: string, blobId: string): Promise<{ exists: boolean; size: number }>;
  getBlob(vaultId: string, blobId: string): Promise<Uint8Array | null>;
  putBlob(vaultId: string, blobId: string, bytes: Uint8Array): Promise<{ created: boolean; size: number }>;
  putRevision(vaultId: string, input: RevisionInput): Promise<RevisionCreated>;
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
}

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

function emptyReport(): SyncReport {
  return {
    uploaded: 0,
    downloaded: 0,
    deletedLocal: 0,
    deletedRemote: 0,
    conflicts: [],
    skipped: [],
  };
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
  }

  async syncOnce(): Promise<SyncReport> {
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

    const remote = await this.api.listFiles(this.vaultId);
    const headByFile = new Map<string, RevisionInfo>();
    for (const fh of remote) {
      if (fh.heads.length === 1) headByFile.set(fh.fileId, fh.heads[0]);
    }
    /** 远端已知的 vault 路径（用于本地新文件的 path_collision 判定） */
    const remotePaths = new Set<string>();

    // ── 阶段 A：远端 → 本地（快进） ────────────────────────────────
    for (const fh of remote) {
      const fileId = fh.fileId;
      const st: FileState | undefined = state.files[fileId];
      if (fh.heads.length === 0) continue;
      if (fh.heads.length > 1) {
        report.conflicts.push({ path: st?.path ?? fileId, reason: 'multiple_heads' });
        if (st) remotePaths.add(st.path);
        continue;
      }
      const head = fh.heads[0];
      if (st && st.rev === head.revId) {
        remotePaths.add(st.path);
        continue;
      }
      const loaded = await this.loadManifest(head.manifestBlobId);
      if (!loaded.ok) {
        report.skipped.push({ path: st?.path ?? fileId, reason: loaded.reason });
        if (st) remotePaths.add(st.path);
        continue;
      }
      const manifest = loaded.manifest;
      remotePaths.add(manifest.path);
      if (isExcluded(manifest.path, this.excludes)) continue;

      if (!st) {
        if (manifest.deleted) continue;
        if (await this.vaultIo.exists(manifest.path)) {
          report.conflicts.push({ path: manifest.path, reason: 'path_occupied' });
          continue;
        }
        const content = await this.downloadContent(manifest, head);
        if (!content.ok) {
          report.skipped.push({ path: manifest.path, reason: content.reason });
          continue;
        }
        await this.vaultIo.write(manifest.path, content.bytes);
        state.files[fileId] = {
          path: manifest.path,
          rev: head.revId,
          hash: manifest.contentHash,
          size: manifest.size,
          mtimeMs: this.now(),
        };
        report.downloaded += 1;
        await persist();
        continue;
      }

      // 状态里已有该文件：远端前进 / 重命名 / 删除
      if (manifest.deleted) {
        const localExists = await this.vaultIo.exists(st.path);
        let localHash: string | null = null;
        if (localExists) {
          try {
            localHash = await contentHash(await this.vaultIo.read(st.path));
          } catch {
            localHash = null;
          }
        }
        if (!localExists || localHash === st.hash) {
          if (localExists) await this.vaultIo.remove(st.path);
          delete state.files[fileId];
          report.deletedLocal += 1;
          await persist();
        } else {
          report.conflicts.push({ path: st.path, reason: 'delete_vs_modify' });
        }
        continue;
      }

      const localExists = await this.vaultIo.exists(st.path);
      if (!localExists) {
        report.conflicts.push({ path: st.path, reason: 'remote_changed_while_local_dirty' });
        continue;
      }
      let localHash: string;
      try {
        localHash = await contentHash(await this.vaultIo.read(st.path));
      } catch {
        report.conflicts.push({ path: st.path, reason: 'remote_changed_while_local_dirty' });
        continue;
      }
      if (localHash !== st.hash) {
        report.conflicts.push({ path: st.path, reason: 'remote_changed_while_local_dirty' });
        continue;
      }
      if (manifest.path !== st.path && (await this.vaultIo.exists(manifest.path))) {
        report.conflicts.push({ path: manifest.path, reason: 'path_occupied' });
        continue;
      }
      const content = await this.downloadContent(manifest, head);
      if (!content.ok) {
        report.skipped.push({ path: manifest.path, reason: content.reason });
        continue;
      }
      if (manifest.path !== st.path) await this.vaultIo.rename(st.path, manifest.path);
      await this.vaultIo.write(manifest.path, content.bytes);
      state.files[fileId] = {
        path: manifest.path,
        rev: head.revId,
        hash: manifest.contentHash,
        size: manifest.size,
        mtimeMs: this.now(),
      };
      report.downloaded += 1;
      await persist();
    }

    // ── 阶段 B：本地 → 远端（上传） ────────────────────────────────
    const entries = await this.vaultIo.list();
    const localPaths = new Set(entries.map((e) => e.path));
    const stateByPath = new Map<string, string>();
    for (const [fileId, st] of Object.entries(state.files)) stateByPath.set(st.path, fileId);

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
        if (hash === st.hash) {
          st.mtimeMs = entry.mtimeMs;
          st.size = entry.size;
          await persist();
          continue;
        }
        const head = headByFile.get(fileIdForPath);
        if (head && head.revId !== st.rev) {
          report.conflicts.push({ path: entry.path, reason: 'remote_ahead' });
          continue;
        }
        const res = await this.uploadRevision({
          fileId: fileIdForPath,
          parent: st.rev,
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
        report.conflicts.push({ path: entry.path, reason: 'path_collision' });
        continue;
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
        parent: null,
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

    // ── 阶段 C：本地删除 → 远端墓碑 ────────────────────────────────
    for (const [fileId, st] of Object.entries(state.files)) {
      if (localPaths.has(st.path)) continue;
      const head = headByFile.get(fileId);
      if (head && head.revId !== st.rev) {
        report.conflicts.push({ path: st.path, reason: 'remote_changed_while_local_deleted' });
        continue;
      }
      await this.uploadRevision({
        fileId,
        parent: st.rev,
        path: st.path,
        bytes: new Uint8Array(0),
        hash: '',
        deleted: true,
        mtime: this.now(),
      });
      delete state.files[fileId];
      report.deletedRemote += 1;
      await persist();
    }

    return report;
  }

  private async loadManifest(manifestBlobId: string): Promise<LoadedManifest> {
    const frame = await this.api.getBlob(this.vaultId, manifestBlobId);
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
    if (manifest.chunks.length !== 1 || manifest.chunks[0].blobId !== head.blobId) {
      return { ok: false, reason: 'unsupported_chunks' };
    }
    const frame = await this.api.getBlob(this.vaultId, head.blobId);
    if (frame === null) return { ok: false, reason: 'blob_missing' };
    let plain: Uint8Array;
    try {
      plain = await decryptBlob(frame, this.subkeys.contentKey, aadFor('blob', this.vaultId, head.blobId));
    } catch {
      return { ok: false, reason: 'decrypt_failed' };
    }
    if ((await blobIdFor(plain, this.subkeys.blobIdKey)) !== head.blobId) {
      return { ok: false, reason: 'integrity_mismatch' };
    }
    if (plain.length !== manifest.size) return { ok: false, reason: 'integrity_mismatch' };
    if ((await contentHash(plain)) !== manifest.contentHash) {
      return { ok: false, reason: 'integrity_mismatch' };
    }
    return { ok: true, bytes: plain };
  }

  private async uploadRevision(input: {
    fileId: string;
    parent: string | null;
    path: string;
    bytes: Uint8Array;
    hash: string;
    deleted: boolean;
    mtime: number;
  }): Promise<{ revId: string; seq: number }> {
    const { fileId, parent, path, deleted } = input;
    let blobId: string | null = null;
    let chunks: ManifestChunk[] = [];
    let size = 0;
    let contentHashValue = await contentHash(new Uint8Array(0));
    let ciphertextBytes = 0;

    if (!deleted) {
      size = input.bytes.length;
      contentHashValue = input.hash;
      blobId = await blobIdFor(input.bytes, this.subkeys.blobIdKey);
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
        ciphertextBytes = frame.length;
      }
      chunks = [{ blobId, size }];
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
    }

    const revId = this.newUuid();
    const created = await this.api.putRevision(this.vaultId, {
      revId,
      fileId,
      parents: parent ? [parent] : [],
      blobId: deleted ? null : blobId,
      manifestBlobId,
      ciphertextBytes: deleted ? 0 : ciphertextBytes,
    });
    return { revId, seq: created.seq };
  }
}
