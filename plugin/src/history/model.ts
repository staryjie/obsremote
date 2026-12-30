import type { RevisionInfo } from '../remote/api';

/** 历史行需要的 manifest 字段（Manifest 结构上可赋值给它，避免与 engine 循环引用）。 */
export interface HistoryManifest {
  path: string;
  size: number;
  deleted: boolean;
}

export interface HistoryEntry {
  revId: string;
  fileId: string;
  deviceId: string;
  deviceShort: string;
  isLocalDevice: boolean;
  createdAt: number;
  seq: number;
  size: number;
  path: string;
  pathChanged: boolean;
  deleted: boolean;
  current: boolean;
  available: boolean;
  manifestError?: string;
  parents: string[];
  blobId: string | null;
  manifestBlobId: string;
  ciphertextBytes: number;
}

export interface HistoryContext {
  /** 该 fileId 当前全部 head 修订（含墓碑）。 */
  heads: readonly Pick<RevisionInfo, 'revId'>[];
  localDeviceId: string;
  /** 文件当前路径；提供时用于判断历史路径是否已变化。 */
  currentPath?: string;
}

function baseOf(rev: RevisionInfo, ctx: HistoryContext): Omit<HistoryEntry, 'available'> {
  return {
    revId: rev.revId,
    fileId: rev.fileId,
    deviceId: rev.deviceId,
    deviceShort: shortDevice(rev.deviceId),
    isLocalDevice: rev.deviceId === ctx.localDeviceId,
    createdAt: rev.createdAt,
    seq: rev.seq,
    size: rev.ciphertextBytes,
    path: '',
    pathChanged: false,
    deleted: false,
    current: ctx.heads.some((h) => h.revId === rev.revId),
    parents: [...rev.parents],
    blobId: rev.blobId,
    manifestBlobId: rev.manifestBlobId,
    ciphertextBytes: rev.ciphertextBytes,
  };
}

export function buildHistoryEntry(rev: RevisionInfo, manifest: HistoryManifest, ctx: HistoryContext): HistoryEntry {
  return {
    ...baseOf(rev, ctx),
    size: manifest.size,
    path: manifest.path,
    pathChanged: ctx.currentPath !== undefined && manifest.path !== ctx.currentPath,
    deleted: manifest.deleted,
    available: true,
  };
}

export function buildUnavailableEntry(rev: RevisionInfo, ctx: HistoryContext, reason: string): HistoryEntry {
  return {
    ...baseOf(rev, ctx),
    available: false,
    manifestError: reason,
  };
}

/** 本地时区 `YYYY-MM-DD HH:mm`。 */
export function formatTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 0 → `0 B`；<1024 → `n B`；否则 KiB/MiB/GiB 保留 1 位小数。 */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  const units = ['KiB', 'MiB', 'GiB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit]}`;
}

/** 设备短 ID：前 8 位，空值显示「未知」。 */
export function shortDevice(deviceId: string): string {
  const trimmed = deviceId.trim();
  if (trimmed.length === 0) return '未知';
  return trimmed.slice(0, 8);
}

/** 修订按 seq 降序排列时，下一页的 `before` 游标。 */
export function nextCursor(revs: readonly Pick<RevisionInfo, 'seq'>[]): number | null {
  if (revs.length === 0) return null;
  return revs[revs.length - 1].seq;
}

/** 本页是否还有更多（不足 limit 即到底）。 */
export function pageHasMore(revs: readonly unknown[], limit: number): boolean {
  return revs.length >= limit;
}
