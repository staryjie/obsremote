import { describe, expect, it } from 'vitest';
import { baseName, isSafeVaultPath, parentDirs } from '../src/sync/paths';

describe('isSafeVaultPath', () => {
  it('接受普通相对路径', () => {
    expect(isSafeVaultPath('notes/a.md')).toBe(true);
    expect(isSafeVaultPath('a')).toBe(true);
    expect(isSafeVaultPath('.obsidian/app.json')).toBe(true);
    expect(isSafeVaultPath('目录/笔记.md')).toBe(true);
  });

  it('拒绝空路径与过长路径', () => {
    expect(isSafeVaultPath('')).toBe(false);
    expect(isSafeVaultPath('a'.repeat(1025))).toBe(false);
    expect(isSafeVaultPath('a'.repeat(1024))).toBe(true);
  });

  it('拒绝绝对路径与盘符', () => {
    expect(isSafeVaultPath('/etc/passwd')).toBe(false);
    expect(isSafeVaultPath('C:/x.md')).toBe(false);
    expect(isSafeVaultPath('C:x.md')).toBe(false);
    expect(isSafeVaultPath('a\\b.md')).toBe(false);
  });

  it('拒绝 . 与 .. 段、空段与 NUL', () => {
    expect(isSafeVaultPath('../x.md')).toBe(false);
    expect(isSafeVaultPath('a/../b.md')).toBe(false);
    expect(isSafeVaultPath('a/./b.md')).toBe(false);
    expect(isSafeVaultPath('a//b.md')).toBe(false);
    expect(isSafeVaultPath('a/')).toBe(false);
    expect(isSafeVaultPath('/a')).toBe(false);
    expect(isSafeVaultPath('a\0b')).toBe(false);
  });
});

describe('parentDirs', () => {
  it('返回各级父目录', () => {
    expect(parentDirs('a/b/c.md')).toEqual(['a', 'a/b']);
    expect(parentDirs('a.md')).toEqual([]);
    expect(parentDirs('a/b/c/d.txt')).toEqual(['a', 'a/b', 'a/b/c']);
  });
});

describe('baseName', () => {
  it('取最后一段', () => {
    expect(baseName('a/b/c.md')).toBe('c.md');
    expect(baseName('c.md')).toBe('c.md');
  });
});
