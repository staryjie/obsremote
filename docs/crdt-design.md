# 笔记级 CRDT 协同（M8）详细设计

- 状态：已实施（2026-12-31）；决策点见 §8，均带推荐值。
- 依据：`docs/design.md` §1.2（非目标里留下的演进路线）、§3（加密、AAD）、§4.1（数据模型）、§5.2（事件与 WS）、§5.5（冲突与合并）、§5.7（历史与回滚）、§12（里程碑）；现有实现：Hub `hub/internal/store/`（`store_sync.go`、`store_gc.go`、`migrations/0001_init.sql`）、`hub/internal/httpapi/`（`router.go`、`sync.go`、`events.go`）、`hub/internal/events/`；插件 `plugin/src/sync/engine.ts`、`plugin/src/sync/state.ts`、`plugin/src/remote/api.ts`、`plugin/src/remote/wsClient.ts`、`plugin/src/main.ts`、`plugin/src/settings.ts`。
- 结论先行：**Hub 新增迁移 0003（2 张表 + `events.update_id` 列）、4 个文件级端点（doc / updates / snapshots）与 1 个事件类型 `doc_update`**；不新增 blob 端点、不新增子密钥。**插件新增 `crdt/` 目录**（Y.Doc、本地状态、同步协调、编辑器绑定），并把 `SyncEngine` 对协同 `.md` 的「文本内容同步与合并」改为「元数据同步 + 物化修订快照」，文本由 CRDT 层负责。默认关闭；开启后按 vault 级开关 + 排除列表控制范围。协同光标与在线状态走 Hub 内存中继（§4.6），AAD role 为 `awareness`。

## 1. 目标与验收标准

目标：在 Obsidian 里对同一篇 Markdown 笔记做多设备并发编辑时，按字符级自动收敛、不产生冲突副本；离线可继续编辑，重连自动追平；Hub 仍然零知识；现有文件级同步、历史与回滚对协同/非协同文件都继续可用。

| 编号 | 场景 | 期望 |
|---|---|---|
| A1 | 实时协同 | 设备 A 与设备 B 都打开同一篇协同笔记（或 B 用编辑器外工具改盘），A 改一个词、B 改另一段：2 秒内两端编辑器内容与磁盘 `.md` 收敛为同一文本。 |
| A2 | 并发与离线 | 两设备断网，各自在同一段落同时插入不同文字 → 重连后自动合并，**两处插入都保留**（字符级，不整段二选一），不产生 `.conflict-*` 副本。 |
| A3 | 外部工具修改 | Obsidian 之外的工具改写 `.md`（笔记打开或关闭均可）：修改被转成 Yjs update 上传并收敛，不重复计算。 |
| A4 | 新设备接入 | 设备 C 同步后得到相同文本：从最新 snapshot + 其 `coveredSeq` 之后的 updates 还原。空 vault 也能还原。 |
| A5 | Hub 零知识 | Hub 不保存明文笔记、路径或设备名；update/snapshot 走现有 blob 加密帧与 AAD（`obsremote:v1:blob:<vault_id>:<blob_id>`，`blob_id = hex(HMAC(blobIdKey, 明文))`），篡改或跨 vault 的 blob 会被客户端拒绝应用。 |
| A6 | 快照压缩 | 自上次快照累计 ≥ 阈值（D5：64 条或 512 KiB）后自动生成新 snapshot；新设备只下载最新 snapshot + 之后的 updates；已上传 updates 仍可被校验。 |
| A7 | 开关与范围 | 「协同编辑」是 vault 级设置（存 Hub `vaults.crdt_enabled`，迁移 0005，各设备共享；默认关）；关闭时行为与 M7 完全一致（不发任何 doc 请求）；开启后只对符合条件的 `.md` 生效，二进制与其它类型不受影响；`crdtExcludePatterns` 本机逐文件排除，命令可切换当前文件。 |
| A8 | 历史与回滚 | 协同笔记仍按物化文本提交修订快照，历史 Modal 可看、可恢复；恢复到旧版本 = 把 Y.Text 替换为旧文本并上传一个 update，**所有设备收敛到恢复文本**（不是产生冲突副本）。 |
| A9 | 删除与重命名 | 协同笔记删除走现有墓碑修订（doc 数据保留、停止拉取）；重命名走现有元数据，file_id 不变，协同状态跟随 file_id。 |
| A10 | 回归与可测 | 现有测试全绿、`npm run typecheck`/`npm run build` 与 `go test ./...`/`go vet` 全绿；新增测试覆盖 Hub 新端点与插件 CRDT 纯逻辑、协调层（假 API/假 vault）与引擎集成。协同不启用的 vault 行为不变。 |
| A11 | 在线状态与光标 | 同一 vault 的在线设备列表经 WS `presence` 实时更新（设置页显示在线设备数）；两设备绑定同一协同笔记时互见协作者光标与设备名，解绑/关闭后消失；awareness 只以加密载荷经 Hub 内存转发，不落盘。 |

非目标：见 §7。

## 2. 对总体设计（design.md）的修正与补充

1. **§1.2 非目标**里的「笔记级字符级协同编辑（CRDT/Yjs）——后续演进路线，v0.1 不做」由本文的 M8 落地，条目改为「已由 M8 支持，默认关闭」。
2. **§3.3 AAD 与加密**：update / snapshot 的明文是 Yjs 编码后的二进制，按现有 blob 帧加密（`version | alg | nonce | 密文+tag`，XChaCha20-Poly1305，随机 24 字节 nonce）；`blob_id` 仍为 `blobIdFor(明文)`（keyed-BLAKE2b，contentKey 不参与 id）。**不新增子密钥**；协同光标（awareness）帧复用同一 contentKey，AAD 前缀为 `obsremote:v1:awareness:<vault_id>:<file_id>`（role `awareness`）。
3. **§4.1 数据模型**：新增 `doc_updates`、`doc_snapshots`（迁移 `0003_crdt.sql`），`events` 增列 `update_id`（可空）；`events.kind` 新增取值 `doc_update`。
4. **§5.1 端点表**：新增 4 个文件级端点（§4.2）。**不改 blob 端点**：update/snapshot 的 blob 仍用 `PUT /blobs/:blob_id` 上传（HEAD 判存在、幂等）、`GET /blobs/:blob_id` 下载。
5. **§5.2 事件**：`kind=doc_update` 事件带 `updateId`；只表示「某文件有新的协同更新，请按游标拉取」，不传内容。
6. **§5.5 冲突处理**：协同文件**豁免**文件级文本合并/冲突副本，文本由 CRDT 层负责；元数据（路径、删除）仍走修订。
7. **§6.2 本地状态**：`state/<vaultId>.json` 的 `schema` 仍为 1；协同本地状态单独放 `state/crdt/<vaultId>/`（§5.1），不改 `state.json` 结构。
8. **§12 里程碑**：新增 M8 行（链接本文），状态随实施更新。
9. **§5.2 事件**：WS 新增 `awareness`（协同光标密文，转发给同 vault 其他连接）与 `presence`（在线设备 ID 列表）两类帧；`hello` 增加 `devices` 字段。Hub 只在内存中维护订阅与在线设备，不持久化（§4.6）。

## 3. 现状（代码依据）

| 能力 | 位置 | 现状 |
|---|---|---|
| 修订与文件表 | `hub/internal/store/migrations/0001_init.sql`、`store_sync.go` | `files`（`id`、`vault_id`…）、`revisions`（自增 `seq`、`file_id`、`device_id`、`manifest_blob_id`、`deleted`…）、`revision_parents`、`blobs(vault_id, blob_id, refcount, size, created_at)`、`events(seq, vault_id, kind, file_id, rev_id, device_id, created_at)` |
| 上传 blob | `hub/internal/httpapi/sync.go` `handlePutBlob` | 需设备 token；幂等（同 cache 命中 200 / 已存在 200 / 新写 201）；`ciphertext_bytes` 上限 `Limits.MaxBlobBytes`（默认 512 MiB） |
| 事件与 WS | `hub/internal/httpapi/events.go`、`hub/internal/events/`、`hub/internal/realtime/` | `GET /events?since=&limit=`、`POST /ws-ticket`、`GET /events/ws`；`eventJSON{seq, kind, fileId, revId, deviceId, createdAt}`（可空指针）；Broker 在事务提交后发布；`hello{seq, resyncRequired, devices}`；M8 起 WS 双向：客户端发 `awareness`，服务端广播 `awareness`/`presence`（内存 `realtime.Broker`） |
| 客户端拉取更新 | `plugin/src/remote/api.ts`（`listEvents`、`listRevisions`、`listFiles`、`getBlob`/`putBlob`）、`wsClient.ts` | 游标按事件 `seq` 上界推进；事件保留被清理时 `hello.resyncRequired` 触发全量对账 |
| 本地引擎 | `plugin/src/sync/engine.ts` | `syncOnce` 按阶段处理修订：下载 manifest → 内容（单 blob / CDC 分块）→ 冲突合并（diff3）/副本 / 删除；`uploadRevision(manifest, parents)` 用 `parents=全部 heads` 无冲突提交；`fileId` 由首次上传时的 `newUuid` 决定 |
| 本地状态 | `plugin/src/sync/state.ts` | `state/<vaultId>.json`，`schema: 1`，`files[fileId] = {path, rev, hash, size, mtimeMs, sizeMismatch?, ...}`；`cursor` 为事件游标 |
| 设置与命令 | `plugin/src/settings.ts`、`main.ts` | 字段含 `hubUrl`、`deviceName`、`excludePatterns`、`debounceMs`、`autoSync` 等；命令：`sync-now`、`connect-and-unlock`、`lock`；`registerEditorExtension` 已在 M8 S6 由 `crdt/editorBinding.ts` 使用（`editorInfoField: StateField<MarkdownFileInfo>`），并新增命令 `toggle-current-file-crdt` 与设置项 `crdtEnabled` / `crdtExcludePatterns` |
| 依赖 | `plugin/package.json`、`esbuild.config.mjs` | 已装 `node-diff3 ^4.0.0`、`libsodium-wrappers-sumo ^0.9.0`；M8 S4 起新增 `yjs ^13.6.33`、`y-codemirror.next ^0.3.6`、`y-protocols ^1.0.7`；esbuild external 含 `obsidian`、`electron`、`@codemirror/*`、`@lezer/*`（Obsidian 运行时提供 CodeMirror 6 模块） |
| 历史与恢复 | `plugin/src/sync/history.ts`、`ui/historyModal.ts`、`engine.ts` 的 `restoreHistoryVersion` | 恢复 = 旧文本作为新修订上传（`parents=全部 heads`）+ 写本地 + `syncOnce`；M8 对协同文件改为走 CRDT 替换文本（§5.6） |

已核对的 npm 版本（2026-12-30）：`yjs` 13.6.33（MIT，仅依赖 `lib0`）；`y-codemirror.next` 0.3.6（MIT，peer `@codemirror/state ^6`、`@codemirror/view ^6`、`yjs ^13.5.6`，依赖 `lib0`）；`y-protocols` 1.0.7（MIT，依赖 `lib0`，提供 `Awareness`，仅本地占位用）。`node-diff3` 4.0.0 的 `diffIndices` 可做行级 diff（已安装，无新依赖）。

## 4. Hub 端设计

### 4.1 数据模型（迁移 `0003_crdt.sql`）

```sql
CREATE TABLE doc_updates (
  seq              INTEGER PRIMARY KEY AUTOINCREMENT,
  update_id        TEXT NOT NULL UNIQUE,
  vault_id         TEXT NOT NULL,
  file_id          TEXT NOT NULL,
  device_id        TEXT NOT NULL,
  blob_id          TEXT NOT NULL,
  ciphertext_bytes INTEGER NOT NULL,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_doc_updates_vault_file_seq ON doc_updates(vault_id, file_id, seq);
CREATE INDEX idx_doc_updates_blob ON doc_updates(blob_id);

CREATE TABLE doc_snapshots (
  snapshot_id      TEXT PRIMARY KEY,
  vault_id         TEXT NOT NULL,
  file_id          TEXT NOT NULL,
  device_id        TEXT NOT NULL,
  covered_seq      INTEGER NOT NULL,
  blob_id          TEXT NOT NULL,
  ciphertext_bytes INTEGER NOT NULL,
  created_at       INTEGER NOT NULL
);
CREATE INDEX idx_doc_snapshots_vault_file ON doc_snapshots(vault_id, file_id, covered_seq);
CREATE INDEX idx_doc_snapshots_blob ON doc_snapshots(blob_id);

ALTER TABLE events ADD COLUMN update_id TEXT;
```

- 与 0001 一致：不建外键、`INTEGER` 毫秒时间戳、`CREATE INDEX IF NOT EXISTS`；`vault_id`/`file_id`/`device_id` 由服务端从鉴权上下文与路径写入，**不信任请求体**。
- **文档是否已初始化** = 该 `file_id` 在 `doc_updates` 或 `doc_snapshots` 有任一行。
- `doc_updates.seq` 是全局自增（跨文件单调）；客户端按「本文件 `seq > 游标` 升序」拉取，游标只在本文件维度使用。
- 限制：`ciphertext_bytes` ≤ `Limits.MaxBlobBytes`（与 blob 同限）；JSON 请求体沿用现有 64 KiB 限制（端点都不传密文）。

### 4.2 端点

全部在 `/api/v1/vaults/{vault_id}/files/{file_id}` 下，鉴权沿用 `requireDevice` + `checkVault`（401 / 403 语义不变）；`file_id` 必须在 `files` 表且属于该 vault，否则 404 `not_found`。

| 方法 路径 | 请求 | 成功 | 说明 |
|---|---|---|---|
| `GET .../doc` | — | 200 `{fileId, initialized, latestSnapshot: {snapshotId, coveredSeq, blobId, ciphertextBytes, createdAt} \| null, maxUpdateSeq}` | `latestSnapshot` 取 `covered_seq` 最大的一条（并列取 `created_at` 最大）；`maxUpdateSeq` 为该文件当前最大 `seq`（无更新为 0） |
| `POST .../doc` | `{snapshotId, blobId, coveredSeq: 0, ciphertextBytes}` | 201 `{snapshotId, coveredSeq}` | **初始化 CAS**：文档未初始化才写入。已初始化 → 409 `doc_exists`（客户端改走「加入已有文档」，§5.2）；`coveredSeq` 必须为 0；`snapshotId` 必须为 UUID |
| `GET .../updates?since=&limit=` | — | 200 `{updates: [{updateId, seq, blobId, ciphertextBytes, deviceId, createdAt}], limit, hasMore}` | `since` 取「大于」该值，默认 0；`limit` 默认 200、上限 500；按 `seq` 升序；`hasMore` 表示是否还有更多 |
| `POST .../updates` | `{updateId, blobId, ciphertextBytes}` | 201 `{updateId, seq}`（新建）/ 200 `{updateId, seq}`（幂等命中） | `updateId` UUID、全库唯一；同 `updateId` 且同 `blobId` 幂等；同 `updateId` 不同 `blobId` → 400 `invalid_request`。写入行 + `events`（`kind='doc_update'`，`update_id=updateId`）+ 提交后广播 |
| `POST .../snapshots` | `{snapshotId, blobId, coveredSeq, ciphertextBytes}` | 201 `{snapshotId}` | `coveredSeq` ∈ [0, 该文件 `maxUpdateSeq`]（超过当前最大 seq → 400 `invalid_request`）；`snapshotId` 重复 → 409 `snapshot_exists`；不要求该设备已拉取到 `coveredSeq`（客户端保证只提交已应用到的 seq，服务端只做上界校验） |

- `blob_id` 只校验格式（32 位小写 hex），不校验是否存在（与修订一致；缺失在客户端解密阶段暴露），`ciphertext_bytes` 只做非负与上限校验。
- 错误体沿用 `{"error": "<code>", "message": "..."}` 与既有 code 命名（`invalid_request`、`not_found`、`doc_exists`、`snapshot_exists`、`unauthorized`、`forbidden`）；不新增限速（写端点与现有 `PUT /revisions` 同级的全局行为）。
- 路由写法：在 `router.go` 已有的 `/vaults/:vault_id` 组内加 `files/:file_id` 子组并挂 `requireDevice`（与现有组一致）；处理器放新文件 `hub/internal/httpapi/docs.go`。

### 4.3 存储方法（`hub/internal/store/store_crdt.go`）

| 方法 | 事务/规则 |
|---|---|
| `GetDocInfo(vaultID, fileID)` → `(maxSeq int64, latest *DocSnapshot, initialized bool, err)` | 只读；先确认 file 属于 vault（否则 `ErrNotFound`） |
| `InitDocSnapshot(vaultID, fileID, deviceID, snapshot DocSnapshotInput)` | 单事务：`SELECT 1` 检查 `doc_updates`/`doc_snapshots` 是否已有行 → 有则 `ErrDocExists`；否则插 `doc_snapshots`；`covered_seq` 必须为 0；不写 events（初始化由各端对账发现，见 §5.2） |
| `AppendDocUpdate(vaultID, fileID, deviceID, update DocUpdateInput)` → `(seq int64, created bool, err)` | 单事务：先按 `update_id` 查 —— 存在：同 `blob_id` 返回 `(seq, false)`，不同返回 `ErrUpdateConflict`；不存在：插 `doc_updates` + 插 `events(kind='doc_update', update_id=updateID)`（同一事务，`seq` 即更新行 `seq`）；提交后由 httpapi 侧发布事件（与 `CreateRevision` 模式一致：store 返回事件/序列信息，httpapi 广播） |
| `ListDocUpdates(vaultID, fileID, since int64, limit int)` → `([]DocUpdate, hasMore)` | 按 `seq > since ORDER BY seq LIMIT limit+1`；裁剪到 limit 并用多取的一条置 `hasMore` |
| `AddDocSnapshot(...)` | 单事务：重复 `snapshot_id` → `ErrSnapshotExists`；`covered_seq` 上界用 `SELECT COALESCE(MAX(seq),0)` 校验（超过 → `ErrCoveredSeqTooHigh`）；插行 |
| `GC`（既有，修改） | 引用计数重算 SQL 增加两项：`doc_updates.blob_id`、`doc_snapshots.blob_id`（与 `revisions`/`revision_chunks`/`files`/`events?` 现有项并列）；孤儿判定逻辑与宽限期不变 |
| `DeleteVault` / `DeleteDevice`（既有，若涉及） | `doc_updates`/`doc_snapshots` 按 `vault_id`/`device_id` 删除以保持统计与清理口径一致（与 devices 删除时的其余表一致） |

- `events` 写入后由 handler 调 broker 广播，payload 形状见 §4.4；新增 `store.DocUpdate`、`store.DocSnapshot` 结构（`NewUUID` 沿用现有 uuid helper）。

### 4.4 事件与广播

- `eventJSON` 增 `updateId *string \`json:"updateId,omitempty"\``；`kind` 新值 `doc_update`：`POST .../updates` 成功（含幂等命中？**只在创建时**广播，幂等命中不重复广播，避免风暴）后广播 `{seq, kind:"doc_update", fileId, deviceId, updateId, createdAt}`。
- 客户端只需知道 `fileId` 有更新，实际内容用 `GET .../updates?since=` 拉（§5.4）；WS 不传密文。
- 事件保留清理（7 天 / 100000，`admin gc`）可能把 `doc_update` 事件删掉：客户端 `hello.resyncRequired=true` 时执行全量对账（§5.4），不依赖事件完整性。

### 4.5 测试（Hub）

- store：`store_crdt_test.go` —— 未初始化 `initialized=false` / 初始化成功 / 再初始化 `ErrDocExists` / 幂等 update（同 payload 返回同 seq + created=false）/ 同 `updateId` 不同 blob 冲突 / `ListDocUpdates` 升序、`since`、`limit`、`hasMore` / snapshot 上界与重复 / GC 计入引用计数（doc blob 不被误删，覆盖后旧快照引用仍正确）/ 删除 vault 清理。
- httpapi：`docs_test.go` —— 四个端点 200/201/幂等 200/400/401/403/404/409；`GET /updates` 的 `since`/`limit`；`GET /doc` 的 `latestSnapshot` 选择；广播断言（创建更新后有 `doc_update` 事件且 `updateId` 正确，幂等命中不重复广播；`GET /events` 能看到该事件）；`events.update_id` 列往返。
- 迁移幂等：现有 `TestMigrationsIdempotent` 风格保持不变，新迁移可重复打开。

### 4.6 在线状态与 awareness 中继（内存）

- 新包 `hub/internal/realtime`：`Broker` 维护每个 vault 的订阅集合与在线设备（`Subscribe` 返回当前设备快照，含本连接）；`Publish` 广播事件帧，`PublishAwareness` 把一条 awareness 帧转发给同 vault 内除发送者外的连接，`Devices(vaultID)` 返回排序后的在线设备 ID。全部在内存中，连接断开即移除，Hub 重启后清空。
- `hello` 帧新增 `devices: string[]`（当前 vault 在线设备 ID，含本连接），并在设备上下线时向其余连接广播 `{"type":"presence","devices":[...]}`。
- 客户端 → Hub：`{"type":"awareness","fileId":"<id>","payload":"<base64 密文>"}`；Hub → 客户端：`{"type":"awareness","fileId":"<id>","deviceId":"<发送者设备>","payload":"<base64 密文>"}`。awareness 载荷上限 4 KiB，超限/解析失败只忽略该帧，不断连接。
- 载荷由插件用 `encryptBlob(..., aadFor('awareness', vaultId, fileId))` 加密，Hub 零知识转发；客户端解密/apply 失败静默忽略（光标是尽力而为的展示）。
- 测试：`httpapi/events_test.go` 断言 `hello.devices`、设备上下线的 `presence` 广播、A 发的 awareness 帧被 B 收到且 `deviceId` 为 A、发送者自己收不到该帧。

## 5. 插件端设计

### 5.1 模块、依赖与文件

新增依赖（唯一新增运行时依赖，均为 MIT、体积可控）：

- `yjs@^13.6.33`（文档模型，约 2.3 MB 未压缩，仅依赖 `lib0`）；
- `y-codemirror.next@^0.3.6`（CM6 绑定，依赖 `lib0`；其 peer `@codemirror/state`、`@codemirror/view` 由 Obsidian 运行时提供，需要在 `devDependencies` 里加 `@codemirror/state ^6`、`@codemirror/view ^6` 仅供 typecheck；esbuild 已把 `@codemirror/*` 设为 external）；
- `y-protocols@^1.0.7`（`Awareness`：y-codemirror.next 的协作者光标/用户状态，并承载在线状态网络广播；`encodeAwarenessUpdate` 产生的更新经加密 awareness 帧广播，`applyAwarenessUpdate` 合并远端状态）。

新文件（`plugin/src/`）：

| 文件 | 职责 |
|---|---|
| `crdt/doc.ts` | 纯 Yjs 逻辑（不依赖 obsidian）：`seedDoc(text)`、`encodeFullState(doc)`、`encodeUpdate(snapshot, updates)`（供测试）、`encodeUpdateSince(doc, stateVector)`（可选）、`applyUpdateBytes(doc, bytes)`、`docText(doc)`、`diffTextToOps(oldText, newText)`（node-diff3 `diffIndices` 行级 → 字符区间 delete/insert）、`replaceDocText(doc, text)`、`newDocFromBytes(bytes)`、`encodeStateVector` 等。固定单一 `Y.Text('content')`。 |
| `crdt/store.ts` | 本地 CRDT 状态纯读写（经 `VaultIo`）：`state/crdt/<vaultId>/index.json`（每 file 一行：`cursor`、`snapshotId`、`coveredSeq`、`updatesSinceSnapshot`、`bytesSinceSnapshot`、`initializedAt`、`disabled?`）与 `state/crdt/<vaultId>/<fileId>.bin`（`Y.encodeStateAsUpdate` 结果）。`loadIndex/saveIndex/loadDocBytes/saveDocBytes/removeDoc`；index schema 独立（`{schema:1, files:{...}}`），损坏时按「无本地状态」处理并记错误。 |
| `crdt/coordinator.ts` | 与 Hub/引擎/WS 的协调（核心）：`DocCoordinator` 类。注入 `{api, vaultIo, vaultId, deviceId, deviceShortName, subkeys, settingsProvider, notify}`。公开方法：`setEnabled(bool)`、`setExcludes(string[])`、`pullAll()`、`pullFile(fileId)`、`onDocEvent(fileId)`、`onLocalFileTextChange(fileId, path, text)`、`onVaultRename(fileId, oldPath, newPath)`、`onFileDeleted(fileId)`、`ensureEligible(fileId, path)`、`onRestoreHistory(fileId, oldText)`、`materializeRevision(fileId)`、`isCrdtFile(fileId)`、`boundText(path)`、`dispose()`。私有：`ensureDoc(fileId, path)`（§5.2）、`pull(fileId)`（§5.4）、`uploadPending()`（§5.3）、`maybeSnapshot()`（§5.5）。 |
| `crdt/editorBinding.ts` | `registerEditorBinding(plugin, coordinator)`：`plugin.registerEditorExtension([crdtCompartment.of([])])`；一个全局 `ViewPlugin`（或 `EditorView` 的 `update` 监听）读 `editorInfoField` 的 `.file.path`，当该路径命中已就绪的协同文档时 `view.dispatch({effects: crdtCompartment.reconfigure(yCollab(ytext, awareness))})`（切走/未就绪则 `reconfigure([])`）；同时提供 `findBinding(path)`。回调 coordinator 通知「本地文本变化由 Y.Text 触发」以及「编辑器是否绑定该文件」。 |
| `remote/api.ts`（改） | 新增类型 `DocInfo`、`DocSnapshotInfo`、`DocUpdate`、`DocUpdateInput`，方法 `getDocInfo(vaultId, fileId)`、`initDoc(vaultId, fileId, input)`、`listDocUpdates(vaultId, fileId, {since?, limit?})`、`putDocUpdate(vaultId, fileId, input)`、`putDocSnapshot(vaultId, fileId, input)`；错误沿用 `HubApiError`（409 需可判别的 `error` 码 `doc_exists` / `snapshot_exists`）。 |
| `sync/engine.ts`（改） | 协同文件豁免与元数据/物化处理，见 §5.6；新增可选依赖 `crdt?: DocCoordinator`（或回调接口）避免循环依赖。 |
| `main.ts` / `settings.ts` / `status.ts`（改） | 设置新增字段（§5.8）、命令、开启/关闭时联动 `coordinator.setEnabled`、事件与 `sync-now`/周期对账调用 `coordinator.pullAll()`、`onLayoutReady` 与文件事件接线；设置页新增「协同编辑」段。 |
| `tests/` | `crdt-doc.test.ts`（纯 Yjs 与 diff↔Y 往返、`replaceDocText`、乱序/重复 update 幂等）；`crdt-store.test.ts`（index/文档字节存取、损坏恢复）；`crdt-coordinator.test.ts`（假 `api` + 假 `VaultIo`：首次初始化、409 加入、拉取分页、上传幂等、快照阈值、外部修改 diff、删除/恢复、两设备（两个协调器）并发文本收敛、快照后新设备还原）；`api-sync.test.ts` 追加 5 个端点请求/响应测试；`engine.test.ts` 追加协同豁免与元数据同步用例。 |

### 5.2 文档初始化与首连（`ensureDoc`）

对每个「符合范围」的 `.md`（有本地 `state.files[fileId]` 的已同步文件；`isEligible(path)` = 协同开启 && 是 `.md` && 不在排除列表 && 不在 vault 排除规则内）：

1. 本地 `index.files[fileId]` 已有记录 → 跳过（状态已就绪）。
2. 否则 `GET .../doc`：
   - **`initialized=true`**（加入已有文档）：下载 `latestSnapshot.blobId` → `decryptBlob`（校验 AAD 与 blob_id）→ `applyUpdateBytes` 到新 `Y.Doc`；然后 `GET .../updates?since=coveredSeq` 分页拉取并依次 `apply`（更新 `cursor`）；把 doc 字节与 index 落盘；**对比 `docText(doc)` 与本地文件文本**，如不同（本地有未上传的离线编辑）→ 用 `diffTextToOps(docText, localText)` 在 `Y.transact` 里 apply → 生成 update 上传（§5.3）；若相同则只落盘；若本地文件尚不存在（新设备空 vault）→ 象通常的远端文件一样写盘（§5.4）；返回。
   - **`initialized=false`**（首个设备）：以本地文件文本 `seedDoc(text)` → `snapshotPlain = encodeFullState(doc)` → `blobId = blobIdFor(snapshotPlain)` → `putBlob(blobId, encryptBlob(snapshotPlain, subkeys, vaultId, blobId))` → `POST .../doc {snapshotId: uuid, blobId, coveredSeq: 0, ciphertextBytes}` → 201：落盘 doc + index（`cursor=0, snapshotId, coveredSeq=0, counters=0`）；**409 `doc_exists`：重跑加入分支**（以 Hub 快照为准，本地文本走 diff→update 合并，见上）。
3. **乱序/等待**：要求该 `file_id` 至少已有一条修订（`state.files[fileId]` 存在，即修订层已创建），否则推迟到下一轮对账（新文件先在引擎侧上传首条修订，协同初始化随后发生）。
4. 空文件可初始化（`''` 文本也会产生一个 Y.Doc 状态 update 作为快照）。
5. **触发时机**：解锁后首次对账、开启协同开关时、周期对账与事件驱动的对账、文件首次进入 `state.files` 时；`ensureDoc` 在单次对账中对同一 file 串行（去重表）。

### 5.3 本地编辑与上传（`uploadPending`）

- **本地编辑来源一（编辑器绑定）**：CM6 事务 → `Y.Text` 变化 → `Y.Doc` 的 `update` 事件（`origin` 为绑定标记）→ coordinator 记录「待上传 update 字节」（若一次事务产生多段则 `Y.mergeUpdates` 合并）并置 debounce 定时器 300 ms；编辑器保存/切换文件/失焦等「保存事件」（`vault.modify` 且文件文本等于 `docText`）时**立即 flush**。
- **本地编辑来源二（外部工具/未打开编辑器）**：`vault.modify` 事件 → 对协同文件读盘文本 → 与 `docText` 比较：不同则 `diffTextToOps(docText, fileText)` 在 `Y.transact` 里 apply（先 delete 后 insert，按行 offset 换算字符 offset），产生 update → 按同一上传路径处理；**不写盘**（磁盘已是新文本）。相同则忽略（自己的回显/未变）。
- **上传步骤（串行队列，每个 file 一个）**：
  1. `plain = mergeUpdates(pending)`；`blobId = blobIdFor(plain)`；若 `putBlob` 幂等返回已存在也可；`encryptBlob(plain, subkeys, vaultId, blobId)` → `putBlob(blobId, cipher, { })`（密文大小 = 帧头 + 明文+tag；`ciphertextBytes = cipher.length`）。
  2. `POST .../updates {updateId: uuid(), blobId, ciphertextBytes}` → `seq`（201 或 200 幂等）；失败重试策略沿用引擎（401/403 交给上层；网络错误下轮重传，payload 由 `jobId` 幂等：同一 `updateId` 复用直到成功）。
  3. 成功：`index.files[fileId].updatesSinceSnapshot += 1`、`bytesSinceSnapshot += plain.length`；**不推进 `cursor`**（§5.4 规则：游标只按拉取到的 `seq` 连续推进；自己的 update 会在下一次拉取时幂等重放，Yjs 自动去重）→ 触发 `maybeSnapshot` 与「物化修订」调度。
  4. 失败：保留待上传（同一 `updateId` 下次重试），不推进任何计数；错误上报 `notify`。
- 待上传 update 的落盘：上传成功后清空；进程重启导致丢失待上传 update 时，编辑器/磁盘文本与 doc 文本的差异会在下次比较时（外部修改路径或绑定加载时）重新生成为 update —— 若不一致发生在本地 doc 与本地文件之间，coordinator 在 `ensureDoc`/对账时也做一次「本地文件文本 vs docText」比较并补一份 diff→update（兜底，不丢数据）。

### 5.4 远端更新与收敛（`pull`）

- **触发**：WS 收到 `kind=doc_update` 且 `fileId` 符合条件的协同文件（150 ms 去抖，按 file 合并）；周期对账（与引擎同一调度器）；`hello.resyncRequired=true`；`ensureDoc` 加入分支；解锁后。
- **拉取**：`GET .../updates?since=cursor&limit=200` 循环（`hasMore`）→ 逐条 `getBlob(blobId)` → `decryptBlob(cipher, subkeys, vaultId, blobId)`（校验 AAD/帧完整性/blob_id）→ `Y.applyUpdate(doc, bytes, 'remote')` → `cursor = seq`（严格按升序推进）。每页结束后落盘 doc 字节与 index（崩溃安全：宁重放不乱序）。
- **物化**：
  - 若该笔记**有编辑器绑定**：Y.Text 变化经绑定直接反映到 CM6 编辑器（光标由 y-codemirror.next 映射），**插件不写盘**（由 Obsidian 正常自动保存落盘）。
  - 若**未绑定**：若本地文件文本 ≠ `docText` → `vaultIo.write(path, utf8(docText))`，并记 `appliedWrite`（按 path+文本比较忽略自身 `vault.modify` 回显；即使不回显，文本相等也会被忽略）。
- **resync/事件缺口**：`resyncRequired` 或游标落后于 `latestSnapshot.coveredSeq` 时：`GET .../doc` → 下载 `latestSnapshot` → `applyUpdateBytes`（Yjs 幂等）→ 从 `max(cursor, coveredSeq)` 继续拉 updates；若游标落后于被 GC 的 update（本设计不 GC updates，见 D8；仅防御）则从 snapshot 重放。
- **错误**：解密失败/`blob_id` 不匹配/`applyUpdate` 异常 → 不推进 cursor、不写盘、对文件标记错误并经 `notify` 提示（状态栏/Notice 一次），下轮对账重试；连续失败不自动跳过（Yjs update 依赖因果链，跳过会破坏后续依赖），文档写明可由用户关闭/重新初始化该文件（未来可加「从快照重同步」命令，不在本期）。
- **顺序与幂等**：Yjs update 可重复 apply（幂等）；乱序由服务端 `seq` 升序保证；两个设备同时拉取不会产生冲突（CRDT 本身收敛）。

### 5.5 快照压缩（`maybeSnapshot`）

- **触发**（D5）：`index.files[fileId]` 的 `updatesSinceSnapshot >= 64` 或 `bytesSinceSnapshot >= 512 KiB`，且当前无未完成上传；或用户手动命令 `obsremote: 生成当前笔记协同快照`（S13）。
- **内容**：`snapshotPlain = Y.encodeStateAsUpdate(doc)`（完整状态）；`blobId = blobIdFor(snapshotPlain)`；`encryptBlob` → `putBlob`（已存在则跳过）→ `POST .../snapshots {snapshotId: uuid, blobId, coveredSeq: cursor, ciphertextBytes}`。
- **coveredSeq 合法性**：`cursor` 一定是已应用的本文件最大 `seq`，且 `cursor ≤ maxUpdateSeq`（服务端校验）；提交失败（400/409/网络）→ 下轮重试（同一 `snapshotId` 复用，409 视为已完成）。
- **成功后**：`snapshotId/coveredSeq` 更新到 index，计数器清零；不删除旧 updates/旧快照（D8）；新设备只需最新快照 + `since=coveredSeq` 的 updates。
- **与 `saveState` 的时序**：先上传快照成功再清计数器；崩溃后重试幂等。

### 5.6 与修订层、历史与恢复的关系（`SyncEngine` 改动）

协同文件的「文本」只由 CRDT 层负责；修订层负责**元数据与历史快照**：

1. **判定**：`coordinator.isCrdtFile(fileId)`（= 本地 index 有该 file 且协同开启）。引擎在对账时通过注入的 `crdt?: { isCrdtFile, onAfterRevision, ... }` 询问（没有 coordinator / 未开启 → 全走旧路径，行为与 M7 一致）。
2. **协同文件的修订同步豁免文本**：`syncOnce` 各阶段遇到协同文件：
   - 远端有新修订头：若 `deleted` → 按现有逻辑删除本地文件并通知 coordinator 停止该 file 拉取（保留本地 doc 数据）；否则按 `manifest.path` 处理重命名（沿用现有 rename 逻辑）；**不下载/上传文本、不做 diff3 合并、不产生冲突副本**。
   - 本地有未同步修改：由 CRDT 层已经（或即将）上传 update，**不**走文本修订合并；待 coordinator 物化后由引擎以 `parents=全部 heads` 上传修订快照（文本内容 = `docText`，manifest v1，可走单 blob 或 CDC）。
   - `state.files[fileId]` 保持更新（`path/rev/hash/size/mtimeMs`），避免每轮重复对账；`hash` 用 `docText` 的 contentHash 反映本地物化快照。
3. **物化修订（`materializeRevision`）**：coordinator 在「doc 变化后 3 s 无新变化」或「编辑器保存」时调用引擎的修订上传路径（`uploadRevision`，`parents=当前全部 heads`）；若 `contentHash` 与当前 head 快照一致则跳过。物化失败不阻塞 CRDT 上传（下轮重试）。
4. **历史（M5）**：历史列表/预览完全沿用现有修订接口（快照粒度为物化时刻，不是每次字符编辑）。**恢复**：`restoreHistoryVersion` 命中协同文件时改为 `coordinator.onRestoreHistory(fileId, oldText)`：`Y.transact` 用 `replaceDocText(doc, oldText)`（delete 全部 + insert），产生 update 上传；本地写盘/编辑器更新与普通远端应用一致；所有设备经 update 收敛到恢复文本；物化修订随后产生。
5. **删除与恢复**：删除 → 现有墓碑修订 + 删除本地文件 + coordinator 停止拉取该 file（保留本地 doc/index）；本地删除由引擎按「本次同步开始前已跟踪的文件、且本地路径缺失」判定，协同文件同样适用（index 有条目即已物化过；本次同步新建的远端元数据条目不算删除，避免「尚未物化」误判），协同文件墓碑的 parents 取当前全部 heads。从历史恢复已删除的协同文件 → 现有恢复流程重新落盘 + 若 local index 仍在，coordinator 重新进入拉取；若文档文本与恢复文本不同 → `replaceDocText` + update（与上面一致），确保各端收敛。
6. **重命名**：`file_id` 不变 → coord 的 index 按 `file_id` 键，路径更新只影响写盘/绑定查找；沿用现有 rename 检测。
7. **关闭协同开关**：coordinator 停止拉取/绑定/上传；`index` 保留。这些 `.md` 回到普通文件路径：引擎按现有冲突合并处理（可能产生冲突副本）；重新开启时以 Hub doc 为准收敛（本地与 doc 的差异转 update）。

### 5.7 编辑器绑定（CM6）

- 全局：`plugin.registerEditorExtension([crdtCompartment.of([])])`。
- 全局 `ViewPlugin`（在 `crdt/editorBinding.ts`）：每次 `update` 读 `state.field(editorInfoField)` 的 `file?.path`；路径变化或文档就绪状态变化时，通过 `view.dispatch({effects: crdtCompartment.reconfigure(...)})` 挂载/卸载；挂载的 extension = `yCollab(ytext, awareness)`。`awareness` 由协调器按文件创建并绑定本地用户状态（`{user:{name, color}}`，设备短名 + 按设备 ID 取色），更新经加密 awareness 帧广播、远端状态用 `applyAwarenessUpdate` 合并，`yCollab` 据此显示协作者光标与名称；解绑后本地状态置 `null` 并广播移除。
- 首次绑定前比较编辑器文本与 `docText`：相等才挂载；不等（例如远端快照已存在而本地尚未物化）先 `reconcile` 写盘再挂载。
- 撤销：使用 y-codemirror.next 的 `yUndoManagerKeymap` / Yjs `UndoManager`（仅绑定文档作用域）。
- **备选（D2）**：若 y-codemirror.next 与 Obsidian 自带 CM6 版本不兼容（版本冲突/行为异常），改为自研极简 `ViewPlugin`：从 `update.changes` 的 `iterChanges` 把本地变更转成 Y.Text 的 insert/delete（按位置逆序应用），订阅 `ytext.observe` 把远端变更 dispatch 成 CM6 事务（带 `Transaction.addToHistory:false` + 抑制标记），需要人工处理光标映射与循环抑制；届时再写详细说明。

### 5.8 设置与范围（`crdtEnabled`、`crdtExcludePatterns`）

- `crdtEnabled` 是 **vault 级设置**，以 Hub 的 `vaults.crdt_enabled`（迁移 `0005_vault_crdt.sql`，默认 0）为准，插件设置里的 `crdtEnabled` 只作本机缓存；通过 `GET/PUT /api/v1/vaults/:vault_id/settings`（设备鉴权；PUT body `{"crdtEnabled": bool}`）读写，Hub 不支持该端点时读取静默失败、开关保持默认关闭。
- 本地默认新增 `crdtExcludePatterns: []`（每行一个 glob/路径，语义复用排除规则；与 `excludePatterns` 叠加）。
- 范围规则（`isEligible(path)`）：`crdtEnabled` && 路径以 `.md` 结尾 && 不在 `excludePatterns` 与 `crdtExcludePatterns` 命中范围 && 已有 `state.files` 条目。`二进制`、`.obsidian/` 等由排除规则天然排除。
- 单文件开关：命令 `toggle-current-file-crdt`（「切换当前笔记协同」）：若当前文件在除外列表中则移除（加入协同）、否则加入除外列表；保存设置并 `coordinator.setEnabled/setExcludes`。
- 设置页「协同编辑」段：说明文字（vault 级开关，保存到 Hub、所有设备共享，默认关闭；未解锁时禁用）、开关、排除文本域、状态提示（未解锁时提示先解锁；当前已参与文件数）。
- 开关切换：设置页开关 → `main.ts` 的 `changeVaultCrdtEnabled` 先 `putVaultSettings`，成功后才应用本机并 `saveSettings`；失败 Notice 并 `refreshSettings()` 回退 UI。开启 → 立即 `pullAll()`（含 `ensureDoc`）；关闭 → 断开绑定、停拉取与上传（已入队上传仍可完成；磁盘与 index 保留）。其他设备在解锁后、每次对账（`onReport`）与收到 `doc_update` 时经 `refreshVaultCrdtSetting` 读取该设置并跟随切换，避免出现「一台开协同一台走旧通道」的混合模式。
- 状态：`main.ts` 的 `syncNow` 提示与设置卡片不变；`coordinator` 的错误经 `lastError`/Notice 展示（每文件每轮最多一次）。

### 5.9 常⻅错误与提示

| 场景 | 行为 |
|---|---|
| 协同开启时未解锁 | 设置页提示「先解锁」，命令提示先解锁，不发请求 |
| `GET .../doc` 404（文件未在 Hub） | 等引擎首条修订上传完成后重试；本轮跳过该文件 |
| `POST .../doc` 409 | 加入已有文档（§5.2 分支），不报错 |
| update 解密/校验失败 | 不写盘、不推进 cursor、提示「协同更新无法解密（seq N）」，下轮重试 |
| `putBlob` 401/403 | 交给引擎统一处理（重新解锁/重新配对） |
| index 损坏 | 当作无本地状态重建（从 Hub 拉快照 + updates），提示一次 |
| Hub 不可达/超时 | 保持本地 doc，不推进游标，下轮重试 |
| awareness 帧解密/应用失败 | 静默忽略（不影响文档收敛），本地状态在下次广播或重连时重发 |
| awareness 发送失败（WS 未连接） | 忽略；重连 / `hello` / `presence` 变化时重发本地 awareness |

## 6. 实现拆分

| 切片 | 内容 | 验证 |
|---|---|---|
| S1 | Hub 迁移 0003 + `store/store_crdt.go`（`GetDocInfo`/`InitDocSnapshot`/`AppendDocUpdate`/`ListDocUpdates`/`AddDocSnapshot`）+ 结构体与事件写入 + `store_crdt_test.go` | `go test ./internal/store/...` |
| S2 | Hub `httpapi/docs.go`：4 个端点 + 路由挂载 + 广播 `doc_update`（只在创建时）+ `events.update_id` 物料 + `httpapi/docs_test.go` | `go test ./...`、`go vet ./...`、`gofmt` |
| S3 | Hub GC 引用计数含 doc 表 + `DeleteVault/DeleteDevice` 清理 + 对应测试；`docs/design.md`§7 端点/§4 表更新（迁移清单） | `go test ./internal/store/...`、`go test ./...` |
| S4 | 插件 `remote/api.ts` 5 个方法 + 类型 + `api-sync.test.ts`；`crdt/doc.ts` + `crdt/store.ts` + 测试（Yjs 纯逻辑、diff↔Y 往返、replace、持久化）；安装 `yjs`/`y-codemirror.next`/`y-protocols` 与 devDeps | `npm run typecheck`、`npm test` |
| S5 | 插件 `crdt/coordinator.ts`（`ensureDoc`/`pull`/`uploadPending`/`maybeSnapshot`/物化）+ `SyncEngine` 协同豁免与恢复/删除/重命名联动 + 测试（假 API、假 Vault、两协调器收敛、快照还原、外部修改 diff、恢复文本） | `npm run typecheck`、`npm test`（新增 coordinator/engine 用例） |
| S6 | 编辑器绑定（`crdt/editorBinding.ts`）+ `main.ts`/`settings.ts`/`status.ts` 接线（设置字段、命令、事件、解锁/开启联动）+ 样式（如需） + 测试能测的部分；真实 Obsidian 双设备手工验收 | `npm run typecheck`、`npm test`、`npm run build`；手工验收记录 |
| S7 | `docs/crdt-design.md` 的 §10 实施记录、`docs/design.md` §1.2/§12 状态更新、`README.md` 状态行与「协同编辑」用法；端到端脚本 `.dev/crdt-acceptance.ts`（Node 假 vault + 真 Hub、两「设备」并发编辑收敛、快照后新设备还原、恢复旧版本收敛） | 验收输出全绿；仓库全绿后 squash 合并 `develop` |
| S12 | 在线状态与多人光标：`hub/internal/realtime`（awareness 中继 + presence）、WS `hello.devices`/`presence`/`awareness` 帧；插件 `sendAwareness`/`handleAwarenessFrame`/`setEditorPresence`、`yCollab(ytext, awareness)`、`main.ts` 接线与设置页在线设备数 | `go test ./...`、`npm run typecheck`、`npm test`；真机双端验收 |

## 7. 已知限制与不在本期做的事

- 历史与回滚的粒度仍是「物化修订快照」，不是每次字符编辑；协同不改变 M5 的展示与恢复语义（只是恢复走 CRDT 替换文本）。
- `doc_updates` / `doc_snapshots` 的清理已实现（D8）：每日 GC 对每个文件保留最新快照，删除 `seq <= 最新快照 covered_seq` 且 `created_at` 早于 `now - retention.doc_grace_hours`（默认 24h）的更新与超宽限期的旧快照；引用计数在裁剪之后重算。游标落后于最新快照的设备在 `pull` 时先用最新快照补齐再拉取后续更新。
- 二进制文件、非 `.md` 文件不参与 CRDT；协同关闭时回到 M4 的文件级冲突合并（可能产生冲突副本）。
- 外部工具修改按行级 diff 转 update（`node-diff3 diffIndices`），粒度到行/字符区间，不保留工具级编辑轨迹。大文件基准（2027-01-01，`plugin/bench/`，`npm run bench:crdt`）：16 MiB 时 tail-append / middle-insert / delete-half / scattered-edit(10 处) 的 diff 约 36–223 ms、apply ≤5 ms；整文重写（每行一个 change，共约 24.7 万个）的 apply 在加保护前需 68.8 s（Yjs 每次 insert/delete 按索引定位并 `splice` struct 数组，O(changes × 文本长度)），现 `applyTextChanges` 在「变更数 × 文本长度」超过 5e9 时退化为整文替换（16 MiB 时 apply 约 105 ms，但 update 体积 21.6 MB、稳定堆 +40 MB，且该次编辑失去细粒度合并）。
- 乱序/损坏 update 会使该文件停止收敛（Yjs 依赖因果链，不跳过）：可用命令 `obsremote: 从最新快照重置当前笔记协同`（`CrdtCoordinator.resetFromSnapshot`）丢弃本地协作文档与未上传的 update，用 Hub 最新快照 + 后续 updates 重建（要求该文件已有 Hub 快照；远端已删除而暂停的文件不支持），或关闭该文件的协同。
- 在线状态/多人光标是「尽力而为」的展示：在线设备列表与 awareness 只存在 Hub 进程内存（重启即清空），经 WS 广播给同一 vault 的其他连接；光标的本地状态在编辑器绑定时产生，解绑/关闭文件后移除；断线期间状态不保留。多用户协同仍不做（vault 仍是单用户），移动端已做基础适配（0.0.24 起应用回到前台或网络恢复时主动重连事件通道并触发对账），系统验证进行中（`isDesktopOnly` 已于 0.0.6 放开）。
- 编辑器绑定对 Obsidian/CM6 API 做运行时能力检测与失败保护（`crdt/cm6Support.ts` + `editorBinding.ts`）：缺少所需 API（`EditorView`、`ViewPlugin.fromClass`、`Compartment`、`Transaction.addToHistory`、`editorInfoField`、`yCollab`）时不注册编辑器扩展；挂载/对齐/yCollab 配置抛错时解绑并降级为文件同步（协调器物化写盘），设置页显示原因、每个路径只提示一次；自研极简绑定（D2 备选）仍属未做的退路。

## 8. 决策点（均带推荐）

| 编号 | 问题 | 推荐 | 备选与影响 |
|---|---|---|---|
| D1 | 协同范围与默认 | vault 级 `crdtEnabled` **默认关闭**，值存 Hub（`vaults.crdt_enabled`，迁移 0005）由所有设备共享（S10 修正：原为设备本地设置，会导致混合模式）；开启后全部 `.md` 参与（受现有排除规则约束），`crdtExcludePatterns` 本机逐文件排除，命令可切换当前文件 | 「仅 opt-in 列表」：默认全不参与，对用户更保守但开启成本高；每设备本地开关注定产生混合模式，已否决 |
| D2 | 编辑器绑定实现 | 优先 `y-codemirror.next`（`yCollab` + 本地 `Awareness`/`ySyncPlugin`），全局 `ViewPlugin` + `Compartment` 按文件挂载；不兼容则自研极简绑定 | 纯自研：无新依赖但工作量大、undo/光标映射易错 |
| D3 | 外部修改→update 的 diff | `node-diff3` 行级 `diffIndices`（已安装，无新依赖） | `fast-diff`（Apx-2.0，52 KB）字符级更细但多一个依赖 |
| D4 | 首次初始化竞争 | `POST .../doc` 做 CAS：201 赢家；409 输家加入已有文档并把本地文本 diff 成 update 上传 | 服务端合并初始快照：Zero-knowledge 下无法比较内容，放弃 |
| D5 | 快照阈值 | 自上次快照 ≥ 64 条 update 或 ≥ 512 KiB 明文累计；成功后计数清零 | 只按条数（阈值 32）：大 update 可能长期不压缩 |
| D6 | 上传去抖 | 本地变化 300 ms；编辑器保存/切文件/解锁时立即 flush；物化修订在上次变化 3 s 后 | 立即上传：请求多；只在保存时上传：实时性差 |
| D7 | 删除/恢复语义 | 删除：保留 doc 数据、停止拉取；恢复：`replaceDocText` 产生 update，所有设备收敛恢复文本 | 删除时清除 doc：不可逆、且与「保留数据」精神不符 |
| D8 | doc 历史保留 | M8 初版不清理；已实现：按每文件最新快照 `covered_seq` 裁剪 + `retention.doc_grace_hours`（默认 24 h）宽限期，旧快照只留最新一个 |
| D9 | 未开编辑器的远端更新 | 直接 `vaultIo.write` 写盘（按文本比较忽略回显）；已绑定编辑器时不写盘，交给 Obsidian 自动保存 | 无论是否绑定都写盘：与编辑器内容双重写入，风险大 |
| D10 | 加密与存储 | 复用现有 blob 帧与 AAD（role=blob）、`blobId=blobIdFor(明文)`、现有 blob 存储与 GC；不新增密钥/端点 | 新增 role/AAD 变体：协议更复杂，没有收益 |
| D11 | 在线状态/光标 | Hub 内存中继（无状态）：awareness 载荷经现有 contentKey 加密，AAD role 为 `awareness`；在线列表随连接上下线广播 `presence`；不持久化、不做离线队列 | 持久化到 DB / 走 blob 通道：增加状态与清理负担，收益低 |

## 9. 实施记录

### S1–S3（Hub 端）

- 分支 `feature/m8-crdt`；提交 `b6d711f feat(m8): S1 文档协同数据模型…`、`f1ecb12 feat(m8): S2 文档协同 HTTP 端点与 doc_update 广播`。
- 迁移 `0003_crdt.sql` 与设计一致；`events.update_id` 可空列；`doc_updates.seq` 复用 events 自增 seq 保持事件顺序与游标一致。
- 实现差异：
  - `GC` 只重置 `blobs.refcount`（含 doc 两张表）；文档层清理为后续补做，见 S8；`admin vault delete` 与 `/admin` 删除结果新增 `docUpdates`/`docSnapshots` 计数。
  - 备份 schema 版本测试由 2 更新为 3。
  - `doc_update` 事件在 WS 复用 `type:"revision"` 帧并带 `kind` 与 `updateId`；`GET /events` 的 `doc_update` 事件带 `updateId`（`revId` 为空）。
- 测试：`go test ./... -count=1` 全部通过（新增 `store_crdt_test.go` 6 项、`httpapi/docs_test.go` 3 项；httpapi 约 4.5s）；`go vet` 无告警。

### S4（插件 API 与纯逻辑/存储）

- 依赖：`yjs@^13.6.33`、`y-codemirror.next@^0.3.6`、`y-protocols@^1.0.7`；devDependencies `@codemirror/state@^6`、`@codemirror/view@^6`（仅 typecheck，esbuild 仍 external）。
- `remote/api.ts`：新增 `DocInfo/DocSnapshotInfo/DocUpdate/DocUpdateInput/DocSnapshotInput/DocUpdatePage` 与 `getDocInfo/initDoc/listDocUpdates/putDocUpdate/putDocSnapshot`；`EventInfo` 增加 `updateId: string | null`（`listEvents` 与 `wsClient.parseEventFrame` 都把缺失视为 null；`doc_update` 事件可识别）。
- `crdt/doc.ts`：固定 `Y.Text('content')`；`seedDoc/encodeFullState/newDocFromBytes/applyUpdateBytes/mergeUpdateBytes/docText/encodeStateVector/encodeUpdateSince/diffTextToOps/applyTextChanges/replaceDocText`。diff 基于 `node-diff3` 的 `diffIndices` 行级差异（`buffer1:[offset,length]`），换算为 oldText 字符偏移并带增量补偿应用；单行文本的变更会被合并为整行替换（结果文本正确，粒度较粗）。
- `crdt/store.ts`：`state/crdt/<vaultId>/index.json`（`{schema:1, vaultId, files:{...}}`）与 `<fileId>.bin`；`loadCrdtIndex` 损坏/格式不合法抛错（不静默重置），`emptyCrdtIndex/loadCrdtIndex/saveCrdtIndex/loadCrdtDocBytes/saveCrdtDocBytes/removeCrdtDoc`。
- 测试：`tests/crdt-doc.test.ts` 7 项、`tests/crdt-store.test.ts` 4 项、`tests/api-docs.test.ts` 5 项；`tests/api-events.test.ts` 与 `tests/wsClient.test.ts` 期望补 `updateId: null` 并新增 doc_update 帧用例。`npm run typecheck` 通过；`npm test` 26 文件 232 用例全过。

### S5–S6（协调器、引擎桥、编辑器绑定与接线）

- `crdt/coordinator.ts`：`CrdtCoordinator`（`isCrdtFile/crdtFileCount/setEnabled/setExcludes/onDocEvent/onVaultRename/onFileDeleted/onLocalFileTextChange/onRestoreHistory/pull/pullAll/materializeRevision/boundText/editorTarget/dispose`）。索引持久化 `state/crdt/<vaultId>/index.json`；`pull` 按 `sinceSeq` 分页（每页 100，最多 20 页）；`maybeSnapshot` 阈值 64 次 update；`suspended` 集合防止 `pull` 写盘触发的 modify 回环；`uploadPending` 失败以 5s→60s 退避并通知；`uploadDelayMs/pullDelayMs/materializeDelayMs` 可注入以便测试。
- `crdt/editorBinding.ts`：CM6 `ViewPlugin`，每 250ms 轮询 `editorTarget(activePath)` 与 `workspace.activeEditor?.editorView` 识别编辑器绑定（`isBound/refreshAll`），`yCollab(ytext, awareness, { undoManager })` 挂载，变化通过 `onBoundChange` 通知。后续加固：`cm6Support.ts` 检测所需 API，缺失时 `disabledReason` 禁用绑定；`evaluate`/`currentPath`/`detach` 中所有 CM 调用有 try/catch，绑定失败降级为文件同步并经 `onBindingError` 提示。
- `SyncEngine`：`CrdtBridge`（`isCrdtFile/onFileDeleted/onRemoteRenamed/onLocalFileChanged/onRestoreHistory`）；CRDT 文件删除/重命名走协调器钩子；`restoreVersion` 对 CRDT 文件改为 `readVersion → decodeUtf8 → onRestoreHistory → materialize`；`materialize` 内容 hash 与现有 head 一致时只刷新状态。
- 设置与接线：`crdtEnabled=false`、`crdtExcludePatterns=[]` 默认值；设置页「协同编辑（实验）」开关、排除规则 textarea 与状态提示（`obsremote-crdt-status`）；命令 `obsremote: 切换当前笔记协同`；`main.ts` 的 `adoptVdk` 创建协调器、`onEvent` 收到 `doc_update` 直接 `crdt.onDocEvent(fileId)`、`onReport` 后 `crdt.pullAll()`、`lock/unpair/onunload` 释放协调器与绑定。
- 依赖 `@codemirror/state@^6`、`@codemirror/view@^6` 仍为 devDependencies（仅 typecheck，esbuild 保持 external）。
- 测试：`tests/crdt-coordinator.test.ts` 14 项、`tests/engine-crdt.test.ts` 5 项、`tests/crdt-doc.test.ts` 7 项、`tests/crdt-store.test.ts` 4 项、`tests/api-docs.test.ts` 5 项；`npm run typecheck` 通过；`npm test` 28 文件 251 用例全过；`npm run build` 通过（`main.js` 1136263 字节、`styles.css` 5261 字节）。

### S7（端到端验收与合并）

- 真实 Hub（`.dev/bin/obsremote-hub.exe`，127.0.0.1:18794）+ Node 假 vault 验收脚本 `.dev/crdt-acceptance.ts`（打包为 `.dev/crdt-acceptance.cjs`）：A 种入 `line1\nline2\nline3\n`，B 同步；两端并发改不同行后经 `pull` 收敛为 `line1\nline2-A\nline3-B\n`；A 连做 70 次小更新触发快照（`getDocInfo.latestSnapshot.coveredSeq=3`）；新设备 C 空 vault 同步后从快照 + updates 还原完整文本；`onRestoreHistory(fileId, 'line1\nline2-old\nline3\n')` 后双方收敛且 B 磁盘文件写入恢复文本。结果 `ALL CRDT ACCEPTANCE PASSED`。
- 已知限制（§7）：历史仍是物化快照、纯文本 `.md` 之外不参与协同（多人光标已在 S12 实现）。

### S8（CRDT 文档层清理，2026-12-31）

- 配置：`retention.doc_grace_hours`（默认 24；`<=0` 表示不清理）；`RetentionPolicy.DocGraceHours`、`GCCounts.DocUpdates/DocSnapshots`。
- `store/store_gc.go`：在删除过期 revision_chunks 之后、重算 `blobs.refcount` 之前，对每个 `(vault_id, file_id)` 取最新快照（`covered_seq DESC, created_at DESC, snapshot_id DESC`）：删除 `doc_updates` 中 `seq <= covered_seq AND created_at < cutoff`，删除 `doc_snapshots` 中 `snapshot_id <> 最新 AND created_at < cutoff`。
- `admin gc` 新增 `-doc-grace-hours N`（0=用配置，负数=不清理），输出增加 `doc_updates=`、`doc_snapshots=`；`/admin/api/gc` JSON 增加 `docUpdates`、`docSnapshots`；Web 管理界面 GC 结果表格显示这两项。
- 插件 `crdt/coordinator.ts pull()`：先 `getDocInfo`，若本地 `entry.cursor < latestSnapshot.coveredSeq` 则取快照（`fetchPlain`）并 `applyUpdateBytes` 重置本地文档、游标与快照计数，再从新游标拉更新；未知文档（404）直接返回。
- 测试：`store/store_crdt_test.go` 新增 `TestGCDocLayerPruneKeepsLatestSnapshot`（宽限期 0 不清理；24h 后统计与保留集合）；`tests/crdt-coordinator.test.ts` 新增「本地游标落后于最新快照时用最新快照补齐」。

### S9（从最新快照重置命令，2026-12-31）

- `crdt/coordinator.ts`：`resetFromSnapshot(fileId): Promise<boolean>` —— 校验协同成员/暂停/路径与 Hub 快照；取最新快照（`fetchPlain`）后 `newDocFromBytes` → `pullUpdatesInto(latest.coveredSeq)`，清理该文件定时器、待上传 update 与幂等 updateId，`destroy` 旧 Y.Doc 后挂载新文档；写回 `index.files[fileId]`（`cursor`/`snapshotId`/`coveredSeq`，计数清零）；未绑定编辑器时写盘；安排物化。无快照/已暂停/非协同文件返回 `false` 并提示。
- `main.ts`：命令 `obsremote: 从最新快照重置当前笔记协同`（`checkCallback` 仅 `.md`）；`confirmAction`（danger）确认后执行 `resetFromSnapshot`，随后 `editorBinding.refreshAll()` 重挂编辑器的 `yCollab`；未开启协同/未解锁/未参与协同给出 Notice。
- 测试：`tests/crdt-coordinator.test.ts` 新增「resetFromSnapshot：丢弃本地状态，用最新快照与后续 updates 重建」「resetFromSnapshot：非协同文件与已暂停（远端删除）文件不支持」；`npm run typecheck`、`npm test`（28 文件 254 用例）、`npm run build` 通过。

### S10（vault 级协同开关，2026-12-31）

- 背景：协同开关原为设备本地设置；一台设备开启、另一台未开启时两套通道（旧修订同步与 CRDT 文档层）各自写，`syncCrdtFromRemote` 对 CRDT 文件的旧修订只同步元数据，导致另一端文本变化静默丢失。
- Hub：迁移 `0005_vault_crdt.sql`（`ALTER TABLE vaults ADD COLUMN crdt_enabled INTEGER NOT NULL DEFAULT 0`；对已有 doc 数据的 vault 回填 1）；`store.Vault.CrdtEnabled` 与 `SetVaultCrdtEnabled`；新端点 `GET/PUT /api/v1/vaults/:vault_id/settings`（`{"crdtEnabled": bool}`，缺字段 400 invalid_request，跨 vault 403 forbidden）；备份 schema 版本 4→5。
- 插件：`remote/api.ts` 新增 `VaultSettings/getVaultSettings/putVaultSettings`；`main.ts` 新增 `changeVaultCrdtEnabled`（先写 Hub 再写本机，失败回退 UI）与 `refreshVaultCrdtSetting`（解锁后、每次 `onReport`、收到未开启协同时的 `doc_update` 触发刷新，读取失败静默）；`settings.ts` 开关改为 vault 级说明并在未解锁时禁用。
- 测试：`store/store_vault_settings_test.go`、`httpapi/settings_test.go`、`plugin/tests/api-settings.test.ts`；`go test ./...` 全过，`npm run typecheck` 通过，`npm test` 30 文件 260 用例全过。

### S11（协同文件本地删除的墓碑传播，2026-12-31）

- 背景：阶段 C 原先跳过所有 `isCrdtFile` 且本地缺失的文件（视为「尚未物化」），用户删除协同笔记不产生墓碑，其他设备不删本地文件、两端状态栏仍显示「已同步」（真机复测暴露）。
- 修复：`plugin/src/sync/engine.ts` 在 `syncOnce` 开始时记录 `initiallyTracked`（本次同步开始前已跟踪的 fileId）；阶段 C 只对「之前已跟踪且本地路径缺失」的文件判定本地删除，不再跳过协同文件；协同文件墓碑的 `parents` 取当前全部 heads（非协同文件的冲突跳过逻辑不变）。
- 测试：`plugin/tests/engine-crdt.test.ts` 更新「远端协同文件只记元数据：不下载文本、不产生冲突副本；本地缺失才发墓碑」（第二轮同步发布墓碑并通知协调器），并新增「协同文件本地删除（多个 heads）发布墓碑，parents 取全部 heads」；`npm run typecheck`、`npm test` 30 文件 261 用例通过。

### S12（在线状态与多人光标，2026-12-31）

- Hub：新增 `hub/internal/realtime/broker.go`（`Broker.Subscribe/Publish/PublishAwareness/Devices`，在线设备与订阅只在内存）；`httpapi/events.go` 的 WS 处理改为可读客户端帧：`hello` 带 `devices`、上下线广播 `presence`、`awareness` 转发（载荷上限 4 KiB，超限/解析失败忽略该帧）；`router.Deps.Realtime`（nil 时 `NewRouter` 自动创建）；`hub/cmd/obsremote-hub/main.go` 创建并传入 Broker。
- 插件：`crypto/aead.ts` 的 `BlobRole` 增 `awareness`；`remote/wsClient.ts` 增 `sendAwareness`、`onAwareness`、`onPresence` 与 `hello.devices`；`crdt/coordinator.ts` 为每个文档创建 `Awareness`，`setEditorPresence` 写本地状态 `{user:{name,color}}`、`handleAwarenessFrame` 合并远端、`sendAwareness` 加密广播、心跳 15s 与 60ms 节流、`resendAwareness`；`crdt/editorBinding.ts` 把 awareness 传给 `yCollab`，`onBoundChange` 带 fileId；`main.ts` 接线 presence/awareness 与 `onlineDeviceCount`；`settings.ts` 状态多行显示参与文件数与在线设备数。
- 测试：`tests/crdt-coordinator.test.ts` 新增「在线状态：编辑器绑定设置本地 awareness，加密帧对端可解密合并，解绑后移除」；`tests/wsClient.test.ts` 新增 awareness/presence 测试与 FakeWebSocket 发送/readyState。`go test ./...` 全过；`npm run typecheck` 通过；`npm test` 32 文件 270 用例通过。

### S13（编辑器绑定首次评估修复，0.0.12）

- 背景：真机重启/解锁后远端光标与用户名不出现（其他窗口没有任何协作者状态）；实机抓包显示本地 awareness 恒为 `{}`，心跳每 15s 对所有协同文件重发空状态。
- 根因：`editorBinding.refreshAll()` 在重启/解锁时先于内存索引载入执行，`editorTarget()` 里 `isCrdtFile()` 依赖 `index !== null` 而返回 `null`，绑定被静默放弃且之后不再评估。
- 修复：`crdt/coordinator.ts` 的 `editorTarget()` 先 `await ensureIndex()` 再判断；`main.ts` 在 `applyCrdtSettings()` 与 `onReport` 的 `pullAll()` 后补 `.then(() => editorBinding?.refreshAll())`；`tests/crdt-coordinator.test.ts` 新增「内存索引尚未加载时先读取本地索引，不静默返回 null」。真机验证通过（0.0.12）。

### S14（手动生成协同快照，2026-12-31）

- `crdt/coordinator.ts`：`maybeSnapshot` 抽出 `writeSnapshot(fileId): Promise<boolean>`；新增 `snapshotNow(fileId): Promise<boolean>` —— 校验未销毁/未暂停/已 `ensureIndex` 且为协同文件、路径符合条件后 `ensureDoc` + `pull`（拉齐远端更新），再写完整状态快照并重置 `updatesSinceSnapshot/bytesSinceSnapshot`；成功/冲突视为成功，其他失败 notify 并返回 `false`。
- `main.ts`：新命令 `obsremote: 生成当前笔记协同快照`（`checkCallback` 仅 `.md`）→ `snapshotCrdtForPath`：未解锁/协同未开启/未参与协同给出 Notice，成功提示「已生成协同快照」。
- 测试：`tests/crdt-coordinator.test.ts` 新增「手动快照：snapshotNow 立即上传完整状态并重置计数」；`npm run typecheck`、`npm test` 32 文件 272 用例通过；`npm run build` 通过。

### S15（大文件 diff 性能基准与大量变更保护，2027-01-01）

- 基准脚本：`plugin/bench/crdt-diff-bench.ts`（单组合 worker，`--size --mode --runs` 输出 JSON）+ `plugin/bench/run-crdt-diff-bench.mjs`（esbuild 打包、`node --expose-gc` 逐组合子进程、Markdown 表、`--json`）；`npm run bench:crdt`。覆盖 256 KiB–16 MiB × 5 种编辑模式（tail-append / middle-insert / scattered-edit / delete-half / full-rewrite）。
- 结果（中位数，ms；16 MiB）：tail-append diff 36 / apply 5.0；middle-insert 168 / 1.7；delete-half 93 / 0.9；scattered-edit(10 处) 223 / 2.5；full-rewrite 443 / 105（保护后）。diff 随行数近似线性增长；**瓶颈在 apply**：保护前 full-rewrite（24.7 万个 change）在 16 MiB 需 68.8 s，CPU 剖析热点为 `findIndexCleanStart`（Yjs 按索引定位并 `splice` struct 数组），即 O(changes × 文本长度)。
- 保护：`crdt/doc.ts` 新增 `WHOLE_REPLACE_WORK_LIMIT = 5_000_000_000`（变更数 × 当前文本长度）+ `applyChangesToText`；`applyTextChanges` 超预算时改走 `replaceDocText`。16 MiB full-rewrite 的 apply 由 68.8 s 降到 105 ms，但 update 由 9.7 MB 增至 21.6 MB、稳定堆 +40 MB，并失去细粒度合并（只有超阈值的大量变更才触发）。
- 测试：`tests/crdt-doc.test.ts` 新增「变更数超预算时回退整文替换且结果正确、单事务」。基准结果 JSON 为本地产物（`.gitignore` 忽略）。
