import { describe, expect, it } from 'vitest';
import { CHUNK_MAX, CHUNK_MIN, GEAR_TABLE, sliceChunk, splitChunks } from '../src/sync/chunks';

/** 确定性伪随机字节（避免对 RNG 的依赖，测试可复现）。 */
function pseudoRandom(size: number, seed = 0x1234567): Uint8Array {
  const out = new Uint8Array(size);
  let state = seed >>> 0;
  for (let i = 0; i < size; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = state >>> 24;
  }
  return out;
}

function hashOf(bytes: Uint8Array): string {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    h = Math.imul(h ^ bytes[i], 16777619) >>> 0;
  }
  return `${bytes.length}:${h}`;
}

describe('splitChunks (Gear-CDC)', () => {
  it('空内容不产生任何块', () => {
    expect(splitChunks(new Uint8Array(0))).toEqual([]);
  });

  it('小块（< CHUNK_MIN）整块返回', () => {
    const bytes = pseudoRandom(10_000);
    const slices = splitChunks(bytes);
    expect(slices).toEqual([{ offset: 0, length: 10_000 }]);
  });

  it('恰好等于 CHUNK_MIN 时也是一块', () => {
    const slices = splitChunks(pseudoRandom(CHUNK_MIN));
    expect(slices).toEqual([{ offset: 0, length: CHUNK_MIN }]);
  });

  it('块覆盖完整内容、无重叠，长度都在 [MIN, MAX]（末块可小于 MIN）', () => {
    const bytes = pseudoRandom(9 * 1024 * 1024);
    const slices = splitChunks(bytes);
    expect(slices.length).toBeGreaterThan(1);
    let cursor = 0;
    for (const [i, slice] of slices.entries()) {
      expect(slice.offset).toBe(cursor);
      expect(slice.length).toBeGreaterThan(0);
      expect(slice.length).toBeLessThanOrEqual(CHUNK_MAX);
      if (i < slices.length - 1) expect(slice.length).toBeGreaterThanOrEqual(CHUNK_MIN);
      cursor += slice.length;
    }
    expect(cursor).toBe(bytes.length);
  });

  it('切块结果是确定性的（同字节 → 同样切法，跨设备一致）', () => {
    const bytes = pseudoRandom(3 * 1024 * 1024 + 12345);
    expect(splitChunks(bytes)).toEqual(splitChunks(bytes));
    expect(GEAR_TABLE.length).toBe(256);
    const first = (Math.imul(0x9e3779b1 >>> 0, 1664525) + 1013904223) >>> 0;
    expect(GEAR_TABLE[0]).toBe(first);
  });

  it('块可还原原字节', () => {
    const bytes = pseudoRandom(5 * 1024 * 1024);
    const slices = splitChunks(bytes);
    const rebuilt = new Uint8Array(bytes.length);
    let cursor = 0;
    for (const slice of slices) {
      const part = sliceChunk(bytes, slice);
      rebuilt.set(part, cursor);
      cursor += part.length;
    }
    expect(rebuilt).toEqual(bytes);
  });

  it('开头插入字节后，大部分块在后段重新对齐（内容寻址去重有效性）', () => {
    const original = pseudoRandom(8 * 1024 * 1024, 0xabcdef);
    const prefix = pseudoRandom(777, 0x5555);
    const inserted = new Uint8Array(prefix.length + original.length);
    inserted.set(prefix, 0);
    inserted.set(original, prefix.length);

    const hashesOf = (bytes: Uint8Array): Map<string, number> => {
      const map = new Map<string, number>();
      for (const slice of splitChunks(bytes)) {
        const h = hashOf(sliceChunk(bytes, slice));
        map.set(h, (map.get(h) ?? 0) + 1);
      }
      return map;
    };
    const before = hashesOf(original);
    const after = hashesOf(inserted);
    let common = 0;
    for (const [h, count] of before) {
      common += Math.min(count, after.get(h) ?? 0);
    }
    // 首块必然变化，其余块应基本保持不变（至少 2 块、且不低于原块数的 70%）
    expect(common).toBeGreaterThanOrEqual(2);
    expect(common / before.size).toBeGreaterThanOrEqual(0.7);
  });
});
