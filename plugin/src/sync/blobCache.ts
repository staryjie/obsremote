/**
 * 本地密文 blob 缓存：把从 Hub 下载的密文帧缓存到插件目录 state/cache/<vaultId>/ 下，
 * 重启后读取历史版本、manifest 或协同快照时优先命中缓存，减少重复下载。
 * 只缓存密文帧（不解密、不落明文）；缓存受容量上限约束（按 mtime 淘汰最旧文件）。
 * 所有操作都是 best-effort：损坏或写入失败一律按未命中处理，不影响同步。
 */
export interface BlobCacheAdapter {
  exists(path: string): Promise<boolean>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(path: string, data: ArrayBuffer): Promise<void>;
  mkdir?(path: string): Promise<void>;
  remove?(path: string): Promise<void>;
  list?(path: string): Promise<{ files: string[]; folders: string[] }>;
  stat?(path: string): Promise<{ size: number; mtime: number } | null>;
}

export const DEFAULT_MAX_CACHE_BYTES = 128 * 1024 * 1024;

const BLOB_ID_PATTERN = /^[0-9a-f]{32}$/;

export interface BlobCacheOptions {
  maxBytes?: number;
}

export class BlobCache {
  private readonly maxBytes: number;
  private totalBytes: number | null = null;

  constructor(
    private readonly adapter: BlobCacheAdapter,
    private readonly vaultDir: string,
    private readonly vaultId: string,
    options: BlobCacheOptions = {},
  ) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_CACHE_BYTES;
  }

  /** 缓存目录（vault 相对路径，/ 分隔）。 */
  dir(): string {
    return `${this.vaultDir.replace(/\/+$/, '')}/state/cache/${this.vaultId}`;
  }

  pathFor(blobId: string): string {
    return `${this.dir()}/${blobId}`;
  }

  /** 命中返回密文帧；未命中或读取失败返回 null。 */
  async get(blobId: string): Promise<Uint8Array | null> {
    if (!BLOB_ID_PATTERN.test(blobId)) return null;
    try {
      const path = this.pathFor(blobId);
      if (!(await this.adapter.exists(path))) return null;
      return new Uint8Array(await this.adapter.readBinary(path));
    } catch {
      return null;
    }
  }

  /** 写入缓存帧；超出容量上限时按 mtime 淘汰最旧文件。 */
  async put(blobId: string, bytes: Uint8Array): Promise<void> {
    if (!BLOB_ID_PATTERN.test(blobId) || bytes.byteLength === 0 || bytes.byteLength > this.maxBytes) return;
    try {
      const path = this.pathFor(blobId);
      if (!(await this.adapter.exists(path))) {
        if (this.adapter.mkdir && !(await this.adapter.exists(this.dir()))) {
          await this.adapter.mkdir(this.dir());
        }
      }
      const copy = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(copy).set(bytes);
      await this.adapter.writeBinary(path, copy);
      this.totalBytes = (this.totalBytes ?? 0) + bytes.byteLength;
      if (this.totalBytes > this.maxBytes) await this.prune();
    } catch {
      // 缓存只是优化：写入失败按未命中处理
    }
  }

  /** 清空缓存（解除配对时调用）。 */
  async clear(): Promise<void> {
    this.totalBytes = null;
    if (!this.adapter.list || !this.adapter.remove) return;
    try {
      const listed = await this.adapter.list(this.dir());
      for (const file of listed.files) {
        try {
          await this.adapter.remove(file);
        } catch {
          // 单个文件删不掉不影响其余清理
        }
      }
    } catch {
      // 目录不存在或不可列出
    }
  }

  private async prune(): Promise<void> {
    if (!this.adapter.list || !this.adapter.stat || !this.adapter.remove) return;
    const entries: { path: string; size: number; mtime: number }[] = [];
    try {
      const listed = await this.adapter.list(this.dir());
      for (const file of listed.files) {
        const st = await this.adapter.stat(file);
        if (!st) continue;
        entries.push({ path: file, size: st.size, mtime: st.mtime });
      }
    } catch {
      return;
    }
    entries.sort((a, b) => a.mtime - b.mtime);
    let total = entries.reduce((sum, e) => sum + e.size, 0);
    for (const entry of entries) {
      if (total <= this.maxBytes) break;
      try {
        await this.adapter.remove(entry.path);
        total -= entry.size;
      } catch {
        // 删不掉的跳过，下次再试
      }
    }
    this.totalBytes = total;
  }
}
