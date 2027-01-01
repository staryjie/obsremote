import { afterEach, describe, expect, it } from 'vitest';
import { mountApp } from './helpers/harness.mjs';
import { VAULT_ID, VAULT_ID_2, makeStatus, makeVault } from './helpers/fixtures.mjs';

const apps = [];
async function mount(opts) {
  const app = await mountApp(opts);
  apps.push(app);
  return app;
}

afterEach(() => {
  while (apps.length) apps.pop().close();
});

function baseRoutes(vaults, extra = {}) {
  return {
    'GET /admin/api/status': { status: 200, body: makeStatus() },
    'GET /admin/api/vaults': { status: 200, body: { vaults } },
    ...extra,
  };
}

function modalButton(app, text) {
  return app.$$('#modal-actions button').find((b) => b.textContent === text);
}

describe('Vault 列表与操作', () => {
  it('渲染名称、短 ID、状态点、设备/同步列与操作按钮，名称按纯文本转义', async () => {
    const xssName = '<img src=x onerror=alert(1)>';
    const app = await mount({
      routes: baseRoutes([
        makeVault({ pendingDevices: 1, pendingPairings: 3 }),
        makeVault({ vaultId: VAULT_ID_2, name: xssName, keySet: false, crdtEnabled: true }),
      ]),
    });

    const rows = app.$$('#vaults-table tbody tr');
    expect(rows).toHaveLength(2);

    const first = rows[0];
    expect(first.textContent).toContain('Aio');
    expect(first.textContent).toContain('aaaaaaaa');
    expect(first.textContent).toContain('密钥已设');
    expect(first.textContent).toContain('协同关');
    expect(first.textContent).toContain('1/2');
    expect(first.textContent).toContain('在线 1');
    expect(first.textContent).toContain('待同步 1');
    expect(first.textContent).toContain('密文 2.0 KB · 文件 5');
    expect(first.querySelectorAll('.ops button')).toHaveLength(3);

    const second = rows[1];
    expect(second.textContent).toContain('密钥未设');
    expect(second.textContent).toContain('协同开');
    expect(second.querySelector('.vault-name').textContent).toBe(xssName);
    expect(second.querySelector('img')).toBeNull();
  });

  it('没有 vault 时整张表格与空态提示正确切换', async () => {
    const app = await mount({ routes: baseRoutes([]) });
    expect(app.$('#vaults-table').hidden).toBe(true);
    expect(app.$('#vaults-table').closest('.table-wrap').hidden).toBe(true);
    expect(app.$('#vaults-empty').hidden).toBe(false);
  });

  it('新建 vault：名称与 TTL 提交后展示配对码弹窗', async () => {
    const app = await mount({
      routes: baseRoutes([], {
        'POST /admin/api/vaults': { status: 200, body: { vaultId: VAULT_ID, name: '新库', pairingCode: 'ABCD-1234', expiresAt: '2027-01-01T10:00:00Z' } },
      }),
    });
    app.$('#btn-new-vault').click();
    expect(app.$('#modal').hidden).toBe(false);
    expect(app.$('#modal-title').textContent).toBe('新建 vault');

    app.input(app.$('#vault-name'), '新库');
    app.$('#vault-ttl').value = '3600';
    modalButton(app, '创建').click();
    await app.waitFor(() => app.$('#modal-title').textContent === '配对码已生成');

    const createCall = app.calls.find((call) => call.method === 'POST' && call.url === '/admin/api/vaults');
    expect(JSON.parse(createCall.body)).toEqual({ ttlSeconds: 3600, name: '新库' });
    expect(app.$('#modal-body').textContent).toContain('ABCD-1234');
    expect(app.$('#modal-body').textContent).toContain(VAULT_ID);
  });

  it('生成配对码按钮调用配对接口并弹出配对码', async () => {
    const app = await mount({
      routes: baseRoutes([makeVault()], {
        [`POST /admin/api/vaults/${VAULT_ID}/pairings`]: { status: 200, body: { pairingCode: 'PAIR-9999', expiresAt: '2027-01-01T10:10:00Z', vaultId: VAULT_ID } },
      }),
    });
    const btn = [...app.$$('#vaults-table tbody .ops button')].find((b) => b.textContent === '生成配对码');
    btn.click();
    await app.waitFor(() => app.$('#modal-title').textContent === '配对码已生成');
    const call = app.calls.find((c) => c.method === 'POST' && c.url.endsWith('/pairings'));
    expect(call.url).toBe(`/admin/api/vaults/${VAULT_ID}/pairings`);
    expect(JSON.parse(call.body)).toEqual({ ttlSeconds: 600 });
    expect(app.$('#modal-body').textContent).toContain('PAIR-9999');
  });

  it('修改 vault 名称：操作弹层 → 改名弹窗 → PATCH 请求', async () => {
    const app = await mount({
      routes: baseRoutes([makeVault()], {
        [`PATCH /admin/api/vaults/${VAULT_ID}`]: { status: 200, body: { vaultId: VAULT_ID, name: '新名字' } },
      }),
    });
    [...app.$$('#vaults-table tbody .ops button')].find((b) => b.textContent === '操作').click();
    expect(app.$('#modal-title').textContent).toContain('Vault 操作');
    [...app.$$('#modal-body .sheet-list button')].find((b) => b.textContent === '修改名称').click();
    expect(app.$('#modal-title').textContent).toBe('修改 vault 名称');

    const input = app.$('#vault-rename');
    expect(input.value).toBe('Aio');
    app.input(input, '新名字');
    modalButton(app, '保存').click();
    await app.waitFor(() => app.$('#toast').textContent === '名称已更新');
    const call = app.calls.find((c) => c.method === 'PATCH');
    expect(call.url).toBe(`/admin/api/vaults/${VAULT_ID}`);
    expect(JSON.parse(call.body)).toEqual({ name: '新名字' });
    expect(app.$('#modal').hidden).toBe(true);
  });

  it('删除 vault 需要粘贴完整 vault id 才能确认', async () => {
    const app = await mount({
      routes: baseRoutes([makeVault()], {
        [`DELETE /admin/api/vaults/${VAULT_ID}`]: { status: 200, body: { deleted: true } },
      }),
    });
    [...app.$$('#vaults-table tbody .ops button')].find((b) => b.textContent === '操作').click();
    [...app.$$('#modal-body .sheet-list button')].find((b) => b.textContent === '删除 vault').click();
    expect(app.$('#modal-title').textContent).toContain('删除 vault');

    const input = app.$('#delete-confirm');
    const confirm = modalButton(app, '确认删除');
    expect(confirm.disabled).toBe(true);
    app.input(input, 'aaaaaaaa');
    expect(confirm.disabled).toBe(true);
    app.input(input, VAULT_ID);
    expect(confirm.disabled).toBe(false);

    confirm.click();
    await app.waitFor(() => app.$('#toast').textContent === 'vault 已删除');
    const call = app.calls.find((c) => c.method === 'DELETE');
    expect(JSON.parse(call.body)).toEqual({ confirm: VAULT_ID });
  });

  it('操作弹层中的危险项带 danger 样式，取消会关闭弹窗', async () => {
    const app = await mount({ routes: baseRoutes([makeVault()]) });
    [...app.$$('#vaults-table tbody .ops button')].find((b) => b.textContent === '操作').click();
    const items = app.$$('#modal-body .sheet-list button');
    expect(items.map((b) => b.textContent)).toEqual(['修改名称', '删除 vault']);
    expect(items[1].classList.contains('danger')).toBe(true);
    modalButton(app, '取消').click();
    expect(app.$('#modal').hidden).toBe(true);
  });
});
