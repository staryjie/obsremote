import { describe, expect, it } from 'vitest';
import { aadFor, blobIdFor, contentHash, decryptBlob, encryptBlob } from '../src/crypto/aead';
import { deriveSubkeys, generateVdk, type VaultSubkeys } from '../src/crypto/keys';
import type { FileHeads, RevisionCreated, RevisionInfo, RevisionInput } from '../src/remote/api';
import {
  Manifest,
  SyncEngine,
  encodeManifest,
  kindOfPath,
  parseManifest,
  type CrdtBridge,
  type SyncHubApi,
} from '../src/sync/engine';
import { allExcludes } from '../src/sync/exclude';
import { loadState } from '../src/sync/state';
import { stateAdapterFromVaultIo } from '../src/sync/engine';
import type { DirEntry, VaultIo } from '../src/sync/vaultIo';

const VAULT_ID = 'vault-1';
const DEVICE_ID = 'device-1';
const VAULT_DIR = '.obsidian/plugins/obsremote';
const EXCLUDES = allExcludes('');

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

class FakeVaultIo implements VaultIo {
  files = new Map<string, { bytes: Uint8Array; mtimeMs: number }>();
  private tick = 1000;
  private nextMtime(): number {
    this.tick += 1000;
    return this.tick;
  }
  put(path: string, text: string): void {
    this.files.set(path, { bytes: encode(text), mtimeMs: this.nextMtime() });
  }
  async list(): Promise<DirEntry[]> {
    return [...this.files.entries()].map(([path, f]) => ({ path, size: f.bytes.length, mtimeMs: f.mtimeMs }));
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
  async read(path: string): Promise<Uint8Array> {
    const f = this.files.get(path);
    if (!f) throw new Error(`ENOENT ${path}`);
    return f.bytes;
  }
  async write(path: string, bytes: Uint8Array): Promise<void> {
    this.files.set(path, { bytes, mtimeMs: this.nextMtime() });
  }
  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
  async rename(oldPath: string, newPath: string): Promise<void> {
    const f = this.files.get(oldPath);
    if (!f) throw new Error(`ENOENT ${oldPath}`);
    this.files.delete(oldPath);
    this.files.set(newPath, f);
  }
  async stat(path: string): Promise<DirEntry | null> {
    const f = this.files.get(path);
    return f ? { path, size: f.bytes.length, mtimeMs: f.mtimeMs } : null;
  }
}

class FakeHubApi implements SyncHubApi {
  blobs = new Map<string, Uint8Array>();
  revisions = new Map<string, RevisionInfo[]>();
  seq = 0;

  async listFiles(): Promise<FileHeads[]> {
    return [...this.revisions.entries()].map(([fileId, revs]) => {
      const referenced = new Set(revs.flatMap((r) => r.parents));
      return { fileId, heads: revs.filter((r) => !referenced.has(r.revId)) };
    });
  }
  async listRevisions(_vaultId: string, fileId: string): Promise<RevisionInfo[]> {
    return [...(this.revisions.get(fileId) ?? [])].sort((a, b) => b.seq - a.seq);
  }
  async headBlob(_vaultId: string, blobId: string): Promise<{ exists: boolean; size: number }> {
    const blob = this.blobs.get(blobId);
    return { exists: blob !== undefined, size: blob?.length ?? 0 };
  }
  async getBlob(_vaultId: string, blobId: string): Promise<Uint8Array | null> {
    return this.blobs.get(blobId) ?? null;
  }
  async putBlob(_vaultId: string, blobId: string, bytes: Uint8Array): Promise<{ created: boolean; size: number }> {
    const created = !this.blobs.has(blobId);
    this.blobs.set(blobId, bytes);
    return { created, size: bytes.length };
  }
  async putRevision(_vaultId: string, input: RevisionInput): Promise<RevisionCreated> {
    const revs = this.revisions.get(input.fileId) ?? [];
    const existing = revs.find((r) => r.revId === input.revId);
    if (existing) return { revId: existing.revId, seq: existing.seq, created: false };
    const info: RevisionInfo = {
      revId: input.revId,
      fileId: input.fileId,
      deviceId: 'dev-remote',
      createdAt: 0,
      seq: ++this.seq,
      blobId: input.blobId,
      manifestBlobId: input.manifestBlobId,
      ciphertextBytes: input.ciphertextBytes,
      parents: [...input.parents],
    };
    this.revisions.set(input.fileId, [...revs, info]);
    return { revId: info.revId, seq: info.seq, created: true };
  }
}

async function seedRemote(
  api: FakeHubApi,
  subkeys: VaultSubkeys,
  input: { fileId: string; revId: string; path: string; text?: string; deleted?: boolean; parent?: string },
): Promise<RevisionInfo> {
  const { fileId, revId, path } = input;
  const deleted = input.deleted ?? false;
  const text = input.text ?? '';
  const content = encode(text);
  let blobId: string | null = null;
  let chunks: { blobId: string; size: number }[] = [];
  let size = 0;
  let contentHashValue = await contentHash(new Uint8Array(0));
  let ciphertextBytes = 0;
  if (!deleted) {
    size = content.length;
    contentHashValue = await contentHash(content);
    blobId = await blobIdFor(content, subkeys.blobIdKey);
    const frame = await encryptBlob(content, subkeys.contentKey, aadFor('blob', VAULT_ID, blobId));
    api.blobs.set(blobId, frame);
    ciphertextBytes = frame.length;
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
    mtime: 123,
  };
  const manifestPlain = encodeManifest(manifest);
  const manifestBlobId = await blobIdFor(manifestPlain, subkeys.blobIdKey);
  const mframe = await encryptBlob(
    manifestPlain,
    subkeys.manifestKey,
    aadFor('manifest', VAULT_ID, manifestBlobId),
  );
  api.blobs.set(manifestBlobId, mframe);
  await api.putRevision(VAULT_ID, {
    revId,
    fileId,
    parents: input.parent ? [input.parent] : [],
    blobId,
    manifestBlobId,
    ciphertextBytes,
  });
  return { revId, fileId, deviceId: 'dev-remote', createdAt: 0, seq: api.seq, blobId, manifestBlobId, ciphertextBytes, parents: input.parent ? [input.parent] : [] };
}

async function remoteManifest(api: FakeHubApi, subkeys: VaultSubkeys, fileId: string): Promise<Manifest> {
  const revs = api.revisions.get(fileId) ?? [];
  const referenced = new Set(revs.flatMap((r) => r.parents));
  const head = revs.filter((r) => !referenced.has(r.revId)).sort((a, b) => b.seq - a.seq)[0] ?? revs[0];
  const rev = head;
  const frame = api.blobs.get(rev.manifestBlobId);
  if (!frame) throw new Error('manifest blob 缺失');
  const plain = await decryptBlob(frame, subkeys.manifestKey, aadFor('manifest', VAULT_ID, rev.manifestBlobId));
  return parseManifest(plain);
}

interface Ctx {
  io: FakeVaultIo;
  api: FakeHubApi;
  subkeys: VaultSubkeys;
  engine: SyncEngine;
  crdtIds: Set<string>;
  changed: { fileId: string; path: string; text: string }[];
  renamed: { fileId: string; oldPath: string; newPath: string }[];
  deleted: string[];
}

async function makeCtx(opts?: { io?: FakeVaultIo; api?: FakeHubApi; subkeys?: VaultSubkeys }): Promise<Ctx> {
  const subkeys = opts?.subkeys ?? (await deriveSubkeys(await generateVdk()));
  const io = opts?.io ?? new FakeVaultIo();
  const api = opts?.api ?? new FakeHubApi();
  const crdtIds = new Set<string>();
  const changed: Ctx['changed'] = [];
  const renamed: Ctx['renamed'] = [];
  const deleted: string[] = [];
  let n = 0;
  const bridge: CrdtBridge = {
    isCrdtFile: (fileId) => crdtIds.has(fileId),
    onLocalFileChanged: (fileId, path, bytes) => changed.push({ fileId, path, text: new TextDecoder().decode(bytes) }),
    onRemoteRenamed: (fileId, oldPath, newPath) => renamed.push({ fileId, oldPath, newPath }),
    onFileDeleted: (fileId) => deleted.push(fileId),
  };
  const engine = new SyncEngine({
    api,
    vaultIo: io,
    vaultId: VAULT_ID,
    deviceId: DEVICE_ID,
    deviceShortName: 'TestDev',
    vaultDir: VAULT_DIR,
    subkeys,
    excludes: EXCLUDES,
    newUuid: () => `rev-${++n}`,
    now: () => 777,
    crdt: bridge,
  });
  return { io, api, subkeys, engine, crdtIds, changed, renamed, deleted };
}

describe('SyncEngine 协同文件豁免（M8 §5.6）', () => {
  it('远端协同文件只记元数据：不下载文本、不产生冲突副本；本地缺失才发墓碑', async () => {
    const ctx = await makeCtx();
    const head = await seedRemote(ctx.api, ctx.subkeys, {
      fileId: 'file-crdt',
      revId: 'rev-remote-1',
      path: 'notes/a.md',
      text: 'remote text v1',
    });
    ctx.crdtIds.add('file-crdt');
    const report = await ctx.engine.syncOnce();
    expect(report.downloaded).toBe(0);
    expect(report.conflicts).toEqual([]);
    expect(ctx.io.files.has('notes/a.md')).toBe(false);
    const state = await loadState(stateAdapterFromVaultIo(ctx.io), VAULT_DIR, VAULT_ID);
    expect(state!.files['file-crdt']).toEqual({
      path: 'notes/a.md',
      rev: head.revId,
      hash: (await remoteManifest(ctx.api, ctx.subkeys, 'file-crdt')).contentHash,
      size: 14,
      mtimeMs: 777,
    });
    // 状态有、本地没有 → 协调器 index 有条目（已物化）→ 视为本地删除，发布墓碑
    const second = await ctx.engine.syncOnce();
    expect(second.deletedRemote).toBe(1);
    expect(ctx.deleted).toEqual(['file-crdt']);
    expect((await remoteManifest(ctx.api, ctx.subkeys, 'file-crdt')).deleted).toBe(true);
  });

  it('协同文件本地删除（多个 heads）发布墓碑，parents 取全部 heads', async () => {
    const ctx = await makeCtx();
    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: 'file-crdt',
      revId: 'rev-remote-1',
      path: 'notes/a.md',
      text: 'remote text v1',
    });
    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: 'file-crdt',
      revId: 'rev-remote-2',
      path: 'notes/a.md',
      text: 'remote text v2',
    });
    ctx.crdtIds.add('file-crdt');
    await ctx.engine.syncOnce();

    const report = await ctx.engine.syncOnce();
    expect(report.deletedRemote).toBe(1);
    expect(ctx.deleted).toEqual(['file-crdt']);
    expect((await remoteManifest(ctx.api, ctx.subkeys, 'file-crdt')).deleted).toBe(true);
    const tombstone = (ctx.api.revisions.get('file-crdt') ?? []).find((r) => r.revId !== 'rev-remote-1' && r.revId !== 'rev-remote-2');
    expect(tombstone?.parents.sort()).toEqual(['rev-remote-1', 'rev-remote-2']);
    const state = await loadState(stateAdapterFromVaultIo(ctx.io), VAULT_DIR, VAULT_ID);
    expect(state!.files['file-crdt']).toBeUndefined();
  });

  it('远端改名只搬本地文件与状态，不重新下载内容', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'local v1');
    await ctx.engine.syncOnce();
    const fileId = [...ctx.api.revisions.keys()][0];
    ctx.crdtIds.add(fileId);

    await seedRemote(ctx.api, ctx.subkeys, {
      fileId,
      revId: 'rev-rename',
      path: 'notes/b.md',
      text: 'remote v2 different',
      parent: (ctx.api.revisions.get(fileId) ?? []).find((r) => !((ctx.api.revisions.get(fileId) ?? []).some((x) => x.parents.includes(r.revId))))!.revId,
    });
    const report = await ctx.engine.syncOnce();
    expect(ctx.io.files.has('notes/a.md')).toBe(false);
    expect(new TextDecoder().decode(ctx.io.files.get('notes/b.md')!.bytes)).toBe('local v1');
    expect(ctx.renamed).toEqual([{ fileId, oldPath: 'notes/a.md', newPath: 'notes/b.md' }]);
    expect(report.downloaded).toBe(0);
    expect(report.conflicts).toEqual([]);
  });

  it('本地协同文件改动交给 CRDT 层，不发布文本修订', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'v1');
    await ctx.engine.syncOnce();
    const fileId = [...ctx.api.revisions.keys()][0];
    const revCount = ctx.api.revisions.get(fileId)!.length;
    ctx.crdtIds.add(fileId);

    ctx.io.put('notes/a.md', 'local edited');
    const report = await ctx.engine.syncOnce();
    expect(report.uploaded).toBe(0);
    expect(ctx.changed).toEqual([{ fileId, path: 'notes/a.md', text: 'local edited' }]);
    expect(ctx.api.revisions.get(fileId)!.length).toBe(revCount);
  });

  it('等长的本地协同改动仍会被本地扫描发现', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'v1');
    await ctx.engine.syncOnce();
    const fileId = [...ctx.api.revisions.keys()][0];
    ctx.crdtIds.add(fileId);

    ctx.io.put('notes/a.md', 'v2');
    const report = await ctx.engine.syncOnce();
    expect(report.uploaded).toBe(0);
    expect(ctx.changed).toEqual([{ fileId, path: 'notes/a.md', text: 'v2' }]);
  });

  it('远端墓碑删除本地文件与状态并通知协调器', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'v1');
    await ctx.engine.syncOnce();
    const fileId = [...ctx.api.revisions.keys()][0];
    const head = ctx.api.revisions.get(fileId)!.find((r) => !(ctx.api.revisions.get(fileId) ?? []).some((x) => x.parents.includes(r.revId)))!;
    ctx.crdtIds.add(fileId);

    await seedRemote(ctx.api, ctx.subkeys, { fileId, revId: 'rev-del', path: 'notes/a.md', deleted: true, parent: head.revId });
    const report = await ctx.engine.syncOnce();
    expect(report.deletedLocal).toBe(1);
    expect(ctx.io.files.has('notes/a.md')).toBe(false);
    expect(ctx.deleted).toEqual([fileId]);
    const state = await loadState(stateAdapterFromVaultIo(ctx.io), VAULT_DIR, VAULT_ID);
    expect(state!.files[fileId]).toBeUndefined();
  });

  it('materialize 上传修订快照，内容与现有 head 一致时跳过', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'base');
    await ctx.engine.syncOnce();
    const fileId = [...ctx.api.revisions.keys()][0];
    const head = ctx.api.revisions.get(fileId)!.find((r) => !(ctx.api.revisions.get(fileId) ?? []).some((x) => x.parents.includes(r.revId)))!;

    const res = await ctx.engine.materialize({ fileId, path: 'notes/a.md', text: 'materialized text' });
    expect(res).not.toBeNull();
    const revs = ctx.api.revisions.get(fileId) ?? [];
    expect(revs).toHaveLength(2);
    const newHead = revs.find((r) => r.revId === res!.revId)!;
    expect(newHead.parents).toEqual([head.revId]);
    const manifest = await remoteManifest(ctx.api, ctx.subkeys, fileId);
    expect(manifest.contentHash).toBe(await contentHash(encode('materialized text')));

    const again = await ctx.engine.materialize({ fileId, path: 'notes/a.md', text: 'materialized text' });
    expect(again).toEqual({ revId: res!.revId });
    expect(ctx.api.revisions.get(fileId)!).toHaveLength(2);
  });
});
