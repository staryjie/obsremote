/**
 * vault 相对路径的安全校验：manifest 来自远端（即使已认证，也算外部输入），
 * 落地前必须保证路径不会逃出 vault 根目录。
 */
export function isSafeVaultPath(path: string): boolean {
  if (!path) return false;
  if (path.length > 1024) return false;
  if (path.includes('\0')) return false;
  if (path.startsWith('/') || path.includes('\\')) return false;
  if (/^[A-Za-z]:/.test(path)) return false;
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return false;
  }
  return true;
}

/** 返回路径的各级父目录（不含文件名），例如 `a/b/c.md` → `['a', 'a/b']`。 */
export function parentDirs(path: string): string[] {
  const parts = path.split('/');
  const dirs: string[] = [];
  let acc = '';
  for (let i = 0; i < parts.length - 1; i++) {
    acc = acc ? `${acc}/${parts[i]}` : parts[i];
    dirs.push(acc);
  }
  return dirs;
}

/** 取路径最后一段（文件名/目录名）。 */
export function baseName(path: string): string {
  const idx = path.lastIndexOf('/');
  return idx === -1 ? path : path.slice(idx + 1);
}
