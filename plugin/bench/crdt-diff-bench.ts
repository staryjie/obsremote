/**
 * CRDT 大文件 diff / 内存基准的子进程（由 run-crdt-diff-bench.mjs 用 esbuild 打包后以
 * `node --expose-gc` 启动）。一次只跑一个「文件大小 × 编辑模式」组合，输出一行 JSON。
 */
import { performance } from 'node:perf_hooks';
import {
  applyTextChanges,
  diffTextToOps,
  docText,
  encodeFullState,
  seedDoc,
  type TextChange,
} from '../src/crdt/doc';

type Mode = 'tail-append' | 'middle-insert' | 'scattered-edit' | 'delete-half' | 'full-rewrite';

const MODES: Mode[] = ['tail-append', 'middle-insert', 'scattered-edit', 'delete-half', 'full-rewrite'];

function arg(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

/** 生成约 size 字节的 markdown 文本：每行含中文与英文，尽量贴近真实笔记。 */
function buildText(sizeBytes: number): string {
  const lines: string[] = [];
  let bytes = 0;
  let i = 0;
  while (bytes < sizeBytes) {
    const line = `## 第 ${i} 节 Section ${i}\n这是第 ${i} 行的正文，包含一些中文和 English words，以及编号 ${i} 的列表项。\n`;
    lines.push(line);
    bytes += Buffer.byteLength(line, 'utf8');
    i += 1;
  }
  return lines.join('');
}

/** 按编辑模式生成新文本（行级）。 */
function mutate(text: string, mode: Mode): string {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const n = lines.length;
  switch (mode) {
    case 'tail-append': {
      lines.push('## 末尾新增\n在文档末尾追加的一行内容。\n');
      return lines.join('');
    }
    case 'middle-insert': {
      const at = Math.floor(n / 2);
      lines.splice(at, 0, '## 中间插入\n插入到文档中间的一段新内容。\n');
      return lines.join('');
    }
    case 'scattered-edit': {
      const count = 10;
      for (let k = 0; k < count; k += 1) {
        const at = Math.floor(((k + 0.5) / count) * n);
        lines[at] = `## 修改过的第 ${at} 行\n这一行被原地修改，长度也有些变化 content-${k}。\n`;
      }
      return lines.join('');
    }
    case 'delete-half': {
      const at = Math.floor(n / 4);
      lines.splice(at, Math.floor(n / 2));
      return lines.join('');
    }
    case 'full-rewrite': {
      const out = lines.map((line, idx) => `${line}（已改 ${idx}）\n`);
      return out.join('');
    }
    default:
      throw new Error(`unknown mode: ${mode}`);
  }
}

function heapMb(): number {
  return process.memoryUsage().heapUsed / 1024 / 1024;
}

function main(): void {
  const size = Number(arg('size'));
  const mode = arg('mode') as Mode;
  const runs = Math.max(1, Number(arg('runs') ?? 1));
  if (!Number.isFinite(size) || size <= 0) throw new Error('missing/invalid --size');
  if (!MODES.includes(mode)) throw new Error(`invalid --mode: ${mode}`);

  const oldText = buildText(size);
  const newText = mutate(oldText, mode);
  const samples: Record<string, unknown>[] = [];

  for (let r = 0; r < runs; r += 1) {
    const gc = (globalThis as unknown as { gc?: () => void }).gc;
    gc?.();
    const baseHeap = heapMb();
    const t0 = performance.now();
    const doc = seedDoc(oldText);
    const seedMs = performance.now() - t0;
    const seedHeap = heapMb();

    let updateBytes = 0;
    let updateCount = 0;
    doc.on('update', (u: Uint8Array) => {
      updateBytes += u.byteLength;
      updateCount += 1;
    });

    const t1 = performance.now();
    const changes: TextChange[] = diffTextToOps(oldText, newText);
    const diffMs = performance.now() - t1;
    const diffHeap = heapMb();

    const t2 = performance.now();
    applyTextChanges(doc, changes);
    const applyMs = performance.now() - t2;
    const applyHeap = heapMb();

    const ok = docText(doc) === newText;
    const fullStateBytes = encodeFullState(doc).byteLength;
    gc?.();
    const retainedHeap = heapMb();

    samples.push({
      run: r + 1,
      ok,
      changes: changes.length,
      seedMs: round(seedMs),
      diffMs: round(diffMs),
      applyMs: round(applyMs),
      updateCount,
      updateBytes,
      fullStateBytes,
      baseHeapMb: round(baseHeap),
      seedHeapMb: round(seedHeap),
      diffHeapMb: round(diffHeap),
      applyHeapMb: round(applyHeap),
      retainedHeapMb: round(retainedHeap),
    });
    doc.destroy();
  }

  const outcome = {
    sizeBytes: Buffer.byteLength(oldText, 'utf8'),
    mode,
    runs,
    oldChars: oldText.length,
    newChars: newText.length,
    ok: samples.every((s) => s.ok === true),
    medians: medianOf(samples),
    samples,
  };
  process.stdout.write(`${JSON.stringify({ kind: 'result', ...outcome })}\n`);
}

function medianOf(samples: Record<string, unknown>[]): Record<string, number> {
  const keys = [
    'seedMs',
    'diffMs',
    'applyMs',
    'updateBytes',
    'fullStateBytes',
    'baseHeapMb',
    'seedHeapMb',
    'diffHeapMb',
    'applyHeapMb',
    'retainedHeapMb',
  ];
  const out: Record<string, number> = {};
  for (const key of keys) {
    const values = samples
      .map((s) => s[key])
      .filter((v): v is number => typeof v === 'number')
      .sort((a, b) => a - b);
    if (values.length === 0) continue;
    const mid = Math.floor(values.length / 2);
    out[key] = values.length % 2 === 1 ? values[mid]! : round((values[mid - 1]! + values[mid]!) / 2);
  }
  return out;
}

function round(v: number): number {
  return Math.round(v * 100) / 100;
}

main();
