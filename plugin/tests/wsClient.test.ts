import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EventInfo, Transport } from '../src/remote/api';
import {
  eventSocketUrl,
  HubEventSocket,
  type WsHandlers,
  type WsState,
} from '../src/remote/wsClient';

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  url: string;
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  closeCalls = 0;
  readyState = 0;
  sent: string[] = [];

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  close(): void {
    this.closeCalls += 1;
    this.readyState = 3;
    this.emitClose();
  }

  send(data: string): void {
    this.sent.push(data);
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  emitMessage(frame: unknown): void {
    this.onmessage?.({ data: JSON.stringify(frame) } as MessageEvent);
  }

  emitError(): void {
    this.onerror?.();
  }

  emitClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.onclose?.();
  }
}

interface StateRecord {
  state: WsState;
  retryInMs?: number;
  error?: string;
}

function setup(transportOverride?: Transport) {
  FakeWebSocket.instances = [];
  const states: StateRecord[] = [];
  const hellos: { seq: number; resync: boolean }[] = [];
  const events: EventInfo[] = [];
  const awarenesses: { fileId: string; deviceId: string; payload: Uint8Array }[] = [];
  const presences: string[][] = [];
  const handlers: WsHandlers = {
    onHello: (seq, resync) => hellos.push({ seq, resync }),
    onEvent: (ev) => events.push(ev),
    onAwareness: (fileId, deviceId, payload) => awarenesses.push({ fileId, deviceId, payload }),
    onPresence: (devices) => presences.push(devices),
    onStateChange: (state, retryInMs, error) => states.push({ state, retryInMs, error }),
  };
  let tickets = 0;
  const transport: Transport =
    transportOverride ??
    (async () => ({ status: 200, text: JSON.stringify({ ticket: `tk${++tickets}`, expiresAt: 1700000060 }) }));
  const socket = new HubEventSocket({
    hubUrl: 'https://hub.example/',
    vaultId: 'v1',
    token: 'tok',
    transport,
    handlers,
    websocketImpl: FakeWebSocket as unknown as typeof WebSocket,
    random: () => 0,
  });
  return { socket, states, hellos, events, awarenesses, presences, transport };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('eventSocketUrl', () => {
  it('maps http/https to ws/wss and encodes ticket', () => {
    expect(eventSocketUrl('https://hub.example/', 'v1', 'a+b/c')).toBe(
      'wss://hub.example/api/v1/vaults/v1/events/ws?ticket=a%2Bb%2Fc',
    );
    expect(eventSocketUrl('http://127.0.0.1:8787', 'v1', 't')).toBe(
      'ws://127.0.0.1:8787/api/v1/vaults/v1/events/ws?ticket=t',
    );
    expect(() => eventSocketUrl('not a url', 'v1', 't')).toThrow('Hub 地址不合法');
  });
});

describe('HubEventSocket', () => {
  it('requests a ticket, connects, reports connected and dispatches hello', async () => {
    const { socket, states, hellos } = setup();
    socket.start();
    await flush();

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toBe(
      'wss://hub.example/api/v1/vaults/v1/events/ws?ticket=tk1',
    );
    expect(states).toEqual([{ state: 'connecting', retryInMs: undefined, error: undefined }]);

    FakeWebSocket.instances[0].emitOpen();
    FakeWebSocket.instances[0].emitMessage({ type: 'hello', seq: 7, resyncRequired: true });

    expect(states[states.length - 1]).toEqual({ state: 'connected', retryInMs: undefined, error: undefined });
    expect(hellos).toEqual([{ seq: 7, resync: true }]);
  });

  it('dispatches revision events and ignores ping frames', async () => {
    const { socket, events, hellos } = setup();
    socket.start();
    await flush();
    const ws = FakeWebSocket.instances[0];
    ws.emitOpen();
    ws.emitMessage({ type: 'ping' });
    ws.emitMessage({
      type: 'revision',
      seq: 3,
      kind: 'revision',
      fileId: 'f1',
      revId: 'r1',
      deviceId: 'd1',
      createdAt: 1700000000000,
    });
    ws.emitMessage({ type: 'revision', seq: 'bad' });
    ws.emitMessage({ type: 'unknown' });

    expect(events).toEqual([
      { seq: 3, kind: 'revision', fileId: 'f1', revId: 'r1', deviceId: 'd1', updateId: null, createdAt: 1700000000000 },
    ]);
    expect(hellos).toEqual([]);
  });

  it('dispatches doc_update frames with their updateId', async () => {
    const { socket, events } = setup();
    socket.start();
    await flush();
    const ws = FakeWebSocket.instances[0];
    ws.emitOpen();
    ws.emitMessage({
      type: 'revision',
      seq: 4,
      kind: 'doc_update',
      fileId: 'f1',
      revId: null,
      deviceId: 'd2',
      updateId: 'upd-9',
      createdAt: 1700000000001,
    });
    expect(events).toEqual([
      { seq: 4, kind: 'doc_update', fileId: 'f1', revId: null, deviceId: 'd2', updateId: 'upd-9', createdAt: 1700000000001 },
    ]);
  });

  it('relays awareness frames and device presence, and sends local awareness over the socket', async () => {
    const { socket, awarenesses, presences } = setup();
    socket.start();
    await flush();
    const ws = FakeWebSocket.instances[0];
    ws.emitOpen();
    ws.emitMessage({ type: 'hello', seq: 1, resyncRequired: false, devices: ['d1', 'd2'] });
    ws.emitMessage({ type: 'awareness', fileId: 'f1', deviceId: 'd2', payload: btoa('\u0001\u0002') });
    ws.emitMessage({ type: 'presence', devices: ['d1'] });
    ws.emitMessage({ type: 'awareness', fileId: 'f1', deviceId: 'd2', payload: '' });

    expect(presences).toEqual([['d1', 'd2'], ['d1']]);
    expect(awarenesses).toHaveLength(1);
    expect(awarenesses[0]).toMatchObject({ fileId: 'f1', deviceId: 'd2' });
    expect([...awarenesses[0].payload]).toEqual([1, 2]);

    socket.sendAwareness('f1', new Uint8Array([9, 8, 7]));
    expect(JSON.parse(ws.sent[0])).toEqual({ type: 'awareness', fileId: 'f1', payload: btoa('\t\b\u0007') });

    ws.emitClose();
    socket.sendAwareness('f1', new Uint8Array([1]));
    expect(ws.sent).toHaveLength(1);
  });

  it('reconnects with exponential backoff and re-requests a ticket each time', async () => {
    const { socket, states } = setup();
    socket.start();
    await flush();
    let ws = FakeWebSocket.instances[0];
    ws.emitOpen();
    ws.emitClose();

    const delays: number[] = [];
    const expected = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000];
    for (const delay of expected) {
      delays.push(states[states.length - 1].retryInMs ?? -1);
      await vi.advanceTimersByTimeAsync(delay);
      await flush();
      ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
      ws.emitOpen();
      ws.emitError();
    }
    expect(delays).toEqual(expected);
    expect(FakeWebSocket.instances.map((i) => i.url.split('ticket=')[1])).toEqual([
      'tk1', 'tk2', 'tk3', 'tk4', 'tk5', 'tk6', 'tk7', 'tk8', 'tk9',
    ]);
  });

  it('resets the backoff after a stable 30 seconds and adds jitter', async () => {
    const { socket, states } = setup();
    socket.start();
    await flush();
    const ws = FakeWebSocket.instances[0];
    ws.emitOpen();
    ws.emitClose();
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    const second = FakeWebSocket.instances[1];
    second.emitOpen();
    await vi.advanceTimersByTimeAsync(30_000);
    second.emitClose();
    expect(states[states.length - 1].retryInMs).toBe(1000);
  });

  it('reconnectNow reconnects immediately and resets the backoff', async () => {
    const { socket, states } = setup();
    socket.start();
    await flush();
    const first = FakeWebSocket.instances[0];
    first.emitOpen();
    first.emitClose();
    expect(states[states.length - 1]).toMatchObject({ state: 'reconnecting', retryInMs: 1000 });

    socket.reconnectNow();
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(FakeWebSocket.instances[1].url).toContain('ticket=tk2');
    expect(states[states.length - 1]).toMatchObject({ state: 'connecting' });

    const second = FakeWebSocket.instances[1];
    second.emitOpen();
    second.emitClose();
    expect(states[states.length - 1]).toMatchObject({ state: 'reconnecting', retryInMs: 1000 });
  });

  it('reconnectNow replaces a socket that still looks connected without scheduling a second reconnect', async () => {
    const { socket, states } = setup();
    socket.start();
    await flush();
    const first = FakeWebSocket.instances[0];
    first.emitOpen();

    socket.reconnectNow();
    await flush();
    expect(first.closeCalls).toBe(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(120_000);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(states[states.length - 1].state).toBe('connecting');
  });

  it('reconnectNow does nothing after stop', async () => {
    const { socket } = setup();
    socket.start();
    await flush();
    socket.stop();
    socket.reconnectNow();
    await vi.advanceTimersByTimeAsync(120_000);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('stop() closes the socket and never reconnects', async () => {
    const { socket, states } = setup();
    socket.start();
    await flush();
    const ws = FakeWebSocket.instances[0];
    ws.emitOpen();
    socket.stop();
    expect(ws.closeCalls).toBe(1);
    expect(states[states.length - 1].state).toBe('idle');
    ws.emitClose();
    await vi.advanceTimersByTimeAsync(120_000);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(states.filter((s) => s.state === 'reconnecting')).toEqual([]);
  });

  it('closes and reconnects after 75 seconds without any frame', async () => {
    const { socket, states } = setup();
    socket.start();
    await flush();
    const ws = FakeWebSocket.instances[0];
    ws.emitOpen();
    await vi.advanceTimersByTimeAsync(74_000);
    expect(ws.closed).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ws.closed).toBe(true);
    expect(states[states.length - 1]).toMatchObject({ state: 'reconnecting', retryInMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('ping frames keep the watchdog alive', async () => {
    const { socket } = setup();
    socket.start();
    await flush();
    const ws = FakeWebSocket.instances[0];
    ws.emitOpen();
    await vi.advanceTimersByTimeAsync(30_000);
    ws.emitMessage({ type: 'ping' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ws.closed).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('does not retry when the ticket endpoint returns 401', async () => {
    const transport: Transport = async () => ({
      status: 401,
      text: JSON.stringify({ error: 'unauthorized' }),
    });
    const { socket, states } = setup(transport);
    socket.start();
    await flush();
    expect(states[states.length - 1].state).toBe('idle');
    expect(states[states.length - 1].error).toContain('事件通道鉴权失败');
    await vi.advanceTimersByTimeAsync(120_000);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  it('retries when ticket creation fails with a network error', async () => {
    let calls = 0;
    const transport: Transport = async () => {
      calls += 1;
      if (calls === 1) throw new Error('offline');
      return { status: 200, text: JSON.stringify({ ticket: 'tk', expiresAt: 1 }) };
    };
    const { socket, states } = setup(transport);
    socket.start();
    await flush();
    expect(states[states.length - 1]).toMatchObject({ state: 'reconnecting', retryInMs: 1000 });
    await vi.advanceTimersByTimeAsync(1000);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});
