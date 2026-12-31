import { describe, expect, it } from 'vitest';
import { aadFor, blobIdFor, contentHash, encryptBlob } from '../src/crypto/aead';
import { deriveSubkeys, generateVdk } from '../src/crypto/keys';
import type { FileHeads, RevisionCreated, RevisionInfo, RevisionInput } from '../src/remote/api';
import { BlobCache, type BlobCacheAdapter } from '../src/sync/blobCache';
import { Manifest, SyncEngine, SyncHubApi, encodeManifest, kindOfPath } from '../src/sync/engine';
import type { DirEntry, VaultIo } from '../src/sync/vaultIo';

const VAULT_ID = 'vault-1';
const VAULT_DIR = '.obsidian/plugins/obsremote';

class MemoryCacheAdapter implements BlobCacheAdapter {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  private tick = 0;

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.folders.has(path);
  }
  folders = new Set<string>();
  async readBinary(path: string): Promise<ArrayBuffer> {
    const f = this.files.get(path);
    if (!f) throw new Error(`ENOENT ${path}`);
    return new Uint8Array(f.data).buffer;
  }
  async writeBinary(path: string, data: ArrayBuffer): Promise<void> {
    this.files.set(path, { data: new Uint8Array(data), mtime: ++this.tick });
  }
  async mkdir(path: string): Promise<void> {
    this.folders.add(path);
  }
  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
  async list(path: string): Promise<{ files: string[]; folders: string[] }> {
    const prefix = `${path}/`;
    const files = [...this.files.keys()].filter((p) => p.startsWith(prefix) && !p.slice(prefix.length).includes('/'));
    return { files, folders: [] };
  }
  async stat(path: string): Promise<{ size: number; mtime: number } | null> {
    const f = this.files.get(path);
    return f ? { size: f.data.byteLength, mtime: f.mtime } : null;
  }
}

const blobA = 'a'.repeat(32);
const blobB = 'b'.repeat(32);
const blobC = 'c'.repeat(32);

describe('BlobCache', () => {
  it('写入后可命中，未命中或非法 blobId 返回 null', async () => {
    const cache = new BlobCache(new MemoryCacheAdapter(), VAULT_DIR, VAULT_ID);
    await cache.put(blobA, new Uint8Array([1, 2, 3]));
    expect(await cache.get(blobA)).toEqual(new Uint8Array([1, 2, 3]));
    expect(await cache.get(blobB)).toBeNull();
    expect(await cache.get('../etc/passwd')).toBeNull();
  });

  it('超过容量上限时按 mtime 淘汰最旧文件', async () => {
    const adapter = new MemoryCacheAdapter();
    const cache = new BlobCache(adapter, VAULT_DIR, VAULT_ID, { maxBytes: 8 });
    await cache.put(blobA, new Uint8Array(4));
    await cache.put(blobB, new Uint8Array(4));
    await cache.put(blobC, new Uint8Array(4));
    expect(adapter.files.size).toBe(2);
    expect(await cache.get(blobA)).toBeNull();
    expect(await cache.get(blobB)).not.toBeNull();
    expect(await cache.get(blobC)).not.toBeNull();
  });

  it('clear 删除缓存目录下所有文件', async () => {
    const adapter = new MemoryCacheAdapter();
    const cache = new BlobCache(adapter, VAULT_DIR, VAULT_ID);
    await cache.put(blobA, new Uint8Array(2));
    await cache.put(blobB, new Uint8Array(2));
    await cache.clear();
    expect(adapter.files.size).toBe(0);
  });
});

class MemoryVaultIo implements VaultIo {
  files = new Map<string, Uint8Array>();
  private tick = 0;
  async list(): Promise<DirEntry[]> {
    return [...this.files.entries()].map(([path, bytes]) => ({ path, size: bytes.length, mtimeMs: ++this.tick }));
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
  async read(path: string): Promise<Uint8Array> {
    const bytes = this.files.get(path);
    if (!bytes) throw new Error(`ENOENT ${path}`);
    return bytes;
  }
  async write(path: string, bytes: Uint8Array): Promise<void> {
    this.files.set(path, bytes);
  }
  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
  async rename(oldPath: string, newPath: string): Promise<void> {
    const bytes = this.files.get(oldPath);
    if (!bytes) throw new Error(`ENOENT ${oldPath}`);
    this.files.delete(oldPath);
    this.files.set(newPath, bytes);
  }
  async stat(path: string): Promise<DirEntry | null> {
    const bytes = this.files.get(path);
    return bytes ? { path, size: bytes.length, mtimeMs: ++this.tick } : null;
  }
}

/** 极简 Hub：单文件单版本；getBlob 可被关闭以验证缓存命中。 */
class TinyHub implements SyncHubApi {
  blobs = new Map<string, Uint8Array>();
  revs: RevisionInfo[] = [];
  serveBlobs = true;
  async listFiles(): Promise<FileHeads[]> {
    return this.revs.length ? [{ fileId: this.revs[0].fileId, heads: [this.revs[0]] }] : [];
  }
  async listRevisions(): Promise<RevisionInfo[]> {
    return [...this.revs].sort((a, b) => b.seq - a.seq);
  }
  async headBlob(_vaultId: string, blobId: string): Promise<{ exists: boolean; size: number }> {
    const blob = this.blobs.get(blobId);
    return { exists: blob !== undefined, size: blob?.length ?? 0 };
  }
  async getBlob(_vaultId: string, blobId: string): Promise<Uint8Array | null> {
    if (!this.serveBlobs) throw new Error('缓存命中时不应请求 blob');
    return this.blobs.get(blobId) ?? null;
  }
  async putBlob(_vaultId: string, blobId: string, bytes: Uint8Array): Promise<{ created: boolean; size: number }> {
    this.blobs.set(blobId, bytes);
    return { created: true, size: bytes.length };
  }
  async putRevision(_vaultId: string, input: RevisionInput): Promise<RevisionCreated> {
    this.revs.push({ ...input, deviceId: 'remote', createdAt: 0, seq: 1 });
    return { revId: input.revId, seq: 1, created: true };
  }
}

describe('SyncEngine 与 BlobCache 集成', () => {
  it('下载后的密文进入缓存；重启后无网络读取仍能从缓存恢复', async () => {
    const subkeys = await deriveSubkeys(await generateVdk());
    const content = new TextEncoder().encode('cached content');
    const blobId = await blobIdFor(content, subkeys.blobIdKey);
    const contentFrame = await encryptBlob(content, subkeys.contentKey, aadFor('blob', VAULT_ID, blobId));
    const manifest: Manifest = {
      v: 1,
      path: 'notes/cached.md',
      kind: kindOfPath('notes/cached.md'),
      size: content.length,
      contentHash: await contentHash(content),
      chunks: [{ blobId, size: content.length }],
      deleted: false,
      mtime: 1,
    };
    const manifestPlain = encodeManifest(manifest);
    const manifestBlobId = await blobIdFor(manifestPlain, subkeys.blobIdKey);
    const manifestFrame = await encryptBlob(
      manifestPlain,
      subkeys.manifestKey,
      aadFor('manifest', VAULT_ID, manifestBlobId),
    );
    const hub = new TinyHub();
    hub.blobs.set(blobId, contentFrame);
    hub.blobs.set(manifestBlobId, manifestFrame);
    hub.revs.push({ revId: 'rev-1', fileId: 'file-1', deviceId: 'remote', createdAt: 0, seq: 1, blobId, manifestBlobId, ciphertextBytes: contentFrame.length, parents: [] });

    const cacheAdapter = new MemoryCacheAdapter();
    const cache = new BlobCache(cacheAdapter, VAULT_DIR, VAULT_ID);
    const vaultIo = new MemoryVaultIo();
    const engine = new SyncEngine({
      api: hub,
      vaultIo,
      vaultId: VAULT_ID,
      deviceId: 'device-1',
      deviceShortName: 'Dev',
      vaultDir: VAULT_DIR,
      subkeys,
      excludes: [],
      blobCache: cache,
    });
    await engine.syncOnce();
    expect(new TextDecoder().decode(vaultIo.files.get('notes/cached.md'))).toBe('cached content');
    expect(await cache.get(blobId)).not.toBeNull();
    expect(await cache.get(manifestBlobId)).not.toBeNull();

    // 新的 vault（空目录）+ 新引擎，Hub 不可用读取 blob：只能靠缓存
    const vaultIo2 = new MemoryVaultIo();
    hub.serveBlobs = false;
    const engine2 = new SyncEngine({
      api: hub,
      vaultIo: vaultIo2,
      vaultId: VAULT_ID,
      deviceId: 'device-1',
      deviceShortName: 'Dev',
      vaultDir: VAULT_DIR,
      subkeys,
      excludes: [],
      blobCache: new BlobCache(cacheAdapter, VAULT_DIR, VAULT_ID),
    });
    await engine2.syncOnce();
    expect(new TextDecoder().decode(vaultIo2.files.get('notes/cached.md'))).toBe('cached content');
  });
});
