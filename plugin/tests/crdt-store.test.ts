import { describe, expect, it } from 'vitest';
import type { DirEntry, VaultIo } from '../src/sync/vaultIo';
import {
  crdtDocPath,
  crdtIndexPath,
  emptyCrdtIndex,
  loadCrdtDocBytes,
  loadCrdtIndex,
  removeCrdtDoc,
  saveCrdtDocBytes,
  saveCrdtIndex,
  type CrdtFileState,
  type CrdtIndex,
} from '../src/crdt/store';

const enc = new TextEncoder();

/** 内存版 VaultIo（只实现 crdt 状态读写用到的部分）。 */
function memoryIo(): VaultIo & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    async list(): Promise<DirEntry[]> {
      return [];
    },
    async exists(path: string): Promise<boolean> {
      return files.has(path);
    },
    async read(path: string): Promise<Uint8Array> {
      const bytes = files.get(path);
      if (!bytes) throw new Error(`文件不存在：${path}`);
      return bytes;
    },
    async write(path: string, bytes: Uint8Array): Promise<void> {
      files.set(path, bytes.slice());
    },
    async remove(path: string): Promise<void> {
      files.delete(path);
    },
    async rename(oldPath: string, newPath: string): Promise<void> {
      const bytes = files.get(oldPath);
      if (!bytes) throw new Error(`文件不存在：${oldPath}`);
      files.delete(oldPath);
      files.set(newPath, bytes);
    },
    async stat(): Promise<DirEntry | null> {
      return null;
    },
  };
}

const fileState = (overrides: Partial<CrdtFileState> = {}): CrdtFileState => ({
  cursor: 12,
  snapshotId: 'snap-1',
  coveredSeq: 10,
  updatesSinceSnapshot: 2,
  bytesSinceSnapshot: 128,
  initializedAt: 1700000000000,
  ...overrides,
});

describe('crdt local store', () => {
  const vaultDir = '.obsidian/plugins/obsremote';
  const vaultId = 'vault-1';

  it('loads null for missing index and round-trips index content', async () => {
    const io = memoryIo();
    expect(await loadCrdtIndex(io, vaultDir, vaultId)).toBeNull();
    expect(await loadCrdtDocBytes(io, vaultDir, vaultId, 'f1')).toBeNull();

    const index: CrdtIndex = {
      schema: 1,
      vaultId,
      files: { f1: fileState(), f2: fileState({ cursor: 0, snapshotId: null, coveredSeq: 0, disabled: true }) },
    };
    await saveCrdtIndex(io, vaultDir, vaultId, index);
    expect(await loadCrdtIndex(io, vaultDir, vaultId)).toEqual(index);
    expect(io.files.has(crdtIndexPath(vaultDir, vaultId))).toBe(true);
  });

  it('throws for corrupt JSON and invalid schema entries instead of silently resetting', async () => {
    const io = memoryIo();
    io.files.set(crdtIndexPath(vaultDir, vaultId), enc.encode('{not json'));
    await expect(loadCrdtIndex(io, vaultDir, vaultId)).rejects.toThrow(/损坏/);

    io.files.set(crdtIndexPath(vaultDir, vaultId), enc.encode(JSON.stringify({ schema: 2, vaultId, files: {} })));
    await expect(loadCrdtIndex(io, vaultDir, vaultId)).rejects.toThrow(/格式不合法/);

    io.files.set(
      crdtIndexPath(vaultDir, vaultId),
      enc.encode(JSON.stringify({ schema: 1, vaultId, files: { f1: { cursor: 'x' } } })),
    );
    await expect(loadCrdtIndex(io, vaultDir, vaultId)).rejects.toThrow(/条目损坏：f1/);

    io.files.set(crdtIndexPath(vaultDir, vaultId), enc.encode(JSON.stringify({ schema: 1, vaultId: 'other', files: {} })));
    await expect(loadCrdtIndex(io, vaultDir, vaultId)).rejects.toThrow(/格式不合法/);
  });

  it('saves, loads and removes doc bytes under the per-vault crdt directory', async () => {
    const io = memoryIo();
    const bytes = new Uint8Array([1, 2, 3, 250]);
    await saveCrdtDocBytes(io, vaultDir, vaultId, 'f1', bytes);
    expect(io.files.has(crdtDocPath(vaultDir, vaultId, 'f1'))).toBe(true);
    expect(crdtDocPath(vaultDir, vaultId, 'f1')).toBe(`${vaultDir}/state/crdt/${vaultId}/f1.bin`);
    expect(await loadCrdtDocBytes(io, vaultDir, vaultId, 'f1')).toEqual(bytes);
    await removeCrdtDoc(io, vaultDir, vaultId, 'f1');
    expect(await loadCrdtDocBytes(io, vaultDir, vaultId, 'f1')).toBeNull();
    await removeCrdtDoc(io, vaultDir, vaultId, 'f1'); // 幂等
  });

  it('emptyCrdtIndex starts with no files', () => {
    expect(emptyCrdtIndex(vaultId)).toEqual({ schema: 1, vaultId, files: {} });
  });
});
