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
import { CHUNK_MAX } from '../src/sync/chunks';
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
  failListRevisions: Error | null = null;
  inputs: RevisionInput[] = [];
  listFilesCalls = 0;
  getFileHeadsCalls: string[] = [];

  async listFiles(_vaultId: string): Promise<FileHeads[]> {
    this.listFilesCalls += 1;
    return [...this.revisions.entries()].map(([fileId, revs]) => {
      const referenced = new Set(revs.flatMap((r) => r.parents));
      return { fileId, heads: revs.filter((r) => !referenced.has(r.revId)) };
    });
  }
  async getFileHeads(_vaultId: string, fileId: string): Promise<FileHeads | null> {
    this.getFileHeadsCalls.push(fileId);
    const revs = this.revisions.get(fileId);
    if (!revs) return null;
    const referenced = new Set(revs.flatMap((r) => r.parents));
    return { fileId, heads: revs.filter((r) => !referenced.has(r.revId)) };
  }
  async listRevisions(
    _vaultId: string,
    fileId: string,
    opts?: { limit?: number; before?: number },
  ): Promise<RevisionInfo[]> {
    if (this.failListRevisions) throw this.failListRevisions;
    let revs = [...(this.revisions.get(fileId) ?? [])].sort((a, b) => b.seq - a.seq);
    const before = opts?.before;
    if (before !== undefined) revs = revs.filter((r) => r.seq < before);
    return revs.slice(0, opts?.limit ?? 50);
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
    this.inputs.push({ ...input, parents: [...input.parents], chunkBlobIds: input.chunkBlobIds ? [...input.chunkBlobIds] : undefined });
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

async function readContent(api: FakeHubApi, subkeys: VaultSubkeys, head: RevisionInfo): Promise<string> {
  const frame = api.blobs.get(head.blobId!)!;
  return decode(await decryptBlob(frame, subkeys.contentKey, aadFor('blob', VAULT_ID, head.blobId!)));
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
  input: {
    fileId: string;
    revId: string;
    path: string;
    text?: string;
    deleted?: boolean;
    parent?: string;
    parents?: string[];
  },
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
    parents: input.parents ?? (input.parent ? [input.parent] : []),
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

  it('远端删除 + 本地已改 → 复活（修改优先，merged=1）', async () => {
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
    expect(report.merged).toBe(1);
    expect(report.conflicts).toEqual([]);
    expect(ctx.io.files.has('notes/a.md')).toBe(true);
    expect(decode(ctx.io.files.get('notes/a.md')!.bytes)).toBe('local edit');
    const state = await stateOf(ctx.io);
    expect(state!.files[remote.fileId]).toBeDefined();
    const after = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');
    expect(after.manifest.deleted).toBe(false);
    expect(after.head.parents).toContain('rev-delete');
    expect(after.head.parents).toContain(remote.head.revId);
    expect(await readContent(ctx.api, ctx.subkeys, after.head)).toBe('local edit');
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

  it('本地改 + 远端前进（整段冲突）→ 本地优先 + 远端落副本', async () => {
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
    const report = await ctx.engine.syncOnce();
    expect(report.uploaded).toBe(0);
    expect(report.downloaded).toBe(0);
    expect(report.merged).toBe(1);
    expect(report.conflicts).toEqual([]);
    expect(decode(ctx.io.files.get('notes/a.md')!.bytes)).toBe('local edit');
    expect(report.copies).toHaveLength(1);
    const copyPath = report.copies[0];
    expect(copyPath).toMatch(/^notes\/a\.conflict-\d{8}-\d{6}-TestDev\.md$/);
    expect(decode(ctx.io.files.get(copyPath)!.bytes)).toBe('remote edit');
    const state = await stateOf(ctx.io);
    expect(state!.files[remote.fileId].path).toBe('notes/a.md');
    const copyEntry = Object.values(state!.files).find((f) => f.path === copyPath);
    expect(copyEntry).toBeDefined();
    expect(copyEntry!.rev).not.toBe(remote.head.revId);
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

  it('本地新文件与远端路径冲突（无本地状态）→ 远端挪副本、本地占用原路径上传', async () => {
    const base = await makeCtx();
    base.io.put('notes/a.md', 'remote content');
    await base.engine.syncOnce();
    const remoteBefore = await findRemote(base.api, base.subkeys, 'notes/a.md');

    // 第二台设备：全新本地状态、同一路径已有不同内容的本地文件
    const second = await makeCtx({ api: base.api, subkeys: base.subkeys });
    second.io.put('notes/a.md', 'local other content');
    const report = await second.engine.syncOnce();

    expect(report.downloaded).toBe(0);
    expect(report.merged).toBe(0);
    expect(report.uploaded).toBe(1);
    expect(report.conflicts).toEqual([]);
    expect(report.copies).toHaveLength(1);
    const copyPath = report.copies[0];
    expect(copyPath).toMatch(/^notes\/a\.conflict-\d{8}-\d{6}-TestDev\.md$/);
    expect(decode(second.io.files.get('notes/a.md')!.bytes)).toBe('local other content');
    expect(decode(second.io.files.get(copyPath)!.bytes)).toBe('remote content');

    const files = await remoteFiles(base.api, base.subkeys);
    expect(files.map((f) => f.manifest.path).sort()).toEqual(['notes/a.md', copyPath].sort());
    const copy = files.find((f) => f.manifest.path === copyPath)!;
    expect(copy.fileId).toBe(remoteBefore.fileId);
    expect(await readContent(base.api, base.subkeys, copy.head)).toBe('remote content');
    const local = files.find((f) => f.manifest.path === 'notes/a.md')!;
    expect(local.fileId).not.toBe(remoteBefore.fileId);
    expect(local.manifest.contentHash).toBe(await contentHash(encode('local other content')));
  });
});

describe('M4 冲突解决', () => {
  it('文本无冲突：两侧改不同行 → 自动合并并发布 resolution', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'a\nb\nc\nd\n');
    await ctx.engine.syncOnce();
    const remote = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');

    ctx.io.put('notes/a.md', 'a\nB\nc\nd\n');
    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: remote.fileId,
      revId: 'rev-remote-2',
      path: 'notes/a.md',
      text: 'a\nb\nc\nD\n',
      parent: remote.head.revId,
    });
    const report = await ctx.engine.syncOnce();
    expect(report.merged).toBe(1);
    expect(report.copies).toEqual([]);
    expect(report.conflicts).toEqual([]);
    expect(decode(ctx.io.files.get('notes/a.md')!.bytes)).toBe('a\nB\nc\nD\n');
    const after = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');
    expect(after.head.revId).not.toBe(remote.head.revId);
    expect(after.head.parents).toContain('rev-remote-2');
    const state = await stateOf(ctx.io);
    expect(state!.files[remote.fileId].hash).toBe(await contentHash(encode('a\nB\nc\nD\n')));
  });

  it('文本冲突：同段两侧改 → 本地优先 + 远端落副本（新 fileId）', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'a\nb\nc\n');
    await ctx.engine.syncOnce();
    const remote = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');

    ctx.io.put('notes/a.md', 'a\nL\nc\n');
    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: remote.fileId,
      revId: 'rev-r',
      path: 'notes/a.md',
      text: 'a\nR\nc\n',
      parent: remote.head.revId,
    });
    const report = await ctx.engine.syncOnce();
    expect(report.merged).toBe(1);
    expect(report.copies).toHaveLength(1);
    const copyPath = report.copies[0];
    expect(copyPath).toMatch(/^notes\/a\.conflict-\d{8}-\d{6}-TestDev\.md$/);
    expect(decode(ctx.io.files.get('notes/a.md')!.bytes)).toBe('a\nL\nc\n');
    expect(decode(ctx.io.files.get(copyPath)!.bytes)).toBe('a\nR\nc\n');

    const files = await remoteFiles(ctx.api, ctx.subkeys);
    expect(files.map((f) => f.manifest.path).sort()).toEqual(['notes/a.md', copyPath].sort());
    const copy = files.find((f) => f.manifest.path === copyPath)!;
    expect(copy.head.parents).toEqual([]);
    expect(copy.fileId).not.toBe(remote.fileId);
    expect(await readContent(ctx.api, ctx.subkeys, copy.head)).toBe('a\nR\nc\n');
    const state = await stateOf(ctx.io);
    expect(state!.files[copy.fileId]).toBeDefined();
    expect(state!.files[remote.fileId].path).toBe('notes/a.md');
  });

  it('二进制冲突：本地优先 + 远端整份副本', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/img.png', 'base-bytes');
    await ctx.engine.syncOnce();
    const remote = await findRemote(ctx.api, ctx.subkeys, 'notes/img.png');

    ctx.io.put('notes/img.png', 'local-bytes');
    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: remote.fileId,
      revId: 'rev-bin',
      path: 'notes/img.png',
      text: 'remote-bytes',
      parent: remote.head.revId,
    });
    const report = await ctx.engine.syncOnce();
    expect(report.merged).toBe(1);
    expect(report.copies).toHaveLength(1);
    expect(decode(ctx.io.files.get('notes/img.png')!.bytes)).toBe('local-bytes');
    expect(decode(ctx.io.files.get(report.copies[0])!.bytes)).toBe('remote-bytes');
  });

  it('本地删 + 远端改 → 恢复下载', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'v1');
    await ctx.engine.syncOnce();
    const remote = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');

    ctx.io.files.delete('notes/a.md');
    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: remote.fileId,
      revId: 'rev-seed-2',
      path: 'notes/a.md',
      text: 'v2',
      parent: remote.head.revId,
    });
    const report = await ctx.engine.syncOnce();
    expect(report.downloaded).toBe(1);
    expect(report.conflicts).toEqual([]);
    expect(decode(ctx.io.files.get('notes/a.md')!.bytes)).toBe('v2');
    const state = await stateOf(ctx.io);
    expect(state!.files[remote.fileId].rev).toBe('rev-seed-2');
  });

  it('多 head（本地未改）：以 seq 最大 head 为基准归并并收敛为单 head', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'a\nb\nc\nd\ne\n');
    await ctx.engine.syncOnce();
    const remote = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');

    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: remote.fileId,
      revId: 'rev-b',
      path: 'notes/a.md',
      text: 'a\nB\nc\nd\ne\n',
      parent: remote.head.revId,
    });
    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: remote.fileId,
      revId: 'rev-c',
      path: 'notes/a.md',
      text: 'a\nb\nc\nd\nE\n',
      parent: remote.head.revId,
    });
    const report = await ctx.engine.syncOnce();
    expect(report.merged).toBe(1);
    expect(report.copies).toEqual([]);
    expect(report.conflicts).toEqual([]);
    expect(decode(ctx.io.files.get('notes/a.md')!.bytes)).toBe('a\nB\nc\nd\nE\n');
    const after = await remoteFiles(ctx.api, ctx.subkeys);
    const file = after.find((f) => f.manifest.path === 'notes/a.md')!;
    expect([...file.head.parents].sort()).toEqual([remote.head.revId, 'rev-b', 'rev-c'].sort());

    const second = await ctx.engine.syncOnce();
    expect(second.merged).toBe(0);
    expect(second.uploaded).toBe(0);
    expect(second.downloaded).toBe(0);
  });

  it('远端 rename 目标被本地文件占：远端挪副本、本地占用不动', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'content');
    await ctx.engine.syncOnce();
    const remote = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');

    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: remote.fileId,
      revId: 'rev-rename',
      path: 'notes/b.md',
      text: 'content',
      parent: remote.head.revId,
    });
    ctx.io.put('notes/b.md', 'local occupant');
    const report = await ctx.engine.syncOnce();
    expect(report.copies).toHaveLength(1);
    const copyPath = report.copies[0];
    expect(copyPath).toMatch(/^notes\/b\.conflict-\d{8}-\d{6}-TestDev\.md$/);
    expect(decode(ctx.io.files.get('notes/b.md')!.bytes)).toBe('local occupant');
    expect(decode(ctx.io.files.get(copyPath)!.bytes)).toBe('content');
    expect(ctx.io.files.has('notes/a.md')).toBe(false);

    const files = await remoteFiles(ctx.api, ctx.subkeys);
    const copy = files.find((f) => f.manifest.path === copyPath)!;
    expect(copy.fileId).toBe(remote.fileId);
    expect(files.some((f) => f.manifest.path === 'notes/b.md')).toBe(true);
  });

  it('本地重命名（远端未前进）：复用 fileId 发布 path 变化修订', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'hello');
    await ctx.engine.syncOnce();
    const remote = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');

    await ctx.io.rename('notes/a.md', 'archive/b.md');
    const report = await ctx.engine.syncOnce();
    expect(report.uploaded).toBe(1);
    expect(report.deletedRemote).toBe(0);
    expect(report.merged).toBe(0);
    const files = await remoteFiles(ctx.api, ctx.subkeys);
    expect(files).toHaveLength(1);
    expect(files[0].fileId).toBe(remote.fileId);
    expect(files[0].manifest.path).toBe('archive/b.md');
    expect(files[0].revisions).toHaveLength(2);
    expect(files[0].head.parents).toEqual([remote.head.revId]);
    const state = await stateOf(ctx.io);
    expect(state!.files[remote.fileId].path).toBe('archive/b.md');
  });

  it('本地重命名 + 远端改内容：以新路径归并', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'a\nb\nc\nd\n');
    await ctx.engine.syncOnce();
    const remote = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');

    await ctx.io.rename('notes/a.md', 'archive/b.md');
    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: remote.fileId,
      revId: 'rev-r',
      path: 'notes/a.md',
      text: 'a\nb\nc\nD\n',
      parent: remote.head.revId,
    });
    const report = await ctx.engine.syncOnce();
    expect(report.merged).toBe(1);
    expect(report.copies).toEqual([]);
    expect(decode(ctx.io.files.get('archive/b.md')!.bytes)).toBe('a\nb\nc\nD\n');
    expect(ctx.io.files.has('notes/a.md')).toBe(false);
    const files = await remoteFiles(ctx.api, ctx.subkeys);
    expect(files).toHaveLength(1);
    expect(files[0].manifest.path).toBe('archive/b.md');
    const state = await stateOf(ctx.io);
    expect(state!.files[remote.fileId].path).toBe('archive/b.md');
  });

  it('修订图不可用 → base 降级：本地优先 + 远端副本', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'a\nb\n');
    await ctx.engine.syncOnce();
    const remote = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');

    ctx.io.put('notes/a.md', 'a\nB\n');
    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: remote.fileId,
      revId: 'rev-r',
      path: 'notes/a.md',
      text: 'a\nb2\n',
      parent: remote.head.revId,
    });
    ctx.api.failListRevisions = new Error('boom');
    const report = await ctx.engine.syncOnce();
    expect(report.merged).toBe(1);
    expect(report.copies).toHaveLength(1);
    expect(decode(ctx.io.files.get('notes/a.md')!.bytes)).toBe('a\nB\n');
    expect(decode(ctx.io.files.get(report.copies[0])!.bytes)).toBe('a\nb2\n');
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

describe('CDC 分块（大文件）', () => {
  function bigBytes(size: number, seed = 0x1234567): Uint8Array {
    const out = new Uint8Array(size);
    let state = seed >>> 0;
    for (let i = 0; i < size; i++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      out[i] = state >>> 24;
    }
    return out;
  }

  function concat(parts: Uint8Array[]): Uint8Array {
    const total = parts.reduce((n, p) => n + p.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }

  async function seedMultiChunkRemote(
    api: FakeHubApi,
    subkeys: VaultSubkeys,
    opts: { fileId: string; revId: string; path: string; parts: Uint8Array[] },
  ): Promise<{ chunkIds: string[] }> {
    const content = concat(opts.parts);
    const contentId = await blobIdFor(content, subkeys.blobIdKey);
    const chunkIds: string[] = [];
    const chunks: { blobId: string; size: number }[] = [];
    for (const part of opts.parts) {
      const id = await blobIdFor(part, subkeys.blobIdKey);
      const frame = await encryptBlob(part, subkeys.contentKey, aadFor('blob', VAULT_ID, id));
      api.blobs.set(id, frame);
      chunkIds.push(id);
      chunks.push({ blobId: id, size: part.length });
    }
    const manifest: Manifest = {
      v: 1,
      path: opts.path,
      kind: kindOfPath(opts.path),
      size: content.length,
      contentHash: await contentHash(content),
      chunks,
      deleted: false,
      mtime: 123,
    };
    const manifestBlobId = await blobIdFor(encodeManifest(manifest), subkeys.blobIdKey);
    const mframe = await encryptBlob(
      encodeManifest(manifest),
      subkeys.manifestKey,
      aadFor('manifest', VAULT_ID, manifestBlobId),
    );
    api.blobs.set(manifestBlobId, mframe);
    await api.putRevision(VAULT_ID, {
      revId: opts.revId,
      fileId: opts.fileId,
      parents: [],
      blobId: contentId,
      manifestBlobId,
      ciphertextBytes: chunks.length,
      chunkBlobIds: chunkIds,
    });
    return { chunkIds };
  }

  it('大文件上传走分块：manifest 多块、修订带 chunkBlobIds、内容身份 id 不落库', async () => {
    const ctx = await makeCtx();
    const bytes = bigBytes(CHUNK_MAX + 512 * 1024);
    ctx.io.files.set('big.bin', { bytes, mtimeMs: 1 });

    const report = await ctx.engine.syncOnce();
    expect(report.uploaded).toBe(1);

    const remote = await findRemote(ctx.api, ctx.subkeys, 'big.bin');
    expect(remote.manifest.size).toBe(bytes.length);
    expect(remote.manifest.chunks.length).toBeGreaterThan(1);
    expect(remote.manifest.chunks.reduce((n, c) => n + c.size, 0)).toBe(bytes.length);

    const verified: Uint8Array[] = [];
    for (const chunk of remote.manifest.chunks) {
      const frame = ctx.api.blobs.get(chunk.blobId);
      expect(frame).toBeDefined();
      const plain = await decryptBlob(frame!, ctx.subkeys.contentKey, aadFor('blob', VAULT_ID, chunk.blobId));
      expect(plain.length).toBe(chunk.size);
      expect(await blobIdFor(plain, ctx.subkeys.blobIdKey)).toBe(chunk.blobId);
      verified.push(plain);
    }
    expect(concat(verified)).toEqual(bytes);
    expect(remote.manifest.contentHash).toBe(await contentHash(bytes));

    const contentId = await blobIdFor(bytes, ctx.subkeys.blobIdKey);
    expect(remote.head.blobId).toBe(contentId);
    expect(ctx.api.blobs.has(contentId)).toBe(false);

    const last = ctx.api.inputs[ctx.api.inputs.length - 1];
    expect(last.chunkBlobIds).toBeDefined();
    expect(new Set(last.chunkBlobIds)).toEqual(new Set(remote.manifest.chunks.map((c) => c.blobId)));
  });

  it('远端分块文件下载并合并校验', async () => {
    const ctx = await makeCtx();
    await seedMultiChunkRemote(ctx.api, ctx.subkeys, {
      fileId: 'f-multi',
      revId: 'rev-multi',
      path: 'notes/multi.bin',
      parts: [encode('first part 中文内容'), encode('second part 另一种内容')],
    });
    const report = await ctx.engine.syncOnce();
    expect(report.downloaded).toBe(1);
    expect(decode(ctx.io.files.get('notes/multi.bin')!.bytes)).toBe('first part 中文内容second part 另一种内容');
  });

  it('缺一个 chunk → skipped chunk_missing，不写本地文件', async () => {
    const ctx = await makeCtx();
    const { chunkIds } = await seedMultiChunkRemote(ctx.api, ctx.subkeys, {
      fileId: 'f-missing',
      revId: 'rev-missing',
      path: 'notes/missing.bin',
      parts: [encode('chunk one'), encode('chunk two')],
    });
    ctx.api.blobs.delete(chunkIds[1]);
    const report = await ctx.engine.syncOnce();
    expect(report.downloaded).toBe(0);
    expect(report.skipped).toEqual([{ path: 'notes/missing.bin', reason: 'chunk_missing' }]);
    expect(ctx.io.files.has('notes/missing.bin')).toBe(false);
  });

  it('chunk 密文被替换 → skipped chunk_corrupt', async () => {
    const ctx = await makeCtx();
    const { chunkIds } = await seedMultiChunkRemote(ctx.api, ctx.subkeys, {
      fileId: 'f-corrupt',
      revId: 'rev-corrupt',
      path: 'notes/corrupt.bin',
      parts: [encode('original chunk one'), encode('original chunk two')],
    });
    const frame = await encryptBlob(
      encode('tampered payload'),
      ctx.subkeys.contentKey,
      aadFor('blob', VAULT_ID, chunkIds[0]),
    );
    ctx.api.blobs.set(chunkIds[0], frame);
    const report = await ctx.engine.syncOnce();
    expect(report.downloaded).toBe(0);
    expect(report.skipped).toEqual([{ path: 'notes/corrupt.bin', reason: 'chunk_corrupt' }]);
    expect(ctx.io.files.has('notes/corrupt.bin')).toBe(false);
  });
});

describe('按文件增量对账（syncFiles）', () => {
  it('只查事件里的文件、只处理它，不拉全量列表也不上传本地新文件', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'a1');
    ctx.io.put('notes/b.md', 'b1');
    await ctx.engine.syncOnce();
    const a = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');

    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: a.fileId,
      revId: 'rev-a2',
      path: 'notes/a.md',
      text: 'a2',
      parent: a.head.revId,
    });
    ctx.io.put('notes/c.md', 'c-new');
    ctx.api.listFilesCalls = 0;
    ctx.api.getFileHeadsCalls = [];

    const report = await ctx.engine.syncFiles([a.fileId]);
    expect(report.downloaded).toBe(1);
    expect(report.uploaded).toBe(0);
    expect(ctx.api.getFileHeadsCalls).toEqual([a.fileId]);
    expect(ctx.api.listFilesCalls).toBe(0);
    expect(decode(ctx.io.files.get('notes/a.md')!.bytes)).toBe('a2');
    expect(decode(ctx.io.files.get('notes/b.md')!.bytes)).toBe('b1');
    const paths = (await remoteFiles(ctx.api, ctx.subkeys)).map((f) => f.manifest.path);
    expect(paths).not.toContain('notes/c.md');
  });

  it('未知 file_id 被忽略，空列表直接返回空报告', async () => {
    const ctx = await makeCtx();
    const report = await ctx.engine.syncFiles(['no-such-file']);
    expect(report.downloaded).toBe(0);
    expect(report.skipped).toEqual([]);

    ctx.api.listFilesCalls = 0;
    const empty = await ctx.engine.syncFiles([]);
    expect(empty.uploaded).toBe(0);
    expect(ctx.api.listFilesCalls).toBe(0);
  });

  it('Hub 没有单文件接口时退回全量列表再筛选目标文件', async () => {
    const ctx = await makeCtx();
    ctx.io.put('notes/a.md', 'a1');
    await ctx.engine.syncOnce();
    const a = await findRemote(ctx.api, ctx.subkeys, 'notes/a.md');
    await seedRemote(ctx.api, ctx.subkeys, {
      fileId: a.fileId,
      revId: 'rev-a2',
      path: 'notes/a.md',
      text: 'a2',
      parent: a.head.revId,
    });
    (ctx.api as unknown as { getFileHeads?: unknown }).getFileHeads = undefined;
    ctx.api.listFilesCalls = 0;

    const report = await ctx.engine.syncFiles([a.fileId]);
    expect(ctx.api.listFilesCalls).toBe(1);
    expect(report.downloaded).toBe(1);
    expect(decode(ctx.io.files.get('notes/a.md')!.bytes)).toBe('a2');
  });
});
