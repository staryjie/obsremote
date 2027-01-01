import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import {
  applyTextChanges,
  applyUpdateBytes,
  docText,
  encodeFullState,
  mergeUpdateBytes,
  newDocFromBytes,
  replaceDocText,
  seedDoc,
  diffTextToOps,
} from '../src/crdt/doc';

/** 捕获对某文档产生的 update 字节（模拟 coordinator 的上传队列来源）。 */
function collectUpdates(doc: Y.Doc): Uint8Array[] {
  const out: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array) => out.push(update));
  return out;
}

describe('crdt doc helpers', () => {
  it('seeds a document from text and round-trips full state', () => {
    const doc = seedDoc('第一行\n第二行');
    expect(docText(doc)).toBe('第一行\n第二行');
    const bytes = encodeFullState(doc);
    const copy = newDocFromBytes(bytes);
    expect(docText(copy)).toBe('第一行\n第二行');
    expect(newDocFromBytes(new Uint8Array()).getText('content').toString()).toBe('');
  });

  it('applies updates idempotently and merges concurrent updates', () => {
    const base = seedDoc('hello');
    const baseBytes = encodeFullState(base);
    const a = newDocFromBytes(baseBytes);
    const b = newDocFromBytes(baseBytes);
    const updatesA = collectUpdates(a);
    const updatesB = collectUpdates(b);
    a.getText('content').insert(5, ' from a');
    b.getText('content').insert(0, 'b: ');
    const merged = mergeUpdateBytes([...updatesA, ...updatesB]);
    const target = newDocFromBytes(baseBytes);
    applyUpdateBytes(target, merged);
    applyUpdateBytes(target, merged); // 幂等
    expect(docText(target)).toBe('b: hello from a');
  });

  it('diffTextToOps returns no changes for equal text', () => {
    expect(diffTextToOps('same', 'same')).toEqual([]);
  });

  it('converts line-level diffs into char changes covering insert, delete and replace', () => {
    expect(diffTextToOps('a\nb\n', 'a\nb\nc\n')).toEqual([{ from: 4, to: 4, insert: 'c\n' }]);
    expect(diffTextToOps('a\nb\n', 'a\n')).toEqual([{ from: 2, to: 4, insert: '' }]);
    expect(diffTextToOps('a\nb\nc\n', 'a\nX\nc\n')).toEqual([{ from: 2, to: 4, insert: 'X\n' }]);
    // 单行文本行级 diff 只能整行替换（文本结果仍然正确）
    expect(diffTextToOps('abc', 'axc')).toEqual([{ from: 0, to: 3, insert: 'axc' }]);
  });

  it('applies diff-derived changes to reproduce arbitrary target text', () => {
    const from = 'line1\nline2\nline3\n';
    const to = 'line1\ninserted\nline2-changed\nline3\nline4\n';
    const doc = seedDoc(from);
    applyTextChanges(doc, diffTextToOps(from, to));
    expect(docText(doc)).toBe(to);
    // 纯删除与整体替换
    const to2 = 'line4\n';
    applyTextChanges(doc, diffTextToOps(to, to2));
    expect(docText(doc)).toBe(to2);
  });

  it('applies multiple changes in one transaction with delta compensation', () => {
    const from = 'a\nb\nc\nd\n';
    const to = 'A\nb\nc\nd\nb2\n';
    const changes = diffTextToOps(from, to);
    const doc = seedDoc(from);
    const updates = collectUpdates(doc);
    applyTextChanges(doc, changes);
    expect(docText(doc)).toBe(to);
    expect(updates).toHaveLength(1);
  });

  it('falls back to whole-text replace when changes are too many', () => {
    // 变更数 × 文本长度超过预算时改走整文替换：结果文本必须一致，且仍是一次事务。
    const lines = Array.from({ length: 20000 }, (_, i) => `第 ${i} 行 line-${i}\n`);
    const from = lines.join('');
    const to = lines.map((line, i) => `${line}（已改 ${i}）\n`).join('');
    const changes = diffTextToOps(from, to);
    expect(changes.length * from.length).toBeGreaterThan(5_000_000_000);
    const doc = seedDoc(from);
    const updates = collectUpdates(doc);
    applyTextChanges(doc, changes);
    expect(docText(doc)).toBe(to);
    expect(updates).toHaveLength(1);
  });

  it('replaces the whole text and emits an update only when changed', () => {
    const doc = seedDoc('old text');
    const updates = collectUpdates(doc);
    replaceDocText(doc, 'old text');
    expect(updates).toHaveLength(0);
    replaceDocText(doc, '');
    expect(docText(doc)).toBe('');
    replaceDocText(doc, 'restored');
    expect(docText(doc)).toBe('restored');
    expect(updates.length).toBeGreaterThan(0);
  });
});
