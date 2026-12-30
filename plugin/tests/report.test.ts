import { describe, expect, it } from 'vitest';
import type { SyncReport } from '../src/sync/engine';
import { describeSyncReport, syncNoticeDuration } from '../src/sync/report';

function reportWith(overrides: Partial<SyncReport>): SyncReport {
  return {
    uploaded: 0,
    downloaded: 0,
    deletedLocal: 0,
    deletedRemote: 0,
    merged: 0,
    copies: [],
    conflicts: [],
    skipped: [],
    ...overrides,
  };
}

describe('同步结果文案', () => {
  it('首行计数，merged>0 才追加合并数', () => {
    const plain = describeSyncReport(reportWith({ uploaded: 2, downloaded: 1 }));
    expect(plain.split('\n')[0]).toBe('obsremote: 同步完成：上传 2 · 下载 1 · 本地删除 0 · 远端删除 0');
    const merged = describeSyncReport(reportWith({ uploaded: 1, merged: 1 }));
    expect(merged.split('\n')[0]).toBe(
      'obsremote: 同步完成：上传 1 · 下载 0 · 本地删除 0 · 远端删除 0 · 合并 1',
    );
  });

  it('冲突副本列出前 3 个，超出加「其余 N 个」', () => {
    const text = describeSyncReport(reportWith({ copies: ['a.md', 'b.md'] }));
    expect(text).toContain('已生成 2 个冲突副本：a.md、b.md');
    const many = describeSyncReport(
      reportWith({ copies: ['1.md', '2.md', '3.md', '4.md', '5.md'] }),
    );
    expect(many).toContain('已生成 5 个冲突副本：1.md、2.md、3.md … 其余 2 个');
  });

  it('未解决冲突逐行列出并带原因', () => {
    const text = describeSyncReport(
      reportWith({ conflicts: [{ path: 'notes/a.md', reason: 'path_occupied' }] }),
    );
    expect(text).toContain('1 个文件未解决（已跳过）：');
    expect(text).toContain('- notes/a.md（path_occupied）');
    const skipped = describeSyncReport(reportWith({ skipped: [{ path: 'x', reason: 'read_failed' }] }));
    expect(skipped).toContain('1 个文件被跳过');
  });

  it('提示时长：有副本或未解决冲突 10 秒，否则 5 秒', () => {
    expect(syncNoticeDuration(reportWith({}))).toBe(5000);
    expect(syncNoticeDuration(reportWith({ copies: ['a.conflict.md'] }))).toBe(10000);
    expect(
      syncNoticeDuration(reportWith({ conflicts: [{ path: 'a', reason: 'multiple_heads' }] })),
    ).toBe(10000);
  });
});
