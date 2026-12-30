import { describe, expect, it } from 'vitest';
import {
  buildHistoryEntry,
  buildUnavailableEntry,
  formatSize,
  formatTime,
  nextCursor,
  pageHasMore,
  shortDevice,
} from '../src/history/model';
import type { RevisionInfo } from '../src/remote/api';

export function makeRevision(overrides: Partial<RevisionInfo> = {}): RevisionInfo {
  return {
    revId: 'rev-1',
    fileId: 'file-1',
    deviceId: 'device-aaaa1111',
    createdAt: Date.UTC(2026, 11, 30, 6, 5),
    seq: 10,
    blobId: 'blob-1',
    manifestBlobId: 'manifest-1',
    ciphertextBytes: 512,
    parents: [],
    ...overrides,
  };
}

const ctxOf = (overrides: Partial<{ heads: { revId: string }[]; localDeviceId: string; currentPath?: string }> = {}) => ({
  heads: [{ revId: 'rev-1' }],
  localDeviceId: 'device-aaaa1111',
  currentPath: 'notes/a.md',
  ...overrides,
});

describe('buildHistoryEntry', () => {
  it('从 manifest 取 size/path/deleted，并标记当前 head', () => {
    const rev = makeRevision();
    const entry = buildHistoryEntry(rev, { path: 'notes/a.md', size: 1234, deleted: false }, ctxOf());
    expect(entry).toMatchObject({
      revId: 'rev-1',
      fileId: 'file-1',
      size: 1234,
      path: 'notes/a.md',
      deleted: false,
      current: true,
      available: true,
      pathChanged: false,
      isLocalDevice: true,
      deviceShort: 'device-a',
      blobId: 'blob-1',
      manifestBlobId: 'manifest-1',
      ciphertextBytes: 512,
      parents: [],
    });
    expect(entry.manifestError).toBeUndefined();
  });

  it('非 head 修订 current=false', () => {
    const entry = buildHistoryEntry(
      makeRevision({ revId: 'rev-old', seq: 5 }),
      { path: 'notes/a.md', size: 1, deleted: false },
      ctxOf({ heads: [{ revId: 'rev-1' }] }),
    );
    expect(entry.current).toBe(false);
  });

  it('pathChanged：历史路径与当前路径不同才为 true', () => {
    const changed = buildHistoryEntry(makeRevision(), { path: 'notes/old.md', size: 1, deleted: false }, ctxOf());
    expect(changed.pathChanged).toBe(true);
    const unknown = buildHistoryEntry(
      makeRevision(),
      { path: 'notes/old.md', size: 1, deleted: false },
      ctxOf({ currentPath: undefined }),
    );
    expect(unknown.pathChanged).toBe(false);
  });

  it('deleted 来自 manifest；墓碑 head 仍算 current', () => {
    const rev = makeRevision({ blobId: null });
    const entry = buildHistoryEntry(rev, { path: 'notes/a.md', size: 0, deleted: true }, ctxOf());
    expect(entry.deleted).toBe(true);
    expect(entry.current).toBe(true);
    expect(entry.size).toBe(0);
  });

  it('其他设备不标本机', () => {
    const entry = buildHistoryEntry(
      makeRevision({ deviceId: 'device-bbbb2222' }),
      { path: 'notes/a.md', size: 1, deleted: false },
      ctxOf(),
    );
    expect(entry.isLocalDevice).toBe(false);
    expect(entry.deviceShort).toBe('device-b');
  });

  it('parents 被复制，不共享引用', () => {
    const parents = ['p1', 'p2'];
    const entry = buildHistoryEntry(
      makeRevision({ parents }),
      { path: 'notes/a.md', size: 1, deleted: false },
      ctxOf(),
    );
    parents.push('p3');
    expect(entry.parents).toEqual(['p1', 'p2']);
  });
});

describe('buildUnavailableEntry', () => {
  it('manifest 不可用时 available=false 并带原因，字段回退到 rev', () => {
    const rev = makeRevision({ seq: 7, parents: ['p1'] });
    const entry = buildUnavailableEntry(rev, ctxOf({ heads: [{ revId: 'rev-1' }] }), 'manifest_missing');
    expect(entry).toMatchObject({
      available: false,
      manifestError: 'manifest_missing',
      seq: 7,
      size: 512,
      path: '',
      pathChanged: false,
      deleted: false,
      current: true,
      parents: ['p1'],
    });
  });
});

describe('formatTime', () => {
  it('本地时区 YYYY-MM-DD HH:mm 并补零', () => {
    const local = new Date(2026, 0, 2, 3, 4, 59).getTime();
    expect(formatTime(local)).toBe('2026-01-02 03:04');
    const local2 = new Date(2026, 11, 30, 14, 5).getTime();
    expect(formatTime(local2)).toBe('2026-12-30 14:05');
  });
});

describe('formatSize', () => {
  it('0 与非法值 → 0 B', () => {
    expect(formatSize(0)).toBe('0 B');
    expect(formatSize(-5)).toBe('0 B');
    expect(formatSize(Number.NaN)).toBe('0 B');
  });

  it('字节与 KiB/MiB/GiB', () => {
    expect(formatSize(512)).toBe('512 B');
    expect(formatSize(1023)).toBe('1023 B');
    expect(formatSize(1024)).toBe('1.0 KiB');
    expect(formatSize(12600)).toBe('12.3 KiB');
    expect(formatSize(5 * 1024 * 1024)).toBe('5.0 MiB');
    expect(formatSize(2.5 * 1024 * 1024 * 1024)).toBe('2.5 GiB');
    expect(formatSize(4096 * 1024 * 1024 * 1024)).toBe('4096.0 GiB');
  });
});

describe('shortDevice', () => {
  it('取前 8 位，空值为未知', () => {
    expect(shortDevice('abcdefgh12345')).toBe('abcdefgh');
    expect(shortDevice('abc')).toBe('abc');
    expect(shortDevice('')).toBe('未知');
    expect(shortDevice('   ')).toBe('未知');
  });
});

describe('nextCursor / pageHasMore', () => {
  it('空页 → null；否则取最后一条的 seq', () => {
    expect(nextCursor([])).toBeNull();
    expect(nextCursor([{ seq: 20 }, { seq: 15 }, { seq: 11 }])).toBe(11);
  });

  it('满 limit 表示还有更多，不足则到底', () => {
    expect(pageHasMore([1, 2, 3], 3)).toBe(true);
    expect(pageHasMore([1, 2], 3)).toBe(false);
    expect(pageHasMore([], 20)).toBe(false);
  });
});
