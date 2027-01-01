// JSDOM 测试夹具：把真实的 index.html + app.js 挂进一个干净的窗口，控制 fetch 与 EventSource。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { vi } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const assetsDir = path.resolve(here, '..', '..', '..', 'hub', 'internal', 'webui', 'assets');

export const indexHtml = readFileSync(path.join(assetsDir, 'index.html'), 'utf8');
export const appJs = readFileSync(path.join(assetsDir, 'app.js'), 'utf8');

function makeResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    text: async () => (body === null || body === undefined ? '' : JSON.stringify(body)),
  };
}

export class FakeEventSource {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.closed = false;
    this.onopen = null;
    this.onerror = null;
    this.listeners = new Map();
  }

  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }

  emit(type, data) {
    for (const fn of this.listeners.get(type) || []) fn({ data });
  }

  open() {
    this.readyState = 1;
    if (this.onopen) this.onopen({});
  }

  fail() {
    this.readyState = 0;
    if (this.onerror) this.onerror({});
  }

  close() {
    this.closed = true;
    this.readyState = 2;
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(fn, timeout = 2000) {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error('waitFor 超时');
    await sleep(10);
  }
}

/**
 * 挂载管理页。routes 的键形如 "GET /admin/api/status"，值可以是 { status, body } 或函数
 * (ctx) => ({ status, body })，ctx = { method, url, body }。返回窗口与观测辅助函数。
 */
export async function mountApp({ routes = {}, eventSource = true, theme = null, autoBoot = true } = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'http://localhost/admin/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  const { document } = window;

  // 等 JSDOM 初始文档的 DOMContentLoaded 过去，确保下面手动派发的才是 boot 第一次启动。
  await sleep(0);

  const parsed = new window.DOMParser().parseFromString(indexHtml, 'text/html');
  document.documentElement.setAttribute('data-theme', parsed.documentElement.getAttribute('data-theme') || 'dark');
  document.head.innerHTML = parsed.head.innerHTML;
  document.body.innerHTML = parsed.body.innerHTML;

  // jsdom 没有布局，offsetParent 恒为 null；弹窗焦点陷阱与焦点归还依赖它，这里按可见性近似。
  Object.defineProperty(window.HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() {
      if (!this.isConnected || this.hidden) return null;
      for (let el = this.parentElement; el; el = el.parentElement) {
        if (el.hidden) return null;
      }
      return this.parentElement;
    },
  });

  if (theme !== null) window.localStorage.setItem('obsremote-theme', theme);
  else window.localStorage.removeItem('obsremote-theme');

  const calls = [];
  const routeTable = new Map(Object.entries(routes));
  window.__pendingFetches = 0;
  const fetchMock = vi.fn(async (url, init = {}) => {
    window.__pendingFetches += 1;
    try {
      const method = (init.method || 'GET').toUpperCase();
      const ctx = { method, url: String(url), body: init.body, init };
      calls.push(ctx);
      const handler = routeTable.get(`${method} ${ctx.url}`);
      if (!handler) return makeResponse(404, { error: 'not_found' });
      const result = typeof handler === 'function' ? handler(ctx) : handler;
      const { status = 200, body = null } = result || {};
      return makeResponse(status, body);
    } finally {
      window.__pendingFetches -= 1;
    }
  });
  window.fetch = fetchMock;

  const eventSources = [];
  if (eventSource) {
    class BoundEventSource extends FakeEventSource {
      constructor(url) {
        super(url);
        eventSources.push(this);
      }
    }
    window.EventSource = BoundEventSource;
  } else {
    window.EventSource = undefined;
  }

  window.eval(appJs);
  if (autoBoot) await bootApp(window);

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  return {
    dom,
    window,
    document,
    fetchMock,
    calls,
    eventSources,
    $,
    $$,
    async boot() {
      await bootApp(window);
    },
    /** 表单输入：设置值并派发 input 事件（与真实输入一致）。 */
    input(el, value) {
      el.value = value;
      el.dispatchEvent(new window.Event('input', { bubbles: true }));
    },
    async flush(turns = 6) {
      for (let i = 0; i < turns; i += 1) await sleep(0);
      await settle(window);
    },
    settle: () => settle(window),
    waitFor,
    close() {
      dom.window.close();
    },
  };
}

/** 等应用发起的 fetch 全部落地并留出一小段空转时间让渲染完成。 */
export async function settle(window, timeout = 2000) {
  const start = Date.now();
  let idle = 0;
  while (Date.now() - start < timeout) {
    await sleep(5);
    if (window.__pendingFetches === 0) {
      idle += 1;
      if (idle >= 3) return;
    } else {
      idle = 0;
    }
  }
}

async function bootApp(window) {
  window.document.dispatchEvent(new window.Event('DOMContentLoaded'));
  await settle(window);
}
