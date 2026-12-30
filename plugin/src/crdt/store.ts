import type { VaultIo } from '../sync/vaultIo';

/**
 * 本地 CRDT 状态（M8）：
 * - `<插件目录>/state/crdt/<vaultId>/index.json`：每个 file_id 的游标、快照信息与计数器
 * - `<插件目录>/state/crdt/<vaultId>/<fileId>.bin`：Y.Doc 全量状态字节
 * index 损坏/结构不对时抛错（由 coordinator 当作无本地状态重建并提示一次）。
 */
export interface CrdtFileState {
  /** 已应用的本文件 doc_update 最大 seq（游标） */
  cursor: number;
  /** 当前生效快照（初始化快照或最近一次压缩快照） */
  snapshotId: string | null;
  /** 该快照 coveredSeq */
  coveredSeq: number;
  /** 自上次快照以来的 update 条数与明文累计字节（触发压缩用） */
  updatesSinceSnapshot: number;
  bytesSinceSnapshot: number;
  /** 首次初始化时间（ms） */
  initializedAt: number;
  /** 该文件被排除/停用时的标记（保留 doc 字节，停止同步） */
  disabled?: boolean;
}

export interface CrdtIndex {
  schema: 1;
  vaultId: string;
  /** key = file_id */
  files: Record<string, CrdtFileState>;
}

export function crdtDirPath(vaultDir: string, vaultId: string): string {
  return `${vaultDir.replace(/\/+$/, '')}/state/crdt/${vaultId}`;
}

export function crdtIndexPath(vaultDir: string, vaultId: string): string {
  return `${crdtDirPath(vaultDir, vaultId)}/index.json`;
}

export function crdtDocPath(vaultDir: string, vaultId: string, fileId: string): string {
  return `${crdtDirPath(vaultDir, vaultId)}/${fileId}.bin`;
}

function isFileState(raw: unknown): raw is CrdtFileState {
  const s = raw as Partial<CrdtFileState> | null;
  return (
    !!s &&
    typeof s.cursor === 'number' &&
    (s.snapshotId === null || typeof s.snapshotId === 'string') &&
    typeof s.coveredSeq === 'number' &&
    typeof s.updatesSinceSnapshot === 'number' &&
    typeof s.bytesSinceSnapshot === 'number' &&
    typeof s.initializedAt === 'number' &&
    (s.disabled === undefined || typeof s.disabled === 'boolean')
  );
}

function validateIndex(raw: unknown, vaultId: string): CrdtIndex {
  const idx = raw as Partial<CrdtIndex> | null;
  if (
    !idx ||
    idx.schema !== 1 ||
    idx.vaultId !== vaultId ||
    typeof idx.files !== 'object' ||
    idx.files === null
  ) {
    throw new Error('本地协同状态文件格式不合法');
  }
  const files: Record<string, CrdtFileState> = {};
  for (const [fileId, value] of Object.entries(idx.files as Record<string, unknown>)) {
    if (!isFileState(value)) throw new Error(`本地协同状态条目损坏：${fileId}`);
    files[fileId] = {
      cursor: value.cursor,
      snapshotId: value.snapshotId,
      coveredSeq: value.coveredSeq,
      updatesSinceSnapshot: value.updatesSinceSnapshot,
      bytesSinceSnapshot: value.bytesSinceSnapshot,
      initializedAt: value.initializedAt,
      ...(value.disabled === undefined ? {} : { disabled: value.disabled }),
    };
  }
  return { schema: 1, vaultId, files };
}

export function emptyCrdtIndex(vaultId: string): CrdtIndex {
  return { schema: 1, vaultId, files: {} };
}

/** 读取 index：不存在 → null；损坏/结构不对 → 抛错（不静默重置）。 */
export async function loadCrdtIndex(io: VaultIo, vaultDir: string, vaultId: string): Promise<CrdtIndex | null> {
  const path = crdtIndexPath(vaultDir, vaultId);
  if (!(await io.exists(path))) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(await io.read(path)));
  } catch {
    throw new Error(`本地协同状态文件损坏：${path}`);
  }
  return validateIndex(parsed, vaultId);
}

export async function saveCrdtIndex(io: VaultIo, vaultDir: string, vaultId: string, index: CrdtIndex): Promise<void> {
  await io.write(crdtIndexPath(vaultDir, vaultId), new TextEncoder().encode(JSON.stringify(index)));
}

/** 读取某文件 Y.Doc 状态字节：不存在 → null。 */
export async function loadCrdtDocBytes(io: VaultIo, vaultDir: string, vaultId: string, fileId: string): Promise<Uint8Array | null> {
  const path = crdtDocPath(vaultDir, vaultId, fileId);
  if (!(await io.exists(path))) return null;
  return io.read(path);
}

export async function saveCrdtDocBytes(
  io: VaultIo,
  vaultDir: string,
  vaultId: string,
  fileId: string,
  bytes: Uint8Array,
): Promise<void> {
  await io.write(crdtDocPath(vaultDir, vaultId, fileId), bytes);
}

/** 删除某文件的 doc 字节（index 条目由调用方处理）。 */
export async function removeCrdtDoc(io: VaultIo, vaultDir: string, vaultId: string, fileId: string): Promise<void> {
  const path = crdtDocPath(vaultDir, vaultId, fileId);
  if (await io.exists(path)) await io.remove(path);
}
