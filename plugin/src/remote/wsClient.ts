import { HubApiError, HubClient, type EventInfo, type Transport } from './api';
import { normalizeServerUrl } from '../util/url';

export type WsState = 'idle' | 'connecting' | 'connected' | 'reconnecting';

export interface WsHandlers {
  /** 收到 hello：服务端当前最大事件 seq 与是否需要全量对账。 */
  onHello(seq: number, resyncRequired: boolean): void;
  /** 收到一条 revision 事件（ping 帧不会触发）。 */
  onEvent(ev: EventInfo): void;
  /** 连接状态变化；重连时带下次重试延迟与原因。 */
  onStateChange(state: WsState, retryInMs?: number, error?: string): void;
}

export interface HubEventSocketOptions {
  hubUrl: string;
  vaultId: string;
  token: string;
  transport: Transport;
  handlers: WsHandlers;
  /** 测试注入；默认用全局 WebSocket（桌面 Electron 与移动端 WebView 均提供）。 */
  websocketImpl?: typeof WebSocket;
  /** 测试注入抖动随机源；默认 Math.random。 */
  random?: () => number;
}

const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 32000, 60000] as const;
const STABLE_MS = 30_000;
const WATCHDOG_MS = 75_000;
const JITTER_MS = 500;

/** 把 Hub REST 基址 + vault 路径转成 ws(s) 事件地址。 */
export function eventSocketUrl(hubUrl: string, vaultId: string, ticket: string): string {
  const normalized = normalizeServerUrl(hubUrl);
  if (!normalized) throw new Error('Hub 地址不合法');
  const httpUrl = `${normalized}/api/v1/vaults/${encodeURIComponent(vaultId)}/events/ws?ticket=${encodeURIComponent(ticket)}`;
  return httpUrl.replace(/^http(s?):\/\//, (_m, s: string) => `ws${s}://`);
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseEventFrame(raw: unknown): EventInfo | null {
  const body = raw as Partial<EventInfo> | null;
  if (
    !body ||
    typeof body.seq !== 'number' ||
    typeof body.kind !== 'string' ||
    (body.fileId !== null && body.fileId !== undefined && typeof body.fileId !== 'string') ||
    (body.revId !== null && body.revId !== undefined && typeof body.revId !== 'string') ||
    (body.deviceId !== null && body.deviceId !== undefined && typeof body.deviceId !== 'string') ||
    (body.updateId !== null && body.updateId !== undefined && typeof body.updateId !== 'string') ||
    typeof body.createdAt !== 'number'
  ) {
    return null;
  }
  return {
    seq: body.seq,
    kind: body.kind,
    fileId: body.fileId ?? null,
    revId: body.revId ?? null,
    deviceId: body.deviceId ?? null,
    updateId: body.updateId ?? null,
    createdAt: body.createdAt,
  };
}

/**
 * Hub 事件 WebSocket 客户端：一次性 ticket 握手、hello/revision/ping 帧、指数退避重连与看门狗。
 * 鉴权失败（ticket 401/403）不重试，交给上层提示重新解锁/配对。
 */
export class HubEventSocket {
  private readonly client: HubClient;
  private readonly hubUrl: string;
  private readonly vaultId: string;
  private readonly handlers: WsHandlers;
  private readonly WebSocketImpl: typeof WebSocket;
  private readonly random: () => number;

  private socket: WebSocket | null = null;
  private stopped = true;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: HubEventSocketOptions) {
    const normalized = normalizeServerUrl(opts.hubUrl);
    if (!normalized) throw new Error('Hub 地址不合法');
    this.hubUrl = normalized;
    this.vaultId = opts.vaultId;
    this.handlers = opts.handlers;
    this.WebSocketImpl = opts.websocketImpl ?? globalThis.WebSocket;
    this.random = opts.random ?? Math.random;
    this.client = new HubClient(normalized, opts.transport, opts.token);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    void this.connect();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimers();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close();
      } catch {
        // 已经关闭或尚未建立
      }
    }
    this.handlers.onStateChange('idle');
  }

  private clearTimers(): void {
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    if (this.watchdogTimer !== null) clearTimeout(this.watchdogTimer);
    if (this.stableTimer !== null) clearTimeout(this.stableTimer);
    this.retryTimer = null;
    this.watchdogTimer = null;
    this.stableTimer = null;
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.handlers.onStateChange(this.attempt === 0 ? 'connecting' : 'reconnecting');

    let ticket: string;
    try {
      ticket = (await this.client.createWsTicket(this.vaultId)).ticket;
    } catch (e) {
      if (this.stopped) return;
      if (e instanceof HubApiError && (e.status === 401 || e.status === 403)) {
        this.stopped = true;
        this.handlers.onStateChange('idle', undefined, `事件通道鉴权失败：${describeError(e)}`);
        return;
      }
      this.scheduleReconnect(describeError(e));
      return;
    }
    if (this.stopped) return;

    let socket: WebSocket;
    try {
      socket = new this.WebSocketImpl(eventSocketUrl(this.hubUrl, this.vaultId, ticket));
    } catch (e) {
      this.scheduleReconnect(describeError(e));
      return;
    }
    this.socket = socket;

    socket.onopen = () => {
      if (this.socket !== socket || this.stopped) return;
      this.handlers.onStateChange('connected');
      this.armWatchdog();
      this.armStable();
    };
    socket.onmessage = (ev: MessageEvent) => {
      if (this.socket !== socket || this.stopped) return;
      this.handleMessage(ev.data);
    };
    socket.onerror = () => {
      this.handleDown(socket, '连接出错');
    };
    socket.onclose = () => {
      this.handleDown(socket, '连接已断开');
    };
  }

  private handleDown(socket: WebSocket, reason: string): void {
    if (this.socket !== socket) return;
    this.socket = null;
    if (this.watchdogTimer !== null) clearTimeout(this.watchdogTimer);
    if (this.stableTimer !== null) clearTimeout(this.stableTimer);
    this.watchdogTimer = null;
    this.stableTimer = null;
    if (this.stopped) return;
    this.scheduleReconnect(reason);
  }

  private scheduleReconnect(reason: string): void {
    if (this.stopped) return;
    const index = Math.min(this.attempt, BACKOFF_MS.length - 1);
    const delay = BACKOFF_MS[index] + Math.floor(this.random() * JITTER_MS);
    this.attempt += 1;
    this.handlers.onStateChange('reconnecting', delay, reason);
    if (this.retryTimer !== null) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
  }

  private armWatchdog(): void {
    if (this.watchdogTimer !== null) clearTimeout(this.watchdogTimer);
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null;
      const socket = this.socket;
      if (!socket || this.stopped) return;
      this.handleDown(socket, '连接超时（75 秒无数据）');
      try {
        socket.close();
      } catch {
        // 忽略
      }
    }, WATCHDOG_MS);
  }

  private armStable(): void {
    if (this.stableTimer !== null) clearTimeout(this.stableTimer);
    this.stableTimer = setTimeout(() => {
      this.stableTimer = null;
      this.attempt = 0;
    }, STABLE_MS);
  }

  private handleMessage(data: unknown): void {
    this.armWatchdog();
    if (typeof data !== 'string') return;
    let frame: { type?: unknown; seq?: unknown; resyncRequired?: unknown };
    try {
      frame = JSON.parse(data) as typeof frame;
    } catch {
      return;
    }
    if (!frame || typeof frame.type !== 'string') return;
    if (frame.type === 'hello') {
      const seq = typeof frame.seq === 'number' ? frame.seq : 0;
      this.handlers.onHello(seq, frame.resyncRequired === true);
      return;
    }
    if (frame.type === 'revision') {
      const event = parseEventFrame(frame);
      if (event) this.handlers.onEvent(event);
      return;
    }
    // ping 与未知帧只重置看门狗
  }
}
