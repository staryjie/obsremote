import * as Y from 'yjs';
import { diffIndices } from 'node-diff3';

/** 文档内唯一的 Y.Text 键名（固定，避免多次改键名导致数据分叉）。 */
export const TEXT_KEY = 'content';

/** 把完整文本种入一个新文档（本地文件 → 首个快照）。 */
export function seedDoc(text: string): Y.Doc {
  const doc = new Y.Doc();
  if (text.length > 0) doc.getText(TEXT_KEY).insert(0, text);
  return doc;
}

/** 取文档当前全文。 */
export function docText(doc: Y.Doc): string {
  return doc.getText(TEXT_KEY).toString();
}

/** 用当前文档全量状态新建文档（Hub 快照 → 本地 Y.Doc）。 */
export function newDocFromBytes(bytes: Uint8Array): Y.Doc {
  const doc = new Y.Doc();
  if (bytes.length > 0) Y.applyUpdate(doc, bytes);
  return doc;
}

/** 全量状态编码（= 快照内容）。 */
export function encodeFullState(doc: Y.Doc): Uint8Array {
  return Y.encodeStateAsUpdate(doc);
}

/** 完整状态向量（可选用于增量编码）。 */
export function encodeStateVector(doc: Y.Doc): Uint8Array {
  return Y.encodeStateVector(doc);
}

/** 编码自 stateVector 之后的增量（可选工具）。 */
export function encodeUpdateSince(doc: Y.Doc, stateVector?: Uint8Array): Uint8Array {
  return stateVector ? Y.encodeStateAsUpdate(doc, stateVector) : Y.encodeStateAsUpdate(doc);
}

/** 应用一条 update（Yjs 幂等，重复/多端合并安全）。 */
export function applyUpdateBytes(doc: Y.Doc, bytes: Uint8Array, origin?: unknown): void {
  if (bytes.length > 0) Y.applyUpdate(doc, bytes, origin);
}

/** 合并多条待上传 update（本地一次事务可能产生多段）。 */
export function mergeUpdateBytes(updates: Uint8Array[]): Uint8Array {
  if (updates.length === 0) return new Uint8Array();
  if (updates.length === 1) return updates[0]!;
  return Y.mergeUpdates(updates);
}

/** 旧文本 → 新文本的字符区间变更（同一坐标系：oldText 的字符偏移）。 */
export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

/** 按换行切分并保留行尾（每行的长度可直接累加成字符偏移）。 */
function splitLinesKeepEnds(text: string): string[] {
  if (text === '') return [];
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/**
 * 行级 diff（node-diff3 diffIndices）→ 字符区间变更列表。
 * 变更按 oldText 偏移升序；`from === to` 表示纯插入，`insert === ''` 表示纯删除。
 */
export function diffTextToOps(oldText: string, newText: string): TextChange[] {
  if (oldText === newText) return [];
  const oldLines = splitLinesKeepEnds(oldText);
  const newLines = splitLinesKeepEnds(newText);
  const oldOffsets: number[] = [0];
  for (const line of oldLines) oldOffsets.push(oldOffsets[oldOffsets.length - 1]! + line.length);
  const diffs = diffIndices(oldLines, newLines);
  const changes: TextChange[] = [];
  for (const d of diffs) {
    const [start, length] = d.buffer1;
    const from = oldOffsets[start] ?? oldText.length;
    const to = oldOffsets[start + length] ?? oldText.length;
    const insert = (d.buffer2Content ?? []).join('');
    if (from === to && insert === '') continue;
    changes.push({ from, to, insert });
  }
  return changes;
}

/**
 * 逐条 Y.Text 索引应用的代价与「变更数 × 当前文本长度」成正比：Yjs 每次 insert/delete 都要按索引
 * 定位并切分内部 struct 数组（O(n) 的 splice）。基准实测 16 MiB 文档整文重写（约 24.7 万个 change）
 * 需要约 69 s，而整文替换（一次 delete + 一次 insert，约 55 ms）结果文本一致。
 * 超过下面预算（变更数 × 字符数）时退化为整文替换，避免秒级卡顿；代价是失去该次编辑的细粒度合并。
 */
const WHOLE_REPLACE_WORK_LIMIT = 5_000_000_000;

/** 把按 oldText 偏移升序排列的变更作用到 oldText 上，得到新文本（回退路径用）。 */
function applyChangesToText(text: string, changes: TextChange[]): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const change of changes) {
    if (change.from < cursor) {
      throw new Error('applyTextChanges: changes must be sorted and non-overlapping');
    }
    parts.push(text.slice(cursor, change.from), change.insert);
    cursor = change.to;
  }
  parts.push(text.slice(cursor));
  return parts.join('');
}

/**
 * 把字符区间变更应用到 Y.Text（单事务）。
 * 变更坐标基于变更前的文本；应用过程中按已应用的增量补偿后续偏移。
 * 变更极多时改用整文替换（见 WHOLE_REPLACE_WORK_LIMIT）。
 */
export function applyTextChanges(doc: Y.Doc, changes: TextChange[], origin?: unknown): void {
  if (changes.length === 0) return;
  const current = docText(doc);
  if (changes.length * current.length > WHOLE_REPLACE_WORK_LIMIT) {
    replaceDocText(doc, applyChangesToText(current, changes), origin);
    return;
  }
  const ytext = doc.getText(TEXT_KEY);
  doc.transact(() => {
    let delta = 0;
    for (const change of changes) {
      const from = change.from + delta;
      const to = change.to + delta;
      if (to > from) ytext.delete(from, to - from);
      if (change.insert.length > 0) ytext.insert(from, change.insert);
      delta += change.insert.length - (change.to - change.from);
    }
  }, origin);
}

/** 用新文本整体替换（删除全部 + 插入），用于恢复旧版本/重建文本。 */
export function replaceDocText(doc: Y.Doc, text: string, origin?: unknown): void {
  const current = docText(doc);
  if (current === text) return;
  const ytext = doc.getText(TEXT_KEY);
  doc.transact(() => {
    if (current.length > 0) ytext.delete(0, current.length);
    if (text.length > 0) ytext.insert(0, text);
  }, origin);
}
