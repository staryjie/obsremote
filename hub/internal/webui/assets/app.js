'use strict';

// ---------- 基础工具 ----------

const state = {
  tab: 'vaults',
  status: null,
  vaults: [],
  pairings: [],
  devices: [],
  backups: [],
  backupRetention: null,
  restore: null,
};

const TABS = ['vaults', 'pairings', 'devices', 'backups', 'maintenance'];
const TTL_OPTIONS = [600, 3600, 86400];

function $(selector, root = document) {
  return root.querySelector(selector);
}

function $all(selector, root = document) {
  return Array.from(root.querySelectorAll(selector));
}

// ---------- 主题 ----------

const THEME_KEY = 'obsremote-theme';

function applyTheme(theme) {
  const t = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = t;
  const btn = $('#btn-theme');
  if (btn) {
    btn.textContent = t === 'dark' ? '切换浅色' : '切换深色';
    btn.setAttribute('aria-label', t === 'dark' ? '切换到浅色主题' : '切换到深色主题');
  }
}

function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  try { localStorage.setItem(THEME_KEY, next); } catch { /* 忽略：隐私模式等 */ }
  applyTheme(next);
}

function initTheme() {
  let saved = null;
  try { saved = localStorage.getItem(THEME_KEY); } catch { /* 忽略 */ }
  applyTheme(saved === 'light' ? 'light' : 'dark');
}

/** 创建元素：props 支持 class/text/dataset/on* 事件，其余作为属性。 */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key === 'dataset') Object.assign(node.dataset, value);
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (value !== false && value !== null && value !== undefined) node.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function shortId(id, len = 8) {
  return String(id || '').slice(0, len);
}

/** vault 展示名：有名称时「名称（shortId）」，未命名时只显示 shortId；名称仅用于界面识别。 */
function vaultLabel(vault) {
  const sid = shortId(vault.vaultId);
  return vault.name ? `${vault.name}（${sid}）` : sid;
}

/** 按 vaultId 从已加载的 vault 列表里取展示名，找不到时回退 shortId。 */
function vaultLabelById(vaultId) {
  const v = state.vaults.find((x) => x.vaultId === vaultId);
  return v && v.name ? `${v.name}（${shortId(vaultId)}）` : shortId(vaultId);
}

function fmtTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('zh-CN', { hour12: false });
}

function fmtBytes(n) {
  if (n === null || n === undefined) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

let toastTimer = null;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3000);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // 非安全上下文（或浏览器拒绝）时退回 execCommand
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.append(area);
  area.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  area.remove();
  return ok;
}

function copyButton(text, label = '复制') {
  return h('button', {
    type: 'button', class: 'link', title: '复制完整值',
    onclick: async () => {
      const ok = await copyText(text);
      toast(ok ? '已复制' : '复制失败，请手动选择复制');
    },
  }, label);
}

/** 状态：小圆点 + 文字，避免满屏彩色胶囊。 */
function stateDot(text, tone = 'muted') {
  return h('span', { class: 'state ' + tone }, h('span', { class: 'dot' }), text);
}

/** 结果区：label 小字 + 等宽数值，按网格排开。 */
function resultGrid(el, fields) {
  el.replaceChildren(...fields.map(([label, value]) => h('div', { class: 'result-item' },
    h('span', { class: 'result-label', text: label }),
    h('span', { class: 'result-value', text: String(value) }),
  )));
  el.classList.add('result-grid');
  el.hidden = false;
}

/** 空态：连表格外框一起隐藏，避免留下一条空边框线。 */
function setTableEmpty(table, empty) {
  table.hidden = empty;
  const wrap = table.closest('.table-wrap');
  if (wrap) wrap.hidden = empty;
}

// ---------- API ----------

class ApiError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

async function api(method, path, body) {
  const headers = {};
  if (method !== 'GET' && method !== 'HEAD') headers['X-Obsremote-Request'] = '1';
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch('/admin/api' + path, {
    method,
    headers,
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || `HTTP ${res.status}`);
  return data;
}

function handleError(err) {
  if (err instanceof ApiError) {
    if (err.status === 401) { showLogin('会话已过期，请重新登录'); return; }
    toast(errorText(err.code));
    return;
  }
  toast('请求失败：' + (err && err.message ? err.message : err));
}

function errorText(code) {
  const map = {
    invalid_request: '请求参数不合法',
    invalid_token: '令牌不正确',
    rate_limited: '尝试过于频繁，请稍后再试',
    csrf_required: '请求被拒绝（缺少校验头），请刷新页面重试',
    unauthorized: '会话已过期，请重新登录',
    vault_not_found: 'vault 不存在',
    device_not_found: '设备不存在',
    device_revoked: '设备已被吊销',
    device_disabled: '设备已被禁用',
    invalid_state: '设备当前状态不允许该操作，请刷新后重试',
    confirm_mismatch: '确认内容与 vault id 不一致',
    invalid_backup: '备份包无效或不兼容（详情见 Hub 日志）',
    backup_exists: '已存在同名备份，请改名后再上传',
    too_large: '上传文件超过大小上限',
    not_found: '资源不存在',
    internal: '服务器内部错误',
  };
  return map[code] || ('请求失败：' + code);
}

// ---------- 实时刷新（SSE；断线时降级轮询） ----------

let liveSource = null;
let liveRefreshTimer = null;
let livePollTimer = null;

function setLiveState(tone, text) {
  const el = $('#live-state');
  if (!el) return;
  el.className = 'live-state ' + tone;
  const label = $('#live-text');
  if (label) label.textContent = text;
}

function scheduleLiveRefresh(delay = 300) {
  if (liveRefreshTimer) return;
  liveRefreshTimer = setTimeout(async () => {
    liveRefreshTimer = null;
    if ($('#app-view').hidden) return;
    await refreshAll();
    if (vaultStatusVaultId) await refreshVaultStatus();
  }, delay);
}

function stopLivePolling() {
  if (livePollTimer) {
    clearInterval(livePollTimer);
    livePollTimer = null;
  }
}

function startLivePolling() {
  if (livePollTimer) return;
  livePollTimer = setInterval(() => {
    if (!$('#app-view').hidden) scheduleLiveRefresh(0);
  }, 15000);
}

function closeLive() {
  if (liveSource) {
    liveSource.close();
    liveSource = null;
  }
  stopLivePolling();
  if (liveRefreshTimer) {
    clearTimeout(liveRefreshTimer);
    liveRefreshTimer = null;
  }
}

function connectLive() {
  if (liveSource) return;
  if (typeof EventSource !== 'function') {
    setLiveState('muted', '轮询刷新 · 15 秒');
    startLivePolling();
    return;
  }
  liveSource = new EventSource('/admin/api/events');
  liveSource.onopen = () => {
    setLiveState('ok', '实时 · 已连接');
    stopLivePolling();
    scheduleLiveRefresh(0);
  };
  liveSource.addEventListener('change', () => scheduleLiveRefresh());
  liveSource.onerror = () => {
    // 浏览器会自动重连；断线期间用低频轮询兜底，并探测会话是否已过期。
    setLiveState('warn', '重连中 · 轮询兜底');
    startLivePolling();
    api('GET', '/status').then((st) => { state.status = st; }).catch((err) => {
      if (err instanceof ApiError && err.status === 401) {
        closeLive();
        showLogin('会话已过期，请重新登录');
      }
    });
  };
}

// ---------- 视图切换 ----------

function showLogin(message) {
  closeLive();
  $('#app-view').hidden = true;
  $('#login-view').hidden = false;
  const err = $('#login-error');
  if (message) { err.textContent = message; err.hidden = false; } else { err.hidden = true; }
  $('#login-token').focus();
}

function showApp() {
  $('#login-view').hidden = true;
  $('#app-view').hidden = false;
  $('#login-error').hidden = true;
}

async function submitLogin(event) {
  event.preventDefault();
  const token = $('#login-token').value.trim();
  if (!token) return;
  try {
    const res = await fetch('/admin/api/login', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Obsremote-Request': '1' },
      body: JSON.stringify({ token }),
    });
    if (res.status === 204) {
      $('#login-token').value = '';
      await enterApp();
      return;
    }
    showLogin(errorText(res.status === 401 ? 'invalid_token' : res.status === 429 ? 'rate_limited' : 'internal'));
  } catch {
    showLogin('无法连接到 Hub，请稍后重试');
  }
}

async function logout() {
  try { await api('POST', '/logout'); } catch { /* 忽略：直接回登录页 */ }
  showLogin();
}

async function enterApp() {
  showApp();
  try {
    await loadStatus();
  } catch (err) { handleError(err); return; }
  connectLive();
  switchTab(tabFromHash() || state.tab);
}

// ---------- 状态与标签 ----------

function applyStatus(st) {
  state.status = st;
  $('#app-version').textContent = st.version || '';
  const c = st.counts || {};
  const online = c.onlineDevices ?? 0;
  $('#stat-vaults').textContent = String(c.vaults ?? 0);
  $('#stat-keyed').textContent = String(c.keyedVaults ?? 0);
  $('#stat-devices').textContent = String(c.activeDevices ?? 0);
  $('#stat-online').textContent = String(online);
  $('#stat-online-item').classList.toggle('live', online > 0);
  $('#stat-pending').textContent = String(c.pendingPairings ?? 0);
  $('#last-updated').textContent = '更新于 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
}

async function loadStatus() {
  applyStatus(await api('GET', '/status'));
}

function tabFromHash() {
  const name = location.hash.replace(/^#/, '');
  return TABS.includes(name) ? name : null;
}

function syncTabFromHash() {
  const name = tabFromHash();
  if (name && name !== state.tab) switchTab(name, { fromHash: true });
}

function switchTab(name, opts = {}) {
  if (!TABS.includes(name)) name = 'vaults';
  if (!opts.fromHash && location.hash !== '#' + name) {
    history.pushState(null, '', '#' + name);
  }
  state.tab = name;
  for (const btn of $all('.tabs [role="tab"]')) {
    const active = btn.dataset.tab === name;
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    btn.classList.toggle('active', active);
  }
  for (const tab of TABS) $('#tab-' + tab).hidden = tab !== name;
  loadTab();
}

async function loadTab() {
  try {
    switch (state.tab) {
      case 'vaults': await loadVaults(); break;
      case 'pairings': await loadVaults(); await loadPairings(); break;
      case 'devices': await loadVaults(); await loadDevices(); break;
      case 'backups': await loadBackups(); break;
      case 'maintenance': break;
    }
  } catch (err) { handleError(err); }
}

async function refreshAll() {
  try {
    await loadStatus();
  } catch (err) { handleError(err); return; }
  await loadTab();
}

// ---------- Vaults ----------

async function loadVaults() {
  const data = await api('GET', '/vaults');
  state.vaults = data.vaults || [];
  renderVaults();
  syncVaultFilters();
}

function syncVaultFilters() {
  for (const select of [$('#pairings-filter'), $('#devices-filter')]) {
    const current = select.value;
    select.replaceChildren(h('option', { value: '' }, '全部 Vault'));
    for (const v of state.vaults) {
      select.append(h('option', { value: v.vaultId, title: v.vaultId }, vaultLabel(v)));
    }
    select.value = state.vaults.some((v) => v.vaultId === current) ? current : '';
  }
}

function renderVaults() {
  const table = $('#vaults-table');
  const tbody = $('#vaults-table tbody');
  tbody.replaceChildren();
  const empty = state.vaults.length === 0;
  setTableEmpty(table, empty);
  $('#vaults-empty').hidden = !empty;

  for (const v of state.vaults) {
    const pending = v.pendingDevices ?? 0;
    tbody.append(h('tr', {},
      h('td', {},
        v.name ? h('div', { class: 'vault-name', text: v.name }) : null,
        h('div', { class: 'cell-sub' },
          h('span', { class: 'mono', title: v.vaultId }, shortId(v.vaultId)), ' ',
          copyButton(v.vaultId)),
        h('div', { class: 'cell-sub', text: '创建 ' + fmtTime(v.createdAt) }),
      ),
      h('td', {},
        h('div', { class: 'state-list' },
          stateDot(v.keySet ? '密钥已设' : '密钥未设', v.keySet ? 'ok' : 'warn'),
          stateDot(v.crdtEnabled ? '协同开' : '协同关', v.crdtEnabled ? 'ok' : 'muted'),
        ),
      ),
      h('td', {},
        h('span', { class: 'mono', text: `${v.activeDevices}/${v.devices}` }),
        h('div', { class: 'cell-sub', text: `在线 ${v.onlineDevices ?? 0}` }),
      ),
      h('td', {},
        stateDot(pending > 0 ? `待同步 ${pending}` : '已同步', pending > 0 ? 'warn' : 'ok'),
        h('div', { class: 'cell-sub', title: '最近活动时间', text: `最近活动 ${fmtTime(v.lastActivityAt)}` }),
        h('div', { class: 'cell-sub', text: `密文 ${fmtBytes(v.blobBytes)} · 文件 ${v.files ?? 0}` }),
      ),
      h('td', {}, h('span', { class: 'mono', text: String(v.pendingPairings) })),
      h('td', {},
        h('div', { class: 'ops' },
          h('button', { type: 'button', onclick: () => openVaultStatus(v.vaultId, v) }, '状态'),
          h('button', { type: 'button', onclick: () => createPairing(v.vaultId) }, '生成配对码'),
          h('button', { type: 'button', onclick: () => openVaultActions(v) }, '操作'),
        ),
      ),
    ));
  }
}

/** 操作弹层：把低频操作收进一张列表，避免每行 4-5 个按钮。 */
function openActionSheet(title, items) {
  openModal(title, [
    h('div', { class: 'sheet-list' }, ...items.map((item) => h('button', {
      type: 'button',
      class: item.danger ? 'danger' : '',
      onclick: () => { closeModal(); item.onClick(); },
    }, item.label))),
  ], [
    h('button', { type: 'button', onclick: closeModal }, '取消'),
  ]);
}

function openVaultActions(vault) {
  openActionSheet('Vault 操作 · ' + vaultLabel(vault), [
    { label: '修改名称', onClick: () => renameVaultModal(vault) },
    { label: '删除 vault', danger: true, onClick: () => confirmDeleteVault(vault) },
  ]);
}

function newVaultModal() {
  const select = h('select', { id: 'vault-ttl' },
    ...TTL_OPTIONS.map((sec) => h('option', { value: String(sec) }, sec === 600 ? '10 分钟' : sec === 3600 ? '1 小时' : '24 小时')),
  );
  const nameInput = h('input', {
    id: 'vault-name', type: 'text', maxlength: '64', autocomplete: 'off', spellcheck: 'false',
    placeholder: '可选，例如 Aio 笔记库（仅用于管理界面识别）',
  });
  const create = h('button', {
    type: 'button', class: 'primary',
    onclick: async () => {
      try {
        const res = await api('POST', '/vaults', { ttlSeconds: Number(select.value), name: nameInput.value });
        closeModal();
        await loadStatus();
        await loadVaults();
        showPairingCode(res.pairingCode, res.expiresAt, res.vaultId);
      } catch (err) { handleError(err); }
    },
  }, '创建');
  openModal('新建 vault', [
    h('label', { for: 'vault-name' }, '名称（可选）'),
    nameInput,
    h('label', { for: 'vault-ttl' }, '配对码有效期'),
    select,
    h('p', { class: 'muted' }, '名称只用于管理界面识别本地 Obsidian 库；协议与插件仍只用 vault id。创建后立即生成一次性配对码，过期需重新生成。'),
  ], [
    h('button', { type: 'button', onclick: closeModal }, '取消'),
    create,
  ]);
}

async function createPairing(vaultId) {
  try {
    const res = await api('POST', '/vaults/' + encodeURIComponent(vaultId) + '/pairings', { ttlSeconds: 600 });
    showPairingCode(res.pairingCode, res.expiresAt, vaultId);
    if (state.tab === 'pairings' || state.tab === 'vaults') {
      await loadStatus();
      await loadVaults();
      if (state.tab === 'pairings') await loadPairings();
    }
  } catch (err) { handleError(err); }
}

function showPairingCode(code, expiresAt, vaultId, title = '配对码已生成') {
  const copy = h('button', {
    type: 'button', class: 'primary',
    onclick: async () => {
      const ok = await copyText(code);
      toast(ok ? '已复制配对码' : '复制失败，请手动选择复制');
    },
  }, '复制');
  const body = [
    h('p', {}, '把下面的一次性配对码填入 Obsidian 插件设置页的「配对码」：'),
    h('div', { class: 'code-row' }, h('code', { class: 'code-big', text: code }), copy),
    h('p', { class: 'muted' }, '过期时间：' + fmtTime(expiresAt)),
  ];
  if (vaultId) body.push(h('p', { class: 'muted mono break' }, 'vault ' + vaultId));
  openModal(title, body, [h('button', { type: 'button', onclick: closeModal }, '关闭')]);
  copy.focus();
}

/** 弹出改名弹窗：名称只是识别标签，留空即清除名称。 */
function renameVaultModal(vault) {
  const input = h('input', {
    id: 'vault-rename', type: 'text', maxlength: '64', autocomplete: 'off', spellcheck: 'false',
    placeholder: '留空表示清除名称',
  });
  input.value = vault.name || '';
  const save = h('button', {
    type: 'button', class: 'primary',
    onclick: async () => {
      try {
        await api('PATCH', '/vaults/' + encodeURIComponent(vault.vaultId), { name: input.value });
        closeModal();
        toast('名称已更新');
        await loadVaults();
      } catch (err) { handleError(err); }
    },
  }, '保存');
  openModal('修改 vault 名称', [
    h('label', { for: 'vault-rename' }, '名称（仅用于管理界面识别，协议仍用 vault id）'),
    input,
    h('p', { class: 'muted mono break' }, vault.vaultId),
  ], [
    h('button', { type: 'button', onclick: closeModal }, '取消'),
    save,
  ]);
  input.focus();
  input.select();
}

function confirmDeleteVault(vault) {
  const input = h('input', {
    id: 'delete-confirm', type: 'text', autocomplete: 'off', spellcheck: 'false',
    placeholder: '粘贴完整 vault id',
  });
  const del = h('button', {
    type: 'button', class: 'danger', disabled: true,
    onclick: async () => {
      try {
        await api('DELETE', '/vaults/' + encodeURIComponent(vault.vaultId), { confirm: input.value.trim() });
        closeModal();
        toast('vault 已删除');
        await loadStatus();
        await loadVaults();
      } catch (err) { handleError(err); }
    },
  }, '确认删除');
  input.addEventListener('input', () => { del.disabled = input.value.trim() !== vault.vaultId; });
  openModal('删除 vault（不可恢复）', [
    h('p', {}, '这会删除该 vault 的密钥包裹、设备、配对码、文件/修订/事件记录，以及密文文件目录。'),
    vault.name ? h('p', {}, '名称：', vault.name) : null,
    h('p', { class: 'mono break' }, vault.vaultId, ' ', copyButton(vault.vaultId)),
    h('label', { for: 'delete-confirm' }, '输入上面的完整 vault id 以确认'),
    input,
  ], [
    h('button', { type: 'button', onclick: closeModal }, '取消'),
    del,
  ]);
}

// ---------- 配对码 ----------

async function loadPairings() {
  const filter = $('#pairings-filter').value;
  const query = filter ? '?vault_id=' + encodeURIComponent(filter) : '';
  const data = await api('GET', '/pairings' + query);
  state.pairings = data.pairings || [];
  renderPairings();
}

function renderPairings() {
  const table = $('#pairings-table');
  const tbody = $('#pairings-table tbody');
  tbody.replaceChildren();
  const empty = state.pairings.length === 0;
  setTableEmpty(table, empty);
  $('#pairings-empty').hidden = !empty;

  for (const p of state.pairings) {
    const status = p.status === 'active'
      ? { text: '有效', tone: 'ok' }
      : p.status === 'used'
        ? { text: '已使用', tone: 'muted' }
        : { text: '已过期', tone: 'warn' };
    tbody.append(h('tr', {},
      h('td', { class: 'mono', text: p.id }),
      h('td', { title: p.vaultId }, vaultLabelById(p.vaultId)),
      h('td', { text: fmtTime(p.createdAt) }),
      h('td', {},
        stateDot(status.text, status.tone),
        h('div', { class: 'cell-sub', text: p.usedAt ? '使用于 ' + fmtTime(p.usedAt) : '过期时间 ' + fmtTime(p.expiresAt) }),
      ),
      h('td', {}, p.status === 'active' && p.code
        ? h('button', { type: 'button', onclick: () => showPairingCode(p.code, p.expiresAt, p.vaultId, '查看配对码') }, '查看')
        : h('span', { class: 'muted', text: '—' })),
    ));
  }
}

// ---------- 设备 ----------

async function loadDevices() {
  const filter = $('#devices-filter').value;
  const query = filter ? '?vault_id=' + encodeURIComponent(filter) : '';
  const data = await api('GET', '/devices' + query);
  state.devices = data.devices || [];
  renderDevices();
}

function renderDevices() {
  const table = $('#devices-table');
  const tbody = $('#devices-table tbody');
  tbody.replaceChildren();
  const empty = state.devices.length === 0;
  setTableEmpty(table, empty);
  $('#devices-empty').hidden = !empty;

  for (const d of state.devices) {
    const renew = d.status === 'active' || d.status === 'disabled' || d.status === 'expired';
    tbody.append(h('tr', {},
      h('td', {},
        d.name ? h('div', { class: 'vault-name', text: d.name }) : null,
        h('div', { class: 'cell-sub' },
          h('span', { class: 'mono', title: d.deviceId }, shortId(d.deviceId)), ' ',
          copyButton(d.deviceId)),
        h('div', { class: 'cell-sub', text: [d.platform || '未知平台', d.appVersion].filter(Boolean).join(' · ') }),
      ),
      h('td', { title: d.vaultId }, vaultLabelById(d.vaultId)),
      h('td', {},
        stateDot(DEVICE_STATUS_TEXT[d.status] || d.status, DEVICE_STATUS_TONE[d.status] || 'warn'),
        h('div', { class: 'cell-sub' }, stateDot(d.online ? '在线' : '离线', d.online ? 'ok' : 'muted')),
        d.disabledAt ? h('div', { class: 'cell-sub', text: '禁用 ' + fmtTime(d.disabledAt) }) : null,
      ),
      h('td', {}, syncBadge(d), h('div', { class: 'cell-sub mono', text: `cursor ${d.cursorSeq ?? 0}` })),
      h('td', { text: d.expiresAt ? fmtTime(d.expiresAt) : '永不过期' }),
      h('td', { text: d.lastSeenAt ? fmtTime(d.lastSeenAt) : '—' }),
      h('td', {},
        h('div', { class: 'ops' },
          renew ? h('button', { type: 'button', onclick: () => confirmRenewDevice(d) }, '续期') : null,
          h('button', { type: 'button', onclick: () => openDeviceActions(d) }, '操作'),
        ),
      ),
    ));
  }
}

const DEVICE_STATUS_TEXT = { active: '正常', disabled: '已禁用', expired: '已过期', revoked: '已吊销' };
const DEVICE_STATUS_TONE = { active: 'ok', disabled: 'warn', expired: 'warn', revoked: 'muted' };

function openDeviceActions(device) {
  const items = [];
  if (device.status === 'active') items.push({ label: '禁用', onClick: () => confirmDisableDevice(device) });
  if (device.status === 'disabled') items.push({ label: '启用', onClick: () => confirmEnableDevice(device) });
  if (device.status === 'active' || device.status === 'disabled' || device.status === 'expired') {
    items.push({ label: '续期', onClick: () => confirmRenewDevice(device) });
  }
  if (device.status === 'active' || device.status === 'disabled') {
    items.push({ label: '吊销', danger: true, onClick: () => confirmRevokeDevice(device) });
  }
  items.push({ label: '删除设备', danger: true, onClick: () => confirmDeleteDevice(device) });
  openActionSheet('设备操作 · ' + deviceLabel(device), items);
}

function deviceLabel(device) {
  return device.name ? `${device.name}（${shortId(device.deviceId)}）` : shortId(device.deviceId);
}

function deviceActionModal(device, opts) {
  const run = h('button', {
    type: 'button', class: opts.confirmClass || 'primary',
    onclick: async () => {
      try {
        await api('POST', '/devices/' + encodeURIComponent(device.deviceId) + '/' + opts.action);
        closeModal();
        toast(opts.done);
        await loadStatus();
        await loadDevices();
      } catch (err) { handleError(err); }
    },
  }, opts.confirmText);
  openModal(opts.title, [
    h('p', {}, opts.desc),
    h('p', { class: 'mono break' }, deviceLabel(device)),
  ], [
    h('button', { type: 'button', onclick: closeModal }, '取消'),
    run,
  ]);
}

function confirmDisableDevice(device) {
  deviceActionModal(device, {
    title: '禁用设备', action: 'disable', confirmText: '确认禁用', confirmClass: 'danger',
    desc: '禁用后该设备令牌立即失效、在线连接断开；之后可以重新启用，无需重新配对。',
    done: '设备已禁用',
  });
}

function confirmEnableDevice(device) {
  deviceActionModal(device, {
    title: '启用设备', action: 'enable', confirmText: '确认启用',
    desc: '启用后该设备令牌恢复可用（到期时间不变）。',
    done: '设备已启用',
  });
}

function confirmDeleteDevice(device) {
  const run = h('button', {
    type: 'button', class: 'danger',
    onclick: async () => {
      try {
        await api('DELETE', '/devices/' + encodeURIComponent(device.deviceId));
        closeModal();
        toast('设备已删除');
        await loadStatus();
        await loadDevices();
      } catch (err) { handleError(err); }
    },
  }, '确认删除');
  openModal('删除设备', [
    h('p', {}, '删除后该设备记录与同步状态将被永久清除，且不可恢复；如需继续使用须重新配对。'),
    h('p', { class: 'mono break' }, deviceLabel(device)),
  ], [
    h('button', { type: 'button', onclick: closeModal }, '取消'),
    run,
  ]);
}

function confirmPruneDevices() {
  const run = h('button', {
    type: 'button', class: 'danger',
    onclick: async () => {
      try {
        const res = await api('POST', '/devices/prune');
        closeModal();
        toast('已删除 ' + (res.deleted ?? 0) + ' 台失效设备');
        await loadStatus();
        await loadDevices();
      } catch (err) { handleError(err); }
    },
  }, '确认清理');
  openModal('清理已失效设备', [
    h('p', {}, '将永久删除所有已吊销与已过期的设备记录（不包含已禁用但未过期的设备）。'),
  ], [
    h('button', { type: 'button', onclick: closeModal }, '取消'),
    run,
  ]);
}

function confirmRenewDevice(device) {
  const renew = h('button', {
    type: 'button', class: 'primary',
    onclick: async () => {
      try {
        await api('POST', '/devices/' + encodeURIComponent(device.deviceId) + '/renew');
        closeModal();
        toast('设备已续期');
        await loadDevices();
      } catch (err) { handleError(err); }
    },
  }, '确认续期');
  openModal('续期设备', [
    h('p', {}, '续期后设备令牌的有效期从当前时间重新计算（Hub 未启用过期时保持永不过期）。'),
    device.name ? h('p', {}, device.name) : null,
    h('p', { class: 'mono break' }, device.deviceId),
  ], [
    h('button', { type: 'button', onclick: closeModal }, '取消'),
    renew,
  ]);
}

function confirmRevokeDevice(device) {
  const revoke = h('button', {
    type: 'button', class: 'danger',
    onclick: async () => {
      try {
        await api('POST', '/devices/' + encodeURIComponent(device.deviceId) + '/revoke');
        closeModal();
        toast('设备已吊销');
        await loadStatus();
        await loadDevices();
      } catch (err) { handleError(err); }
    },
  }, '确认吊销');
  openModal('吊销设备', [
    h('p', {}, '吊销后该设备令牌立即失效，需要重新配对才能同步。'),
    device.name ? h('p', {}, device.name) : null,
    h('p', { class: 'mono break' }, device.deviceId),
  ], [
    h('button', { type: 'button', onclick: closeModal }, '取消'),
    revoke,
  ]);
}

// ---------- 备份 ----------

async function loadBackups() {
  const data = await api('GET', '/backups');
  state.backups = data.backups || [];
  state.backupRetention = data.retention || null;
  state.restore = data.restore || null;
  renderBackups();
  renderBackupRetention();
  renderRestoreStatus();
}

function renderBackupRetention() {
  const el = $('#backup-retention');
  const r = state.backupRetention || {};
  el.replaceChildren();
  el.hidden = true;
  if (!(r.keepDays > 0) && !(r.keepMax > 0)) return;
  const parts = [];
  if (r.keepMax > 0) parts.push(`最多保留 ${r.keepMax} 份`);
  if (r.keepDays > 0) parts.push(`超过 ${r.keepDays} 天的自动清理`);
  el.hidden = false;
  el.textContent = `自动清理：${parts.join('，')}；最新一份与待恢复请求引用的备份始终保留（Hub 启动时与每日各执行一次）。`;
}

function renderBackups() {
  const table = $('#backups-table');
  const tbody = $('#backups-table tbody');
  tbody.replaceChildren();
  const empty = state.backups.length === 0;
  setTableEmpty(table, empty);
  $('#backups-empty').hidden = !empty;

  for (const b of state.backups) {
    tbody.append(h('tr', {},
      h('td', { class: 'mono', text: b.name }),
      h('td', { text: fmtBytes(b.sizeBytes) }),
      h('td', { text: fmtTime(b.createdAt) }),
      h('td', {},
        h('div', { class: 'ops' },
          h('a', { class: 'button', href: '/admin/api/backups/' + encodeURIComponent(b.name), download: b.name }, '下载'),
          h('button', { type: 'button', onclick: () => restoreBackupModal(b) }, '恢复'),
        ),
      ),
    ));
  }
}

function renderRestoreStatus() {
  const box = $('#restore-status');
  const restore = state.restore || {};
  box.replaceChildren();
  box.hidden = true;
  if (restore.pending) {
    const p = restore.pending;
    box.hidden = false;
    box.append(h('div', {},
      h('div', { class: 'state-list' },
        stateDot('待恢复', 'warn'),
        h('span', { class: 'mono', text: p.backup }),
        h('span', { class: 'muted', text: `登记于 ${fmtTime(p.requestedAt)}，Hub 正在自动重启执行` }),
      ),
      h('div', { class: 'cell-sub' }, h('button', { type: 'button', onclick: cancelRestore }, '取消待恢复')),
    ));
  }
  if (restore.last) {
    const last = restore.last;
    box.hidden = false;
    box.append(h('div', {},
      h('div', { class: 'state-list' },
        stateDot(last.ok ? '上次恢复成功' : '上次恢复失败', last.ok ? 'ok' : 'danger'),
        h('span', { class: 'mono', text: last.backup }),
        h('span', { class: 'muted', text: `（${fmtTime(last.appliedAt)}）` }),
      ),
      last.ok && last.summary
        ? h('div', { class: 'cell-sub', text: `文件 ${last.summary.restoredFiles} · 数据 ${fmtBytes(last.summary.totalBytes)} · schema ${last.summary.schemaVersion} · 旧数据保留：${last.summary.previousDb || '—'} / ${last.summary.previousBlobs || '—'}` })
        : null,
      !last.ok && last.error ? h('div', { class: 'cell-sub', text: '错误：' + last.error }) : null,
    ));
  }
}

async function cancelRestore() {
  try {
    await api('DELETE', '/backups/restore');
    toast('已取消待恢复请求');
    await loadBackups();
  } catch (err) { handleError(err); }
}

function restoreBackupModal(b) {
  const input = h('input', { type: 'text', id: 'restore-confirm', placeholder: b.name, autocomplete: 'off' });
  const confirmBtn = h('button', { type: 'button', class: 'primary', disabled: true }, '确认恢复');
  input.addEventListener('input', () => { confirmBtn.disabled = input.value.trim() !== b.name; });
  confirmBtn.addEventListener('click', async () => {
    if (input.value.trim() !== b.name) return;
    confirmBtn.disabled = true;
    try {
      await api('POST', '/backups/restore', { name: b.name, confirm: input.value.trim() });
      closeModal();
      toast('恢复请求已登记，Hub 正在自动重启并执行恢复…');
      await loadBackups();
    } catch (err) {
      handleError(err);
      confirmBtn.disabled = false;
    }
  });
  openModal('恢复备份 · ' + b.name, [
    h('p', {}, '恢复会替换 Hub 的数据库与密文目录。页面登记恢复请求并校验备份包后，Hub 会自动重启并在打开数据库之前执行恢复（页面会自动重连并显示结果）。'),
    h('p', { class: 'muted' }, '旧的 db 与 blobs 会保留为 *.pre-restore-<时间>；管理页登录状态会保留。'),
    h('label', { for: 'restore-confirm' }, '输入备份名称以确认'),
    input,
  ], [
    h('button', { type: 'button', onclick: closeModal }, '取消'),
    confirmBtn,
  ]);
}

async function uploadBackup() {
  const input = $('#backup-file');
  const file = input.files && input.files[0];
  if (!file) { toast('请先选择 .tar.gz 备份文件'); return; }
  const button = $('#btn-upload-backup');
  button.disabled = true;
  try {
    const form = new FormData();
    form.append('file', file, file.name);
    const res = await fetch('/admin/api/backups/upload', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Obsremote-Request': '1' },
      body: form,
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(res.status, (data && data.error) || `HTTP ${res.status}`);
    toast(`备份已上传并校验：${data.name}（${fmtBytes(data.sizeBytes)}）`);
    input.value = '';
    await loadBackups();
  } catch (err) { handleError(err); } finally { button.disabled = false; }
}

async function createBackup() {
  const button = $('#btn-new-backup');
  button.disabled = true;
  try {
    const res = await api('POST', '/backups');
    toast(`备份已创建：${res.name}（${fmtBytes(res.sizeBytes)}）`);
    await loadBackups();
  } catch (err) { handleError(err); } finally { button.disabled = false; }
}

// ---------- 维护（GC） ----------

async function runGC() {
  const button = $('#btn-gc');
  button.disabled = true;
  try {
    const res = await api('POST', '/gc');
    const fields = [
      ['修订', res.revisions], ['父子边', res.revisionParents], ['分块关联', res.revisionChunks],
      ['blob 元数据', res.blobs], ['事件', res.events],
      ['文档更新', res.docUpdates], ['文档快照', res.docSnapshots],
      ['删除密文件', res.blobFilesDeleted], ['删除失败', res.blobFileErrors],
    ];
    resultGrid($('#gc-result'), fields);
    toast('GC 完成');
    await loadStatus();
  } catch (err) { handleError(err); } finally { button.disabled = false; }
}

async function pruneBlobFiles() {
  const button = $('#btn-prune-blobs');
  button.disabled = true;
  try {
    const res = await api('POST', '/blobs/prune');
    const fields = [
      ['blob 元数据', res.blobRows], ['磁盘密文文件', res.blobFiles],
      ['孤立残留文件', res.orphanFiles], ['已删除', res.deleted],
      ['释放空间', fmtBytes(res.deletedBytes)], ['删除失败', res.failed],
    ];
    resultGrid($('#prune-result'), fields);
    toast(res.orphanFiles === 0 ? '没有残留密文需要清理' : '残留密文清理完成');
    await loadStatus();
  } catch (err) { handleError(err); } finally { button.disabled = false; }
}

// ---------- Vault 状态 ----------

let vaultStatusVaultId = null;

function clearVaultStatus() {
  vaultStatusVaultId = null;
}

function statCard(label, value) {
  return h('div', { class: 'stat-card' },
    h('div', { class: 'stat-label', text: label }),
    h('div', { class: 'stat-value', text: String(value) }),
  );
}

function syncBadge(dev) {
  if (dev.status !== 'active') {
    const text = dev.status === 'revoked' ? '已吊销' : dev.status === 'disabled' ? '已禁用' : '已过期';
    return stateDot(text, dev.status === 'expired' ? 'warn' : 'muted');
  }
  if (!dev.reportedAt) return stateDot('未上报', 'muted');
  const parts = [];
  if ((dev.lag ?? 0) > 0) parts.push(`落后 ${dev.lag} 条`);
  if ((dev.pendingUploads ?? 0) > 0) parts.push(`待上传 ${dev.pendingUploads}`);
  if (parts.length === 0) return stateDot('已同步', 'ok');
  return stateDot(parts.join(' · '), 'warn');
}

function buildVaultStatusBody(data) {
  const vault = data.vault || {};
  const stats = data.stats || {};
  const online = data.online || { count: 0, deviceIds: [] };
  const devices = data.devices || [];
  const body = [];

  body.push(h('div', { class: 'status-head' },
    h('span', { class: 'mono break', text: vault.vaultId || '' }),
    copyButton(vault.vaultId || ''),
    stateDot(vault.crdtEnabled ? '协同开' : '协同关', vault.crdtEnabled ? 'ok' : 'muted'),
    stateDot((stats.pendingDevices ?? 0) > 0 ? `待同步设备 ${stats.pendingDevices}` : '全部已同步',
      (stats.pendingDevices ?? 0) > 0 ? 'warn' : 'ok'),
  ));

  body.push(h('div', { class: 'stat-grid' },
    statCard('在线设备', online.count ?? 0),
    statCard('笔记文件', stats.files ?? 0),
    statCard('修订', stats.revisions ?? 0),
    statCard('协同文档', stats.docFiles ?? 0),
    statCard('文档更新', stats.docUpdates ?? 0),
    statCard('文档快照', stats.docSnapshots ?? 0),
    statCard('密文 blob', `${stats.blobCount ?? 0} · ${fmtBytes(stats.blobBytes ?? 0)}`),
    statCard('最新事件序号', stats.latestSeq ?? 0),
    statCard('最近活动', fmtTime(stats.lastActivityAt)),
  ));

  body.push(h('h4', { class: 'section-title' }, '设备'));
  if (devices.length === 0) {
    body.push(h('p', { class: 'muted' }, '该 vault 还没有设备。'));
  } else {
    const tbody = h('tbody');
    for (const dev of devices) {
      tbody.append(h('tr', {},
        h('td', {},
          dev.name ? h('div', { class: 'vault-name', text: dev.name }) : null,
          h('div', { class: 'cell-sub mono' }, shortId(dev.deviceId)),
        ),
        h('td', {},
          h('div', { class: 'state-list' },
            stateDot(dev.online ? '在线' : '离线', dev.online ? 'ok' : 'muted'),
            stateDot(DEVICE_STATUS_TEXT[dev.status] || dev.status, DEVICE_STATUS_TONE[dev.status] || 'warn'),
          ),
        ),
        h('td', {}, syncBadge(dev), h('div', { class: 'cell-sub mono', text: `cursor ${dev.cursorSeq ?? 0}` })),
        h('td', { text: dev.lastSyncAt ? fmtTime(dev.lastSyncAt) : (dev.reportedAt ? fmtTime(dev.reportedAt) : '未上报') }),
        h('td', { class: 'mono break', title: dev.lastError || '' }, dev.lastError || '—'),
      ));
    }
    body.push(h('div', { class: 'table-wrap' },
      h('table', { class: 'compact' },
        h('thead', {}, h('tr', {},
          h('th', { text: '设备' }),
          h('th', { text: '状态' }),
          h('th', { text: '同步' }),
          h('th', { text: '最近同步' }),
          h('th', { text: '最近错误' }),
        )),
        tbody,
      ),
    ));
  }
  const onlineIds = online.deviceIds || [];
  if (onlineIds.length > 0) {
    body.push(h('p', { class: 'muted cell-sub', text: `在线：${onlineIds.map((id) => shortId(id)).join('、')}` }));
  }
  return body;
}

async function refreshVaultStatus() {
  if (!vaultStatusVaultId) return;
  try {
    const data = await api('GET', '/vaults/' + encodeURIComponent(vaultStatusVaultId) + '/status');
    if (!vaultStatusVaultId) return;
    $('#modal-body').replaceChildren(...buildVaultStatusBody(data));
  } catch (err) { handleError(err); }
}

async function openVaultStatus(vaultId, vault) {
  clearVaultStatus();
  vaultStatusVaultId = vaultId;
  openModal('Vault 状态 · ' + vaultLabel(vault || { vaultId, name: '' }), [
    h('p', { class: 'muted', text: '正在加载…' }),
  ], [
    h('button', { type: 'button', onclick: () => refreshVaultStatus() }, '刷新'),
    h('button', { type: 'button', onclick: closeModal }, '关闭'),
  ], { wide: true });
  await refreshVaultStatus();
}

// ---------- 弹窗 ----------

let modalOpener = null;

function openModal(title, bodyNodes, actionNodes, opts = {}) {
  if ($('#modal').hidden) {
    modalOpener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  $('#modal-title').textContent = title;
  $('#modal-body').replaceChildren(...bodyNodes);
  $('#modal-actions').replaceChildren(...actionNodes);
  $('#modal .modal').classList.toggle('modal-wide', !!opts.wide);
  $('#modal').hidden = false;
  const focusable = $('#modal').querySelector('input, select, button');
  if (focusable) focusable.focus();
}

function closeModal() {
  $('#modal').hidden = true;
  clearVaultStatus();
  if (modalOpener && document.contains(modalOpener) && modalOpener.offsetParent !== null) {
    modalOpener.focus();
  }
  modalOpener = null;
}

// ---------- 启动 ----------

function bindEvents() {
  $('#login-form').addEventListener('submit', submitLogin);
  $('#btn-logout').addEventListener('click', logout);
  $('#btn-theme').addEventListener('click', toggleTheme);
  $('#btn-refresh').addEventListener('click', async () => {
    const btn = $('#btn-refresh');
    if (btn.disabled) return;
    btn.disabled = true;
    btn.textContent = '刷新中…';
    try {
      await refreshAll();
    } catch (err) {
      toast(errorText(err));
    } finally {
      btn.disabled = false;
      btn.textContent = '刷新';
    }
  });
  $('#btn-new-vault').addEventListener('click', newVaultModal);
  $('#btn-new-backup').addEventListener('click', createBackup);
  $('#btn-upload-backup').addEventListener('click', uploadBackup);
  $('#btn-gc').addEventListener('click', runGC);
  $('#btn-prune-blobs').addEventListener('click', pruneBlobFiles);
  $('#btn-prune-devices').addEventListener('click', confirmPruneDevices);
  for (const btn of $all('.tabs [role="tab"]')) {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  }
  $('#pairings-filter').addEventListener('change', () => { loadPairings().catch(handleError); });
  $('#devices-filter').addEventListener('change', () => { loadDevices().catch(handleError); });
  $('#modal').addEventListener('click', (event) => { if (event.target === $('#modal')) closeModal(); });
  window.addEventListener('hashchange', syncTabFromHash);
  window.addEventListener('popstate', syncTabFromHash);
  document.addEventListener('keydown', (event) => {
    const modal = $('#modal');
    if (modal.hidden) return;
    if (event.key === 'Escape') { closeModal(); return; }
    if (event.key !== 'Tab') return;
    const focusable = $all('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])', modal)
      .filter((el) => el.offsetParent !== null);
    if (focusable.length === 0) { event.preventDefault(); return; }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (!modal.contains(active)) { event.preventDefault(); first.focus(); return; }
    if (event.shiftKey && active === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && active === last) { event.preventDefault(); first.focus(); }
  });
}

async function boot() {
  initTheme();
  bindEvents();
  try {
    const res = await fetch('/admin/api/status', { credentials: 'same-origin' });
    if (res.status === 401) { showLogin(); return; }
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const st = await res.json();
    showApp();
    connectLive();
    applyStatus(st);
    switchTab(tabFromHash() || 'vaults');
  } catch {
    showLogin('无法连接到 Hub，请刷新重试');
  }
}

document.addEventListener('DOMContentLoaded', boot);
