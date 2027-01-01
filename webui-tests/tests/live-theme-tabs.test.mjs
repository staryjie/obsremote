import { afterEach, describe, expect, it } from 'vitest';
import { mountApp, sleep } from './helpers/harness.mjs';
import { makeDevice, makePairing, makeStatus, makeVault } from './helpers/fixtures.mjs';

const apps = [];
async function mount(opts) {
  const app = await mountApp(opts);
  apps.push(app);
  return app;
}

afterEach(() => {
  while (apps.length) apps.pop().close();
});

function baseRoutes(extra = {}) {
  return {
    'GET /admin/api/status': { status: 401, body: { error: 'unauthorized' } },
    'GET /admin/api/vaults': { status: 200, body: { vaults: [makeVault()] } },
    ...extra,
  };
}

function okRoutes(extra = {}) {
  return {
    'GET /admin/api/status': { status: 200, body: makeStatus() },
    'GET /admin/api/vaults': { status: 200, body: { vaults: [makeVault()] } },
    ...extra,
  };
}

describe('主题、标签页、实时状态与弹窗', () => {
  it('默认深色主题，切换后写入 localStorage 并更新按钮文案', async () => {
    const app = await mount({ routes: okRoutes() });
    expect(app.document.documentElement.dataset.theme).toBe('dark');
    expect(app.$('#btn-theme').textContent).toBe('切换浅色');

    app.$('#btn-theme').click();
    expect(app.document.documentElement.dataset.theme).toBe('light');
    expect(app.window.localStorage.getItem('obsremote-theme')).toBe('light');
    expect(app.$('#btn-theme').textContent).toBe('切换深色');

    app.$('#btn-theme').click();
    expect(app.document.documentElement.dataset.theme).toBe('dark');
    expect(app.window.localStorage.getItem('obsremote-theme')).toBe('dark');
  });

  it('启动时恢复已保存的浅色主题', async () => {
    const app = await mount({ routes: okRoutes(), theme: 'light' });
    expect(app.document.documentElement.dataset.theme).toBe('light');
    expect(app.$('#btn-theme').textContent).toBe('切换深色');
  });

  it('切换标签页更新 aria-selected、面板可见性与 URL hash，并按需加载数据', async () => {
    const app = await mount({
      routes: okRoutes({
        'GET /admin/api/devices': { status: 200, body: { devices: [makeDevice()] } },
        'GET /admin/api/pairings': { status: 200, body: { pairings: [makePairing()] } },
      }),
    });
    expect(app.window.location.hash).toBe('#vaults');
    expect(app.$('#tab-vaults').hidden).toBe(false);

    app.window.document.querySelector('.tabs [data-tab="devices"]').click();
    await app.waitFor(() => app.$('#tab-devices').hidden === false && app.$$('#devices-table tbody tr').length === 1);
    expect(app.window.location.hash).toBe('#devices');
    expect(app.$('#tab-vaults').hidden).toBe(true);
    expect(app.window.document.querySelector('.tabs [data-tab="devices"]').getAttribute('aria-selected')).toBe('true');
    expect(app.calls.some((c) => c.url === '/admin/api/devices')).toBe(true);

    app.window.document.querySelector('.tabs [data-tab="pairings"]').click();
    await app.waitFor(() => app.$('#tab-pairings').hidden === false && app.$$('#pairings-table tbody tr').length === 1);
    expect(app.window.location.hash).toBe('#pairings');
    expect(app.calls.some((c) => c.url === '/admin/api/pairings')).toBe(true);
  });

  it('启动时按 hash 打开对应标签页，未知 hash 回到 vaults', async () => {
    const app = await mount({
      routes: okRoutes({ 'GET /admin/api/devices': { status: 200, body: { devices: [] } } }),
      autoBoot: false,
    });
    app.window.location.hash = '#devices';
    await app.boot();
    await app.waitFor(() => app.$('#tab-devices').hidden === false);
    expect(app.window.document.querySelector('.tabs [data-tab="devices"]').getAttribute('aria-selected')).toBe('true');

    app.window.location.hash = '#not-a-tab';
    app.window.dispatchEvent(new app.window.Event('hashchange'));
    expect(app.$('#tab-devices').hidden).toBe(false);

    app.window.document.querySelector('.tabs [data-tab="backups"]').click();
    expect(app.window.location.hash).toBe('#backups');
    app.window.location.hash = '#vaults';
    app.window.dispatchEvent(new app.window.Event('popstate'));
    await app.waitFor(() => app.$('#tab-vaults').hidden === false);
    expect(app.window.document.querySelector('.tabs [data-tab="vaults"]').getAttribute('aria-selected')).toBe('true');
  });

  it('SSE 连接后显示实时状态，change 事件触发去抖刷新', async () => {
    const app = await mount({ routes: okRoutes(), autoBoot: false });
    expect(app.$('#live-text').textContent).toBe('连接中');
    await app.boot();
    expect(app.eventSources).toHaveLength(1);
    expect(app.eventSources[0].url).toBe('/admin/api/events');

    app.eventSources[0].open();
    expect(app.$('#live-text').textContent).toBe('实时 · 已连接');
    expect(app.$('#live-state').className).toBe('live-state ok');

    const statusCalls = app.calls.filter((c) => c.url === '/admin/api/status').length;
    app.eventSources[0].emit('change');
    await app.waitFor(() => app.calls.filter((c) => c.url === '/admin/api/status').length > statusCalls);
  });

  it('SSE 断开后退化为轮询兜底状态并探测会话', async () => {
    const app = await mount({ routes: okRoutes(), autoBoot: false });
    await app.boot();
    const statusCalls = app.calls.filter((c) => c.url === '/admin/api/status').length;
    app.eventSources[0].fail();
    expect(app.$('#live-text').textContent).toBe('重连中 · 轮询兜底');
    expect(app.$('#live-state').className).toBe('live-state warn');
    await app.waitFor(() => app.calls.filter((c) => c.url === '/admin/api/status').length > statusCalls);
  });

  it('SSE 断线探测到 401 时关闭连接并回到登录页', async () => {
    let statusHits = 0;
    const app = await mount({
      routes: okRoutes({
        'GET /admin/api/status': () => {
          statusHits += 1;
          return statusHits === 1 ? { status: 200, body: makeStatus() } : { status: 401, body: { error: 'unauthorized' } };
        },
      }),
      autoBoot: false,
    });
    await app.boot();
    app.eventSources[0].fail();
    await app.waitFor(() => app.$('#login-view').hidden === false);
    expect(app.$('#login-error').textContent).toBe('会话已过期，请重新登录');
    expect(app.eventSources[0].closed).toBe(true);
  });

  it('浏览器不支持 EventSource 时直接进入轮询模式', async () => {
    const app = await mount({ routes: okRoutes(), eventSource: false });
    expect(app.$('#live-text').textContent).toBe('轮询刷新 · 15 秒');
    expect(app.$('#live-state').className).toBe('live-state muted');
    expect(app.eventSources).toHaveLength(0);
  });

  it('刷新按钮在请求期间禁用并显示「刷新中…」', async () => {
    let hit = 0;
    const app = await mount({
      routes: okRoutes({
        'GET /admin/api/status': () => {
          hit += 1;
          return { status: 200, body: makeStatus() };
        },
      }),
    });
    const before = hit;
    const btn = app.$('#btn-refresh');
    const click = btn.click();
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toBe('刷新中…');
    await app.waitFor(() => btn.disabled === false && btn.textContent === '刷新');
    expect(hit).toBeGreaterThan(before);
    void click;
  });

  it('弹窗焦点进入输入框、Tab 在首尾循环、Escape 关闭并把焦点还给触发按钮', async () => {
    const app = await mount({ routes: okRoutes() });
    const opener = app.$('#btn-new-vault');
    opener.focus();
    opener.click();
    expect(app.$('#modal').hidden).toBe(false);
    expect(app.document.activeElement).toBe(app.$('#vault-name'));

    const focusables = app.$$('#modal a[href], #modal button, #modal input, #modal select, #modal textarea')
      .filter((el) => !el.disabled && el.offsetParent !== null);
    const first = focusables[0];
    const last = focusables[focusables.length - 1];

    last.focus();
    app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    expect(app.document.activeElement).toBe(first);

    first.focus();
    app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
    expect(app.document.activeElement).toBe(last);

    app.document.dispatchEvent(new app.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(app.$('#modal').hidden).toBe(true);
    expect(app.document.activeElement).toBe(opener);
  });

  it('点击遮罩关闭弹窗', async () => {
    const app = await mount({ routes: okRoutes() });
    app.$('#btn-new-vault').click();
    expect(app.$('#modal').hidden).toBe(false);
    app.$('#modal').click();
    expect(app.$('#modal').hidden).toBe(true);
  });

  it('Vault 状态弹窗加载统计与设备表，关闭后停止刷新', async () => {
    const app = await mount({
      routes: okRoutes({
        'GET /admin/api/vaults/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/status': {
          status: 200,
          body: {
            vault: { vaultId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', name: 'Aio', crdtEnabled: true },
            stats: {
              onlineDevices: 1, files: 5, revisions: 12, docFiles: 2, docUpdates: 8, docSnapshots: 1,
              blobCount: 6, blobBytes: 2048, latestSeq: 30, pendingDevices: 1,
              lastActivityAt: '2027-01-01T10:05:00Z',
            },
            online: { count: 1, deviceIds: [makeDevice().deviceId] },
            devices: [makeDevice()],
          },
        },
      }),
    });
    [...app.$$('#vaults-table tbody button')].find((b) => b.textContent === '状态').click();
    expect(app.$('#modal-title').textContent).toBe('Vault 状态 · Aio（aaaaaaaa）');
    await app.waitFor(() => app.$('#modal-body').textContent.includes('最新事件序号'));
    const body = app.$('#modal-body');
    expect(body.textContent).toContain('协同开');
    expect(body.textContent).toContain('待同步设备 1');
    expect(body.textContent).toContain('在线设备');
    expect(body.querySelectorAll('.stat-card')).toHaveLength(9);
    expect(body.querySelectorAll('table tbody tr')).toHaveLength(1);
    expect(body.textContent).toContain('我的手机');

    const statusCalls = app.calls.filter((c) => c.url.endsWith('/status')).length;
    [...app.$$('#modal-actions button')].find((b) => b.textContent === '刷新').click();
    await app.waitFor(() => app.calls.filter((c) => c.url.endsWith('/status')).length > statusCalls);

    [...app.$$('#modal-actions button')].find((b) => b.textContent === '关闭').click();
    expect(app.$('#modal').hidden).toBe(true);
    await sleep(50);
    const afterClose = app.calls.filter((c) => c.url.endsWith('/status')).length;
    await sleep(50);
    expect(app.calls.filter((c) => c.url.endsWith('/status')).length).toBe(afterClose);
  });
});
