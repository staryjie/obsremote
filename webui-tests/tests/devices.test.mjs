import { afterEach, describe, expect, it } from 'vitest';
import { mountApp } from './helpers/harness.mjs';
import { DEVICE_ID, DEVICE_ID_2, VAULT_ID, makeDevice, makeStatus, makeVault } from './helpers/fixtures.mjs';

const apps = [];
async function mount(opts) {
  const app = await mountApp(opts);
  apps.push(app);
  return app;
}

afterEach(() => {
  while (apps.length) apps.pop().close();
});

function baseRoutes(devices, extra = {}) {
  return {
    'GET /admin/api/status': { status: 200, body: makeStatus() },
    'GET /admin/api/vaults': { status: 200, body: { vaults: [makeVault()] } },
    'GET /admin/api/devices': { status: 200, body: { devices } },
    ...extra,
  };
}

async function openDevicesTab(app) {
  app.window.document.querySelector('.tabs [data-tab="devices"]').click();
  await app.waitFor(() => app.$('#tab-devices').hidden === false && app.$$('#devices-table tbody tr').length > 0);
}

function modalButton(app, text) {
  return app.$$('#modal-actions button').find((b) => b.textContent === text);
}

describe('设备列表与操作', () => {
  it('渲染不同状态的设备：状态文案、在线点、同步徽标与续期按钮', async () => {
    const app = await mount({
      routes: baseRoutes([
        makeDevice(),
        makeDevice({ deviceId: DEVICE_ID_2, status: 'disabled', online: false, disabledAt: '2027-01-01T09:00:00Z' }),
        makeDevice({ deviceId: 'device-expired', status: 'expired', online: false }),
        makeDevice({ deviceId: 'device-revoked', status: 'revoked', online: false }),
        makeDevice({ deviceId: 'device-unreported', reportedAt: null, lag: 0, pendingUploads: 0 }),
        makeDevice({ deviceId: 'device-lag', lag: 3, pendingUploads: 2 }),
      ]),
    });
    await openDevicesTab(app);
    const rows = app.$$('#devices-table tbody tr');
    expect(rows).toHaveLength(6);

    expect(rows[0].textContent).toContain('正常');
    expect(rows[0].textContent).toContain('在线');
    expect(rows[0].textContent).toContain('已同步');
    expect([...rows[0].querySelectorAll('.ops button')].map((b) => b.textContent)).toEqual(['续期', '操作']);

    expect(rows[1].textContent).toContain('已禁用');
    expect(rows[1].textContent).toContain('禁用 ');
    expect(rows[1].textContent).toContain('离线');
    expect([...rows[1].querySelectorAll('.ops button')].map((b) => b.textContent)).toEqual(['续期', '操作']);

    expect(rows[2].textContent).toContain('已过期');
    expect(rows[3].textContent).toContain('已吊销');
    expect([...rows[3].querySelectorAll('.ops button')].map((b) => b.textContent)).toEqual(['操作']);

    expect(rows[4].textContent).toContain('未上报');
    expect(rows[5].textContent).toContain('落后 3 条 · 待上传 2');
  });

  it('操作弹层按设备状态给出可用动作', async () => {
    const app = await mount({
      routes: baseRoutes([
        makeDevice(),
        makeDevice({ deviceId: DEVICE_ID_2, status: 'revoked' }),
      ]),
    });
    await openDevicesTab(app);

    [...app.$$('#devices-table tbody tr')[0].querySelectorAll('.ops button')].find((b) => b.textContent === '操作').click();
    expect(app.$$('#modal-body .sheet-list button').map((b) => b.textContent)).toEqual(['禁用', '续期', '吊销', '删除设备']);
    modalButton(app, '取消').click();

    [...app.$$('#devices-table tbody tr')[1].querySelectorAll('.ops button')].find((b) => b.textContent === '操作').click();
    expect(app.$$('#modal-body .sheet-list button').map((b) => b.textContent)).toEqual(['删除设备']);
  });

  it('禁用设备：操作 → 禁用 → 确认，调用 /disable', async () => {
    const app = await mount({
      routes: baseRoutes([makeDevice()], {
        [`POST /admin/api/devices/${DEVICE_ID}/disable`]: { status: 200, body: { disabled: true } },
      }),
    });
    await openDevicesTab(app);
    [...app.$$('#devices-table tbody .ops button')].find((b) => b.textContent === '操作').click();
    [...app.$$('#modal-body .sheet-list button')].find((b) => b.textContent === '禁用').click();
    expect(app.$('#modal-title').textContent).toBe('禁用设备');
    modalButton(app, '确认禁用').click();
    await app.waitFor(() => app.$('#toast').textContent === '设备已禁用');
    expect(app.calls.some((c) => c.method === 'POST' && c.url.endsWith(`/devices/${DEVICE_ID}/disable`))).toBe(true);
  });

  it('启用设备：调用 /enable 并提示', async () => {
    const app = await mount({
      routes: baseRoutes([makeDevice({ status: 'disabled' })], {
        [`POST /admin/api/devices/${DEVICE_ID}/enable`]: { status: 200, body: { enabled: true } },
      }),
    });
    await openDevicesTab(app);
    [...app.$$('#devices-table tbody .ops button')].find((b) => b.textContent === '操作').click();
    [...app.$$('#modal-body .sheet-list button')].find((b) => b.textContent === '启用').click();
    expect(app.$('#modal-title').textContent).toBe('启用设备');
    modalButton(app, '确认启用').click();
    await app.waitFor(() => app.$('#toast').textContent === '设备已启用');
    expect(app.calls.some((c) => c.method === 'POST' && c.url.endsWith(`/devices/${DEVICE_ID}/enable`))).toBe(true);
  });

  it('行内续期按钮：确认后调用 /renew', async () => {
    const app = await mount({
      routes: baseRoutes([makeDevice()], {
        [`POST /admin/api/devices/${DEVICE_ID}/renew`]: { status: 200, body: { expiresAt: '2027-02-01T00:00:00Z' } },
      }),
    });
    await openDevicesTab(app);
    [...app.$$('#devices-table tbody .ops button')].find((b) => b.textContent === '续期').click();
    expect(app.$('#modal-title').textContent).toBe('续期设备');
    modalButton(app, '确认续期').click();
    await app.waitFor(() => app.$('#toast').textContent === '设备已续期');
    expect(app.calls.some((c) => c.method === 'POST' && c.url.endsWith(`/devices/${DEVICE_ID}/renew`))).toBe(true);
  });

  it('吊销设备：确认后调用 /revoke', async () => {
    const app = await mount({
      routes: baseRoutes([makeDevice()], {
        [`POST /admin/api/devices/${DEVICE_ID}/revoke`]: { status: 200, body: { revoked: true } },
      }),
    });
    await openDevicesTab(app);
    [...app.$$('#devices-table tbody .ops button')].find((b) => b.textContent === '操作').click();
    [...app.$$('#modal-body .sheet-list button')].find((b) => b.textContent === '吊销').click();
    expect(app.$('#modal-title').textContent).toBe('吊销设备');
    modalButton(app, '确认吊销').click();
    await app.waitFor(() => app.$('#toast').textContent === '设备已吊销');
    expect(app.calls.some((c) => c.method === 'POST' && c.url.endsWith(`/devices/${DEVICE_ID}/revoke`))).toBe(true);
  });

  it('删除设备：DELETE /devices/:id', async () => {
    const app = await mount({
      routes: baseRoutes([makeDevice({ status: 'revoked' })], {
        [`DELETE /admin/api/devices/${DEVICE_ID}`]: { status: 200, body: { deleted: true } },
      }),
    });
    await openDevicesTab(app);
    [...app.$$('#devices-table tbody .ops button')].find((b) => b.textContent === '操作').click();
    [...app.$$('#modal-body .sheet-list button')].find((b) => b.textContent === '删除设备').click();
    expect(app.$('#modal-title').textContent).toBe('删除设备');
    modalButton(app, '确认删除').click();
    await app.waitFor(() => app.$('#toast').textContent === '设备已删除');
    const call = app.calls.find((c) => c.method === 'DELETE' && c.url.endsWith(`/devices/${DEVICE_ID}`));
    expect(call).toBeTruthy();
  });

  it('清理已失效设备：调用 /devices/prune 并提示删除数量', async () => {
    const app = await mount({
      routes: baseRoutes([makeDevice()], {
        'POST /admin/api/devices/prune': { status: 200, body: { deleted: 3 } },
      }),
    });
    await openDevicesTab(app);
    app.$('#btn-prune-devices').click();
    expect(app.$('#modal-title').textContent).toBe('清理已失效设备');
    modalButton(app, '确认清理').click();
    await app.waitFor(() => app.$('#toast').textContent === '已删除 3 台失效设备');
  });

  it('状态冲突（409 invalid_state）用可读文案提示', async () => {
    const app = await mount({
      routes: baseRoutes([makeDevice()], {
        [`POST /admin/api/devices/${DEVICE_ID}/disable`]: { status: 409, body: { error: 'invalid_state' } },
      }),
    });
    await openDevicesTab(app);
    [...app.$$('#devices-table tbody .ops button')].find((b) => b.textContent === '操作').click();
    [...app.$$('#modal-body .sheet-list button')].find((b) => b.textContent === '禁用').click();
    modalButton(app, '确认禁用').click();
    await app.waitFor(() => app.$('#toast').textContent === '设备当前状态不允许该操作，请刷新后重试');
  });
});
