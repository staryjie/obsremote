import { HubApiError, HubClient, type EventInfo, type Transport } from './api';
import { normalizeServerUrl } from '../util/url';

export type WsState = 'idle' | 'connecting' | 'connected' | 'reconnecting';

export interface WsHandlers {
  /** 收到 hello：服务端当前最大事件 seq、是否需要全量对账、当前在线设备 ID 快照。 */
  onHello(seq: number, resyncRequired: boolean, devices?: string[]): void;
  /** 收到一条 revision 事件（ping 帧不会触发）。 */
  onEvent(ev: EventInfo): void;
  /** 收到其他设备的 awareness 密文帧（协同光标/用户状态）。 */
  onAwareness?(fileId: string, deviceId: string, payload: Uint8Array): void;
  /** 在线设备列表变化（含 hello 中的快照）。 */
  onPresence?(devices: string[]): void;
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

function parseDeviceList(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.some((d) => typeof d !== 'string')) return null;
  return raw as string[];
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(text: string): Uint8Array | null {
  try {
    const binary = atob(text);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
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

  /**
   * 应用从后台回到前台或网络恢复时调用：丢弃退避等待与旧连接，立刻重新建连。
   * 移动端（iOS）挂起后原 WebSocket 可能已失效但不会及时触发 onclose，需要上层主动触发。
   */
  reconnectNow(): void {
    if (this.stopped) return;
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
    this.attempt = 0;
    void this.connect();
  }

  /** 发送一条 awareness 密文帧；未连接时忽略（重连后会由协调器重发当前在线状态）。 */
  sendAwareness(fileId: string, payload: Uint8Array): void {
    const socket = this.socket;
    if (!socket || this.stopped) return;
    if (socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify({ type: 'awareness', fileId, payload: bytesToBase64(payload) }));
    } catch {
      // 连接刚断开；忽略，等着重连
    }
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
      const devices = parseDeviceList((frame as { devices?: unknown }).devices) ?? [];
      this.handlers.onHello(seq, frame.resyncRequired === true, devices);
      if (devices.length > 0) this.handlers.onPresence?.(devices);
      return;
    }
    if (frame.type === 'revision') {
      const event = parseEventFrame(frame);
      if (event) this.handlers.onEvent(event);
      return;
    }
    if (frame.type === 'awareness') {
      const body = frame as { fileId?: unknown; deviceId?: unknown; payload?: unknown };
      if (typeof body.fileId !== 'string' || typeof body.deviceId !== 'string' || typeof body.payload !== 'string') return;
      const payload = base64ToBytes(body.payload);
      if (payload && payload.length > 0) this.handlers.onAwareness?.(body.fileId, body.deviceId, payload);
      return;
    }
    if (frame.type === 'presence') {
      const devices = parseDeviceList((frame as { devices?: unknown }).devices);
      if (devices) this.handlers.onPresence?.(devices);
      return;
    }
    // ping 与未知帧只重置看门狗
  }
}
