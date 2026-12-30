/**
 * 同步排除规则：默认规则 + 用户自定义 glob（按行/逗号分隔）。
 * 语义与 M2 设计一致：结尾 `/` 的目录规则按前缀匹配；其余 glob 中
 * `**` 跨目录（`.*`）、`*` 不跨目录（`[^/]*`）、`?` 单个非斜杠字符，整路径锚定，大小写敏感。
 */
export const DEFAULT_EXCLUDES: readonly string[] = [
  '.obsidian/workspace.json',
  '.obsidian/workspace-mobile.json',
  '.obsidian/cache',
  '.trash/',
  '.git/',
  'node_modules/',
  '.obsidian/plugins/obsremote/',
];

/** 把多行（或逗号分隔）的规则文本解析成规则数组：去空白、去空行、去重、反斜杠归一。 */
export function parseExcludes(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n|,/)) {
    let rule = raw.trim().replace(/\\/g, '/');
    if (!rule) continue;
    rule = rule.replace(/^(\.\/)+/, '').replace(/\/{2,}/g, '/');
    if (!rule) continue;
    if (!seen.has(rule)) {
      seen.add(rule);
      out.push(rule);
    }
  }
  return out;
}

function escapeRegExp(ch: string): string {
  return /[.+^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/**
 * glob → 锚定正则规则：
 * - 双星号后紧跟斜杠：匹配零级或多级目录前缀
 * - 单独双星号：匹配任意字符（可跨目录）
 * - 单星号：不跨目录；问号：单个非斜杠字符
 */
export function globToRegExp(pattern: string): RegExp {
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        i++;
        if (pattern[i + 1] === '/') {
          re += '(?:.*/)?';
          i++;
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if (ch === '?') {
      re += '[^/]';
    } else {
      re += escapeRegExp(ch);
    }
  }
  re += '$';
  return new RegExp(re);
}

/** 判断 vault 相对路径（`/` 分隔、无前导斜杠）是否命中任一规则。 */
export function isExcluded(path: string, patterns: readonly string[]): boolean {
  if (!path) return false;
  for (const pattern of patterns) {
    if (!pattern) continue;
    if (pattern.endsWith('/')) {
      // 目录规则：该目录本身或目录下的任意文件
      const dir = pattern.replace(/\/+$/, '');
      if (path === dir || path.startsWith(`${dir}/`)) return true;
    } else if (globToRegExp(pattern).test(path)) {
      return true;
    }
  }
  return false;
}

/** 默认规则 + 用户规则（用户规则在后、顺序保留）。 */
export function allExcludes(userText: string): string[] {
  return [...DEFAULT_EXCLUDES, ...parseExcludes(userText)];
}
