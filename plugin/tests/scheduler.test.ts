import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncReport } from '../src/sync/engine';
import {
  SyncScheduler,
  type SchedulerOptions,
  type SchedulerState,
} from '../src/sync/scheduler';

function report(overrides: Partial<SyncReport> = {}): SyncReport {
  return {
    uploaded: 0,
    downloaded: 0,
    deletedLocal: 0,
    deletedRemote: 0,
    conflicts: [],
    skipped: [],
    ...overrides,
  } as SyncReport;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup(overrides: Partial<SchedulerOptions> = {}) {
  const reports: SyncReport[] = [];
  const states: Array<{ state: SchedulerState; error?: string }> = [];
  const cursors: number[] = [];
  const engine = { syncOnce: vi.fn(async () => report()) };
  const scheduler = new SyncScheduler({
    engine,
    debounceMs: 800,
    remoteDebounceMs: 500,
    reconcileMs: 300_000,
    saveCursor: async (seq) => {
      cursors.push(seq);
    },
    onReport: (r) => reports.push(r),
    onState: (state, error) => states.push({ state, error }),
    ...overrides,
  });
  return { scheduler, engine, reports, states, cursors };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('SyncScheduler', () => {
  it('start() runs an immediate catch-up sync and then periodic reconciliation', async () => {
    const { scheduler, engine } = setup();
    scheduler.start();
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(300_000);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it('reconcileMs = 0 disables the periodic timer', async () => {
    const { scheduler, engine } = setup({ reconcileMs: 0 });
    scheduler.start();
    await flush();
    await vi.advanceTimersByTimeAsync(1_000_000);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('merges multiple local notifications into one debounced run', async () => {
    const { scheduler, engine } = setup();
    scheduler.start();
    await flush();
    engine.syncOnce.mockClear();

    scheduler.notifyLocal();
    await vi.advanceTimersByTimeAsync(400);
    scheduler.notifyLocal();
    await vi.advanceTimersByTimeAsync(400);
    expect(engine.syncOnce).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('notifyLocal(true) triggers immediately and cancels a pending debounce', async () => {
    const { scheduler, engine } = setup();
    scheduler.start();
    await flush();
    engine.syncOnce.mockClear();

    scheduler.notifyLocal();
    scheduler.notifyLocal(true);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('remote events are debounced and the max seq is saved after the engine finishes', async () => {
    const order: string[] = [];
    const engineDeferred = deferred<SyncReport>();
    const engine = {
      syncOnce: vi.fn(async () => {
        order.push('engine');
        return engineDeferred.promise;
      }),
    };
    const { scheduler, states, cursors } = setup({
      engine,
      saveCursor: async (seq) => {
        order.push(`cursor:${seq}`);
        cursors.push(seq);
      },
    });
    scheduler.start();
    await flush();
    engineDeferred.resolve(report());
    await flush();

    scheduler.notifyRemote(3);
    scheduler.notifyRemote(5);
    await vi.advanceTimersByTimeAsync(500);
    await flush();
    expect(cursors).toEqual([5]);
    expect(order.slice(-2)).toEqual(['engine', 'cursor:5']);
    expect(states.map((s) => s.state)).toContain('syncing');
    scheduler.stop();
  });

  it('single flight: a trigger during a run is replayed once after it finishes', async () => {
    const first = deferred<SyncReport>();
    const second = deferred<SyncReport>();
    const calls: Array<Deferred<SyncReport>> = [first, second];
    const engine = {
      syncOnce: vi.fn(async () => {
        const d = calls.shift();
        return d ? d.promise : report();
      }),
    };
    const { scheduler, states } = setup({ engine });
    scheduler.start();
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(1);

    scheduler.notifyLocal(true);
    scheduler.notifyLocal(true);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(1);
    expect(states[states.length - 1].state).toBe('pending');

    first.resolve(report());
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(2);
    second.resolve(report());
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(2);
    expect(states[states.length - 1].state).toBe('idle');
    scheduler.stop();
  });

  it('flushNow resolves after the triggered run completes', async () => {
    const first = deferred<SyncReport>();
    const engine = { syncOnce: vi.fn(async () => first.promise) };
    const { scheduler } = setup({ engine });
    scheduler.start();
    await flush();

    let resolved = false;
    const pending = scheduler.flushNow().then(() => {
      resolved = true;
    });
    await flush();
    expect(resolved).toBe(false);
    first.resolve(report());
    await pending;
    expect(resolved).toBe(true);
    scheduler.stop();
  });

  it('retries on engine errors with 5s/10s/30s/60s backoff and resets after success', async () => {
    let fail = true;
    const engine = {
      syncOnce: vi.fn(async () => {
        if (fail) throw new Error('boom');
        return report();
      }),
    };
    const { scheduler, states } = setup({ engine });
    scheduler.start();
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(1);
    expect(states[states.length - 1]).toEqual({ state: 'error', error: 'boom' });

    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(10000);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(30000);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(60000);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(5);

    await vi.advanceTimersByTimeAsync(60000);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(6);

    fail = false;
    await vi.advanceTimersByTimeAsync(60000);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(7);
    expect(states[states.length - 1].state).toBe('idle');

    fail = true;
    scheduler.notifyLocal(true);
    await flush();
    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(9);
    scheduler.stop();
  });

  it('stop() clears timers and prevents further runs', async () => {
    const { scheduler, engine } = setup();
    scheduler.start();
    await flush();
    scheduler.notifyLocal();
    scheduler.stop();

    await vi.advanceTimersByTimeAsync(1_000_000);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(1);
    expect(await scheduler.flushNow()).toBeUndefined();
    expect(engine.syncOnce).toHaveBeenCalledTimes(1);
  });

  it('a failing saveCursor does not fail the round', async () => {
    const { scheduler, engine, reports, states } = setup({
      saveCursor: async () => {
        throw new Error('disk full');
      },
    });
    scheduler.start();
    await flush();
    scheduler.notifyRemote(4);
    await vi.advanceTimersByTimeAsync(500);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(2);
    expect(reports).toHaveLength(2);
    expect(states[states.length - 1].state).toBe('idle');
    scheduler.stop();
  });

  it('remote events carrying file ids run an incremental sync for just those files', async () => {
    const engine = {
      syncOnce: vi.fn(async () => report()),
      syncFiles: vi.fn(async () => report()),
    };
    const { scheduler, cursors } = setup({ engine });
    scheduler.start();
    await flush();
    engine.syncOnce.mockClear();

    scheduler.notifyRemote(7, false, ['f1']);
    scheduler.notifyRemote(8, false, ['f2', 'f1']);
    await vi.advanceTimersByTimeAsync(500);
    await flush();
    expect(engine.syncFiles).toHaveBeenCalledTimes(1);
    expect(engine.syncFiles).toHaveBeenCalledWith(['f1', 'f2']);
    expect(engine.syncOnce).not.toHaveBeenCalled();
    expect(cursors).toEqual([8]);
    scheduler.stop();
  });

  it('a local event turns a pending remote batch into one full reconciliation', async () => {
    const engine = {
      syncOnce: vi.fn(async () => report()),
      syncFiles: vi.fn(async () => report()),
    };
    const { scheduler } = setup({ engine });
    scheduler.start();
    await flush();
    engine.syncOnce.mockClear();

    scheduler.notifyRemote(3, false, ['f1']);
    scheduler.notifyLocal(true);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(1);
    expect(engine.syncFiles).not.toHaveBeenCalled();

    // 残留的远端去抖定时器触发时没有新的待办，不应再跑一轮
    await vi.advanceTimersByTimeAsync(500);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(1);
    expect(engine.syncFiles).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it('falls back to a full sync when the engine has no syncFiles', async () => {
    const { scheduler, engine } = setup();
    scheduler.start();
    await flush();
    engine.syncOnce.mockClear();

    scheduler.notifyRemote(2, false, ['f1']);
    await vi.advanceTimersByTimeAsync(500);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });

  it('a failed incremental round retries as a full reconciliation', async () => {
    const engine = {
      syncOnce: vi.fn(async () => report()),
      syncFiles: vi.fn(async (): Promise<SyncReport> => {
        throw new Error('incremental boom');
      }),
    };
    const { scheduler, states } = setup({ engine });
    scheduler.start();
    await flush();
    engine.syncOnce.mockClear();

    scheduler.notifyRemote(3, false, ['f1']);
    await vi.advanceTimersByTimeAsync(500);
    await flush();
    expect(engine.syncFiles).toHaveBeenCalledTimes(1);
    expect(states[states.length - 1]).toEqual({ state: 'error', error: 'incremental boom' });

    await vi.advanceTimersByTimeAsync(5000);
    await flush();
    expect(engine.syncOnce).toHaveBeenCalledTimes(1);
    expect(states[states.length - 1].state).toBe('idle');
    scheduler.stop();
  });
});
