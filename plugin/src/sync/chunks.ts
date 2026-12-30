/**
 * CDC 分块（Gear-CDC / FastCDC 风格）：确定性、无第三方依赖。
 * 同一份字节在任何设备上都必须切出同样的块（跨设备去重与旧 manifest 兼容依赖这一点），
 * 所以 gear 表由固定种子生成，不使用随机数。
 */

/** 最小块大小 256 KiB。 */
export const CHUNK_MIN = 256 * 1024;
/** 平均块大小 1 MiB（对应掩码低 20 位全 0）。 */
export const CHUNK_AVG = 1024 * 1024;
/** 最大块大小 4 MiB。 */
export const CHUNK_MAX = 4 * 1024 * 1024;
/** 分块掩码：`(fp & CHUNK_MASK) === 0` 时切块。 */
export const CHUNK_MASK = CHUNK_AVG - 1;

export interface ChunkSlice {
  /** 在原始字节里的起始偏移 */
  offset: number;
  /** 块长度 */
  length: number;
}

const GEAR_SEED = 0x9e3779b1;

function buildGearTable(): Uint32Array {
  const table = new Uint32Array(256);
  let state = GEAR_SEED >>> 0;
  for (let i = 0; i < 256; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    table[i] = state;
  }
  return table;
}

/** 256 个 uint32 的 Gear 表（固定种子 LCG 生成，跨设备一致）。 */
export const GEAR_TABLE: Uint32Array = buildGearTable();

/**
 * 把内容切成块：跳过 CHUNK_MIN 后开始滚动 `fp = (fp << 1) + gear[byte]`，
 * 碰到 `(fp & CHUNK_MASK) === 0` 就在该字节之后切块；每块最多 CHUNK_MAX。
 * 空内容返回空数组；通常产出 1 块时调用方走旧的单 blob 路径。
 */
export function splitChunks(bytes: Uint8Array): ChunkSlice[] {
  const total = bytes.length;
  if (total === 0) return [];
  const slices: ChunkSlice[] = [];
  let start = 0;
  while (start < total) {
    const limit = Math.min(start + CHUNK_MAX, total);
    const scanFrom = Math.min(start + CHUNK_MIN, limit);
    let fp = 0;
    let cut = limit;
    for (let i = scanFrom; i < limit; i++) {
      fp = ((fp << 1) + GEAR_TABLE[bytes[i]]) >>> 0;
      if ((fp & CHUNK_MASK) === 0) {
        cut = i + 1;
        break;
      }
    }
    slices.push({ offset: start, length: cut - start });
    start = cut;
  }
  return slices;
}

/** 把切块结果还原为原始字节（校验用；不复制时为视图）。 */
export function sliceChunk(bytes: Uint8Array, slice: ChunkSlice): Uint8Array {
  return bytes.subarray(slice.offset, slice.offset + slice.length);
}
