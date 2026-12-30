import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXCLUDES,
  allExcludes,
  globToRegExp,
  isExcluded,
  parseExcludes,
} from '../src/sync/exclude';

describe('parseExcludes', () => {
  it('按行与逗号切分、去空白、去空行、反斜杠归一', () => {
    const rules = parseExcludes('  a\\b\\c  \r\n\n*.log, notes/**, ./.trash/ ');
    expect(rules).toEqual(['a/b/c', '*.log', 'notes/**', '.trash/']);
  });

  it('去重且保序', () => {
    expect(parseExcludes('x\ny\nx\nz')).toEqual(['x', 'y', 'z']);
  });

  it('折叠重复斜杠', () => {
    expect(parseExcludes('a//b///c')).toEqual(['a/b/c']);
  });
});

describe('DEFAULT_EXCLUDES', () => {
  it('包含设计约定的默认规则', () => {
    expect([...DEFAULT_EXCLUDES]).toEqual(
      expect.arrayContaining([
        '.obsidian/workspace.json',
        '.obsidian/workspace-mobile.json',
        '.obsidian/cache',
        '.trash/',
        '.git/',
        'node_modules/',
        '.obsidian/plugins/obsremote/',
      ]),
    );
  });

  it('allExcludes 合并默认与用户规则', () => {
    const merged = allExcludes('*.tmp');
    expect(merged).toHaveLength(DEFAULT_EXCLUDES.length + 1);
    expect(merged[merged.length - 1]).toBe('*.tmp');
  });
});

describe('isExcluded', () => {
  const rules = allExcludes('*.tmp\n**/draft-*.md\nnotes/**\nlogs/?/x.txt\nsecret.md');

  it('默认排除生效', () => {
    expect(isExcluded('.obsidian/workspace.json', DEFAULT_EXCLUDES)).toBe(true);
    expect(isExcluded('.obsidian/workspace-mobile.json', DEFAULT_EXCLUDES)).toBe(true);
    expect(isExcluded('.obsidian/cache', DEFAULT_EXCLUDES)).toBe(true);
    expect(isExcluded('.obsidian/app.json', DEFAULT_EXCLUDES)).toBe(false);
  });

  it('目录规则按前缀匹配（含目录本身）', () => {
    expect(isExcluded('.trash/old.md', DEFAULT_EXCLUDES)).toBe(true);
    expect(isExcluded('.trash', DEFAULT_EXCLUDES)).toBe(true);
    expect(isExcluded('.git/objects/ab/cdef', DEFAULT_EXCLUDES)).toBe(true);
    expect(isExcluded('node_modules/pkg/index.js', DEFAULT_EXCLUDES)).toBe(true);
    expect(isExcluded('.obsidian/plugins/obsremote/main.js', DEFAULT_EXCLUDES)).toBe(true);
    expect(isExcluded('.obsidian/plugins/other/main.js', DEFAULT_EXCLUDES)).toBe(false);
  });

  it('`*` 不跨目录、`?` 单字符', () => {
    expect(isExcluded('a.tmp', rules)).toBe(true);
    expect(isExcluded('notes/a.tmp', rules)).toBe(true);
    expect(isExcluded('logs/a/x.txt', rules)).toBe(true);
    expect(isExcluded('logs/ab/x.txt', rules)).toBe(false);
  });

  it('`**` 跨目录', () => {
    expect(isExcluded('notes/draft-1.md', rules)).toBe(true);
    expect(isExcluded('notes/sub/draft-x.md', rules)).toBe(true);
    expect(isExcluded('notes/keep.md', rules)).toBe(true);
    expect(isExcluded('notes/sub/keep.md', rules)).toBe(true);
    expect(isExcluded('draft-1.md', rules)).toBe(true);
    expect(isExcluded('other/keep.md', rules)).toBe(false);
  });

  it('普通规则整路径锚定、大小写敏感', () => {
    expect(isExcluded('secret.md', rules)).toBe(true);
    expect(isExcluded('a/secret.md', rules)).toBe(false);
    expect(isExcluded('Secret.md', rules)).toBe(false);
  });

  it('大小写敏感', () => {
    expect(isExcluded('NOTES/x.md', rules)).toBe(false);
  });

  it('空路径不命中', () => {
    expect(isExcluded('', rules)).toBe(false);
  });

  it('globToRegExp 支持多段星号', () => {
    expect(globToRegExp('a/**/*.md').test('a/b/c/d.md')).toBe(true);
    expect(globToRegExp('a/**/*.md').test('a/d.md')).toBe(true);
    expect(globToRegExp('a/**/*.md').test('b/d.md')).toBe(false);
  });
});
