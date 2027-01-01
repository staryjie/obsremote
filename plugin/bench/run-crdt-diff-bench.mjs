/**
 * CRDT 大文件 diff / 内存基准的驱动：把 bench/crdt-diff-bench.ts 用 esbuild 打包成临时 CJS，
 * 再对每个「大小 × 编辑模式」组合起独立 `node --expose-gc` 子进程跑，打印 Markdown 表格。
 *
 * 用法（在 plugin/ 目录）：
 *   node bench/run-crdt-diff-bench.mjs [--json <path>]
 */
import { build } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const SIZES = [256 * 1024, 1024 * 1024, 4 * 1024 * 1024, 16 * 1024 * 1024];
const MODES = ['tail-append', 'middle-insert', 'scattered-edit', 'delete-half', 'full-rewrite'];
const jsonIdx = process.argv.indexOf('--json');
const jsonPath = jsonIdx >= 0 ? process.argv[jsonIdx + 1] : undefined;

const work = mkdtempSync(join(tmpdir(), 'obsremote-crdt-bench-'));
const bundle = join(work, 'bench.cjs');
await build({
  entryPoints: [join(here, 'crdt-diff-bench.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundle,
  logLevel: 'warning',
});

const fmtSize = (bytes) => {
  const kib = bytes / 1024;
  return kib >= 1024 ? `${(kib / 1024).toFixed(2).replace(/\.?0+$/, '')} MiB` : `${kib.toFixed(0)} KiB`;
};
const rows = [];
const all = [];

const rowSize = (r) => r.sizeBytes ?? r.size;

for (const size of SIZES) {
  for (const mode of MODES) {
    const runs = size <= 1024 * 1024 ? 3 : 1;
    const timeout = size >= 4 * 1024 * 1024 ? 300_000 : 120_000;
    process.stderr.write(`bench ${fmtSize(size)} ${mode} (runs=${runs}) ... `);
    const res = spawnSync(
      process.execPath,
      ['--expose-gc', bundle, '--size', String(size), '--mode', mode, '--runs', String(runs)],
      { timeout, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    if (res.error && res.error.code === 'ETIMEDOUT') {
      process.stderr.write('timeout\n');
      rows.push({ size, mode, timeout: true });
      all.push({ size, mode, timeout: true });
      continue;
    }
    if (res.status !== 0) {
      process.stderr.write(`exit ${res.status}\n${res.stderr}\n`);
      rows.push({ size, mode, error: `exit ${res.status}` });
      all.push({ size, mode, error: `exit ${res.status}`, stderr: res.stderr });
      continue;
    }
    const line = res.stdout.trim().split('\n').pop() ?? '';
    const data = JSON.parse(line);
    process.stderr.write('ok\n');
    rows.push(data);
    all.push(data);
  }
}

const n = (v) => (typeof v === 'number' ? v.toFixed(v >= 100 ? 0 : 2) : '-');
const delta = (m, key, base) =>
  typeof m[key] === 'number' && typeof m[base] === 'number' ? `+${(m[key] - m[base]).toFixed(1)}` : '-';

console.log('| 文件 | 编辑模式 | 结果 | diff ms | apply ms | 更新字节 | apply 堆增量 MB | 稳定堆 MB |');
console.log('|---|---|---|---|---|---|---|---|');
for (const r of rows) {
  if (r.timeout) {
    console.log(`| ${fmtSize(rowSize(r))} | ${r.mode} | 超时 | - | - | - | - | - |`);
    continue;
  }
  if (r.error) {
    console.log(`| ${fmtSize(rowSize(r))} | ${r.mode} | ${r.error} | - | - | - | - | - |`);
    continue;
  }
  const m = r.medians;
  console.log(
    `| ${fmtSize(rowSize(r))} | ${r.mode} | ${r.ok ? 'ok' : 'MISMATCH'} | ${n(m.diffMs)} | ${n(m.applyMs)} | ${n(
      m.updateBytes,
    )} | ${delta(m, 'applyHeapMb', 'baseHeapMb')} | ${delta(m, 'retainedHeapMb', 'baseHeapMb')} |`,
  );
}

if (jsonPath) {
  writeFileSync(jsonPath, JSON.stringify(all, null, 2));
  console.log(`\nJSON 结果写入 ${jsonPath}`);
}
