import { afterEach, describe, expect, it } from 'vitest';
import { mountApp } from './helpers/harness.mjs';
import { makePairing, makeStatus, makeVault } from './helpers/fixtures.mjs';

const apps = [];
async function mount(opts) {
  const app = await mountApp(opts);
  apps.push(app);
  return app;
}

afterEach(() => {
  while (apps.length) apps.pop().close();
});

function routesWith(pairings) {
  return {
    'GET /admin/api/status': { status: 200, body: makeStatus() },
    'GET /admin/api/vaults': { status: 200, body: { vaults: [makeVault()] } },
    'GET /admin/api/pairings': { status: 200, body: { pairings } },
  };
}

describe('配对码列表', () => {
  it('有效配对码显示「查看」按钮，点击后弹窗展示可复制明文', async () => {
    const app = await mount({
      routes: routesWith([makePairing({ id: 'PAIR-AAAA', code: 'ABCD-EFGH' })]),
    });
    app.document.querySelector('.tabs [data-tab="pairings"]').click();
    await app.waitFor(
      () => app.$('#tab-pairings').hidden === false && app.$$('#pairings-table tbody tr').length === 1,
    );
    const row = app.$('#pairings-table tbody tr');
    const viewBtn = row.querySelector('button');
    expect(viewBtn?.textContent).toBe('查看');

    viewBtn.click();
    await app.waitFor(() => app.$('#modal').hidden === false);
    expect(app.$('#modal-title').textContent).toBe('查看配对码');
    expect(app.$('.code-big').textContent).toBe('ABCD-EFGH');
    expect(app.$('#modal button.primary').textContent).toBe('复制');
  });

  it('已使用与已过期的配对码没有「查看」按钮，也不会展示明文', async () => {
    const app = await mount({
      routes: routesWith([
        makePairing({ id: 'PAIR-AAAA', status: 'used', usedAt: '2027-01-01T09:05:00Z' }),
        makePairing({ id: 'PAIR-BBBB', status: 'expired', expiresAt: '2026-12-31T09:00:00Z' }),
      ]),
    });
    app.document.querySelector('.tabs [data-tab="pairings"]').click();
    await app.waitFor(
      () => app.$('#tab-pairings').hidden === false && app.$$('#pairings-table tbody tr').length === 2,
    );
    for (const row of app.$$('#pairings-table tbody tr')) {
      expect(row.querySelector('button')).toBeNull();
      expect(row.textContent).not.toContain('ABCD-EFGH');
    }
  });
});
