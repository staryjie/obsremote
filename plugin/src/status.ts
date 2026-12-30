export type ConnectionTone = 'idle' | 'locked' | 'unlocked' | 'busy' | 'error';

export interface ConnectionInput {
  unlocked: boolean;
  paired: boolean;
  hubUrl: string;
  vaultId: string;
  deviceId: string;
  busy?: boolean;
  syncing?: boolean;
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

export function connectionState(input: ConnectionInput): ConnectionState {
  const vault = input.vaultId ? shortId(input.vaultId) : '未配对';
  const device = input.deviceId ? shortId(input.deviceId) : '未知设备';
  const hub = input.hubUrl.trim() || '未填写 Hub 地址';

  if (input.busy) {
    return {
      tone: 'busy',
      label: '连接中…',
      text: 'obsremote: 连接中…',
      detail: '正在连接 Hub 并解锁 vault…',
      tooltip: `obsremote：正在连接 ${hub}`,
    };
  }
  if (input.syncing) {
    return {
      tone: 'busy',
      label: '同步中…',
      text: 'obsremote: 同步中…',
      detail: '正在与 Hub 双向同步…',
      tooltip: `obsremote：正在同步 · vault ${vault} · Hub ${hub}`,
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
  if (input.unlocked) {
    return {
      tone: 'unlocked',
      label: '已解锁',
      text: 'obsremote: 已解锁',
      detail: `已解锁 vault ${vault}（设备 ${device}）`,
      tooltip: `obsremote：已解锁 · vault ${vault} · 设备 ${device} · Hub ${hub}`,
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
