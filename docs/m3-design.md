# obsremote M3 设计：自动同步与实时事件

> 状态：待用户确认 · 日期：2026-12-30
> 前置：M2（单设备手动同步）已完成并合并（develop `10dc0e6`），端到端验收通过。
> 参考：`docs/design.md` §5.2（事件推送）、§5.3–5.4（上传/落地流程）、§6.4（事件与队列）。

## 1. 目标与验收标准

**目标**：解锁后自动保持同步，不再依赖手动点「立即同步」。

- 本地 Vault 事件（create/modify/delete/rename）→ 去抖合并 → 触发同步（上传本地改动）。
- 远端修订事件经 WebSocket 实时推送 → 去抖合并 → 触发同步（把远端改动落地）。
- 断线自动重连（指数退避）、重连后补齐；解锁、定时对账、手动命令都能触发一次全量状态对账。
- 不改变 M2 的正确性模型：冲突仍只报告与跳过（M4 处理），不覆盖本地内容；排除规则、状态文件、加密格式不变。
- 不影响编辑器体验：同一时刻最多一轮同步（单飞），事件去抖合并，同步失败只影响状态提示与重试，不阻塞 UI。

**验收标准**（端到端脚本，真实本地 Hub + 真实插件模块 + Node 文件系统模拟两台设备）：

1. 设备 A 写入 `notes/a.md`，设备 B 在约 2 秒内自动出现该文件，无需手动同步。
2. B 修改文件，A 自动更新；A 删除文件，B 自动移入 `.trash`。
3. 模拟断线（停掉 Hub 或断开 WS）期间 A 改文件，恢复后 A 自动重连并补传，B 自动补齐。
4. 两端同时改同一文件：冲突只报告、不覆盖本地，并给出冲突提示。
5. 锁定后 WS 关闭、不再触发同步；解锁后自动一次对账并重连。
6. 插件重启（reload）后自动重连并补齐。
7. 本地写盘内容与已同步状态一致（回显）时不上传空修订。
8. WS 退避序列 1s→2s→4s→…→60s；连接稳定 30s 后重置退避。
9. 单元测试覆盖 api / wsClient / scheduler / status；Hub 侧 store / httpapi / broker / WS 集成测试；`go test ./...`、`npm run typecheck`、`npm test`、`npm run build` 全绿。

## 2. Hub 端设计

### 2.1 store：事件读取（`hub/internal/store/store_sync.go` 或 `store_events.go`）

```go
type Event struct {
    Seq       int64
    VaultID   string
    Kind      string // "revision"
    FileID    *string
    RevID     *string
    DeviceID  *string
    CreatedAt int64
}

type EventsPage struct {
    Events         []Event
    LastSeq        int64
    ResyncRequired bool
}

// since=0 从头回放；limit 默认 100，上限 500
func (s *Store) ListEvents(vaultID string, since int64, limit int) (EventsPage, error)
```

语义：

- `maxSeq = COALESCE(MAX(seq), 0) WHERE vault_id = ?`。
- `resyncRequired = since > 0 && since < maxSeq && 不存在 seq == since 的事件行`（该游标已被事件 GC 清理）。`since == 0` 始终不 resync。
- 返回 `seq > since` 的事件按 `seq` 升序，最多 `limit` 条。
- `LastSeq`：本页最后一条事件的 seq；本页为空时为 `maxSeq`（保证客户端游标能前进）。
- `events.seq` 是全局 AUTOINCREMENT（跨 vault 有空洞），游标有效性判据是"本 vault 存在 seq==since 的行"，不能比较大小推断缺口。

### 2.2 HTTP 事件端点（`hub/internal/httpapi/events.go`）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/vaults/{vault_id}/events?since=&limit=` | 补事件；返回 `{seq, since, resyncRequired, events:[{seq,kind,fileId,revId,deviceId,createdAt}]}`；`requireDevice` + `checkVault`；参数非法 400 `invalid_request`；limit 截断到 1..500 |
| POST | `/api/v1/vaults/{vault_id}/ws-ticket` | 申请一次性 WS ticket；返回 `{ticket, expiresAt}`（unix 秒）；`requireDevice` + `checkVault`；TTL 60 秒，绑定 vaultId+deviceId，只能使用一次 |
| GET | `/api/v1/vaults/{vault_id}/events/ws?ticket=&since=` | 升级 WebSocket（不走 Bearer，ticket 鉴权）；ticket 校验失败/不属于该 vault → 401 `invalid_ticket`；校验成功即删除 ticket；可选 `since` 仅用于 hello 的 `resyncRequired` 判定（非法值忽略） |

WebSocket 协议（文本帧，JSON）：

- 连接成功先发 `{"type":"hello","seq":<当前 maxSeq>,"resyncRequired":<bool>}`（客户端带 `since` 时按 §2.1 规则判 resync，不带则 false）。
- 修订事件：`{"type":"revision","seq":N,"fileId":"...","revId":"...","deviceId":"...","createdAt":<ms>}`（不含内容/路径）。
- 服务端每 30 秒发应用层心跳 `{"type":"ping"}`；客户端 75 秒收不到任何帧则主动 `close()` 并重连。
- 服务端 ping 帧用普通 JSON 文本帧而不是 WS 协议 ping：浏览器/Electron 的 WebSocket API 看不到协议级 pong，应用层 ping 才能在客户端做超时判断。
- 慢消费者：订阅通道（缓冲 64）满 → broker 关闭该连接；客户端重连后靠 hello/全量对账补齐。
- 实现库：`github.com/coder/websocket`（纯 Go、免 cgo、维护中；gorilla 也可但不再活跃）。
- WS 只做实时增量推送；历史未送达的事件由客户端连接后按 §3.2 走 `/events` 补齐。客户端应在连接后先补事件再处理实时帧并按 seq 去重。

### 2.3 事件广播 broker（`hub/internal/events/events.go`，替换现有占位 doc.go）

```go
type Broker struct { ... }
func NewBroker() *Broker
func (b *Broker) Publish(vaultID string, ev Event) // 非阻塞；订阅通道满则关闭该订阅
func (b *Broker) Subscribe(vaultID string) (*Subscription, func()) // Subscription.Ch；第二返回值取消订阅（幂等）
func (b *Broker) Close()
```

- `httpapi.Deps` 增加 `Broker *events.Broker`；`main.go` 创建并注入。
- 发布点：`handlePutRevision`（POST `/revisions`）在 `store.CreateRevision` 返回 `created=true` 时发布 `{seq, kind:"revision", ...}`；幂等重放（`created=false`）不广播。
- 发布必须在 DB 事务提交之后，保证客户端收到的事件 seq 一定可从 `/events` 回放。
- 事件 From store 的返回结构（`Revision`）取出 seq 与字段，映射为 events.Event。

### 2.4 配置/其他

- 无新增配置项（WS 与 REST 同端口同超时）；ticket 状态为 Hub 进程内内存（Hub 单实例部署，见 §5）。
- `/events`、`/ws-ticket` 走 `requireDevice` + `checkVault`（令牌绑定的 vault 与路径不一致 → 403 forbidden）；`/events/ws` 用 ticket，ticket 的 vault 必须等于路径中的 vault，否则 401 `invalid_ticket`。
- 现有 `/healthz`、`/readyz` 不变。

### 2.5 Hub 测试清单（`go test ./...`）

- store：`ListEvents` 空库/过滤 since/limit/多页 LastSeq/`resyncRequired`（插入事件→GC 删旧行后带旧 since）；跨 vault 事件不混入。
- httpapi：`/events` 200 形状、since 非法 400、401/403、resyncRequired=true（GC 清旧事件后带旧游标）；`ws-ticket` 200 形状、401；`TicketStore` 单元测试覆盖一次性、过期（注入 now，T0+61s）；WS 集成（httptest.Server + coder/websocket 客户端）：hello 帧、`POST /revisions` 后收到 revision 帧、无效/重复 ticket 401。ping 帧与慢消费者断开由 broker 单测 + 代码路径保证（未做 30s 等待测试）。
- events broker：发布/订阅/取消订阅/Close 后不再投递；慢订阅者不阻塞 `Publish`。
- 现有测试保持全绿。

## 3. 插件端设计

### 3.1 API 扩展（`plugin/src/remote/api.ts`）

```ts
export interface EventInfo { seq: number; kind: string; fileId: string | null; revId: string | null; deviceId: string | null; createdAt: number }
export interface EventsPage { seq: number; since: number; resyncRequired: boolean; events: EventInfo[] }

async listEvents(vaultId: string, since: number, limit = 100): Promise<EventsPage>
async createWsTicket(vaultId: string): Promise<{ ticket: string; expiresAt: number }>
```

- 复用现有 `Transport`（JSON 文本通道）；错误仍抛 `HubApiError`；`listEvents`/`createWsTicket` 需设备令牌（`this.token`）。
- `HubClient` 构造不变。

### 3.2 WebSocket 客户端（`plugin/src/remote/wsClient.ts` 新）

```ts
export type WsState = 'idle' | 'connecting' | 'connected' | 'reconnecting';

export interface WsHandlers {
  onHello(seq: number, resyncRequired: boolean): void;
  onEvent(ev: EventInfo): void;
  onStateChange(state: WsState, retryInMs?: number, error?: string): void;
}

export class HubEventSocket {
  constructor(opts: {
    hubUrl: string; vaultId: string; token: string; transport: Transport;
    handlers: WsHandlers;
    websocketImpl?: typeof WebSocket; // 测试注入
    now?: () => number;
  });
  start(): void;
  stop(): void;
}
```

行为：

- URL：`ws(s)://<host>/api/v1/vaults/<vaultId>/events/ws?ticket=<ticket>`（`normalizeServerUrl` 后 http→ws、https→wss）。
- 连接流程：`start()` → `createWsTicket` → `new WebSocket(url)`；`onopen` → connected；收到 `hello` → `onHello`；收到 `revision` → `onEvent`；`ping` 帧只重置看门狗。
- 断线：`onclose`/`onerror` 且未 `stop()` → 指数退避重连 `1s,2s,4s,8s,16s,32s,60s`（上限 60s，加 0–500ms 随机抖动）；每次重连重新申请 ticket；连接稳定 30s 后重置退避。
- 看门狗：75 秒无任何帧（hello/revision/ping）→ 主动 `close()` 并按断线处理。
- `stop()`：置停止标志、清定时器、关闭 socket，不再重连（锁定/卸载/关闭自动同步时调用）。
- 鉴权错误（ticket 401/403）不重试：`onStateChange('idle', undefined, '...')` 交给上层提示重新解锁/配对。
- 使用全局 `WebSocket`（Obsidian 桌面基于 Electron），不引入 `ws` 依赖。

### 3.3 同步调度器（`plugin/src/sync/scheduler.ts` 新）

职责：把本机事件、远端事件、定时器与手动命令**收敛为串行的 `engine.syncOnce()` 调用**（M2 引擎是状态驱动的全量对账，本身就是幂等的）。

```ts
export type SchedulerState = 'idle' | 'pending' | 'syncing' | 'error';

export interface SchedulerOptions {
  engine: SyncEngine;
  debounceMs: number;        // 本机修改去抖（settings.debounceMs，默认 800）
  remoteDebounceMs: number;  // 远端事件合并（默认 500）
  reconcileMs: number;       // 周期对账（默认 300000；0=关闭）
  saveCursor(seq: number): Promise<void>; // 走 state 文件的串行读写（见下）
  onReport(report: SyncReport): void;
  onState(state: SchedulerState, error?: string): void;
  timers?: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout; setInterval: typeof setInterval; clearInterval: typeof clearInterval };
}

export class SyncScheduler {
  constructor(opts: SchedulerOptions);
  start(): void;            // 立即一次对账 + 启动周期 timer
  stop(): void;
  notifyLocal(immediate?: boolean): void; // 本机 create/modify → 去抖；delete/rename → immediate=true
  notifyRemote(seq?: number): void;       // WS 事件 → 远端去抖；记录待更新 cursor
  flushNow(): Promise<void>;              // 手动命令 / 解锁时调用；与单飞互斥
  getState(): SchedulerState;
}
```

算法要点：

- **单飞**：`running` 标志；触发时若正在跑则置 `pending=true`，本轮结束后再跑一轮（多次触发合并为一轮）。`flushNow` 返回当前/下一轮的 Promise。
- **去抖合并**：`notifyLocal(false)` 重置 800ms 定时器；`notifyRemote()` 重置 500ms 定时器；`notifyLocal(true)` 立即触发。引擎每轮都会扫描本地与远端差异，因此不需要把路径或事件内容传给引擎。
- **cursor**：state 文件已有 `cursor: number` 字段。scheduler 记下已见的最大事件 seq（`notifyRemote(seq)` 或 hello 的 seq）；每轮 `engine.syncOnce()` 完成后，`loadState → cursor = max(cursor, seenSeq) → saveState`。引擎内部 load/save 保留它读到的 cursor，且所有状态读写经单飞串行，不会互相覆盖。写回失败只记录不影响本轮结果。
- **重连补齐**：`onHello(seq, resyncRequired)`：若 `resyncRequired` 或 `seq > state.cursor` → `notifyRemote(seq, immediate)`；否则只用 hello 更新内存 cursor。实际对账仍由引擎完成。
- **错误与重试**：`engine.syncOnce()` 抛错 → state=error、`onState('error', message)`，安排退避重试 `5s→10s→30s→60s`（成功后重置）；本地脏数据不会丢（引擎下一轮会重新扫描出来）。
- **start/stop**：`start()` 立即 `runOnce()`（解锁时 catch-up），随后 `setInterval(reconcileMs)` 周期触发；`stop()` 清所有定时器、置 `stopped`，正在跑的一轮结束后不再排程。
- **回显**：引擎上传路径会比较本地 `contentHash` 与状态里的 `hash`，相同就不上传；因此我们落地远端内容后触发的本机 modify 事件只会引起一次无害的扫描，不会产生空修订。M2 已具备该行为，M3 不新增 applied 表。

### 3.4 主进程接线（`plugin/src/main.ts`、`settings.ts`、`status.ts`）

- `adoptVdk`（解锁成功）后调用 `startAutoSync()`：创建 `HubEventSocket`（`onHello`→resync/seq 判断，`onEvent`→`scheduler.notifyRemote(ev.seq)`，`onStateChange`→更新 `wsState` 并 `updateStatus`/`refreshSettings`）、创建 `SyncScheduler`（`engine` 每次用当前 `hubUrl/deviceToken/subkeys/vaultDir/excludes` 构造，`saveCursor` 经 state 文件）；`socket.start()` + `scheduler.start()`。
- `lock()` / `unpair()` / `onunload()`：`stopAutoSync()`（socket.stop、scheduler.stop、清引用、`wsState='idle'`），之后才清内存密钥。
- Vault 事件：`vault.on('create'|'modify')` → 已解锁时 `scheduler.notifyLocal(false)`；`vault.on('delete'|'rename')` → `scheduler.notifyLocal(true)`（rename 同时传 oldPath/newPath 的处理在引擎侧扫描时自然覆盖，scheduler 只需立即触发）。加载时 Obsidian 会对已有文件触发 create：被 800ms 去抖合并成一次无害扫描（引擎比较 hash 后无上传），不特殊处理。
- 手动同步（设置页按钮 / `obsremote: 立即同步` 命令 / 状态栏点击已解锁时）：改为 `scheduler.flushNow()`（未解锁仍走 `connectAndUnlock()`）；未开启自动同步时也可用一次性 scheduler 或保持原 `engine.syncOnce()` 路径（实现时保持简单：自动同步关闭时手动命令仍按 M2 构造引擎跑一次）。
- 设置新增：`autoSyncEnabled`（默认 `true`；false 时不建 WS/不启动调度器，自动开关变化时立即 start/stop）；`reconcileSeconds`（默认 300，0=关闭周期对账）。
- 状态栏/状态卡片：`connectionState` 输入新增 `schedulerState`、`wsState`、`syncError`、`lastSyncAt`：
  - 优先级：连接中（busy）→ 同步中…（syncing/pending）→ 同步失败（error）→ 已同步（最近 5 分钟内有成功同步）→ 已解锁 → 已锁定 → 未连接；
  - 「已同步」沿用绿色（tone 不变，仍为 `unlocked`）；tooltip 补充 WS 状态（已连接/重连中）与最近同步时间；错误 tooltip 显示原因。
  - 「立即同步」成功后的 Notice 沿用 `describeSyncReport`。
- `getConnectionState()` 传参更新，`status.ts` 输入类型扩展；`settings.ts` 同步按钮禁用条件不变（`!unlocked || busy || syncing`）。

### 3.5 插件测试清单（vitest，全 Fake + fake timers）

- api：`listEvents` / `createWsTicket` 的路径、鉴权头、错误映射。
- wsClient（FakeWebSocket + fake timers）：ticket→连接→hello；revision 帧回调；close 后退避重连序列（1s…60s，稳定 30s 重置）；stop 后不重连；ping 帧不触发 onEvent；75s 无帧超时主动 close；hello resyncRequired 上报。
- scheduler（fake timers + fake engine）：本机多次 notifyLocal 合并为一次；immediate 立即触发；远端 events 合并；单飞（运行中触发 → 结束后补一轮）；错误退避 5s/10s/30s/60s 与成功后重置；周期对账；cursor 在 engine 之后写回；stop 后不再排程。
- status：新增文案的优先级与 tooltip。
- 现有 99 个测试保持全绿。

## 4. 错误语义与恢复

| 场景 | 行为 |
|---|---|
| WS ticket 401/403 | 视为令牌失效：停止自动同步，提示重新解锁/配对；不无限重试 |
| WS 网络断开 / 看门狗超时 | 退避重连（1s→60s + jitter）；重连成功后若 hello 的 seq > cursor 或 resyncRequired → 立即一轮 syncOnce |
| `/events` 401/403 | 同 ticket 鉴权失败：停止并提示 |
| syncOnce 抛错 | scheduler state=error，显示「同步失败」+ tooltip 原因，退避重试 5s→60s；不改状态文件、不重置密钥 |
| 本地有改动但同步失败 | 不丢失：引擎下一轮按状态差异重新扫描出来 |
| resyncRequired / 事件被 GC | 全量对账（syncOnce）；cursor 更新为 hello.seq |
| 状态文件损坏 | 沿用 M2 D7：拒绝同步、报错，不自动重建 |

## 5. 已知限制与非目标（M3）

- 冲突合并与冲突副本仍是 M4；M3 遇到冲突只报告与跳过。
- 分块上传仍未实现（单 blob）；大文件一次上传。（后续 CDC 分块已实现，见 [docs/cdc-design.md](./cdc-design.md)。）
- 事件触发原先做的是**状态驱动全量对账**（listFiles + 按需拉 manifest）；2027-01-01 起 revision 事件改为按 `file_id` 增量对账（见 §9），本地事件、周期对账、手动同步、重连补齐仍为全量对账。
- Hub 单实例（WS ticket 在内存）；多实例部署需外部 ticket 存储，不在 M3。
- 移动端：0.0.24 起做了基础适配（回到前台/网络恢复时主动重连事件通道并触发对账）；系统验证进行中。
- 自动同步只在解锁后生效（VDK 不落盘）。

## 6. 实现拆分（每步测试/构建全绿再提交，squash 合 develop）

- **S1 Hub store**：`ListEvents` + 测试。
- **S2 Hub HTTP**：`/events`、`/ws-ticket` + 测试。
- **S3 Hub broker + WS**：`internal/events` Broker、`coder/websocket` 升级、hello/ping/revision 帧、慢消费者 + 集成测试；`Deps`/`main.go` 接线。
- **S4 Hub 收尾**：`go vet`、`go test ./...`、`admin gc` 相关文档。
- **S5 插件 API**：`listEvents`/`createWsTicket` + 测试。
- **S6 插件 WS**：`wsClient.ts` + 测试（FakeWebSocket/fake timers）。
- **S7 插件调度器**：`scheduler.ts` + 测试。
- **S8 插件接线**：`main.ts`/`settings.ts`/`status.ts` + status 测试；`typecheck`/`test`/`build`。
- **S9 端到端验收**：真实本地 Hub + Node 文件系统两台设备（复用 `.dev/m2-acceptance.ts` 的 Node VaultIo 方式），验证 §1 的 1–8 条。
- **S10 文档**：`README.md`（M3 使用说明与限制）、`docs/design.md` §12 里程碑、本文件实施记录；提交并 squash 合入 develop。

## 7. 待用户确认的决策点（每项带推荐）

| 编号 | 决策 | 推荐 | 备选 |
|---|---|---|---|
| D1 | WS 实现库 `github.com/coder/websocket`（纯 Go） | 采用（§2.2） | gorilla/websocket；或不做 WS 仅轮询 `/events` |
| D2 | WS 鉴权用一次性内存 ticket（60s TTL，绑定 vault+device） | 采用（§2.2） | token 放 URL（会泄露到日志）；HMAC 无状态 ticket（需共享密钥与时钟同步） |
| D3 | 触发模型统一为「触发一次 engine.syncOnce()」，本地/远端事件只做去抖合并 | 采用（§3.3） | 按路径/按事件增量同步（复杂，另做优化） |
| D4 | cursor 持久化在 `state.cursor`，scheduler 在 engine 完成后串行写回 | 采用（§3.3） | 仅内存 cursor（重启后必须全量对账） |
| D5 | 重连补齐：直接 syncOnce 对账，不逐条 `listEvents` 处理 | 采用（§3.3） | 增量事件逐条解码处理 |
| D6 | 心跳用应用层 JSON `{"type":"ping"}`（30s 发送、客户端 75s 无帧重连） | 采用（§2.2） | 仅协议级 ping（客户端 JS 看不到） |
| D7 | 回显屏蔽依赖引擎 `contentHash == state.hash` 跳过（M2 已有） | 采用（§3.3） | 新增 applied 路径表 |
| D8 | 状态文案：不新增 tone，新增「同步中…」「同步失败」「已同步」 | 采用（§3.4） | 新增色调 |
| D9 | 设置新增 `autoSyncEnabled`（默认 true）与 `reconcileSeconds`（默认 300，0=关） | 采用（§3.4） | 只做固定策略不暴露设置 |
| D10 | 解锁后立即一次对账 + 建 WS；每 5 分钟周期对账兜底 | 采用（§3.3/§3.4） | 只在事件时同步 |

## 8. 实施记录（2026-12-30）

- Hub 侧（`feature/m3-hub-events` → develop `947a49c`）：`internal/events` Broker、`internal/store` 的 `ListEvents` / 事件保留与 `resyncRequired`、`/events`、`/ws-ticket`、`/events/ws`；`go vet` 与 `go test ./...` 全绿。
- 插件侧 S5–S8：`api.ts`（`listEvents`/`createWsTicket`）、`wsClient.ts`、`scheduler.ts`，以及 `main.ts` / `settings.ts` / `status.ts` 接线；`npm run typecheck`、`npm test`（128 用例）、`npm run build` 通过。
- S9 端到端验收（`.dev/m3-acceptance.ts`，真实本地 Hub + Node 文件系统模拟两台设备）：验收项 1–7 全部通过——实时新增（约 1.2s）、实时修改、远端删除落地（进 `.trash`）、回显不产生空修订、冲突只报告且保留本地、锁定期间不同步 / 解锁后补齐、插件重启自动补齐、断线重连后补传与补齐。
- 验收中发现并修复的 Bug：Broker 订阅 map 曾用零大小结构体指针 `*subscriptionKey` 作键，Go 对零大小对象可能返回相同地址，同一 vault 的第二个订阅者会覆盖第一个（只有后连接的设备能收到事件）。改为以 `*Subscription` 本身为 map 键；新增回归测试 `TestPublishReachesEverySubscriberOfSameVault`（events 包）与 `TestEventsWebSocketBroadcastsToAllDevices`（httpapi 包）。

## 9. 实施记录：事件驱动按文件增量（2027-01-01）

- 范围：只优化「远端 revision 事件」触发路径；本地事件、周期对账、手动同步、重连 `resyncRequired` 仍走全量对账。协同文件（`doc_update`）仍由 CRDT coordinator 单独拉取。
- Hub：`store.GetFileHeads(vaultID, fileID)`（`ListFileHeads` 复用其 per-file 查询），`GET /api/v1/vaults/{vault_id}/files/{file_id}`（`fileId` 不合法 400，文件不存在 404 `file_not_found`，跨 vault 403）。插件 `HubClient.getFileHeads`（404 → `null`）。
- 插件 `engine.syncFiles(fileIds)`：只查验事件里出现（且非本机产生）的 `file_id` 的 heads，跳过本地重命名推断与本地上传/删除阶段；Hub 不支持单文件接口时退回 `listFiles` 再筛选（兼容旧 Hub）。任一增量轮失败或 `resyncRequired` → 下一轮强制全量对账。`scheduler.notifyRemote(seq, immediate, fileIds)` 累积待同步 `file_id`，本地事件把增量批转成全量；`main.ts` 的 WS `revision` 回调传入事件 `fileId`。
- 测试：Hub `store.GetFileHeads` / `GET /files/{file_id}` 覆盖；插件 `engine.test.ts` 3 例、`scheduler.test.ts` 4 例、`api-sync.test.ts` 1 例。`go test ./...`、`npm run typecheck`、`npm test`（32 文件 287 用例）全绿。
