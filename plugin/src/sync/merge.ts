import { diff3MergeRegions } from 'node-diff3';
import type { ManifestKind } from './engine';

const decoder = new TextDecoder('utf-8', { fatal: true });
const encoder = new TextEncoder();

/** 严格 UTF-8 解码：失败返回 null（用于判定文本是否可合并）。 */
export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

/** 只有 manifest 声明为 text 且内容能严格按 UTF-8 解码时才做三方合并。 */
export function isMergeableText(kind: ManifestKind, bytes: Uint8Array): boolean {
  return kind === 'text' && decodeUtf8(bytes) !== null;
}

/** 文本 → UTF-8 字节。 */
export function encodeUtf8(text: string): Uint8Array {
  return encoder.encode(text);
}

/**
 * 按行切分并保留每行的换行符：`"a\r\nb"` → `["a\r\n", "b"]`。
 * 保留行尾是为了合并结果不改动原文件的 CRLF/LF 与末尾换行。
 */
export function splitLinesKeepEnds(text: string): string[] {
  if (text === '') return [];
  return text.split(/(?<=\n)/);
}

export interface TextMergeResult {
  content: string;
  /** 是否出现两侧改同一段的冲突（冲突段已取本地版本） */
  conflicted: boolean;
}

/**
 * 文件级三方合并（行级 diff3）：
 * - 无冲突段直接取改动侧；
 * - 冲突段取本地版本（`a` 侧），绝不生成 `<<<<<<<` 标记行。
 * 参数顺序与 diff3MergeRegions 一致：a=本地，o=base，b=远端。
 */
export function mergeText(base: string, local: string, remote: string): TextMergeResult {
  if (local === remote) return { content: local, conflicted: false };
  if (base === local) return { content: remote, conflicted: false };
  if (base === remote) return { content: local, conflicted: false };
  const regions = diff3MergeRegions(
    splitLinesKeepEnds(local),
    splitLinesKeepEnds(base),
    splitLinesKeepEnds(remote),
  );
  const out: string[] = [];
  let conflicted = false;
  for (const region of regions) {
    if (region.stable) {
      out.push(...region.bufferContent);
    } else {
      const same =
        region.aContent.length === region.bContent.length &&
        region.aContent.every((line, index) => line === region.bContent[index]);
      if (same) {
        // 两侧改成同一内容（false conflict）不算冲突
        out.push(...region.aContent);
      } else {
        conflicted = true;
        out.push(...region.aContent);
      }
    }
  }
  return { content: out.join(''), conflicted };
}
