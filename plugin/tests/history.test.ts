import { describe, expect, it } from 'vitest';
import type { RevisionInfo } from '../src/remote/api';
import { computeBase, findRevision } from '../src/sync/history';

let seqCounter = 0;

function rev(revId: string, parents: string[], overrides: Partial<RevisionInfo> = {}): RevisionInfo {
  seqCounter += 1;
  return {
    revId,
    fileId: 'f1',
    deviceId: 'd1',
    createdAt: 1_700_000_000_000 + seqCounter,
    seq: seqCounter,
    blobId: revId === 'deleted' ? null : `blob-${revId}`,
    manifestBlobId: `manifest-${revId}`,
    ciphertextBytes: 10,
    parents,
    ...overrides,
  };
}

describe('findRevision', () => {
  it('找到返回条目，找不到返回 null', () => {
    const r1 = rev('r1', []);
    expect(findRevision([r1], 'r1')).toBe(r1);
    expect(findRevision([r1], 'r9')).toBeNull();
  });
});

describe('computeBase 修订图 LCA', () => {
  it('线性历史：本地 rev 就是公共祖先', () => {
    const revisions = [rev('r1', []), rev('r2', ['r1']), rev('r3', ['r2'])];
    expect(computeBase(revisions, ['r3', 'r1'])).toBe('r1');
    expect(computeBase(revisions, ['r3', 'r2'])).toBe('r2');
  });

  it('两侧分叉：公共祖先为分叉点', () => {
    const revisions = [
      rev('r1', []),
      rev('r2', ['r1']),
      rev('a1', ['r2']),
      rev('a2', ['a1']),
      rev('b1', ['r2']),
    ];
    expect(computeBase(revisions, ['a2', 'b1'])).toBe('r2');
  });

  it('共同祖先取最深（最大距离）', () => {
    // r1 ← r2 ← a2（两条更深祖先），b1 从 r2 分叉
    const revisions = [
      rev('r1', []),
      rev('r2', ['r1']),
      rev('r3', ['r2']),
      rev('a2', ['r3']),
      rev('b1', ['r2']),
    ];
    expect(computeBase(revisions, ['a2', 'b1'])).toBe('r2');
    // 增加中间分支点：b1 从 r3 分叉 → 公共祖先 r3 更深
    const deeper = [
      rev('r1', []),
      rev('r2', ['r1']),
      rev('r3', ['r2']),
      rev('a2', ['r3']),
      rev('b1', ['r3']),
    ];
    expect(computeBase(deeper, ['a2', 'b1'])).toBe('r3');
  });

  it('没有公共祖先返回 null', () => {
    const revisions = [rev('x', []), rev('y', [])];
    expect(computeBase(revisions, ['x', 'y'])).toBeNull();
  });

  it('合并提交（resolution）成为共同祖先时可被取到', () => {
    const revisions = [
      rev('r1', []),
      rev('a1', ['r1']),
      rev('b1', ['r1']),
      rev('m1', ['a1', 'b1']),
      rev('m2', ['m1']),
    ];
    expect(computeBase(revisions, ['m2', 'b1'])).toBe('b1');
    expect(computeBase(revisions, ['m2', 'm1'])).toBe('m1');
  });

  it('缺失的本地 rev 不在列表里时按“只有它自己”处理：与 head 无交集则 null', () => {
    const revisions = [rev('r1', []), rev('r2', ['r1'])];
    expect(computeBase(revisions, ['r2', 'gone'])).toBeNull();
  });

  it('候选去重、空候选返回 null、单候选返回自身', () => {
    const revisions = [rev('r1', []), rev('r2', ['r1'])];
    expect(computeBase(revisions, ['r2', 'r2'])).toBe('r2');
    expect(computeBase(revisions, [])).toBeNull();
    expect(computeBase(revisions, ['r2'])).toBe('r2');
  });

  it('确定性：公共祖先有同等深度时结果稳定', () => {
    const revisions = [rev('a', []), rev('m', ['a']), rev('x', ['m']), rev('y', ['m'])];
    const first = computeBase(revisions, ['x', 'y']);
    const second = computeBase([...revisions].reverse(), ['x', 'y']);
    expect(first).toBe('m');
    expect(second).toBe('m');
  });

  it('父指针列表为空/重复不影响', () => {
    const revisions = [rev('r1', []), rev('r2', ['r1']), rev('r3', ['r1', 'r1'])];
    expect(computeBase(revisions, ['r2', 'r3'])).toBe('r1');
  });
});
