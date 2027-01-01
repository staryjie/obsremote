import { afterEach, describe, expect, it } from 'vitest';
import { mountApp } from './helpers/harness.mjs';
import {
  VAULT_ID,
  makeBackup,
  makeBackupsResponse,
  makeGcResult,
  makePruneResult,
  makeStatus,
  makeVault,
} from './helpers/fixtures.mjs';

const apps = [];
async function mount(opts) {
  const app = await mountApp(opts);
  apps.push(app);
  return app;
}

afterEach(() => {
  while (apps.length) apps.pop().close();
});

function baseRoutes(backups = makeBackupsResponse(), extra = {}) {
  return {
    'GET /admin/api/status': { status: 200, body: makeStatus() },
    'GET /admin/api/vaults': { status: 200, body: { vaults: [makeVault()] } },
    'GET /admin/api/backups': { status: 200, body: backups },
    ...extra,
  };
}

async function openBackupsTab(app) {
  app.window.document.querySelector('.tabs [data-tab="backups"]').click();
  await app.waitFor(() => app.$('#tab-backups').hidden === false);
  await app.flush();
}

/** jsdom 的 files 为只读，用 defineProperty 塞一个 File 列表。 */
function setFiles(app, input, files) {
  Object.defineProperty(input, 'files', { value: files, configurable: true });
}

describe('备份与维护', () => {
  it('渲染备份列表、下载链接、保留策略与恢复状态', async () => {
    const pending = { backup: 'backup-20270101-030000.tar.gz', requestedAt: '2027-01-01T10:10:00Z' };
    const last = {
      ok: true,
      backup: makeBackup().name,
      appliedAt: '2027-01-01T10:15:00Z',
      summary: { restoredFiles: 3, totalBytes: 2048, schemaVersion: 8, previousDb: '/data/db.pre-restore-1', previousBlobs: '/data/blobs.pre-restore-1' },
    };
    const app = await mount({
      routes: baseRoutes(makeBackupsResponse({
        backups: [makeBackup(), makeBackup({ name: 'backup-20270101-020000.tar.gz', sizeBytes: 1048576 })],
        retention: { keepDays: 7, keepMax: 5 },
        restore: { pending, last },
      })),
    });
    await openBackupsTab(app);

    const rows = app.$$('#backups-table tbody tr');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain(makeBackup().name);
    expect(rows[0].textContent).toContain('4.0 KB');
    expect(rows[1].textContent).toContain('1.0 MB');
    const link = rows[0].querySelector('a.button');
    expect(link.getAttribute('href')).toBe('/admin/api/backups/' + encodeURIComponent(makeBackup().name));
    expect(link.getAttribute('download')).toBe(makeBackup().name);

    expect(app.$('#backup-retention').hidden).toBe(false);
    expect(app.$('#backup-retention').textContent).toBe(
      '自动清理：最多保留 5 份，超过 7 天的自动清理；最新一份与待恢复请求引用的备份始终保留（Hub 启动时与每日各执行一次）。',
    );

    const restore = app.$('#restore-status');
    expect(restore.hidden).toBe(false);
    expect(restore.textContent).toContain('待恢复');
    expect(restore.textContent).toContain('backup-20270101-030000.tar.gz');
    expect(restore.textContent).toContain('上次恢复成功');
    expect(restore.textContent).toContain('文件 3 · 数据 2.0 KB · schema 8');
    expect(restore.textContent).toContain('/data/db.pre-restore-1');
  });

  it('上次恢复失败时展示错误信息', async () => {
    const app = await mount({
      routes: baseRoutes(makeBackupsResponse({
        restore: { pending: null, last: { ok: false, backup: 'b.tar.gz', appliedAt: '2027-01-01T10:15:00Z', error: 'invalid backup' } },
      })),
    });
    await openBackupsTab(app);
    expect(app.$('#restore-status').textContent).toContain('上次恢复失败');
    expect(app.$('#restore-status').textContent).toContain('错误：invalid backup');
  });

  it('没有备份时隐藏表格并显示空态', async () => {
    const app = await mount({ routes: baseRoutes(makeBackupsResponse({ backups: [], retention: { keepDays: 0, keepMax: 0 } })) });
    await openBackupsTab(app);
    expect(app.$('#backups-table').hidden).toBe(true);
    expect(app.$('#backups-empty').hidden).toBe(false);
    expect(app.$('#backup-retention').hidden).toBe(true);
  });

  it('取消待恢复请求调用 DELETE /backups/restore', async () => {
    const app = await mount({
      routes: baseRoutes(makeBackupsResponse({
        restore: { pending: { backup: 'b.tar.gz', requestedAt: '2027-01-01T10:10:00Z' }, last: null },
      }), {
        'DELETE /admin/api/backups/restore': { status: 204, body: null },
      }),
    });
    await openBackupsTab(app);
    [...app.$$('#restore-status button')].find((b) => b.textContent === '取消待恢复').click();
    await app.waitFor(() => app.$('#toast').textContent === '已取消待恢复请求');
    expect(app.calls.some((c) => c.method === 'DELETE' && c.url === '/admin/api/backups/restore')).toBe(true);
  });

  it('恢复备份必须输入完整备份名，确认后 POST /backups/restore', async () => {
    const backup = makeBackup();
    const app = await mount({
      routes: baseRoutes(makeBackupsResponse(), {
        'POST /admin/api/backups/restore': { status: 202, body: { status: 'pending' } },
      }),
    });
    await openBackupsTab(app);
    [...app.$$('#backups-table tbody button')].find((b) => b.textContent === '恢复').click();
    expect(app.$('#modal-title').textContent).toBe('恢复备份 · ' + backup.name);

    const input = app.$('#restore-confirm');
    const confirm = [...app.$$('#modal-actions button')].find((b) => b.textContent === '确认恢复');
    expect(confirm.disabled).toBe(true);
    app.input(input, 'wrong-name');
    expect(confirm.disabled).toBe(true);
    app.input(input, backup.name);
    expect(confirm.disabled).toBe(false);

    confirm.click();
    await app.waitFor(() => app.$('#toast').textContent === '恢复请求已登记，Hub 正在自动重启并执行恢复…');
    const call = app.calls.find((c) => c.method === 'POST' && c.url === '/admin/api/backups/restore');
    expect(JSON.parse(call.body)).toEqual({ name: backup.name, confirm: backup.name });
    expect(app.$('#modal').hidden).toBe(true);
  });

  it('立即备份：POST /backups 后刷新列表并提示大小', async () => {
    const created = makeBackup({ name: 'backup-20270101-020000.tar.gz', sizeBytes: 1024 });
    const app = await mount({
      routes: baseRoutes(makeBackupsResponse(), {
        'POST /admin/api/backups': { status: 200, body: created },
      }),
    });
    await openBackupsTab(app);
    app.$('#btn-new-backup').click();
    await app.waitFor(() => app.$('#toast').textContent === '备份已创建：backup-20270101-020000.tar.gz（1.0 KB）');
    expect(app.calls.some((c) => c.method === 'POST' && c.url === '/admin/api/backups')).toBe(true);
    const backupsCalls = app.calls.filter((c) => c.method === 'GET' && c.url === '/admin/api/backups');
    expect(backupsCalls.length).toBeGreaterThanOrEqual(2);
  });

  it('上传备份：未选文件时提示，选了文件则以 FormData 上传', async () => {
    const app = await mount({
      routes: baseRoutes(makeBackupsResponse(), {
        'POST /admin/api/backups/upload': { status: 200, body: { name: 'uploaded.tar.gz', sizeBytes: 4096 } },
      }),
    });
    await openBackupsTab(app);
    app.$('#btn-upload-backup').click();
    await app.waitFor(() => app.$('#toast').textContent === '请先选择 .tar.gz 备份文件');
    expect(app.calls.some((c) => c.url === '/admin/api/backups/upload')).toBe(false);

    const input = app.$('#backup-file');
    setFiles(app, input, [new app.window.File(['abc'], 'uploaded.tar.gz', { type: 'application/gzip' })]);
    app.$('#btn-upload-backup').click();
    await app.waitFor(() => app.$('#toast').textContent === '备份已上传并校验：uploaded.tar.gz（4.0 KB）');

    const call = app.calls.find((c) => c.method === 'POST' && c.url === '/admin/api/backups/upload');
    expect(call.init.headers['X-Obsremote-Request']).toBe('1');
    expect(call.init.credentials).toBe('same-origin');
    expect(call.init.body).toBeInstanceOf(app.window.FormData);
    expect(call.init.body.has('file')).toBe(true);
  });

  it('运行 GC：展示结果网格并重新拉取状态', async () => {
    const app = await mount({
      routes: baseRoutes(makeBackupsResponse(), {
        'POST /admin/api/gc': { status: 200, body: makeGcResult() },
      }),
    });
    await openBackupsTab(app);
    app.window.document.querySelector('.tabs [data-tab="maintenance"]').click();
    await app.waitFor(() => app.$('#tab-maintenance').hidden === false);

    const statusCallsBefore = app.calls.filter((c) => c.url === '/admin/api/status').length;
    app.$('#btn-gc').click();
    await app.waitFor(() => app.$('#toast').textContent === 'GC 完成');

    const result = app.$('#gc-result');
    expect(result.hidden).toBe(false);
    expect(result.classList.contains('result-grid')).toBe(true);
    expect(result.textContent).toContain('修订');
    expect(result.textContent).toContain('删除密文件');
    expect(result.querySelectorAll('.result-item')).toHaveLength(9);
    const statusCallsAfter = app.calls.filter((c) => c.url === '/admin/api/status').length;
    expect(statusCallsAfter).toBe(statusCallsBefore + 1);
  });

  it('清理残留密文：有残留与无残留给出不同提示', async () => {
    const app = await mount({
      routes: baseRoutes(makeBackupsResponse(), {
        'POST /admin/api/blobs/prune': { status: 200, body: makePruneResult() },
      }),
    });
    await openBackupsTab(app);
    app.window.document.querySelector('.tabs [data-tab="maintenance"]').click();
    await app.waitFor(() => app.$('#tab-maintenance').hidden === false);

    app.$('#btn-prune-blobs').click();
    await app.waitFor(() => app.$('#toast').textContent === '残留密文清理完成');
    const result = app.$('#prune-result');
    expect(result.hidden).toBe(false);
    expect(result.textContent).toContain('孤立残留文件');
    expect(result.textContent).toContain('释放空间');
    expect(result.querySelectorAll('.result-item')).toHaveLength(6);

    app.close();
    apps.pop();

    const clean = await mount({
      routes: baseRoutes(makeBackupsResponse(), {
        'POST /admin/api/blobs/prune': { status: 200, body: makePruneResult({ orphanFiles: 0, deleted: 0, deletedBytes: 0 }) },
      }),
    });
    await openBackupsTab(clean);
    clean.window.document.querySelector('.tabs [data-tab="maintenance"]').click();
    await clean.waitFor(() => clean.$('#tab-maintenance').hidden === false);
    clean.$('#btn-prune-blobs').click();
    await clean.waitFor(() => clean.$('#toast').textContent === '没有残留密文需要清理');
  });
});
