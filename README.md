# Obsidian Remote Sync（obsremote）

自托管的 Obsidian 远程 vault 同步：多台桌面与移动设备之间实时双向同步，端到端加密，文件级三方合并与冲突副本，支持版本历史与回滚。

## 状态

设计阶段已完成（[设计文档](docs/design.md) v0.2，9 项决策已确认）。M0 骨架：插件可打包、Hub `/healthz` 可用、deploy compose 与 CI 配置就位。

M1（密钥与接入）已完成：Hub 提供配对码兑换设备令牌、`wrapped_key` 存取与 `admin` 管理命令；插件提供口令解锁/创建 vault 数据密钥（Argon2id → KEK，XChaCha20-Poly1305 包裹 VDK）的接入流程。

M2（单设备手动同步）已完成：Hub 提供 blob 存储（`HEAD`/`GET`/`PUT`）、`/files` 与 `/revisions` 端点、乐观并发（`409`）；插件实现基于状态的单向决策引擎，支持上传/下载/删除与远端删除落地，冲突只报告与跳过。

M3（自动同步与实时事件）已完成：Hub 提供事件日志 `GET /api/v1/vaults/{vault_id}/events?since=&limit=`（游标失效时返回 `resyncRequired`）、一次性 `POST /api/v1/vaults/{vault_id}/ws-ticket`、WebSocket 推送 `GET /api/v1/vaults/{vault_id}/events/ws?ticket=&since=`（hello/revision/ping 帧）、单文件 heads `GET /api/v1/vaults/{vault_id}/files/{file_id}`。插件在解锁后自动建立事件通道与同步调度器：本机/远端事件去抖（远端 revision 事件按文件增量对账）、断线指数退避重连、重连补齐与周期对账；冲突处理在 M4。

M4（冲突处理）已完成：客户端按修订图 LCA 取 base 做文件级三方合并（`node-diff3`），冲突段本地优先并把远端版本落成冲突副本（新 file_id）；多 head 归并收敛、本地重命名复用 file_id、远端删除+本地修改按修改优先复活、本地删除+远端修改恢复下载、路径被占用时远端文件挪副本；同步提示文案同步更新。

M2 补充（CDC 分块）已完成：内容按 Gear-CDC 确定性切块（min 256 KiB / avg 1 MiB / max 4 MiB），≥2 块时修订带 `chunkBlobIds`、manifest 保留多块引用；Hub 新增 `revision_chunks` 表与分块引用计数、GC 重算覆盖三类来源；插件分块上传（相同块跨修订复用）与逐块下载校验，缺块/校验失败整个文件跳过（`chunk_missing`/`chunk_corrupt`）。升级顺序：先升 Hub 再升插件。

M5（版本历史与回滚）已完成：插件按文件查看修订历史（分页、只读文本预览、当前/删除/不可用标记），恢复时解密所选旧版本作为新修订提交（`parents` = 当前全部 heads，路径取当前 head），并支持列出已删除文件恢复到最后一个非删除版本；入口为命令面板、文件右键菜单与设置页。

M6（部署与运维）已完成：`deploy/docker-compose.yml` 改为绑定目录数据卷、可配端口、`/readyz` 健康检查与日志轮转，新增 `deploy/.env.example`；Hub 新增 `admin backup`（`VACUUM INTO` 快照 + blobs 打成 tar.gz，含 sha256 manifest）与 `admin restore`（白名单/校验和/完整性检查，旧目录改名为 `*.pre-restore-<时间>` 保留，需 `-yes`）；运维步骤见 [docs/deploy.md](docs/deploy.md)。

M7（管理 Web 界面）已完成：Hub 内嵌 `/admin/` 管理页面（原生 HTML/CSS/JS，无外部 CDN），配置 `OBSREMOTE_ADMIN_TOKEN`（或 `admin.token`，≥16 字符）后用令牌登录，可在浏览器里完成 vault 新建/删除、配对码签发、设备查看/续期/吊销/禁用/启用/删除与失效设备批量清理、GC、残留密文清理、备份创建/下载/上传与恢复登记；设备 API 与管理面鉴权隔离，未配置令牌时 `/admin/` 整体 404。页面还提供 vault 状态视图（在线设备、待同步设备、文件/修订/协同文档/密文占用统计，随 SSE 实时刷新）与设备同步状态（设备名、在线/离线、游标、待上传数、最近同步时间、最近错误、平台与版本；插件每 30 秒上报 `PUT /api/v1/devices/self/status`，只含这些状态字段，不含路径/文件名/内容）。备份恢复：Web 登记并校验后 Hub 进程内自动重启，在重新打开数据库前执行恢复并记录结果（管理会话保留、页面自动重连），页面显示成功/失败要点；CLI `admin restore` 仍可用。备份按 `retention.backup_keep_days`（默认 7 天）/`backup_keep_max`（默认 5 份）在 Hub 启动与每日自动清理旧备份（最新一份与待恢复备份保留，管理页显示策略，CLI `admin backup prune`）。详见 [docs/webui-design.md](docs/webui-design.md)。

M8（笔记级 CRDT 协同）已完成：在 vault 级「协同编辑」开关（默认关闭）下，对 `.md` 用 Yjs 文档层做字符级合并；`doc_updates` 以独立事件推送，两端并发改不同位置自动收敛为一份文本；内容仍走现有 blob 加密（AAD 不变），Hub 仍零知识；物化修订与版本历史照常工作，历史恢复通过 CRDT 文本替换完成。详见 [docs/crdt-design.md](docs/crdt-design.md)。

## 结构

- `plugin/`：Obsidian 插件（TypeScript）
- `hub/`：自建同步服务端（Go + Gin + SQLite）
- `deploy/`：Docker Compose（默认仅局域网 HTTP；`docker-compose.https.yml` 为可选 Caddy HTTPS）
- `docs/`：设计与说明

## 安装插件（GitHub Release + BRAT）

插件以 GitHub Release 分发（<https://github.com/staryjie/obsremote>，桌面端与移动端共用同一份 `main.js`，manifest `isDesktopOnly: false`）：

1. Obsidian 设置 → 第三方插件 → 浏览 → 搜索并安装 **BRAT**（Beta Reviewers Auto-update Tester），启用。
2. BRAT 设置 → **Add Beta plugin** → 填 `staryjie/obsremote` → 选中 `Obsidian Remote Sync` → Add Plugin。
3. 启用 Obsidian Remote Sync，按下方「插件接入与同步流程」在设置页填 Hub 地址、配对码和口令。

更新由 BRAT 负责：在 BRAT 里点「Check for updates」或重启 Obsidian。发版规则：`plugin/manifest.json` 的 `version`、Git tag、Release 名称三者一致，且 `hub/internal/version/version.go` 的 `Version` 与之同步（CI 的 `go test ./...` 会校验 Hub 与插件版本一致）；推送 tag 后 [`.github/workflows/release.yml`](.github/workflows/release.yml) 自动构建并上传 `main.js`、`manifest.json`、`styles.css` 三个资产（若 tag 推送未自动触发，可在 GitHub Actions 页面手动 Run workflow 并填入该 tag）。

手动安装（无 BRAT）：把 Release 中的三个文件放进 `<vault>/.obsidian/plugins/obsremote/`，再在 设置 → 第三方插件 启用。

## 开发

```powershell
# 插件：安装依赖、类型检查、单测、打包（产物 plugin/main.js）
cd plugin
npm install
npm run typecheck
npm test
npm run build

# 管理页前端（hub/internal/webui/assets/app.js）的 JS 回归测试：jsdom + vitest
cd webui-tests
npm install
npm test

# Hub：拉依赖、vet/test、启动（默认监听 0.0.0.0:8787，可用 -config 或 OBSREMOTE_* 环境变量）
cd hub
go mod tidy
go vet ./...
go test ./...
go run ./cmd/obsremote-hub
# 管理命令（另一个终端）：创建 vault 并签发一次性配对码
go run ./cmd/obsremote-hub admin vault create [-name 名称]
# 其它：admin vault list、admin vault rename -vault <id> -name <名称>、admin vault delete -vault <id> -yes（删数据库记录与该 vault 的密文目录）、
#       admin pairing create -vault <id> [-ttl 秒]、admin pairing list [-vault <id>]、
#       admin device list [-vault <id>]、admin device revoke -device-id <id>、admin device renew -device-id <id>、
#       admin device disable -device-id <id>、admin device enable -device-id <id>、admin device delete -device-id <id>、admin device prune、
#       admin gc [-window-days N] [-max-revisions-per-file N] [-events-retention-days N] [-max-events-per-vault N]
#       admin blobs prune [-dry-run]（清理 DB 已无对应行的残留密文文件）
#       admin backup -out <file.tar.gz>、admin restore -from <file.tar.gz> -yes

# 部署：见 docs/deploy.md（Docker Compose，默认局域网 HTTP；可选 Caddy HTTPS，备份/恢复/升级/回滚步骤）
```

## 插件接入与同步流程（M1 + M2 + M3 + M4）

1. 用 `admin vault create [-name 名称]` 创建 vault，记下输出的 `vault_id` 与 `pairing_code`（名称只是界面识别标签，可留空，之后可改名或清除）。
2. Obsidian 设置 → Obsremote：填 Hub 地址与配对码，点「连接并解锁」，输入 vault 口令（≥10 字符）。
   首台设备（本机尚无密钥包裹）会要求输入两次口令，随后生成 VDK 并上传包裹密钥；之后每台设备输入同一口令即可解锁同一把 VDK。
3. 设置页顶部是连接状态卡片（未连接 / 已锁定 / 已解锁 / 连接中… / 连接失败），列出 Hub、vault 与设备短 ID；
   下方有「解锁 / 重新解锁」「锁定」「解除配对」按钮。右下角状态栏带彩色圆点，点击可在未解锁时弹出解锁流程、已解锁时打开设置。
4. 口令与 VDK 均不写入磁盘，重开或锁定后需再次解锁。

### 同步（M2）

- 解锁后点设置页「立即同步」，或命令面板执行 `obsremote: 立即同步`（或点状态栏在已解锁时进入设置）。
- 一轮同步是双向的：本地修改/新增会上传为新修订；远端有新修订且本地未改会下载落地；远端删除会使本地文件移入 Obsidian 回收站；本地删除会上传删除修订。同步状态保存在 `<插件目录>/state/<vault_id>.json`（插件目录 `.obsidian/plugins/obsremote/` 默认被排除，不参与同步）。下载过的密文 blob 帧缓存在 `state/cache/<vault_id>/`（仅密文、默认上限 128 MiB、超出按最旧淘汰；解除配对时清空），命中缓存时不再重复下载。
- 排除规则：默认排除 `.obsidian/workspace*.json`、`.obsidian/cache`、`.trash/`、`.git/`、`node_modules/`；设置页可追加 glob（`*`、`**`、`?`、`dir/`）。
- 同一文件两端都改了或路径被占用时，按下方 M4 冲突规则处理（自动合并 / 本地优先 + 远端副本 / 远端文件挪副本）。
- 大文件按 CDC 切块上传（≥2 块走 `chunkBlobIds` 路径），下载逐块校验后合并；任一 chunk 缺失或校验失败时整个文件跳过并计入未同步提示。

### 自动同步与实时事件（M3）

- 解锁且设置页「自动同步」开启（默认开启）时，插件建立 WebSocket 事件通道（一次性 ticket 握手、30 秒 ping、75 秒看门狗）：本机改动 800ms 去抖后触发上传，远端 revision 事件 500ms 去抖后触发一轮状态对账；另有每 300 秒的周期对账兜底（设置页「周期对账（秒）」，0 = 关闭）。同一条通道也承载协同光标（awareness 加密帧）与在线设备（`hello.devices`、`presence` 帧）广播。
- 断线自动重连（退避 1s→60s 含抖动）；重连后按 hello 帧的 `seq` / `resyncRequired` 与本地 `state.cursor` 决定是否立即全量对账，补齐离线期间两端的变化。
- 锁定或关闭「自动同步」会断开事件通道并停止调度（仍可手动「立即同步」）；重新解锁后自动重连。
- 限制：Hub 单实例（WS ticket 存在进程内存）；远端 revision 事件按文件增量对账，本地改动、周期对账、手动同步与重连补齐仍做状态驱动的全量对账。

### 冲突处理（M4）

- 同一文件两端都改过时，插件拉取该文件的修订分页（最多 2 页）求 LCA 作为 base，按行做三方合并：两侧改不同行 → 自动合并并发布 resolution 修订（`parents` = 所有非删除 head + 旧状态 rev），本地与远端收敛到同一内容。
- 冲突段（同一处两侧都改）取本地版本，绝不写 `<<<<<<<` 标记行；远端版本落成冲突副本 `<原名>.conflict-YYYYMMDD-HHmmss-<设备短名>.md`（保留扩展名，重名加 `-2`/`-3`…），副本是新的 file_id（`parents=[]`）。两侧改成同一内容不算冲突；二进制文件或修订图不可用时整份走「本地优先 + 远端副本」。
- 删除-修改：远端删除而本地改过 → 修改优先复活（计入 `merged`）；本地删除而远端改过 → 恢复下载。
- 多 head（多台设备并发写）：以 seq 最大 head 为起点，其余按 seq 升序归并，发布 resolution 收敛为单 head；路径被本地文件占用时，远端文件挪到冲突副本，本地文件占用原路径。
- 本地重命名复用同一 file_id 发布 path 变化修订；远端重命名目标被本地文件占用时远端文件挪副本；本地重命名 + 远端改内容时以新路径归并。
- 同步提示：首行「上传 X · 下载 Y · 本地删除 K · 远端删除 W」（有合并时追加 ` · 合并 M`），冲突副本与未解决冲突各占一行（最多列 3 条）；有副本或未解决冲突时提示停留 10 秒，否则 5 秒。未解决的情况（如多 head 内容无法解密）保持跳过，下一轮重试。

### 版本历史与回滚（M5）

- 入口：设置页「版本历史」→「查看历史」（当前打开文件）或「查看已删除」；命令面板 `obsremote: 查看当前文件历史` / `obsremote: 查看已删除文件`；文件右键菜单「查看版本历史」。需已解锁。
- 历史弹窗：每页 20 条，行内显示时间、大小、设备短 ID（本机标「本机」）、路径变化与原路径、当前/删除/不可用徽标；点击行以只读等宽文本预览内容（二进制不预览；被 GC 清理的版本显示不可用原因）。
- 恢复：选择非删除且可用的版本，确认后把该版本内容作为新修订提交（`parents` = 当前全部 heads），本地写入并触发一次同步；恢复成功会关闭弹窗并提示。已删除文件通过「查看已删除」进入其历史面板，选择最后一个非删除版本即可找回。
- 保留策略由 Hub GC 执行（默认保留 30 天且每文件最多 50 个修订，删 `revisions` → 减引用 → 删孤儿 blob → 清事件）；被清理的内容在历史面板中标记为不可用。

### 协同编辑（M8）

- 默认关闭。开关是 **vault 级**设置（存 Hub，所有设备共享）：解锁后在设置页「协同编辑（实验）」打开，本 vault 内符合条件的 `.md` 都参与协同（非 `.md`、二进制以及被主排除规则排除的文件本来就不参与）。「协同排除规则」仍是本机设置，每行一个 glob。
- 用命令 `obsremote: 切换当前笔记协同` 把当前笔记加入/移出协同。首次连接会以本地文本种入协作文档（`initDoc`），之后本地编辑按行 diff 转成 Yjs 操作、以 `doc_updates` 加密上传；远端新 update 通过 `doc_update` 事件到达并合并，两人改不同位置会直接收敛成一份文本。
- 协调器状态存 `state/crdt/<vaultId>/index.json`；每 64 次 update 自动生成快照（`doc_snapshots`）；命令面板 `obsremote: 生成当前笔记协同快照` 可立即为当前笔记生成一份快照（先拉齐远端更新，再上传完整状态并重置计数）；新设备从快照 + updates 还原。
- 历史面板仍是物化修订快照：选旧版本恢复时通过 `onRestoreHistory` 把文本替换成旧版本并发布为当前修订。
- 打开中的笔记若绑定了编辑器（CM6 `yCollab`），远端更新直接作用于编辑器、由 Obsidian 自动保存而不写盘；未打开时直接写入本地文件。
- 在线状态与多人光标：协同文档加载后，插件为每个文档创建 Yjs `Awareness`，绑定编辑器时把本地用户状态（设备短名 + 按设备取色）经加密 awareness 帧广播；同 vault 的其他设备合并后由 `yCollab` 显示协作者光标与名字，设置页显示当前在线设备数（含本机），解绑/关闭文件后光标消失。在线列表与光标帧只在 Hub 内存中转发，不落盘。
- `doc_updates`/`doc_snapshots` 由每日 GC 按 `retention.doc_grace_hours`（默认 24 小时）清理：每个文档保留最新快照，删除已被快照覆盖且超过宽限期的更新与旧快照；本地游标落后于最新快照的设备会用快照补齐。
- 若某笔记因 update 乱序/损坏无法收敛：命令 `obsremote: 从最新快照重置当前笔记协同` 会丢弃本地尚未上传的协同更新，用 Hub 最新快照 + 后续 updates 重建（要求该文件已有 Hub 快照；远端已删除而暂停的文件不支持）。
- 编辑器绑定对 Obsidian/CM6 API 做运行时检测：缺少所需 API 或挂载失败时自动降级为文件同步（协调器写盘），并在设置页显示原因、弹出一次提示。
- 已知限制：在线状态与协作者光标只在同 vault 的连接间实时转发（Hub 重启即清空、断线期间不保留）；仅纯文本 `.md` 参与协同；协同开关为 vault 级，无法只在单台设备开启；移动端已做基础适配（0.0.24 起应用回到前台或网络恢复时主动重连事件通道并触发对账），系统验证进行中。

### 本地界面调试

`npm run build` 后，`main.js`、`manifest.json`、`styles.css` 需要放进 `<vault>/.obsidian/plugins/obsremote/`，
并在 `.obsidian/community-plugins.json` 中列入 `"obsremote"`、在 Obsidian 设置 → 第三方插件中启用。
仓库自带一个已被 `.gitignore` 忽略的临时测试库 `.dev/test-vault/`（打开 Obsidian「打开其他仓库」选择该目录即可看到界面）。
