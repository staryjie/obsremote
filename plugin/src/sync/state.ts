/**
 * 本地同步状态：`<插件目录>/state/<vaultId>.json`，记录每个已同步文件的当前修订与内容 hash。
 * 不存口令/VDK；设备令牌仍在 data.json 里。状态文件损坏时拒绝同步，绝不静默重建。
 */
export interface FileState {
  path: string;
  rev: string;
  hash: string;
  size: number;
  mtimeMs: number;
}

export interface SyncState {
  schema: 1;
  vaultId: string;
  deviceId: string;
  deviceShortName: string;
  cursor: number;
  /** key = file_id */
  files: Record<string, FileState>;
}

/** 只依赖最小 adapter 面（Obsidian 的 DataAdapter 满足它），便于 vitest 用假实现。 */
export interface StateAdapter {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, data: string): Promise<void>;
  mkdir?(path: string): Promise<void>;
}

export function stateDirPath(vaultDir: string): string {
  return `${vaultDir.replace(/\/+$/, '')}/state`;
}

export function stateFilePath(vaultDir: string, vaultId: string): string {
  return `${stateDirPath(vaultDir)}/${vaultId}.json`;
}

function isFileState(raw: unknown): raw is FileState {
  const s = raw as Partial<FileState> | null;
  return (
    !!s &&
    typeof s.path === 'string' &&
    typeof s.rev === 'string' &&
    typeof s.hash === 'string' &&
    typeof s.size === 'number' &&
    typeof s.mtimeMs === 'number'
  );
}

function validateState(raw: unknown): SyncState {
  const s = raw as Partial<SyncState> | null;
  if (
    !s ||
    s.schema !== 1 ||
    typeof s.vaultId !== 'string' ||
    typeof s.deviceId !== 'string' ||
    typeof s.deviceShortName !== 'string' ||
    typeof s.cursor !== 'number' ||
    typeof s.files !== 'object' ||
    s.files === null
  ) {
    throw new Error('本地同步状态文件格式不合法');
  }
  const files: Record<string, FileState> = {};
  for (const [fileId, value] of Object.entries(s.files as Record<string, unknown>)) {
    if (!isFileState(value)) throw new Error(`本地同步状态条目损坏：${fileId}`);
    files[fileId] = value;
  }
  return {
    schema: 1,
    vaultId: s.vaultId,
    deviceId: s.deviceId,
    deviceShortName: s.deviceShortName,
    cursor: s.cursor,
    files,
  };
}

/** 读取状态：文件不存在返回 null；JSON 解析失败或结构不对则抛错（不静默重置）。 */
export async function loadState(
  adapter: StateAdapter,
  vaultDir: string,
  vaultId: string,
): Promise<SyncState | null> {
  const path = stateFilePath(vaultDir, vaultId);
  if (!(await adapter.exists(path))) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(await adapter.read(path));
  } catch {
    throw new Error(`本地同步状态文件损坏：${path}`);
  }
  return validateState(parsed);
}

/** 整文件写回状态（先确保 state 目录存在）。 */
export async function saveState(
  adapter: StateAdapter,
  vaultDir: string,
  vaultId: string,
  state: SyncState,
): Promise<void> {
  const dir = stateDirPath(vaultDir);
  if (adapter.mkdir && !(await adapter.exists(dir))) await adapter.mkdir(dir);
  await adapter.write(stateFilePath(vaultDir, vaultId), JSON.stringify(state));
}

/** 设备短名（用于冲突副本文件名与状态展示）：去空白与文件名非法字符，最多 8 字符。 */
export function deviceShortNameOf(deviceName: string, deviceId: string): string {
  const cleaned = deviceName
    .replace(/[\\/:*?"<>|]/g, '')
    .replace(/\s+/g, '')
    .slice(0, 8);
  return cleaned || `dev-${deviceId.slice(0, 4)}`;
}

/** 建立一个空状态（deviceShortName 由调用方计算）。 */
export function emptyState(vaultId: string, deviceId: string, deviceShortName: string): SyncState {
  return { schema: 1, vaultId, deviceId, deviceShortName, cursor: 0, files: {} };
}
