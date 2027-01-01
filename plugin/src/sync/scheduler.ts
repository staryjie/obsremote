import type { SyncReport } from './engine';

/**
 * 同步引擎的最小接口（生产环境传 SyncEngine；测试传假实现）。
 * 全量对账走 syncOnce；若引擎实现了 syncFiles，则携带 file_id 的远端事件只做按文件增量对账。
 */
export interface SyncEngineLike {
  syncOnce(): Promise<SyncReport>;
  syncFiles?(fileIds: readonly string[]): Promise<SyncReport>;
}

export type SchedulerState = 'idle' | 'pending' | 'syncing' | 'error';

type TimerHandle = ReturnType<typeof setTimeout>;
type IntervalHandle = ReturnType<typeof setInterval>;

export interface SchedulerTimers {
  setTimeout: (fn: () => void, ms: number) => TimerHandle;
  clearTimeout: (handle: TimerHandle) => void;
  setInterval: (fn: () => void, ms: number) => IntervalHandle;
  clearInterval: (handle: IntervalHandle) => void;
}

export interface SchedulerOptions {
  engine: SyncEngineLike;
  /** 本机修改去抖（settings.debounceMs，默认 800）。 */
  debounceMs: number;
  /** 远端事件合并去抖（默认 500）。 */
  remoteDebounceMs: number;
  /** 周期对账间隔（默认 300000；0 = 关闭）。 */
  reconcileMs: number;
  /** 每轮同步完成后写回 cursor（由调用方做 loadState → max(cursor, seq) → saveState）。 */
  saveCursor(seq: number): Promise<void>;
  onReport(report: SyncReport): void;
  onState(state: SchedulerState, error?: string): void;
  timers?: SchedulerTimers;
}

const RETRY_BACKOFF_MS = [5_000, 10_000, 30_000, 60_000] as const;

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 同步调度器：把本机事件、远端事件、定时器与手动命令收敛为串行的 engine.syncOnce() 调用。
 * 单飞：运行中再触发只会置 pending，本轮结束后补跑一轮；多次触发合并为一轮。
 */
export class SyncScheduler {
  private readonly options: SchedulerOptions;
  private readonly timers: SchedulerTimers;

  private stopped = true;
  private running = false;
  private pending = false;
  private state: SchedulerState = 'idle';
  private lastError: string | null = null;

  private localTimer: TimerHandle | null = null;
  private remoteTimer: TimerHandle | null = null;
  private retryTimer: TimerHandle | null = null;
  private intervalTimer: IntervalHandle | null = null;

  private seenSeq = 0;
  private retryIndex = 0;
  private waiters: Array<() => void> = [];

  /** 需要全量对账的触发（启动/本地事件/周期/手动/重连补齐/远端事件缺 file_id）。 */
  private fullRequested = false;
  /** 只做增量对账的远端事件文件集合（同一去抖窗口内合并）。 */
  private pendingFiles = new Set<string>();

  constructor(options: SchedulerOptions) {
    this.options = options;
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (id) => clearTimeout(id),
      setInterval: (fn, ms) => setInterval(fn, ms),
      clearInterval: (id) => clearInterval(id),
    };
  }

  getState(): SchedulerState {
    return this.state;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.retryIndex = 0;
    this.setState('idle');
    this.fullRequested = true;
    this.trigger();
    if (this.options.reconcileMs > 0) {
      this.intervalTimer = this.timers.setInterval(() => {
        this.fullRequested = true;
        this.trigger();
      }, this.options.reconcileMs);
    }
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.pending = false;
    this.fullRequested = false;
    this.pendingFiles.clear();
    this.clearTimer('local');
    this.clearTimer('remote');
    this.clearTimer('retry');
    if (this.intervalTimer !== null) this.timers.clearInterval(this.intervalTimer);
    this.intervalTimer = null;
    this.setState('idle');
  }

  /** 本机 create/modify → 去抖；delete/rename → immediate=true 立即触发。 */
  notifyLocal(immediate = false): void {
    if (this.stopped) return;
    this.fullRequested = true;
    if (immediate) {
      this.clearTimer('local');
      this.trigger();
      return;
    }
    this.clearTimer('local');
    this.localTimer = this.timers.setTimeout(() => {
      this.localTimer = null;
      this.trigger();
    }, this.options.debounceMs);
  }

  /**
   * 远端事件：记录待更新 cursor；去抖后触发（immediate=true 时立即触发，用于重连补齐）。
   * 带 fileIds 且引擎支持 syncFiles 时，这一轮只对账这些文件；否则退回全量对账。
   */
  notifyRemote(seq?: number, immediate = false, fileIds?: readonly string[] | null): void {
    if (seq !== undefined && seq > this.seenSeq) this.seenSeq = seq;
    if (fileIds && fileIds.length > 0 && typeof this.options.engine.syncFiles === 'function') {
      for (const id of fileIds) if (id.length > 0) this.pendingFiles.add(id);
    } else {
      this.fullRequested = true;
    }
    if (this.stopped) return;
    if (immediate) {
      this.clearTimer('remote');
      this.trigger();
      return;
    }
    this.clearTimer('remote');
    this.remoteTimer = this.timers.setTimeout(() => {
      this.remoteTimer = null;
      this.trigger();
    }, this.options.remoteDebounceMs);
  }

  /** 手动命令 / 解锁时调用：立即跑一轮，返回当前或下一轮的 Promise。 */
  flushNow(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const done = new Promise<void>((resolve) => {
      this.waiters.push(resolve);
    });
    this.fullRequested = true;
    this.trigger();
    return done;
  }

  private clearTimer(kind: 'local' | 'remote' | 'retry'): void {
    if (kind === 'local' && this.localTimer !== null) {
      this.timers.clearTimeout(this.localTimer);
      this.localTimer = null;
      return;
    }
    if (kind === 'remote' && this.remoteTimer !== null) {
      this.timers.clearTimeout(this.remoteTimer);
      this.remoteTimer = null;
      return;
    }
    if (kind === 'retry' && this.retryTimer !== null) {
      this.timers.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private trigger(): void {
    if (this.stopped) return;
    if (this.running) {
      this.pending = true;
      this.setState('pending');
      return;
    }
    void this.runLoop();
  }

  private async runLoop(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      do {
        this.pending = false;
        this.clearTimer('retry');
        const ok = await this.executeOnce();
        if (!ok) break;
      } while (this.pending && !this.stopped);
    } finally {
      this.running = false;
      if (!this.stopped && this.state !== 'error') this.setState('idle');
      const waiters = this.waiters;
      this.waiters = [];
      for (const resolve of waiters) resolve();
    }
  }

  private async executeOnce(): Promise<boolean> {
    if (this.stopped) return true;
    // 上一轮已消化掉待办（例如远端事件被一次全量对账覆盖，残留的去抖定时器才触发）
    if (!this.fullRequested && this.pendingFiles.size === 0) return true;
    this.setState('syncing');
    try {
      const fileIds =
        !this.fullRequested &&
        this.pendingFiles.size > 0 &&
        typeof this.options.engine.syncFiles === 'function'
          ? [...this.pendingFiles]
          : null;
      this.pendingFiles.clear();
      this.fullRequested = false;
      const report = fileIds
        ? await this.options.engine.syncFiles!(fileIds)
        : await this.options.engine.syncOnce();
      if (this.stopped) return true;
      if (this.seenSeq > 0) {
        try {
          await this.options.saveCursor(this.seenSeq);
        } catch {
          // cursor 写回失败不影响本轮结果
        }
      }
      this.retryIndex = 0;
      this.options.onReport(report);
      return true;
    } catch (e) {
      const message = describeError(e);
      this.setState('error', message);
      // 增量失败后下一次重试退回全量对账（同时兜住本轮未处理完的远端事件）
      this.fullRequested = true;
      this.scheduleRetry();
      return false;
    }
  }

  private scheduleRetry(): void {
    if (this.stopped) return;
    const index = Math.min(this.retryIndex, RETRY_BACKOFF_MS.length - 1);
    const delay = RETRY_BACKOFF_MS[index];
    this.retryIndex += 1;
    this.clearTimer('retry');
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null;
      this.trigger();
    }, delay);
  }

  private setState(state: SchedulerState, error?: string): void {
    const nextError = error ?? null;
    if (this.state === state && this.lastError === nextError) return;
    this.state = state;
    this.lastError = nextError;
    this.options.onState(state, error);
  }
}
