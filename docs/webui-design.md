# Hub 管理 Web 界面（Admin Web UI）详细设计

> 状态：设计稿（待用户确认决策点 D1–D9 后实施）。日期：2026-12-30。

## 1. 目标与非目标

**目标**：Hub 自带一个浏览器可访问的管理界面（`/admin/`），把目前必须 SSH 登录服务器执行 `obsremote-hub admin ...` 的运维操作搬到 Web 上：

- vault 列表 / 新建（同时生成一次性配对码）/ 删除（危险操作二次确认）
- 配对码生成 / 查看（只显示状态与 id 前缀，不显示明文）
- 设备列表 / 吊销
- GC（按配置的保留策略立即清理）
- 备份列表 / 立即备份 / 上传备份 / 下载备份 / 登记恢复（Hub 进程内自动重启执行）
- 状态总览（版本、健康、vault/设备/待用配对码计数）

**非目标**：
- 不做多管理员账号、RBAC、审计日志系统（自托管单管理员，继续沿用「单用户 + 多个 vault」的既有假设）。
- **恢复（restore）不在 Web 服务线程中直接换库**：`backup.Restore` 会替换 `data_dir` 下的数据库与 blobs 目录，所以 Web 只做「登记待恢复 + 上传/校验备份」；登记成功后 Hub 进程收到通知，在进程内优雅重启（停止监听、长连接与 GC），在重新打开数据库之前执行恢复（`docs/deploy.md` §7），管理会话保留、页面自动重连显示结果。CLI 命令仍可用，且不能在 Hub 运行时执行。
- 不改变设备协议 `/api/v1`（插件与 Hub 的设备接口保持原样），不新增迁移。
- 实时刷新用 SSE（`GET /admin/api/events`），不用 WebSocket；列表仍可手动刷新。SSE 断线时页面降级为 15 秒低频轮询。

## 2. 验收标准

| 编号 | 验收内容 |
|---|---|
| A1 | 未配置管理令牌：`/admin/`、`/admin/api/*` 全部 404（管理面禁用），`/healthz` 与设备 API 不受影响。 |
| A2 | 配置令牌后 `GET /admin/` 返回 200 且带 CSP 等安全头；未登录 `GET /admin/api/vaults` 返回 401。 |
| A3 | `POST /admin/api/login` 传错令牌返回 401；同一 IP 超过限速返回 429。 |
| A4 | 登录成功后响应设置 `HttpOnly` 会话 cookie；随后 `GET /admin/api/status` 返回 200。 |
| A5 | 写操作必须带 `X-Obsremote-Request: 1`，否则 403 `csrf_required`；`POST /admin/api/vaults` 成功返回 201 与 `vaultId`、`pairingCode`、`expiresAt`。 |
| A6 | 所有列表接口不返回 `wrappedKey`、设备令牌哈希、配对码哈希的完整值。 |
| A7 | 删除 vault 必须 `{confirm: "<vaultId>"}` 与路径一致，否则 400；成功后删除数据库记录并删除 `data/blobs/<vaultId>` 目录，返回各项计数。 |
| A8 | 吊销设备后，该设备用原 token 访问 `/api/v1/...` 立即 401。 |
| A9 | `POST /admin/api/backups` 生成 `data/backups/backup-*.tar.gz` 并返回摘要；下载接口返回的字节与磁盘文件一致；非法文件名（含路径分隔符或 `..`）返回 400。 |
| A10 | `POST /admin/api/gc` 返回各计数与 blob 文件删除结果；与每日自动 GC、并发设备请求互不破坏（store 内部串行）。 |
| A11 | `POST /admin/api/backups/upload` 接收 `multipart/form-data` 的 `file` 字段，只接受校验通过的 `.tar.gz` 备份；同名 409 `backup_exists`，无效包 400 `invalid_backup` 且不落盘；无 CSRF 403。 |
| A12 | `POST /admin/api/backups/restore` 必须 `{name, confirm}` 与备份名一致且备份存在，返回 202 `{status:"pending",...}` 并写入 `data/restore-request.json`，随后调用 `Deps.RequestRestart` 通知 Hub 进程内自动重启；`DELETE /admin/api/backups/restore` 取消待恢复；Hub 重启后在打开数据库前执行恢复并写 `data/restore-result.json`（管理会话保留、页面 SSE 自动重连），列表中返回 `restore.pending` / `restore.last`。 |
| A13 | 已登录 `GET /admin/api/events` 返回 `text/event-stream` 并先收到 `event: ready`；任意写请求成功后收到 `event: change`；未登录返回 401。 |
| A14 | 设备禁用后原 token 访问立即 401 `device_disabled` 且在线 WS 连接断开，重新启用后恢复；吊销返回 `device_revoked`；删除后设备记录与同步状态行消失；`POST /admin/api/devices/prune` 只清理已吊销与已过期设备；状态不允许的操作返回 409 `invalid_state`。 |

## 3. 路由与静态资源

- 页面与资源由 Hub 进程自身提供，`internal/webui` 用 `//go:embed assets/*` 打进二进制（`index.html`、`app.js`、`styles.css`），无外部 CDN、无单独进程。
- 路由：
  - `GET /` → 302 到 `/admin/`
  - `GET /admin/` → 页面（`index.html`，`Cache-Control: no-store`）
  - `GET /admin/assets/*` → 静态资源（`fs.Sub` 去 `assets/` 前缀后 `http.FileServer` 式提供）
  - `POST /admin/api/...` 等 → 见 §5
- 安全响应头（页面与 API 统一）：
  - `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: no-referrer`

## 4. 认证与会话

- **配置**：`admin.token`（YAML）/ `OBSREMOTE_ADMIN_TOKEN`（环境变量，viper 自动映射）。为空 = 管理面禁用（404）。非空但长度 < 16 字符 = 配置错误，Hub 启动失败并提示（避免弱口令）。
- **登录**：`POST /admin/api/login`，body `{"token": "..."}`。
  - 按客户端 IP 限速 10 次/分钟（复用现有 `Limiter`，超限 429 `rate_limited`）。
  - 比较前对两侧做 SHA-256，再用 `subtle.ConstantTimeCompare`，避免长度/时间侧信道。
- **会话**：进程内存储（不落盘），会话 id = 32 字节随机（base64url，43 字符）。
  - cookie 名 `obsremote_admin`，`Path=/admin`、`HttpOnly`、`SameSite=Lax`；请求为 HTTPS（`r.TLS != nil` 或 `X-Forwarded-Proto: https`）时加 `Secure`。
  - 绝对过期 12 小时，不续期；登出删除；会话表过大时清理过期项。
  - 恢复触发的进程内重启会保留管理会话（管理页无需重新登录）；外部重启（进程退出/`docker compose restart`）后需要重新登录（可接受）。
- **中间件** `requireAdmin`：有效 cookie → 继续，否则 401 `unauthorized`。写方法（POST/PUT/DELETE）额外要求请求头 `X-Obsremote-Request: 1`（JSON 请求体），否则 403 `csrf_required`。
- 日志：现有访问日志不记录请求体/Authorization；管理令牌、cookie、配对码明文都不进日志。

## 5. 管理 API（JSON）

统一约定：成功返回 2xx；错误体 `{"error": "<code>"}`。`vault_id`、`device_id` 路径参数按字面匹配。

| 方法 | 路径 | 请求 | 成功响应 |
|---|---|---|---|
| POST | `/admin/api/login` | `{token}` | 204 + Set-Cookie |
| POST | `/admin/api/logout` | — | 204（清除 cookie） |
| GET | `/admin/api/status` | — | `{version, protocolVersion, time, counts:{vaults, keyedVaults, activeDevices, pendingPairings, onlineDevices, pendingDevices}}` |
| GET | `/admin/api/events` | — | `text/event-stream`（SSE）：连接后先发 `event: ready`，随后每次写请求成功（2xx）发 `event: change`（`data: {}`），空闲每 15 秒发 `: ping` 注释心跳；未登录 401 |
| GET | `/admin/api/vaults` | — | `{vaults:[{vaultId, name, createdAt, keySet, crdtEnabled, devices, activeDevices, onlineDevices, pendingDevices, pendingPairings, files, revisions, docFiles, docUpdates, docSnapshots, blobCount, blobBytes, latestSeq, lastActivityAt}]}` |
| GET | `/admin/api/vaults/:vault_id/status` | — | 200 `{vault:{vaultId, name, createdAt, keySet, crdtEnabled}, online:{count, deviceIds}, stats:{files, revisions, docFiles, docUpdates, docSnapshots, blobCount, blobBytes, latestSeq, lastActivityAt, pendingDevices}, devices:[…]}`；vault 不存在 404 `vault_not_found` |
| POST | `/admin/api/vaults` | `{ttlSeconds?, name?}` | 201 `{vaultId, name, pairingCode, expiresAt}` |
| PATCH | `/admin/api/vaults/:vault_id` | `{name}` | 200 `{vaultId, name}` |
| DELETE | `/admin/api/vaults/:vault_id` | `{confirm:"<vaultId>"}` | 200 `{deleted:{devices, pairingCodes, files, revisions, revisionParents, revisionChunks, blobs, events, blobFilesDeleted}}` |
| POST | `/admin/api/vaults/:vault_id/pairings` | `{ttlSeconds?}` | 201 `{pairingCode, expiresAt}` |
| GET | `/admin/api/pairings` | query `vault_id`（可空） | `{pairings:[{id, vaultId, createdAt, expiresAt, usedAt, status, code?}]}`（`code` 仅对 active 条目返回） |
| GET | `/admin/api/devices` | query `vault_id`（可空） | `{devices:[{deviceId, name, vaultId, createdAt, lastSeenAt, expiresAt, revokedAt, disabledAt, status, online, cursorSeq, pendingUploads, lag, lastSyncAt, lastError, reportedAt, platform, appVersion}]}` |
| POST | `/admin/api/devices/:device_id/revoke` | — | 200 `{revoked:1}` |
| POST | `/admin/api/devices/:device_id/renew` | — | 200 `{renewed:1, expiresAt}`；未启用过期时 `expiresAt:null` |
| POST | `/admin/api/devices/:device_id/disable` | — | 200 `{disabled:1, disabledAt}`；设备不存在 404 `device_not_found`；状态不允许（已吊销/已过期/已禁用）409 `invalid_state` |
| POST | `/admin/api/devices/:device_id/enable` | — | 200 `{enabled:1}`；未禁用 409 `invalid_state` |
| DELETE | `/admin/api/devices/:device_id` | — | 200 `{deleted:1}`；不存在 404 `device_not_found` |
| POST | `/admin/api/devices/prune` | — | 200 `{deleted:N}`，删除全部已吊销与已过期设备 |
| POST | `/admin/api/gc` | — | 200 `{revisions, revisionParents, revisionChunks, blobs, events, blobFilesDeleted, blobFileErrors}` |
| POST | `/admin/api/blobs/prune` | — | 200 `{blobRows, blobFiles, orphanFiles, deleted, deletedBytes, failed, errors?}` |
| GET | `/admin/api/backups` | — | `{backups:[{name, sizeBytes, createdAt}], restore:{pending, last}}` |
| POST | `/admin/api/backups` | — | 201 `{name, sizeBytes, files, dbBytes, schema, blobs}` |
| GET | `/admin/api/backups/:name` | — | 文件流（`Content-Disposition: attachment; filename=...`） |
| POST | `/admin/api/backups/upload` | `multipart/form-data` 字段 `file`（文件名须为 `.tar.gz`） | 201 `{name, sizeBytes, files, totalBytes, schema}`；同名 409 `backup_exists`，无效包 400 `invalid_backup`；大小上限 2 GiB（`too_large` 413） |
| POST | `/admin/api/backups/restore` | `{name, confirm}` | 202 `{status:"pending", backup, requestedAt}`；`confirm` 不等于 `name` 或名称非法 400 `invalid_request`；备份不存在 404 `not_found`；登记的 `restore-request.json` 写入失败 500 |
| DELETE | `/admin/api/backups/restore` | — | 204，取消待恢复 |

补充约定：

- `ttlSeconds`：缺省或 0 = 配置默认 `auth.pairing_ttl_seconds`；范围 60–86400，越界 400 `invalid_request`。新建 vault 与生成配对码都返回明文配对码（与 CLI 行为一致）；配对码有效期内明文另存于 `pairing_codes.code`（迁移 0009），列表接口只对 `status=active` 的条目返回 `code` 供再次查看，消费时立即清空、过期后由 GC 清空，`used`/`expired` 条目不含 `code`。
- `name`：可选的人类识别名称，去首尾空白后最多 64 个字符、禁止控制字符，否则 400 `invalid_request`；空串表示未命名（界面回退显示短 id）。名称只是管理标签：协议、插件与库内引用的仍是 `vault_id`；`PATCH` 可改名或清除名称。
- 配对码 `id` = SHA-256 摘要前 12 个 hex 字符（与 CLI 输出一致）；`status` 为 `active` / `used` / `expired`。设备 `status` 为 `active` / `expired` / `disabled` / `revoked`（优先级 revoked > expired > disabled > active；`expiresAt:null` 表示永不过期；`disabledAt` 非空表示已禁用）。设备鉴权：不存在 401 `unauthorized`，已吊销 401 `device_revoked`，已禁用 401 `device_disabled`，已过期 401 `token_expired`；禁用/吊销/删除/清理会立即关闭该设备的在线 WS 订阅。时间统一 RFC3339（UTC）。
- 删除 vault：数据库记录用 `store.DeleteVault`，然后 `blob.Store.RemoveVault` 删除密文目录；`confirm` 与路径不一致 → 400 `confirm_mismatch`；vault 不存在 → 404 `vault_not_found`。
- `GET /admin/api/backups` 与下载/上传/恢复的 `name` 必须匹配 `^[A-Za-z0-9][A-Za-z0-9._-]*\.tar\.gz$` 且不含路径分隔符；否则 400 `invalid_request`。新建备份命名 `backup-<UTC yyyymmdd-hhmmss>.tar.gz`，写入 `data/backups`（已存在同名时加 `-1`、`-2` 后缀）。备份在 Hub 运行时执行是安全的（`backup.Create` 用 SQLite 快照，M6 已验证）。
- 备份清理：`GET /admin/api/backups` 额外返回 `retention: {keepDays, keepMax}`（来自 `retention.backup_keep_days` / `retention.backup_keep_max`，默认 7 / 5，0 表示不限制）；Hub 启动与每日 GC 调用 `backup.Prune` 清理 `data/backups/` 下旧备份（按名称时间、回退 mtime，从最旧删起，最新一份与待恢复请求引用的备份始终保留）。Backups 页显示策略提示；等价 CLI：`obsremote-hub admin backup prune [-config path] [-dry-run]`。
- 恢复流程：`POST /admin/api/backups/restore` 先用 `backup.Validate` 完整校验备份（tar 白名单、manifest sha256/size、SQLite integrity_check、schema 版本一致），通过后原子写入 `data/restore-request.json`，返回 202 后调用 `Deps.RequestRestart` 通知主循环做进程内重启；主循环先停后台 GC 与长连接（SSE/WS）、关闭 HTTP 与数据库，再由下一轮启动在 `store.Open` 之前调用 `backup.ApplyPendingRestore` 执行 `backup.Restore`，并写 `data/restore-result.json`（成功/失败都记录并移除请求；失败时旧数据保持），然后重新监听。`AdminSessions` 在进程内保留，SSE 客户端自动重连后看到结果；页面 `GET /admin/api/backups` 的 `restore.last` 给出结果要点（`restoredFiles`、`totalBytes`、`schemaVersion`、旧目录路径或错误）。共享的 `ValidBackupName`、请求/结果读写函数在 `internal/backup/pending.go`。
- 上传备份：`MaxBytesReader` 限制 2 GiB（`too_large` 413），`c.FormFile("file")`，写入 `data/backups/` 前先落临时文件并 `backup.Validate`，校验失败即删除临时文件；`chmod 0644` 后重命名为目标名（不覆盖已有文件）。
- 残留密文清理：`POST /admin/api/blobs/prune` 调 `admin.PruneBlobFiles(store, blob, false)`，扫描磁盘 blob 文件并删除 `blobs` 表中没有对应行的（含 GC/vault 删除时物理删除失败的残留），不删 DB 行；响应计数中 `orphanFiles` 为发现的孤儿数、`deleted` 为实际删除数、`failed`/`errors` 为失败文件。另有 CLI 等价命令 `obsremote-hub admin blobs prune [-dry-run]`。
- 其他错误码：`invalid_request`（400）、`csrf_required`（403）、`vault_not_found` / `device_not_found` / `not_found`（404）、`invalid_state`（409）、`internal`（500）。
- 实现位置：`internal/httpapi/admin.go`（handler + 会话存储）、`internal/webui`（静态资源）。配对码生成沿用 admin 包同一逻辑（3 次重试 `auth.GenerateCode` + `CreatePairingCode(HashCode(code))`），不复用 admin 包的数据库连接。
- 设备状态：`online` 由实时 broker 的 WS 订阅推导；`pendingDevices` = 设备状态 active、已上报且（`lag = latestSeq - cursorSeq > 0` 或 `pendingUploads > 0`）的设备数；`lag` 与 `pendingDevices` 由 `latestSeq`、设备上报的 cursor 与待上传数计算；`lastActivityAt` 取该 vault 最近一条活动（events / doc_updates / doc_snapshots / revisions / files / blobs 的 created_at 最大值）。设备无法上报时页面显示“未上报”，不阻塞其他信息。
- 设备状态上报安全：只接受设备名、游标、待上传数、最近同步时间、最近错误码、平台与 app 版本，不接收或存储任何文件路径、文件名或内容。
- 实时刷新（SSE）：`internal/httpapi/adminevents.go` 的 `AdminEventBus` 是进程内广播（单 Hub 实例内有效；多实例不共享，浏览器 EventSource 断线会自动重连）；全局中间件在任意非 GET 请求返回 2xx 后 Notify，WS 连接/断开（在线数变化）也会 Notify；事件不携带业务数据，页面收到后按当前视图重新拉取，客户端 300ms 防抖合并；响应带 `X-Accel-Buffering: no` 防代理缓冲。
- 配置/启动：`config.Config` 增加 `Admin{Token string}`（`mapstructure:"admin.token"`）；`main.go` 校验并传入 `httpapi.Deps.AdminToken`；配置为启用/禁用时写一条启动日志（不含令牌值）。

## 6. 前端

- 纯原生 HTML/CSS/JS，无构建步骤、无框架、无外部资源（CSP 只允许 self）。
- 页面结构：
  1. 登录视图：令牌输入框（`type=password`）、错误提示、进入按钮。
  2. 主视图：顶栏（版本、健康状态、刷新、退出登录）；标签页：
     - **Vaults**：表格（识别名称 + vault 短 id + 复制完整 id、创建时间、密钥是否已设置、设备数/在线数、同步状态（待同步设备数、协同开关、最近活动、密文占用）、待用配对码数）+「新建 vault」弹窗（可选填识别名称，留空即未命名；TTL 预设 10 分钟 / 1 小时 / 24 小时）+ 行内操作：状态（宽弹窗实时显示该 vault 的在线设备、同步统计、设备明细，随 SSE 事件刷新）、生成配对码（弹窗醒目展示 code 与过期时间、一键复制）、改名（留空清除名称）、删除（危险样式；弹窗要求输入完整 vault id 确认）。名称仅用于界面显示，协议与插件只用 `vault_id`。
     - **Pairings**：全部配对码状态表，可按 vault 筛选；有效行显示「查看」按钮，弹窗再次展示可复制的配对码明文（已使用/已过期行不显示）。
     - **Devices**：全部设备表（设备名 + 短 id、vault 短 id、平台/版本、在线、同步（已同步 / 落后 N 条 / 待上传 N / 未上报）、最近出现、到期时间、状态），面板顶部「清理已失效设备」按钮（确认弹窗，批量删除已吊销与已过期设备）；行内按状态给出操作（活跃：禁用/续期/吊销/删除；已禁用：启用/续期/吊销/删除；已过期：续期/删除；已吊销：删除），所有操作均经确认弹窗并显示设备名与 ID。
     - **Backups**：备份列表、立即备份按钮、上传备份（`<input type=file accept=".tar.gz">` +「上传备份」按钮，上传后清空选择框并刷新列表）、逐行下载与「恢复」按钮；「恢复」弹窗要求输入完整备份名确认后登记（`POST /admin/api/backups/restore`）；列表下方显示待恢复状态（含「取消待恢复」按钮）与上次恢复结果（成功/失败、文件数/数据量/schema/旧目录或错误）；提示「登记后 Hub 自动重启并执行恢复；页面会自动重连显示结果」。
     - **维护**：GC 按钮 + 结果展示（各计数与 blob 文件删除/失败数）；「清理残留密文」按钮 + 结果展示（blob 行数、磁盘文件数、孤儿文件数、删除数/字节数、失败数）。
- `fetch` 封装：`credentials: 'same-origin'`、写请求带 `X-Obsremote-Request: 1`、`Content-Type: application/json`；任何 401 自动回到登录视图；错误显示服务器返回的 `error` 码与可读说明。
- 窄屏：表格横向滚动；按钮点击区 ≥ 32px；焦点可见样式。系统字体，无外链。

## 7. 安全考虑

- 管理面默认关闭；开启需要显式配置长令牌。
- 会话 cookie `HttpOnly` + `SameSite=Lax`；写请求强制自定义头（跨站表单无法携带），配合 CSP 的 `form-action 'self'`；页面不执行内联脚本（`script-src 'self'`，`app.js` 外链）。
- 不返回密钥包裹、令牌哈希等敏感字段的完整值；配对码明文只在创建响应及「有效期内」的管理页列表中返回，消费或过期后清空。
- 限速：登录按 IP 10 次/分钟；`POST /admin/api/vaults` 等写操作不需要额外限速（管理员已认证）。
- 下载文件名与创建文件名都走白名单正则，杜绝路径穿越。
- 上传备份与恢复登记只接受白名单 `.tar.gz` 文件名、2 GiB 上限与完整校验；恢复不在服务线程中换库：登记后进程内重启，先停止监听与连接再替换数据库/密文目录，避免数据损坏。

## 8. 实现拆分（每个提交一个主题）

- **S1 管理面骨架**：`internal/webui`（embed 静态资源 + 安全头）；`httpapi/admin.go` 的配置开关、登录、会话、`requireAdmin` 中间件、`/` 重定向与 `/admin/` 静态服务；config 的 `admin.token` 与启动校验；单元测试（A1–A5 的 HTTP 层）。
- **S2 管理 API**：状态、vault CRUD、配对码、设备、GC、备份列表/创建/下载的 handler 与测试（A6–A10）。
- **S3 前端**：`index.html` / `app.js` / `styles.css` 完成登录、五个标签页与全部交互；本机起 Hub 手动验证（含 curl/浏览器截图或文字记录）。
- **S4 文档与部署**：`config.example.yaml` 增加 `admin.token`；`deploy/docker-compose.yml` 的 `.env.example` 增加 `OBSREMOTE_ADMIN_TOKEN`；`docs/deploy.md` 增加管理界面小节（如何设置、访问地址 `/admin/`、恢复仍走 CLI）；README 功能列表；`design.md` 里程碑与来源链接；端到端验收记录（把 A1–A10 实测结果写在本文件 §10）。

## 9. 决策点（带推荐）

| 编号 | 决策 | 推荐 | 备选与取舍 |
|---|---|---|---|
| D1 | 认证方式 | 单个管理令牌（配置/env）+ 内存会话 cookie（HttpOnly） | 每请求带 token 的 Authorization 头（前端存 localStorage）：更易配 CSRF 但 token 会暴露给 XSS；HTTP Basic：无法登出、体验差。 |
| D2 | 未配置令牌时 | 管理面 404 禁用 | 自动生成并打印日志（用户易漏看，且每次启动可能变）；默认口令（不安全）。 |
| D3 | 路由与鉴权隔离 | `/admin/api/*` 与 `/admin/` 独立，不复用设备鉴权 | 复用 `/api/v1` 前缀：与设备 token 混在一起，权限模型不清。 |
| D4 | 恢复（restore） | Web 登记与校验后，Hub 进程内优雅重启并在打开数据库前执行 `backup.Restore` | Web 请求线程中直接换库有风险（仍有在线连接与 GC）；先停服务、重启进程再恢复更安全，且无需用户手动重启；纯 CLI 上传/选择备份不方便，仍保留 CLI 作为等价手段。 |
| D5 | 前端形态 | embed 的原生 HTML/CSS/JS，无构建 | 引入 Vite/React：多一条 Node 构建链，与 hub 的纯 Go 交付不符。 |
| D6 | v1 功能范围 | 状态 + vault + pairing + device + GC + backup 下载 | 多管理员/审计/设置编辑（保留策略热更新）：超出「把现有 CLI 搬到 Web」的范围。 |
| D7 | 会话策略 | 绝对过期 12 小时、不续期、不「记住我」；登录 10 次/分钟/IP | 长时间记住登录：便利但漏设备风险；短 1 小时：操作体验差。 |
| D8 | 删除 vault 确认 | 服务器要求 `confirm` 等于 vault id；页面须输入完整 vault id | 简单「确定吗」弹窗：防误删不够；输入固定词（如 DELETE）：不看 id 就通过。 |
| D9 | 备份文件策略 | `data/backups/backup-<UTC>.tar.gz`，下载走 API 白名单校验；自动清理由 `retention.backup_keep_days`（默认 7 天）/`backup_keep_max`（默认 5 份）控制，最新一份与待恢复备份始终保留 | 允许任意文件名：下载有路径穿越风险；不做保护直接按时间删：容易删掉唯一备份或待恢复备份。 |

## 10. 实施记录

- **实际提交**（`feature/m7-webui` 分支上按 S1–S4 提交，随后 squash 合并到 `develop`）：
  - S1 管理面骨架：`hub/internal/webui/`（`go:embed` 的 `index.html` / `app.js` / `styles.css` + 安全头）、`hub/internal/httpapi/admin.go` 的登录/会话/`requireAdmin` 中间件、`/` 重定向与 `/admin/` 静态服务、`config` 的 `admin.token` 与启动校验（长度 <16 直接退出）、`router.go`/`main.go` 接线。
  - S2 管理 API：状态、vault 列表/创建/删除、配对码创建/列表、设备列表/吊销、GC、备份列表/创建/下载；`httpapi/admin_test.go` 覆盖 A1–A10（含 CSRF、登录限速、cookie 属性、备份字节与磁盘一致、路径穿越拒绝）。
  - S3 前端：登录页 + 五个标签页（概览 / Vault / 配对码 / 设备 / 备份与运维）；删除 vault 需输入完整 vault id；所有写请求带 `X-Obsremote-Request: 1`；登录页与页面内错误显示本地化文案。
  - S4 文档与部署：`hub/config.example.yaml` 增加 `admin.token`；`deploy/.env.example` 增加 `OBSREMOTE_ADMIN_TOKEN`；`docker-compose.yml` 透传该环境变量；`docs/deploy.md` 增加「管理 Web 界面（可选）」小节；README 与 `design.md` 里程碑更新。
- **与设计的差异**：
  - `DELETE /admin/api/vaults/:vault_id` 响应里的 `deleted.blobs` 是数据库登记的 blob 行数（`DeleteCounts.Blobs`），物理密文目录由 `blobDirRemoved` 反映——与 §5 表格的字段名保持一致，但含义以本条为准。
  - 登录限速器与设备配对兑换限速器各自独立（`AdminLoginLimiter` 与 `RedeemLimiter` 分开），默认都是 10 次/分钟/IP。
  - `go test ./...` 全绿（`httpapi` 3.7s，其余包正常）；`go vet ./...` 无输出。
- **后续（备份自动清理）**：`internal/backup/prune.go` 的 `Prune` + 配置 `retention.backup_keep_days/backup_keep_max`（默认 7/5），`main.go` 启动与每日 GC 调用；`GET /admin/api/backups` 返回 `retention`；Backups 页显示策略；CLI `admin backup prune [-dry-run]`；测试 `prune_test.go`、`config_test.go`、`admin_test.go`、`admin_restore_test.go` 覆盖。

- **追加：备份恢复（0.0.16，`feature/web-backup-restore` 分支）**：`internal/backup/pending.go` 的请求/结果文件与 `ApplyPendingRestore`、`backup.Validate` 抽出；`main.go` 在 `store.Open` 前执行待恢复；`httpapi/admin.go` 上传/登记/取消接口与 GET 列表的 `restore` 字段；WebUI Backups 页上传、恢复弹窗、待恢复/上次结果展示与轮询。`go test ./...`（backup、httpapi 新测试）与 `node --check app.js` 通过；已部署 fnOS 并用管理 API 登录确认 `GET /admin/api/backups` 返回 `restore:{pending,last}`。

- **追加：管理页 SSE 实时刷新（0.0.19，`feature/admin-sse` 分支）**：`internal/httpapi/adminevents.go` 的 `AdminEventBus`、`handleAdminEvents`（`ready`/`change`/`: ping`）与全局写请求成功通知中间件，WS 连接/断开也触发通知；`router.go` 增加 `Deps.AdminEvents` 并在 `registerAdmin` 注册 `GET /admin/api/events`；前端 `app.js` 用 `EventSource` 替换 10 秒轮询，300ms 防抖刷新状态总览、当前页签与已打开的 vault 状态弹窗，断线自动重连并降级 15 秒轮询，`showLogin` 关闭连接；测试 `adminevents_test.go` 覆盖广播器、401 与 SSE `ready`/`change`。`go test ./...` 与 `node --check app.js` 通过。

- **追加：设备禁用/启用/删除/失效清理（`feature/device-management` 分支）**：迁移 `0008_device_disable.sql` 增加 `devices.disabled_at`；`store` 增加 `GetDevice`、`DisableDevice`、`EnableDevice`、`DeleteDevice`、`DeleteInvalidDevices`，`ListVaults` 的活跃设备数排除已禁用设备；`httpapi/router.go` 的 `requireDevice` 区分 `unauthorized` / `device_revoked` / `device_disabled` / `token_expired`；`httpapi/admin.go` 增加 disable/enable/delete/prune 接口，`realtime.Broker.DisconnectDevice` 在禁用、吊销、删除、清理后关闭该设备的在线订阅；CLI 增加 `device disable|enable|delete|prune` 并在 `device list` 显示 `disabled_at` 与 `status=disabled`；WebUI 增加「清理已失效设备」按钮与按状态的设备操作，插件 `HubApiError` 增加 `device_disabled`/`device_revoked` 文案。相关测试：`store_test.go`、`broker_test.go`、`admin_devices_test.go`、`admin_test.go`；`go test ./...`、`go vet ./...`、`npm run typecheck`、`npm test`（32 文件 275 用例）与 `node --check app.js` 通过。

- **追加：备份恢复的在线执行（0.0.23，`feature/web-restore-auto-restart` 分支）**：`main.go` 拆出 `runHub` 循环，恢复登记后由 `Deps.RequestRestart` 通知进程内重启（保留 `AdminSessions`，停 GC/SSE/WS 与数据库后重新执行 `ApplyPendingRestore` 并监听）；`adminevents.go` 增加 `Close()`/`Closed()` 让 SSE 在重启时退出；`router.go` 增加 `RequestRestart`；`admin.go` 恢复登记成功后触发重启；UI 与文档文案改为自动重启；测试增加 `TestAdminEventsSSEClosesOnBusClose` 与恢复触发重启计数断言。

- **追加：管理页前端 JS 回归测试（`feature/webui-tests` 分支）**：新增独立包 `webui-tests/`（vitest + jsdom，`tests/helpers/harness.mjs` 用真实 `hub/internal/webui/assets/` 的 `index.html`、`app.js`、`styles.css` 在 jsdom 中启动页面，mock `fetch` 与 `EventSource`，`tests/helpers/fixtures.mjs` 提供 vault/设备/备份等固定响应）。5 个测试文件 44 用例：`auth.test.mjs`（启动 401 显示登录页并聚焦令牌、登录进入应用、退出、启动网络失败）、`vaults.test.mjs`（渲染与 XSS 转义、空态、新建/配对码/改名/删除）、`devices.test.mjs`（四种状态、同步徽标、按状态操作、失效清理、409 文案）、`backups-maintenance.test.mjs`（备份列表/保留策略/恢复状态、恢复与上传/备份/GC/清理残留密文）、`live-theme-tabs.test.mjs`（主题切换与持久化、标签页与 hash 路由、SSE 连接/断线降级、刷新按钮、弹窗焦点陷阱与 Esc）。`.github/workflows/ci.yml` 新增 `webui` job（node 24，`npm ci` + `npm test`）。`npm test` 通过（5 文件 44 用例）。
