# Obsidian Remote Sync（obsremote）

自托管的 Obsidian 远程 vault 同步：多台桌面设备之间实时双向同步，端到端加密，文件级三方合并与冲突副本，支持版本历史与回滚。

## 状态

设计阶段。当前仅完成 [设计文档](docs/design.md) v0.1（待评审）。

## 结构（规划）

- `plugin/`：Obsidian 插件（TypeScript）
- `hub/`：自建同步服务端（Go + Gin + SQLite）
- `deploy/`：Docker Compose + Caddy
- `docs/`：设计与说明

## 开发

设计确认后开始搭建骨架。
