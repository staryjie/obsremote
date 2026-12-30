import { describe, expect, it } from 'vitest';
import { aadFor, blobIdFor, contentHash, encryptBlob } from '../src/crypto/aead';
import { deriveSubkeys, generateVdk, VaultSubkeys } from '../src/crypto/keys';
import type { FileHeads, RevisionCreated, RevisionInfo, RevisionInput } from '../src/remote/api';
import {
  Manifest,
  SyncEngine,
  SyncHubApi,
  encodeManifest,
  kindOfPath,
  stateAdapterFromVaultIo,
} from '../src/sync/engine';
import { allExcludes } from '../src/sync/exclude';
import { loadState } from '../src/sync/state';
import type { DirEntry, VaultIo } from '../src/sync/vaultIo';

const VAULT_ID = 'vault-1';
const DEVICE_ID = 'device-local1';
const VAULT_DIR = '.obsidian/plugins/obsremote';
const EXCLUDES = allExcludes('');

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

class FakeVaultIo implements VaultIo {
  files = new Map<string, { bytes: Uint8Array; mtimeMs: number }>();
  private tick = 1000;

  put(path: string, text: string): void {
    this.tick += 1000;
    this.files.set(path, { bytes: encode(text), mtimeMs: this.tick });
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
    this.tick += 1000;
    this.files.set(path, { bytes, mtimeMs: this.tick });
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
  inputs: RevisionInput[] = [];

  async listFiles(_vaultId: string): Promise<FileHeads[]> {
    return [...this.revisions.entries()].map(([fileId, revs]) => {
      const referenced = new Set(revs.flatMap((r) => r.parents));
      return { fileId, heads: revs.filter((r) => !referenced.has(r.revId)) };
    });
  }
  async listRevisions(
    _vaultId: string,
    fileId: string,
    opts?: { limit?: number; before?: number },
  ): Promise<RevisionInfo[]> {
    let revs = [...(this.revisions.get(fileId) ?? [])].sort((a, b) => b.seq - a.seq);
    if (opts?.before !== undefined) revs = revs.filter((r) => r.seq < opts.before!);
    return revs.slice(0, opts?.limit ?? 50);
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
    this.inputs.push({ ...input, parents: [...input.parents] });
    const revs = this.revisions.get(input.fileId) ?? [];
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

interface Ctx {
  io: FakeVaultIo;
  api: FakeHubApi;
  subkeys: VaultSubkeys;
  engine: SyncEngine;
}

async function makeCtx(): Promise<Ctx> {
  const subkeys = await deriveSubkeys(await generateVdk());
  const io = new FakeVaultIo();
  const api = new FakeHubApi();
  let n = 0;
  const engine = new SyncEngine({
    api,
    vaultIo: io,
    vaultId: VAULT_ID,
    deviceId: DEVICE_ID,
    deviceShortName: 'LocalDev',
    vaultDir: VAULT_DIR,
    subkeys,
    excludes: EXCLUDES,
    newUuid: () => `rev-new-${++n}`,
    now: () => 777,
  });
  return { io, api, subkeys, engine };
}

async function seedRemote(
  api: FakeHubApi,
  subkeys: VaultSubkeys,
  opts: { fileId: string; revId: string; path: string; text: string; parents?: string[]; deleted?: boolean; deviceId?: string; createdAt?: number },
): Promise<RevisionInfo> {
  const deleted = opts.deleted === true;
  const bytes = encode(opts.text);
  const blobId = deleted ? null : await blobIdFor(bytes, subkeys.blobIdKey);
  if (blobId !== null) {
    const frame = await encryptBlob(bytes, subkeys.contentKey, aadFor('blob', VAULT_ID, blobId));
    api.blobs.set(blobId, frame);
  }
  const manifest: Manifest = {
    v: 1,
    path: opts.path,
    kind: kindOfPath(opts.path),
    size: deleted ? 0 : bytes.length,
    contentHash: deleted ? await contentHash(new Uint8Array(0)) : await contentHash(bytes),
    chunks: blobId === null ? [] : [{ blobId, size: bytes.length }],
    deleted,
    mtime: 1000,
  };
  const plain = encodeManifest(manifest);
  const manifestBlobId = await blobIdFor(plain, subkeys.blobIdKey);
  const manifestFrame = await encryptBlob(plain, subkeys.manifestKey, aadFor('manifest', VAULT_ID, manifestBlobId));
  api.blobs.set(manifestBlobId, manifestFrame);
  const rev: RevisionInfo = {
    revId: opts.revId,
    fileId: opts.fileId,
    deviceId: opts.deviceId ?? 'dev-remote',
    createdAt: opts.createdAt ?? 1000,
    seq: ++api.seq,
    blobId,
    manifestBlobId,
    ciphertextBytes: deleted ? 0 : manifestFrame.length,
    parents: opts.parents ?? [],
  };
  api.revisions.set(opts.fileId, [...(api.revisions.get(opts.fileId) ?? []), rev]);
  return rev;
}

describe('listHistory', () => {
  it('解密 manifest 得元数据，标记当前 head 与本机设备', async () => {
    const { api, subkeys, engine } = await makeCtx();
    await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/a.md', text: 'v1', deviceId: DEVICE_ID });
    await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r2', path: 'notes/a.md', text: 'v2', parents: ['r1'] });

    const page = await engine.listHistory('f1', { currentPath: 'notes/a.md' });
    expect(page.nextBefore).toBeNull();
    expect(page.entries.map((e) => e.revId)).toEqual(['r2', 'r1']);
    expect(page.entries[0]).toMatchObject({ size: 2, path: 'notes/a.md', current: true, available: true, isLocalDevice: false });
    expect(page.entries[1]).toMatchObject({ size: 2, path: 'notes/a.md', current: false, isLocalDevice: true, deviceShort: 'device-l' });
    expect(page.entries[1].pathChanged).toBe(false);
  });

  it('分页：满页返回 last seq 作为 nextBefore，before 拉下一页', async () => {
    const { api, subkeys, engine } = await makeCtx();
    for (let i = 1; i <= 5; i += 1) {
      await seedRemote(api, subkeys, {
        fileId: 'f1', revId: `r${i}`, path: 'notes/a.md', text: `v${i}`,
        parents: i > 1 ? [`r${i - 1}`] : [],
      });
    }
    const first = await engine.listHistory('f1', { limit: 2 });
    expect(first.entries.map((e) => e.revId)).toEqual(['r5', 'r4']);
    expect(first.nextBefore).toBe(first.entries[1].seq);
    const second = await engine.listHistory('f1', { limit: 2, before: first.nextBefore! });
    expect(second.entries.map((e) => e.revId)).toEqual(['r3', 'r2']);
    const third = await engine.listHistory('f1', { limit: 2, before: second.nextBefore! });
    expect(third.entries.map((e) => e.revId)).toEqual(['r1']);
    expect(third.nextBefore).toBeNull();
  });

  it('无修订 → 空页', async () => {
    const { engine } = await makeCtx();
    expect(await engine.listHistory('nope')).toEqual({ entries: [], nextBefore: null, heads: [] });
  });

  it('manifest 缺失 → 条目不可用 manifest_missing', async () => {
    const { api, subkeys, engine } = await makeCtx();
    const rev = await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/a.md', text: 'v1' });
    api.blobs.delete(rev.manifestBlobId);
    const page = await engine.listHistory('f1');
    expect(page.entries).toHaveLength(1);
    expect(page.entries[0]).toMatchObject({ available: false, manifestError: 'manifest_missing', size: rev.ciphertextBytes });
  });

  it('manifest 解密/校验失败 → manifest_invalid', async () => {
    const { api, subkeys, engine } = await makeCtx();
    const rev = await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/a.md', text: 'v1' });
    api.blobs.set(rev.manifestBlobId, new Uint8Array([1, 2, 3]));
    const page = await engine.listHistory('f1');
    expect(page.entries[0]).toMatchObject({ available: false, manifestError: 'manifest_invalid' });
  });

  it('历史路径与当前路径不同 → pathChanged', async () => {
    const { api, subkeys, engine } = await makeCtx();
    await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/old.md', text: 'v1' });
    const page = await engine.listHistory('f1', { currentPath: 'notes/new.md' });
    expect(page.entries[0].pathChanged).toBe(true);
  });

  it('删除修订标记 deleted 且仍算当前 head', async () => {
    const { api, subkeys, engine } = await makeCtx();
    await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/a.md', text: 'v1' });
    await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r2', path: 'notes/a.md', text: '', parents: ['r1'], deleted: true });
    const page = await engine.listHistory('f1');
    expect(page.entries[0]).toMatchObject({ revId: 'r2', deleted: true, current: true, size: 0 });
  });
});

describe('历史辅助方法', () => {
  it('listDeletedFiles：仅列出 head 全部为墓碑的文件', async () => {
    const { api, subkeys, engine } = await makeCtx();
    await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/live.md', text: 'v1' });
    await seedRemote(api, subkeys, { fileId: 'f2', revId: 'r2', path: 'notes/gone.md', text: 'v2' });
    await seedRemote(api, subkeys, { fileId: 'f2', revId: 'r3', path: 'notes/gone.md', text: '', parents: ['r2'], deleted: true });
    const deleted = await engine.listDeletedFiles();
    expect(deleted.map((d) => d.fileId)).toEqual(['f2']);
    expect(deleted[0].path).toBe('notes/gone.md');
  });

  it('isHistoryTargetDirty：本地修改/路径不一致算脏，一致或无跟踪不算脏', async () => {
    const { api, io, subkeys, engine } = await makeCtx();
    const r1 = await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/a.md', text: 'v1' });
    io.put('notes/a.md', 'v1');
    // 先通过一次恢复写入状态
    await engine.restoreVersion({
      fileId: 'f1', rev: r1, manifest: await manifestOf(api, subkeys, r1), targetPath: 'notes/a.md', heads: [r1],
    });
    expect(await engine.isHistoryTargetDirty('f1', 'notes/a.md')).toBe(false);
    expect(await engine.isHistoryTargetDirty('f1', 'notes/other.md')).toBe(true);
    io.put('notes/a.md', 'v1-local-change');
    expect(await engine.isHistoryTargetDirty('f1', 'notes/a.md')).toBe(true);
    expect(await engine.isHistoryTargetDirty('unknown', 'notes/a.md')).toBe(false);
  });

  it('findFileByPath：按远端 head manifest 路径查 fileId', async () => {
    const { api, subkeys, engine } = await makeCtx();
    await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/a.md', text: 'v1' });
    expect(await engine.findFileByPath('notes/a.md')).toBe('f1');
    expect(await engine.findFileByPath('notes/none.md')).toBeNull();
  });
});

describe('readVersion', () => {
  it('返回历史修订内容', async () => {
    const { api, subkeys, engine } = await makeCtx();
    const rev = await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/a.md', text: '# v1' });
    const manifest = (await engine.listHistory('f1')).entries[0];
    expect(manifest.available).toBe(true);
    const decodedManifest = JSON.parse(decode(await (async () => {
      const { decryptBlob } = await import('../src/crypto/aead');
      return decryptBlob(api.blobs.get(rev.manifestBlobId)!, subkeys.manifestKey, aadFor('manifest', VAULT_ID, rev.manifestBlobId));
    })())) as Manifest;
    const result = await engine.readVersion(rev, decodedManifest);
    expect(result.ok).toBe(true);
    if (result.ok) expect(decode(result.bytes)).toBe('# v1');
  });

  it('blob 缺失 → blob_missing', async () => {
    const { api, subkeys, engine } = await makeCtx();
    const rev = await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/a.md', text: 'v1' });
    api.blobs.delete(rev.blobId!);
    const manifest: Manifest = { v: 1, path: 'notes/a.md', kind: 'text', size: 2, contentHash: 'x', chunks: [{ blobId: rev.blobId!, size: 2 }], deleted: false, mtime: 1 };
    expect(await engine.readVersion(rev, manifest)).toEqual({ ok: false, reason: 'blob_missing' });
  });
});

describe('restoreVersion', () => {
  it('恢复旧版本：parents=全部 heads、写本地并按内容重建 manifest', async () => {
    const { api, io, subkeys, engine } = await makeCtx();
    const r1 = await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/a.md', text: 'v1-old' });
    const r2 = await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r2', path: 'notes/a.md', text: 'v2-new', parents: ['r1'] });
    io.put('notes/a.md', 'v2-new local dirty');

    const result = await engine.restoreVersion({
      fileId: 'f1',
      rev: r1,
      manifest: await manifestOf(api, subkeys, r1),
      targetPath: 'notes/a.md',
      heads: [r2],
    });
    expect(result.ok).toBe(true);
    expect(api.inputs).toHaveLength(1);
    expect(api.inputs[0].parents).toEqual(['r2']);
    expect(api.inputs[0].fileId).toBe('f1');
    expect(decode(io.files.get('notes/a.md')!.bytes)).toBe('v1-old');
    const state = await loadState(stateAdapterFromVaultIo(io), VAULT_DIR, VAULT_ID);
    const st = state?.files['f1'];
    expect(st).toBeDefined();
    expect(st!.path).toBe('notes/a.md');
    expect(st!.size).toBe('v1-old'.length);
    expect(st!.hash).toBe(await contentHash(encode('v1-old')));
    expect(result.ok && result.path).toBe('notes/a.md');
  });

  it('多个 heads 全部作为 parents', async () => {
    const { api, io, subkeys, engine } = await makeCtx();
    const r1 = await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/a.md', text: 'v1' });
    const r2 = await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r2', path: 'notes/a.md', text: 'v2' });
    const r3 = await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r3', path: 'notes/a.md', text: 'v3' });
    const result = await engine.restoreVersion({
      fileId: 'f1', rev: r1, manifest: await manifestOf(api, subkeys, r1), targetPath: 'notes/a.md', heads: [r2, r3],
    });
    expect(result.ok).toBe(true);
    expect(api.inputs[0].parents.sort()).toEqual(['r2', 'r3']);
    expect(decode(io.files.get('notes/a.md')!.bytes)).toBe('v1');
  });

  it('目标路径被另一个 fileId 占用 → path_occupied，不上传也不写本地', async () => {
    const { api, io, subkeys, engine } = await makeCtx();
    const r1 = await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/a.md', text: 'v1' });
    const stPath = `${VAULT_DIR}/state/${VAULT_ID}.json`;
    io.put('notes/a.md', 'other tracked');
    io.files.set(stPath, {
      bytes: encode(JSON.stringify({
        schema: 1, vaultId: VAULT_ID, deviceId: DEVICE_ID, deviceShortName: 'LocalDev', cursor: 0,
        files: { other: { path: 'notes/a.md', rev: 'x', hash: 'h', size: 1, mtimeMs: 1 } },
      })),
      mtimeMs: 1,
    });
    const result = await engine.restoreVersion({
      fileId: 'f1', rev: r1, manifest: await manifestOf(api, subkeys, r1), targetPath: 'notes/a.md', heads: [r1],
    });
    expect(result).toEqual({ ok: false, reason: 'path_occupied' });
    expect(api.inputs).toHaveLength(0);
    expect(decode(io.files.get('notes/a.md')!.bytes)).toBe('other tracked');
  });

  it('内容不可读 → 返回原因且不上传、不改本地', async () => {
    const { api, io, subkeys, engine } = await makeCtx();
    const r1 = await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/a.md', text: 'v1' });
    api.blobs.delete(r1.blobId!);
    const result = await engine.restoreVersion({
      fileId: 'f1', rev: r1, manifest: await manifestOf(api, subkeys, r1), targetPath: 'notes/new-path.md', heads: [r1],
    });
    expect(result).toEqual({ ok: false, reason: 'blob_missing' });
    expect(api.inputs).toHaveLength(0);
    expect(io.files.has('notes/new-path.md')).toBe(false);
  });

  it('落盘到 targetPath（不是历史 manifest 旧路径），新 manifest.path 取目标路径', async () => {
    const { api, io, subkeys, engine } = await makeCtx();
    const r1 = await seedRemote(api, subkeys, { fileId: 'f1', revId: 'r1', path: 'notes/old-name.md', text: 'v1' });
    const result = await engine.restoreVersion({
      fileId: 'f1', rev: r1, manifest: await manifestOf(api, subkeys, r1), targetPath: 'notes/new-name.md', heads: [r1],
    });
    expect(result.ok).toBe(true);
    expect(io.files.has('notes/new-name.md')).toBe(true);
    expect(io.files.has('notes/old-name.md')).toBe(false);
    const newRev = (api.revisions.get('f1') ?? []).find((r) => r.revId === 'rev-new-1')!;
    expect((await manifestOf(api, subkeys, newRev)).path).toBe('notes/new-name.md');
  });
});

async function manifestOf(api: FakeHubApi, subkeys: VaultSubkeys, rev: RevisionInfo): Promise<Manifest> {
  const { aadFor: aad, decryptBlob } = await import('../src/crypto/aead');
  const { parseManifest } = await import('../src/sync/engine');
  const plain = await decryptBlob(api.blobs.get(rev.manifestBlobId)!, subkeys.manifestKey, aad('manifest', VAULT_ID, rev.manifestBlobId));
  return parseManifest(plain);
}
