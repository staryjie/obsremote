import { describe, expect, it } from 'vitest';
import {
  conflictCopyPath,
  formatConflictTimestamp,
  sanitizeDeviceShortName,
  splitFileName,
} from '../src/sync/conflictNames';

const TS = new Date(2026, 11, 30, 13, 45, 9).getTime(); // 本地时间 2026-12-30 13:45:09
const STAMP = '20261230-134509';

describe('formatConflictTimestamp', () => {
  it('本地时区 YYYYMMDD-HHmmss', () => {
    expect(formatConflictTimestamp(TS)).toBe(STAMP);
    expect(formatConflictTimestamp(new Date(2026, 0, 2, 3, 4, 5).getTime())).toBe('20260102-030405');
  });
});

describe('sanitizeDeviceShortName', () => {
  it('非法字符换 -、去控制字符、截断 16 字符、空回退 dev', () => {
    expect(sanitizeDeviceShortName('my/laptop:2')).toBe('my-laptop-2');
    expect(sanitizeDeviceShortName('a\u0001b')).toBe('ab');
    expect(sanitizeDeviceShortName('abcdefghijklmnopqrstuvwxyz')).toBe('abcdefghijklmnop');
    expect(sanitizeDeviceShortName('')).toBe('dev');
    expect(sanitizeDeviceShortName('///')).toBe('---');
  });
});

describe('splitFileName', () => {
  it('拆目录、主干与扩展名', () => {
    expect(splitFileName('notes/a.md')).toEqual({ dir: 'notes/', stem: 'a', ext: 'md' });
    expect(splitFileName('a.md')).toEqual({ dir: '', stem: 'a', ext: 'md' });
    expect(splitFileName('dir.archive.tar.gz')).toEqual({ dir: '', stem: 'dir.archive.tar', ext: 'gz' });
    expect(splitFileName('LICENSE')).toEqual({ dir: '', stem: 'LICENSE', ext: '' });
    expect(splitFileName('.gitignore')).toEqual({ dir: '', stem: '.gitignore', ext: '' });
    expect(splitFileName('a.')).toEqual({ dir: '', stem: 'a.', ext: '' });
  });
});

describe('conflictCopyPath', () => {
  it('基本命名：同目录、原名 + .conflict-时间戳-设备.扩展名', () => {
    expect(conflictCopyPath('notes/a.md', TS, 'laptop', new Set())).toBe(
      'notes/a.conflict-20261230-134509-laptop.md',
    );
    expect(conflictCopyPath('a.md', TS, 'dev', new Set())).toBe(`a.conflict-${STAMP}-dev.md`);
  });

  it('无扩展名、点开头文件不加扩展名', () => {
    expect(conflictCopyPath('LICENSE', TS, 'laptop', new Set())).toBe(
      `LICENSE.conflict-${STAMP}-laptop`,
    );
    expect(conflictCopyPath('docs/.gitignore', TS, 'laptop', new Set())).toBe(
      `docs/.gitignore.conflict-${STAMP}-laptop`,
    );
  });

  it('重名追加 -2、-3', () => {
    const first = conflictCopyPath('a.md', TS, 'laptop', new Set());
    expect(first).toBe(`a.conflict-${STAMP}-laptop.md`);
    const taken = new Set([first]);
    const second = conflictCopyPath('a.md', TS, 'laptop', taken);
    expect(second).toBe(`a.conflict-${STAMP}-laptop-2.md`);
    taken.add(second);
    expect(conflictCopyPath('a.md', TS, 'laptop', taken)).toBe(`a.conflict-${STAMP}-laptop-3.md`);
  });

  it('设备名清洗后参与命名，空设备名回退 dev', () => {
    expect(conflictCopyPath('a.md', TS, 'my/laptop', new Set())).toBe(
      `a.conflict-${STAMP}-my-laptop.md`,
    );
    expect(conflictCopyPath('a.md', TS, '', new Set())).toBe(`a.conflict-${STAMP}-dev.md`);
  });

  it('超长文件名主干被截断到 200 字符以内', () => {
    const stem = '长'.repeat(300);
    const result = conflictCopyPath(`${stem}.md`, TS, 'laptop', new Set());
    const base = result.split('/').pop()!;
    expect(base.length).toBeLessThanOrEqual(200);
    expect(base.endsWith(`.conflict-${STAMP}-laptop.md`)).toBe(true);
    expect(base.startsWith('长'.repeat(10))).toBe(true);
  });

  it('多层目录保留原目录', () => {
    expect(conflictCopyPath('a/b/c/d.md', TS, 'dev', new Set())).toBe(
      `a/b/c/d.conflict-${STAMP}-dev.md`,
    );
  });
});
