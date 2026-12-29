# Obsidian Remote Sync（obsremote）

自托管的 Obsidian 远程 vault 同步：多台桌面设备之间实时双向同步，端到端加密，文件级三方合并与冲突副本，支持版本历史与回滚。

## 状态

设计阶段已完成（[设计文档](docs/design.md) v0.2，9 项决策已确认）；M0 骨架已建立：
插件空壳可打包、Hub `/healthz` 可用、deploy compose 与 CI 配置就位。同步功能从 M1 开始。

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

# 部署（需要 Docker，设置域名后自动 HTTPS）
$env:OBSREMOTE_DOMAIN = "sync.example.com"
docker compose -f deploy/docker-compose.yml up -d --build
```

说明：`OBSREMOTE_DOMAIN=localhost` 仅用于本机调试（Caddy 本地证书）。
