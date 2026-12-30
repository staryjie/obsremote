# Obsidian Remote Sync（obsremote）

自托管的 Obsidian 远程 vault 同步：多台桌面设备之间实时双向同步，端到端加密，文件级三方合并与冲突副本，支持版本历史与回滚。

## 状态

设计阶段已完成（[设计文档](docs/design.md) v0.2，9 项决策已确认）。M0 骨架：插件可打包、Hub `/healthz` 可用、deploy compose 与 CI 配置就位。

M1（密钥与接入）已完成：Hub 提供配对码兑换设备令牌、`wrapped_key` 存取与 `admin` 管理命令；插件提供口令解锁/创建 vault 数据密钥（Argon2id → KEK，XChaCha20-Poly1305 包裹 VDK）的接入流程。

M2（单设备手动同步）已完成：Hub 提供 blob 存储（`HEAD`/`GET`/`PUT`）、`/files` 与 `/revisions` 端点、乐观并发（`409`）；插件实现基于状态的单向决策引擎，支持上传/下载/删除与远端删除落地，冲突只报告与跳过。

M3 的 Hub 部分已完成：事件日志 `GET /api/v1/vaults/{vault_id}/events?since=&limit=`（游标失效时返回 `resyncRequired`）、一次性 `POST /api/v1/vaults/{vault_id}/ws-ticket`、WebSocket 推送 `GET /api/v1/vaults/{vault_id}/events/ws?ticket=&since=`（hello/revision/ping 帧）。插件侧自动同步（事件监听、去抖、重连与全量对账）将在 M3 插件部分实现；冲突处理在 M4。

## 结构

- `plugin/`：Obsidian 插件（TypeScript）
- `hub/`：自建同步服务端（Go + Gin + SQLite）
- `deploy/`：Docker Compose + Caddy
- `docs/`：设计与说明

## 开发

```powershell
# 插件：安装依赖、类型检查、单测、打包（产物 plugin/main.js）
cd plugin
npm install
npm run typecheck
npm test
npm run build

# Hub：拉依赖、vet/test、启动（默认监听 0.0.0.0:8787，可用 -config 或 OBSREMOTE_* 环境变量）
cd hub
go mod tidy
go vet ./...
go test ./...
go run ./cmd/obsremote-hub
# 管理命令（另一个终端）：创建 vault 并签发一次性配对码
go run ./cmd/obsremote-hub admin vault create
# 其它：admin vault list、admin vault delete -vault <id> -yes（只清数据库记录）、
#       admin pairing create -vault <id> [-ttl 秒]、admin pairing list [-vault <id>]、
#       admin device list [-vault <id>]、admin device revoke -device-id <id>、
#       admin gc [-window-days N] [-max-revisions-per-file N] [-events-retention-days N] [-max-events-per-vault N]

# 部署（需要 Docker，设置域名后自动 HTTPS）
$env:OBSREMOTE_DOMAIN = "sync.example.com"
docker compose -f deploy/docker-compose.yml up -d --build
```

说明：`OBSREMOTE_DOMAIN=localhost` 仅用于本机调试（Caddy 本地证书）。

## 插件接入与同步流程（M1 + M2）

1. 用 `admin vault create` 创建 vault，记下输出的 `vault_id` 与 `pairing_code`。
2. Obsidian 设置 → Obsremote：填 Hub 地址与配对码，点「连接并解锁」，输入 vault 口令（≥10 字符）。
   首台设备（本机尚无密钥包裹）会要求输入两次口令，随后生成 VDK 并上传包裹密钥；之后每台设备输入同一口令即可解锁同一把 VDK。
3. 设置页顶部是连接状态卡片（未连接 / 已锁定 / 已解锁 / 连接中… / 连接失败），列出 Hub、vault 与设备短 ID；
   下方有「解锁 / 重新解锁」「锁定」「解除配对」按钮。右下角状态栏带彩色圆点，点击可在未解锁时弹出解锁流程、已解锁时打开设置。
4. 口令与 VDK 均不写入磁盘，重开或锁定后需再次解锁。

### 同步（M2）

- 解锁后点设置页「立即同步」，或命令面板执行 `obsremote: 立即同步`（或点状态栏在已解锁时进入设置）。
- 一轮同步是双向的：本地修改/新增会上传为新修订；远端有新修订且本地未改会下载落地；远端删除会使本地文件移入 Obsidian 回收站；本地删除会上传删除修订。同步状态保存在 `<插件目录>/state.json`（随插件目录一起同步）。
- 排除规则：默认排除 `.obsidian/workspace*.json`、`.obsidian/cache`、`.trash/`、`.git/`、`node_modules/`；设置页可追加 glob（`*`、`**`、`?`、`dir/`）。
- 同一文件两端都改了或路径被占用时，本轮跳过该文件并在提示/报告里列出冲突原因（不覆盖本地内容）；合并与冲突副本在 M4 实现。
- 注意：M2 只支持单 blob 内容（分块上传尚未实现；遇到多块修订会跳过并提示）。

### 本地界面调试

`npm run build` 后，`main.js`、`manifest.json`、`styles.css` 需要放进 `<vault>/.obsidian/plugins/obsremote/`，
并在 `.obsidian/community-plugins.json` 中列入 `"obsremote"`、在 Obsidian 设置 → 第三方插件中启用。
仓库自带一个已被 `.gitignore` 忽略的临时测试库 `.dev/test-vault/`（打开 Obsidian「打开其他仓库」选择该目录即可看到界面）。
