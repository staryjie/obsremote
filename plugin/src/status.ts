export type ConnectionTone = 'idle' | 'locked' | 'unlocked' | 'busy' | 'error';

export type SchedulerStatus = 'idle' | 'pending' | 'syncing' | 'error';
export type WsStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting';

export interface ConnectionInput {
  unlocked: boolean;
  paired: boolean;
  hubUrl: string;
  vaultId: string;
  deviceId: string;
  busy?: boolean;
  /** 兼容 M2 的旧字段；新代码用 schedulerState。 */
  syncing?: boolean;
  schedulerState?: SchedulerStatus;
  wsState?: WsStatus;
  syncError?: string | null;
  /** 最近一次成功同步的时间（毫秒时间戳）。 */
  lastSyncAt?: number | null;
  /** 测试注入当前时间；默认 Date.now()。 */
  nowMs?: number;
  error?: string | null;
}

export interface ConnectionState {
  tone: ConnectionTone;
  /** 简短状态词，例如“已解锁”。 */
  label: string;
  /** 状态栏展示文本。 */
  text: string;
  /** 设置页里的一行说明。 */
  detail: string;
  /** 悬停提示。 */
  tooltip: string;
}

/** 截短 ID 便于在界面里展示（完整值保留在 title / 工具提示里）。 */
export function shortId(id: string): string {
  const trimmed = id.trim();
  return trimmed.length > 8 ? trimmed.slice(0, 8) : trimmed;
}

const WS_TEXT: Record<WsStatus, string> = {
  idle: '未启用',
  connecting: '连接中',
  connected: '已连接',
  reconnecting: '重连中',
};

/** 5 分钟内成功同步过就显示「已同步」。 */
const SYNCED_WINDOW_MS = 5 * 60 * 1000;

function clockOf(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function connectionState(input: ConnectionInput): ConnectionState {
  const vault = input.vaultId ? shortId(input.vaultId) : '未配对';
  const device = input.deviceId ? shortId(input.deviceId) : '未知设备';
  const hub = input.hubUrl.trim() || '未填写 Hub 地址';
  const ws = WS_TEXT[input.wsState ?? 'idle'];
  const schedulerState = input.schedulerState;
  const syncing =
    input.syncing === true || schedulerState === 'syncing' || schedulerState === 'pending';
  const now = input.nowMs ?? Date.now();

  if (input.busy) {
    return {
      tone: 'busy',
      label: '连接中…',
      text: 'obsremote: 连接中…',
      detail: '正在连接 Hub 并解锁 vault…',
      tooltip: `obsremote：正在连接 ${hub}`,
    };
  }
  if (syncing) {
    return {
      tone: 'busy',
      label: '同步中…',
      text: 'obsremote: 同步中…',
      detail: '正在与 Hub 双向同步…',
      tooltip: `obsremote：正在同步 · vault ${vault} · 事件通道：${ws} · Hub ${hub}`,
    };
  }
  if (input.error) {
    return {
      tone: 'error',
      label: '连接失败',
      text: 'obsremote: 连接失败',
      detail: `上次连接失败：${input.error}`,
      tooltip: `obsremote：上次连接失败，点击重试（${input.error}）`,
    };
  }
  if (schedulerState === 'error' || input.syncError) {
    const reason = input.syncError || '未知原因';
    return {
      tone: 'error',
      label: '同步失败',
      text: 'obsremote: 同步失败',
      detail: `上次同步失败：${reason}`,
      tooltip: `obsremote：同步失败，点击重试（${reason}）· 事件通道：${ws} · Hub ${hub}`,
    };
  }
  if (input.unlocked && input.wsState === 'reconnecting') {
    return {
      tone: 'busy',
      label: '重连中',
      text: 'obsremote: 重连中',
      detail: '事件通道连接中断，正在自动重连并在恢复后对账…',
      tooltip: `obsremote：事件通道重连中 · vault ${vault} · Hub ${hub}`,
    };
  }
  if (input.unlocked && typeof input.lastSyncAt === 'number' && now - input.lastSyncAt <= SYNCED_WINDOW_MS) {
    const when = clockOf(input.lastSyncAt);
    return {
      tone: 'unlocked',
      label: '已同步',
      text: 'obsremote: 已同步',
      detail: `已同步 vault ${vault}（设备 ${device}）· 最近同步 ${when}`,
      tooltip: `obsremote：已同步 · vault ${vault} · 设备 ${device} · 最近同步 ${when} · 事件通道：${ws} · Hub ${hub}`,
    };
  }
  if (input.unlocked) {
    return {
      tone: 'unlocked',
      label: '已解锁',
      text: 'obsremote: 已解锁',
      detail: `已解锁 vault ${vault}（设备 ${device}）`,
      tooltip: `obsremote：已解锁 · vault ${vault} · 设备 ${device} · 事件通道：${ws} · Hub ${hub}`,
    };
  }
  if (input.paired) {
    return {
      tone: 'locked',
      label: '已锁定',
      text: 'obsremote: 已锁定',
      detail: `已配对，设备 ${device}；解锁后才能同步`,
      tooltip: `obsremote：已锁定 · 设备 ${device} · Hub ${hub}（点击输入口令解锁）`,
    };
  }
  return {
    tone: 'idle',
    label: '未连接',
    text: 'obsremote: 未连接',
    detail: '尚未配对：填写 Hub 地址与配对码后点击“连接并解锁”',
    tooltip: `obsremote：未连接 · Hub ${hub}（点击配置并连接）`,
  };
}
