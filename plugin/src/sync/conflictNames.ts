/** 冲突副本命名工具：`<原名>.conflict-YYYYMMDD-HHmmss-<设备短名>.<扩展名>`。 */

const INVALID_NAME_CHARS = /[\\/:*?"<>|]/g;
const MAX_SEGMENT_LENGTH = 200;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** 本地时区的时间戳，格式 `YYYYMMDD-HHmmss`。 */
export function formatConflictTimestamp(nowMs: number): string {
  const d = new Date(nowMs);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(
    d.getMinutes(),
  )}${pad2(d.getSeconds())}`;
}

/** 设备短名清洗：非法文件名字符换成 `-`，去掉控制字符，截断到 16 字符；为空回退 `dev`。 */
export function sanitizeDeviceShortName(name: string): string {
  const cleaned = name
    .replace(INVALID_NAME_CHARS, '-')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 16);
  return cleaned === '' ? 'dev' : cleaned;
}

interface SplitPath {
  dir: string;
  stem: string;
  ext: string;
}

/** 拆成目录（带尾部 `/`）、文件名主干、扩展名（带点）；点开头的文件名/无扩展名按无扩展名处理。 */
export function splitFileName(path: string): SplitPath {
  const slash = path.lastIndexOf('/');
  const dir = slash >= 0 ? path.slice(0, slash + 1) : '';
  const base = path.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) {
    return { dir, stem: base, ext: '' };
  }
  return { dir, stem: base.slice(0, dot), ext: base.slice(dot + 1) };
}

function buildCandidate(part: SplitPath, timestamp: string, device: string, index: number): string {
  const suffix = index <= 1 ? `conflict-${timestamp}-${device}` : `conflict-${timestamp}-${device}-${index}`;
  const tail = `.${suffix}`;
  const extPart = part.ext ? `.${part.ext}` : '';
  const budget = Math.max(1, MAX_SEGMENT_LENGTH - tail.length - extPart.length);
  const stem = part.stem.length > budget ? part.stem.slice(0, budget) : part.stem;
  return `${part.dir}${stem}${tail}${extPart}`;
}

/**
 * 生成冲突副本路径：与原文件同目录，重名（taken 命中）时在设备短名后追加 `-2`、`-3`…
 * taken 传入当前已知的全部路径（本地 + 远端 + 本轮已生成）。
 */
export function conflictCopyPath(
  originalPath: string,
  nowMs: number,
  deviceShortName: string,
  taken: ReadonlySet<string>,
): string {
  const timestamp = formatConflictTimestamp(nowMs);
  const device = sanitizeDeviceShortName(deviceShortName);
  const part = splitFileName(originalPath);
  for (let index = 1; ; index += 1) {
    const candidate = buildCandidate(part, timestamp, device, index);
    if (!taken.has(candidate)) return candidate;
  }
}
