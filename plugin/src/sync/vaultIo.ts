import { App, TAbstractFile, TFile, normalizePath } from 'obsidian';
import { parentDirs } from './paths';

/** 同步引擎使用的 vault 文件系统抽象（可注入假实现做引擎测试）。 */
export interface DirEntry {
  /** vault 相对路径，`/` 分隔、无前导斜杠 */
  path: string;
  size: number;
  mtimeMs: number;
}

export interface VaultIo {
  /** 递归列出 vault 内全部文件（含隐藏目录），排除规则由调用方决定 */
  list(): Promise<DirEntry[]>;
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<Uint8Array>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  remove(path: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  stat(path: string): Promise<DirEntry | null>;
}

function toBytes(buffer: ArrayBuffer): Uint8Array {
  return new Uint8Array(buffer);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

/** Obsidian 实现：隐藏文件（.obsidian 等）走 adapter，普通笔记尽量走 vault 索引 API。 */
export function createObsidianVaultIo(app: App): VaultIo {
  const vault = app.vault;
  const adapter = vault.adapter;

  const statOf = async (path: string): Promise<DirEntry | null> => {
    const stat = await adapter.stat(normalizePath(path));
    if (!stat || stat.type !== 'file') return null;
    return { path, size: stat.size, mtimeMs: stat.mtime };
  };

  const ensureParents = async (path: string): Promise<void> => {
    for (const dir of parentDirs(path)) {
      const normalized = normalizePath(dir);
      if (!(await adapter.exists(normalized))) await adapter.mkdir(normalized);
    }
  };

  const listDir = async (dir: string, out: DirEntry[]): Promise<void> => {
    const listed = await adapter.list(normalizePath(dir));
    for (const folder of listed.folders) {
      await listDir(folder, out);
    }
    for (const file of listed.files) {
      const entry = await statOf(file);
      if (entry) out.push(entry);
    }
  };

  return {
    async list(): Promise<DirEntry[]> {
      const out: DirEntry[] = [];
      await listDir('', out);
      return out;
    },

    async exists(path: string): Promise<boolean> {
      return adapter.exists(normalizePath(path));
    },

    async read(path: string): Promise<Uint8Array> {
      const abstract = vault.getAbstractFileByPath(path);
      if (abstract instanceof TFile) {
        return toBytes(await vault.readBinary(abstract));
      }
      if (await adapter.exists(normalizePath(path))) {
        return toBytes(await adapter.readBinary(normalizePath(path)));
      }
      throw new Error(`文件不存在：${path}`);
    },

    async write(path: string, bytes: Uint8Array): Promise<void> {
      const normalized = normalizePath(path);
      const abstract: TAbstractFile | null = vault.getAbstractFileByPath(path);
      const buffer = toArrayBuffer(bytes);
      if (abstract instanceof TFile) {
        await vault.modifyBinary(abstract, buffer);
        return;
      }
      await ensureParents(path);
      if (await adapter.exists(normalized)) {
        await adapter.writeBinary(normalized, buffer);
        return;
      }
      try {
        await vault.createBinary(path, buffer);
      } catch {
        // 隐藏目录（.obsidian 等）不在 vault 索引内，退回到原始 adapter 写入
        await adapter.writeBinary(normalized, buffer);
      }
    },

    async remove(path: string): Promise<void> {
      const abstract = vault.getAbstractFileByPath(path);
      if (abstract instanceof TFile) {
        try {
          await vault.trash(abstract, true);
        } catch {
          await vault.delete(abstract);
        }
        return;
      }
      const normalized = normalizePath(path);
      if (await adapter.exists(normalized)) await adapter.remove(normalized);
    },

    async rename(oldPath: string, newPath: string): Promise<void> {
      const abstract = vault.getAbstractFileByPath(oldPath);
      if (abstract instanceof TFile) {
        await ensureParents(newPath);
        await vault.rename(abstract, newPath);
        return;
      }
      const from = normalizePath(oldPath);
      if (await adapter.exists(from)) {
        await ensureParents(newPath);
        await adapter.rename(from, normalizePath(newPath));
      }
    },

    stat(path: string): Promise<DirEntry | null> {
      return statOf(path);
    },
  };
}
