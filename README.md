# Obsidian Remote Sync（obsremote）

自托管的 Obsidian 远程 vault 同步：多台桌面设备之间实时双向同步，端到端加密，文件级三方合并与冲突副本，支持版本历史与回滚。

## 状态

设计阶段已完成（[设计文档](docs/design.md) v0.2，9 项决策已确认）。M0 骨架：插件可打包、Hub `/healthz` 可用、deploy compose 与 CI 配置就位。

M1（密钥与接入）已完成：Hub 提供配对码兑换设备令牌、`wrapped_key` 存取与 `admin` 管理命令；插件提供口令解锁/创建 vault 数据密钥（Argon2id → KEK，XChaCha20-Poly1305 包裹 VDK）的接入流程。同步引擎（文件上传/合并/历史）将在 M2 开始。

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

## 插件接入流程（M1）

1. 用 `admin vault create` 创建 vault，记下输出的 `vault_id` 与 `pairing_code`。
2. Obsidian 设置 → Obsremote：填 Hub 地址与配对码，点「连接并解锁」，输入 vault 口令（≥10 字符）。
   首台设备（本机尚无密钥包裹）会要求输入两次口令，随后生成 VDK 并上传包裹密钥；之后每台设备输入同一口令即可解锁同一把 VDK。
3. 设置页顶部是连接状态卡片（未连接 / 已锁定 / 已解锁 / 连接中… / 连接失败），列出 Hub、vault 与设备短 ID；
   下方有「解锁 / 重新解锁」「锁定」「解除配对」按钮。右下角状态栏带彩色圆点，点击可在未解锁时弹出解锁流程、已解锁时打开设置。
4. 口令与 VDK 均不写入磁盘，重开或锁定后需再次解锁；「立即同步」按钮与命令当前为占位（M2 实现同步引擎）。

### 本地界面调试

`npm run build` 后，`main.js`、`manifest.json`、`styles.css` 需要放进 `<vault>/.obsidian/plugins/obsremote/`，
并在 `.obsidian/community-plugins.json` 中列入 `"obsremote"`、在 Obsidian 设置 → 第三方插件中启用。
仓库自带一个已被 `.gitignore` 忽略的临时测试库 `.dev/test-vault/`（打开 Obsidian「打开其他仓库」选择该目录即可看到界面）。
