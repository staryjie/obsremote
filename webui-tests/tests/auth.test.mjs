import { afterEach, describe, expect, it } from 'vitest';
import { mountApp } from './helpers/harness.mjs';
import { makeStatus, makeVault } from './helpers/fixtures.mjs';

const apps = [];
async function mount(opts) {
  const app = await mountApp(opts);
  apps.push(app);
  return app;
}

afterEach(() => {
  while (apps.length) apps.pop().close();
});

describe('认证与启动', () => {
  it('未登录（/status 401）时显示登录页并把焦点放到令牌输入框', async () => {
    const app = await mount({ routes: { 'GET /admin/api/status': { status: 401, body: { error: 'unauthorized' } } } });
    expect(app.$('#login-view').hidden).toBe(false);
    expect(app.$('#app-view').hidden).toBe(true);
    expect(app.document.activeElement.id).toBe('login-token');
  });

  it('已登录时直接进入应用：读数条、版本、SSE 与默认 Vault 列表', async () => {
    const app = await mount({
      routes: {
        'GET /admin/api/status': { status: 200, body: makeStatus() },
        'GET /admin/api/vaults': { status: 200, body: { vaults: [makeVault()] } },
      },
    });
    expect(app.$('#app-view').hidden).toBe(false);
    expect(app.$('#login-view').hidden).toBe(true);
    expect(app.$('#app-version').textContent).toBe('0.0.28');
    expect(app.$('#stat-vaults').textContent).toBe('2');
    expect(app.$('#stat-keyed').textContent).toBe('1');
    expect(app.$('#stat-devices').textContent).toBe('3');
    expect(app.$('#stat-online').textContent).toBe('1');
    expect(app.$('#stat-pending').textContent).toBe('2');
    expect(app.$('#stat-online-item').classList.contains('live')).toBe(true);
    expect(app.eventSources).toHaveLength(1);
    expect(app.eventSources[0].url).toBe('/admin/api/events');
    expect(app.$('#vaults-table tbody tr')).toBeTruthy();
  });

  it('提交登录成功后进入应用并发送正确的请求头', async () => {
    let loggedIn = false;
    const app = await mount({
      routes: {
        'GET /admin/api/status': () => (loggedIn ? { status: 200, body: makeStatus() } : { status: 401, body: { error: 'unauthorized' } }),
        'POST /admin/api/login': () => { loggedIn = true; return { status: 204, body: null }; },
        'GET /admin/api/vaults': { status: 200, body: { vaults: [] } },
      },
    });
    app.$('#login-token').value = 'secret-token';
    app.$('#login-form').dispatchEvent(new app.window.Event('submit', { bubbles: true, cancelable: true }));
    await app.waitFor(() => app.$('#app-view').hidden === false);

    const loginCall = app.calls.find((call) => call.url === '/admin/api/login');
    expect(loginCall.method).toBe('POST');
    expect(loginCall.init.headers['X-Obsremote-Request']).toBe('1');
    expect(JSON.parse(loginCall.body)).toEqual({ token: 'secret-token' });
    expect(app.$('#login-token').value).toBe('');
    expect(app.$('#login-view').hidden).toBe(true);
    expect(app.eventSources).toHaveLength(1);
  });

  it.each([
    [401, '令牌不正确'],
    [429, '尝试过于频繁，请稍后再试'],
  ])('登录返回 %i 时展示错误文案：%s', async (status, message) => {
    const app = await mount({
      routes: {
        'GET /admin/api/status': { status: 401, body: { error: 'unauthorized' } },
        'POST /admin/api/login': { status, body: { error: 'x' } },
      },
    });
    app.$('#login-token').value = 'wrong-token';
    app.$('#login-form').dispatchEvent(new app.window.Event('submit', { bubbles: true, cancelable: true }));
    await app.waitFor(() => app.$('#login-error').hidden === false);
    expect(app.$('#login-error').textContent).toBe(message);
    expect(app.$('#app-view').hidden).toBe(true);
  });

  it('启动时无法连接 Hub 会显示登录页与错误提示', async () => {
    const app = await mount({
      routes: {
        'GET /admin/api/status': () => { throw new Error('network down'); },
      },
    });
    expect(app.$('#login-view').hidden).toBe(false);
    expect(app.$('#login-error').textContent).toBe('无法连接到 Hub，请刷新重试');
  });

  it('退出登录会调用 /logout、回到登录页并关闭 SSE', async () => {
    const app = await mount({
      routes: {
        'GET /admin/api/status': { status: 200, body: makeStatus() },
        'GET /admin/api/vaults': { status: 200, body: { vaults: [] } },
        'POST /admin/api/logout': { status: 204, body: null },
      },
    });
    const source = app.eventSources[0];
    app.$('#btn-logout').click();
    await app.waitFor(() => app.$('#login-view').hidden === false);
    expect(app.calls.some((call) => call.method === 'POST' && call.url === '/admin/api/logout')).toBe(true);
    expect(source.closed).toBe(true);
    expect(app.$('#app-view').hidden).toBe(true);
  });
});
