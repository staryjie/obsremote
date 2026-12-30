import { describe, expect, it } from 'vitest';
import { aadFor, blobIdFor, contentHash, decryptBlob, encryptBlob } from '../src/crypto/aead';
import { deriveSubkeys, generateVdk, VaultSubkeys } from '../src/crypto/keys';
import type { FileHeads, RevisionCreated, RevisionInfo, RevisionInput } from '../src/remote/api';
import {
  Manifest,
  SyncEngine,
  SyncHubApi,
  encodeManifest,
  kindOfPath,
  parseManifest,
  stateAdapterFromVaultIo,
} from '../src/sync/engine';
import { allExcludes } from '../src/sync/exclude';
import { loadState } from '../src/sync/state';
import type { DirEntry, VaultIo } from '../src/sync/vaultIo';

const VAULT_ID = 'vault-1';
const DEVICE_ID = 'device-1';
const VAULT_DIR = '.obsidian/plugins/obsremote';
const EXCLUDES = allExcludes('');
const STATE_FILE = `${VAULT_DIR}/state/${VAULT_ID}.json`;

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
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
    return [...this.files.entries()].map(([path, f]) => ({
      path,
      size: f.bytes.length,
      mtimeMs: f.mtimeMs,
    }));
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
  failNextPutRevision: Error | null = null;

  async listFiles(_vaultId: string): Promise<FileHeads[]> {
    return [...this.revisions.entries()].map(([fileId, revs]) => {
      const referenced = new Set(revs.flatMap((r) => r.parents));
      return { fileId, heads: revs.filter((r) => !referenced.has(r.revId)) };
    });
  }
  async headBlob(_vaultId: string, blobId: string): Promise<{ exists: boolean; size: number }> {
    const blob = this.blobs.get(blobId);
    return { exists: blob !== undefined, size: blob?.length ?? 0 };
  }
  async getBlob(_vaultId: string, blobId: string): Promise<Uint8Array | null> {
    return this.blobs.get(blobId) ?? null;
  }
  async putBlob(
    _vaultId: string,
    blobId: string,
    bytes: Uint8Array,
  ): Promise<{ created: boolean; size: number }> {
    const created = !this.blobs.has(blobId);
    this.blobs.set(blobId, bytes);
    return { created, size: bytes.length };
  }
  async putRevision(_vaultId: string, input: RevisionInput): Promise<RevisionCreated> {
    if (this.failNextPutRevision) {
      const err = this.failNextPutRevision;
      this.failNextPutRevision = null;
      throw err;
    }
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

interface Ctx {
  io: FakeVaultIo;
  api: FakeHubApi;
  subkeys: VaultSubkeys;
  engine: SyncEngine;
  ids: { n: number };
}

async function makeCtx(opts?: {
  io?: FakeVaultIo;
  api?: FakeHubApi;
  subkeys?: VaultSubkeys;
}): Promise<Ctx> {
  const subkeys = opts?.subkeys ?? (await deriveSubkeys(await generateVdk()));
  const io = opts?.io ?? new FakeVaultIo();
  const api = opts?.api ?? new FakeHubApi();
  const ids = { n: 0 };
  const engine = new SyncEngine({
    api,
    vaultIo: io,
    vaultId: VAULT_ID,
    deviceId: DEVICE_ID,
    deviceShortName: 'TestDev',
    vaultDir: VAULT_DIR,
    subkeys,
    excludes: EXCLUDES,
    newUuid: () => `rev-${++ids.n}`,
    now: () => 777,
  });
  return { io, api, subkeys, engine, ids };
}

async function stateOf(io: FakeVaultIo) {
  return loadState(stateAdapterFromVaultIo(io), VAULT_DIR, VAULT_ID);
}

async function readManifest(api: FakeHubApi, subkeys: VaultSubkeys, rev: RevisionInfo): Promise<Manifest> {
  const frame = api.blobs.get(rev.manifestBlobId);
  if (!frame) throw new Error('manifest blob 缺失');
  const plain = await decryptBlob(
    frame,
    subkeys.manifestKey,
    aadFor('manifest', VAULT_ID, rev.manifestBlobId),
  );
  return parseManifest(plain);
}

interface RemoteFile {
  fileId: string;
  revisions: RevisionInfo[];
  head: RevisionInfo;
  manifest: Manifest;
}

async function remoteFiles(api: FakeHubApi, subkeys: VaultSubkeys): Promise<RemoteFile[]> {
  const out: RemoteFile[] = [];
  for (const fh of await api.listFiles(VAULT_ID)) {
    const head = fh.heads[0];
    if (!head) continue;
    const manifest = await readManifest(api, subkeys, head);
    out.push({ fileId: fh.fileId, revisions: api.revisions.get(fh.fileId) ?? [], head, manifest });
  }
  return out;
}

async function findRemote(
  api: FakeHubApi,
  subkeys: VaultSubkeys,
  path: string,
): Promise<RemoteFile> {
  const found = (await remoteFiles(api, subkeys)).find((f) => f.manifest.path === path);
  if (!found) throw new Error(`远端找不到文件：${path}`);
  return found;
}

async function seedRemote(
  api: FakeHubApi,
  subkeys: VaultSubkeys,
  input: { fileId: string; revId: string; path: string; text?: string; deleted?: boolean; parent?: string },
): Promise<void> {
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
}

describe('engine 首次同步与增量上传', () => {
  it('首次同步上传全部文件（排除项跳过、manifest 可解密、parents=[]）', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'hello');
    ctx.io.put('notes/b.txt', 'world');
    ctx.io.put('.obsidian/app.json', '{}');
    ctx.io.put('.trash/deleted.md', 'x');
    ctx.io.put('node_modules/pkg/index.js', 'module.exports = 1;');
    ctx.io.put(`${VAULT_DIR}/data.json`, '{}');

    const report = await ctx.engine.syncOnce();
    expect(report.uploaded).toBe(3);
    expect(report.downloaded).toBe(0);
    expect(report.deletedLocal).toBe(0);
    expect(report.deletedRemote).toBe(0);
    expect(report.conflicts).toEqual([]);
    expect(report.skipped).toEqual([]);

    const files = await remoteFiles(ctx.api, ctx.subkeys);
    expect(files.map((f) => f.manifest.path).sort()).toEqual([
      '.obsidian/app.json',
      'notes/a.md',
      'notes/b.txt',
    ]);
    for (const f of files) {
      expect(f.revisions).toHaveLength(1);
      expect(f.head.parents).toEqual([]);
      expect(f.head.blobId).not.toBeNull();
      expect(f.manifest.deleted).toBe(false);
      expect(f.manifest.chunks).toHaveLength(1);
      expect(f.manifest.chunks[0].blobId).toBe(f.head.blobId);
      expect(f.manifest.kind).toBe(kindOfPath(f.manifest.path));
    }
    const state = await stateOf(ctx.io);
    expect(state).not.toBeNull();
    expect(Object.keys(state!.files)).toHaveLength(3);
  });

  it('二次同步无变化 → 0 上传', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'hello');
    ctx.io.put('notes/b.txt', 'world');
    await ctx.engine.syncOnce();
    const before = ctx.api.seq;

    const second = await ctx.engine.syncOnce();
    expect(second.uploaded).toBe(0);
    expect(second.downloaded).toBe(0);
    expect(second.deletedLocal).toBe(0);
    expect(second.deletedRemote).toBe(0);
    expect(ctx.api.seq).toBe(before);
  });

  it('改文件 → 新修订 parents=[旧 rev]', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'hello');
    await ctx.engine.syncOnce();
    const first = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');

    ctx.io.put('notes/a.md', 'hello v2');
    const report = await ctx.engine.syncOnce();
    expect(report.uploaded).toBe(1);

    const second = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');
    expect(second.revisions).toHaveLength(2);
    expect(second.head.parents).toEqual([first.head.revId]);
    expect(second.manifest.contentHash).toBe(await contentHash(encode('hello v2')));
  });
});

describe('engine 删除', () => {
  it('本地删文件 → deleted manifest、blobId=null、状态删条目', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'hello');
    ctx.io.put('notes/b.txt', 'world');
    await ctx.engine.syncOnce();
    const before = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');

    ctx.io.files.delete('notes/a.md');
    const report = await ctx.engine.syncOnce();
    expect(report.deletedRemote).toBe(1);

    const after = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');
    expect(after.head.blobId).toBeNull();
    expect(after.head.ciphertextBytes).toBe(0);
    expect(after.head.parents).toEqual([before.head.revId]);
    expect(after.manifest.deleted).toBe(true);
    expect(after.manifest.chunks).toEqual([]);

    const state = await stateOf(ctx.io);
    expect(Object.values(state!.files).some((f) => f.path === 'notes/a.md')).toBe(false);
    expect(Object.values(state!.files).some((f) => f.path === 'notes/b.txt')).toBe(true);
  });

  it('远端删除 → 本地删除', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'hello');
    await ctx.engine.syncOnce();
    const remote = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');

    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: remote.fileId,
      revId: 'rev-delete',
      path: 'notes/a.md',
      deleted: true,
      parent: remote.head.revId,
    });
    const report = await ctx.engine.syncOnce();
    expect(report.deletedLocal).toBe(1);
    expect(ctx.io.files.has('notes/a.md')).toBe(false);
    const state = await stateOf(ctx.io);
    expect(state!.files[remote.fileId]).toBeUndefined();
  });

  it('远端删除 + 本地已改 → 冲突 delete_vs_modify，文件保留', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'hello');
    await ctx.engine.syncOnce();
    const remote = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');

    ctx.io.put('notes/a.md', 'local edit');
    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: remote.fileId,
      revId: 'rev-delete',
      path: 'notes/a.md',
      deleted: true,
      parent: remote.head.revId,
    });
    const report = await ctx.engine.syncOnce();
    expect(report.deletedLocal).toBe(0);
    expect(report.conflicts.some((c) => c.reason === 'delete_vs_modify')).toBe(true);
    expect(ctx.io.files.has('notes/a.md')).toBe(true);
    expect(decode(ctx.io.files.get('notes/a.md')!.bytes)).toBe('local edit');
    const state = await stateOf(ctx.io);
    expect(state!.files[remote.fileId]).toBeDefined();
  });
});

describe('engine 远端下载', () => {
  it('远端新文件 → 下载落地入状态', async () => {
    const ctx = await makeCtx();
    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: 'file-remote',
      revId: 'rev-remote',
      path: 'notes/remote.md',
      text: 'from remote',
    });
    const report = await ctx.engine.syncOnce();
    expect(report.downloaded).toBe(1);
    expect(report.uploaded).toBe(0);
    expect(ctx.io.files.has('notes/remote.md')).toBe(true);
    expect(decode(ctx.io.files.get('notes/remote.md')!.bytes)).toBe('from remote');
    const state = await stateOf(ctx.io);
    expect(state!.files['file-remote']).toMatchObject({
      path: 'notes/remote.md',
      rev: 'rev-remote',
      hash: await contentHash(encode('from remote')),
      size: 11,
    });
  });

  it('排除路径不落地（远端排除文件被跳过）', async () => {
    const ctx = await makeCtx();
    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: 'file-excluded',
      revId: 'rev-excluded',
      path: '.obsidian/workspace.json',
      text: '{"file":"a.md"}',
    });
    const report = await ctx.engine.syncOnce();
    expect(report.downloaded).toBe(0);
    expect(ctx.io.files.has('.obsidian/workspace.json')).toBe(false);
    const state = await stateOf(ctx.io);
    expect(state?.files['file-excluded']).toBeUndefined();
  });

  it('本地改 + 远端前进 → 冲突，不覆盖本地', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'hello');
    ctx.io.put('notes/b.txt', 'world');
    await ctx.engine.syncOnce();
    const remote = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');

    ctx.io.put('notes/a.md', 'local edit');
    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: remote.fileId,
      revId: 'rev-remote-2',
      path: 'notes/a.md',
      text: 'remote edit',
      parent: remote.head.revId,
    });
    const before = ctx.api.seq;
    const report = await ctx.engine.syncOnce();
    expect(report.uploaded).toBe(0);
    expect(report.downloaded).toBe(0);
    expect(ctx.api.seq).toBe(before);
    expect(report.conflicts.some((c) => c.reason === 'remote_changed_while_local_dirty')).toBe(true);
    expect(decode(ctx.io.files.get('notes/a.md')!.bytes)).toBe('local edit');
  });
});

describe('engine 异常与冲突', () => {
  it('上传中途失败 → 抛错，状态不出现「已上传」假记录', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'hello');
    ctx.api.failNextPutRevision = new Error('network down');

    await expect(ctx.engine.syncOnce()).rejects.toThrow('network down');
    expect(ctx.io.files.has(STATE_FILE)).toBe(false);
    expect((await ctx.api.listFiles(VAULT_ID)).length).toBe(0);

    const retry = await ctx.engine.syncOnce();
    expect(retry.uploaded).toBe(1);
    const state = await stateOf(ctx.io);
    expect(Object.values(state!.files).some((f) => f.path === 'notes/a.md')).toBe(true);
  });

  it('本地新文件与远端路径冲突 → path_collision，远端不变', async () => {
    const base = await makeCtx();
    base.io.put('notes/a.md', 'remote content');
    await base.engine.syncOnce();

    // 第二台设备：全新本地状态、同一路径已有不同内容的本地文件
    const second = await makeCtx({ api: base.api, subkeys: base.subkeys });
    second.io.put('notes/a.md', 'local other content');
    const report = await second.engine.syncOnce();

    expect(report.uploaded).toBe(0);
    expect(report.downloaded).toBe(0);
    expect(report.conflicts.some((c) => c.reason === 'path_collision')).toBe(true);
    expect(decode(second.io.files.get('notes/a.md')!.bytes)).toBe('local other content');
    const remote = await findRemote(base.api, base.subkeys, 'notes/a.md');
    expect(remote.revisions).toHaveLength(1);
    expect(decode((await (async () => {
      const frame = base.api.blobs.get(remote.head.blobId!)!;
      return decryptBlob(frame, base.subkeys.contentKey, aadFor('blob', VAULT_ID, remote.head.blobId!));
    })()))).toBe('remote content');
  });
});

describe('manifest 解析', () => {
  it('拒绝不合法字段', () => {
    const base = {
      v: 1,
      path: 'a.md',
      kind: 'text',
      size: 1,
      contentHash: 'x',
      chunks: [{ blobId: 'b', size: 1 }],
      deleted: false,
      mtime: 1,
    };
    expect(() => parseManifest(encode(JSON.stringify({ ...base, v: 2 })))).toThrow(/版本/);
    expect(() => parseManifest(encode(JSON.stringify({ ...base, path: '../a.md' })))).toThrow(/路径/);
    expect(() => parseManifest(encode('not json'))).toThrow(/JSON/);
    expect(() => parseManifest(encode(JSON.stringify({ ...base, chunks: 'x' })))).toThrow(/chunks/);
  });

  it('kindOfPath 白名单', () => {
    expect(kindOfPath('a/b.MD')).toBe('text');
    expect(kindOfPath('a/b.json')).toBe('text');
    expect(kindOfPath('a/b.png')).toBe('binary');
    expect(kindOfPath('README')).toBe('binary');
  });
});
