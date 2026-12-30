# M6 部署详细设计（Docker Compose + Caddy、备份与恢复、运维文档）

> 后续变更（2026-12-30）：默认部署已改为仅局域网 HTTP（`docker-compose.yml` 只跑 hub、发布 8787），Caddy HTTPS 栈移到可选的 `docker-compose.https.yml`，运维步骤以 [docs/deploy.md](./deploy.md) 为准；本文保留 M6 原始设计与实施记录。

状态：决策点待人确认（均带推荐）。对应里程碑见 `docs/design.md` §12「M6 部署」。

## 1. 目标与验收标准

目标：让自托管部署做到「一条命令起服务、一条命令备份、一条命令恢复、一页文档完成上线与排错」，并且备份/恢复逻辑有自动化测试，不依赖本机是否装了 `sqlite3` CLI 或 Docker。

| 编号 | 验收项 | 验证方式 |
|---|---|---|
| A1 | `admin backup -out <path>` 产出单个 `tar.gz`，内含 `manifest.json`（记录每个文件的 sha256、格式版本、schema 版本） | `go test ./internal/backup` + 验收脚本 |
| A2 | `admin restore -from <file>` 不带 `-yes` 时拒绝并 `exit 2`，不触碰现有数据；带 `-yes` 后数据库与 blobs 恢复为备份时状态 | `go test` + `.dev/m6-acceptance.ts` |
| A3 | 篡改校验和、路径穿越条目（`../`、绝对路径）、非 Hub 的 SQLite 文件、损坏的 tar 都会被拒绝，且现有数据保持不变 | `go test` |
| A4 | 端到端：起 Hub → 两台设备同步文件 → 热备份 → 停 Hub → 清空数据目录 → restore → 重新起 Hub → 原设备令牌仍有效且能下载到文件内容 | `.dev/m6-acceptance.ts` |
| A5 | `docker compose -f deploy/docker-compose.yml config -q` 通过；`docker build` 通过 | CI `deploy` job（本机无 Docker，只能靠 CI/文档核对） |
| A6 | `docs/deploy.md` 覆盖：准备→配置→启动→创建 vault/配对→备份→恢复→升级→回滚→日志/健康检查→排错→安全基线 | 文档评审 |
| A7 | `deploy/.env.example` 列出全部部署变量；`hub/config.example.yaml` 补齐当前全部配置项 | 文件核对 |
| A8 | README 部署节更新并链接 `docs/deploy.md`；`design.md` 里程碑标记 M6 完成 | 文档评审 |
| A9 | 恢复前旧数据被保留为 `<name>.pre-restore-<时间>`，不静默丢弃 | `go test` |

## 2. 现状盘点

- `deploy/docker-compose.yml`：`hub`（build `../hub`，`OBSREMOTE_DATA_DIR=/data`，命名卷 `hub-data:/data`，healthcheck 用 `/healthz`）+ `caddy:2-alpine`（80/443，`OBSREMOTE_DOMAIN`，卷 `caddy-data`/`caddy-config`，`depends_on: condition: service_healthy`）。
- `deploy/Caddyfile`：`{$OBSREMOTE_DOMAIN:localhost} { reverse_proxy hub:8787 }`（Caddy 自动 HTTPS，WebSocket 自动透传）。
- `hub/Dockerfile`：多阶段构建；运行镜像 alpine，`USER app`（uid 10001），`/data` 已 chown 给 10001。
- `hub/cmd/obsremote-hub/main.go`：`admin` 子命令在进程内早于配置加载执行；服务监听 `cfg.Listen`（默认 `0.0.0.0:8787`），优雅退出；数据目录布局 `data/db/obsremote.sqlite`、`data/blobs/<vault>/<xx>/<blob>`；已有 `/healthz` 与 `/readyz`。
- `hub/internal/config/config.go`：配置项 `listen`、`data_dir`、`retention.*`（window_days / max_revisions_per_file / blob_grace_hours）、`events.*`（retention_days / max_events_per_vault）、`auth.*`（pairing_ttl_seconds / redeem_per_minute）、`limits.max_blob_bytes`；`OBSREMOTE_` 环境变量覆盖（`.`→`_`）。
- `hub/config.example.yaml` 缺少 `retention.blob_grace_hours`、`auth.redeem_per_minute`，需要补齐。
- 备份：`design.md` §8 只写了「SQLite 在线备份 + 拷贝 blobs」一句，没有实现与步骤。
- 本机环境：`docker` 与 `bash` 不可用，`sqlite3.exe` 存在（通过 Android SDK）。因此备份/恢复做成 Hub 内建子命令（Go 自带 SQLite 驱动，不依赖外部 CLI），验收脚本用 `hub` 二进制在 Windows 也能跑；Docker 相关只做 `compose config` 静态校验（CI）。

## 3. 备份与恢复设计

### 3.1 命令形态

```
obsremote-hub admin backup  -out <备份文件路径>          # 默认数据目录来自 -config / OBSREMOTE_DATA_DIR / data_dir
obsremote-hub admin restore -from <备份文件路径> -yes     # 不带 -yes 直接拒绝（exit 2）
```

- `admin backup` 输出 `out=<路径> size_bytes=<大小> files=<文件数> db_bytes=<sqlite 大小> blobs=<blob 文件数>`。
- `admin restore` 输出 `restored_files=<n> bytes=<n> previous_db=<旧目录> previous_blobs=<旧目录>`。
- 备份文件不存在/读取失败/校验失败：`exit 1`，stderr 打印具体原因；参数错误 `exit 2`。

### 3.2 备份内容与格式（单个 `tar.gz`）

```
manifest.json
db/obsremote.sqlite        # VACUUM INTO 生成的一致性快照（无 -wal/-shm）
blobs/<vault>/<xx>/<blob>  # 原样拷贝（密文块，路径与线上一致）
```

- `manifest.json`（UTF-8 JSON）：
  ```json
  {
    "format": 1,
    "createdAt": "2026-12-30T16:00:00Z",
    "appVersion": "0.0.1-dev",
    "schemaVersion": 2,
    "files": [{ "path": "db/obsremote.sqlite", "sha256": "…", "size": 12345 }],
    "totalBytes": 12345
  }
  ```
  `schemaVersion` 取 `schema_migrations` 的最大版本号；`files` 不含 `manifest.json` 自身。
- 一致性：`VACUUM INTO` 得到的是某一时刻的一致 SQLite 快照；blobs 内容寻址且不可变，热备份时新增 blob 多拷属无害，GC 删除 blob 与拷贝并发存在极小窗口（备份里缺一个刚被 GC 的文件）。文档要求：最好在低峰/暂停写入时备份；要求严格一致时先 `docker compose stop hub` 再备份。
- 不包含：配置文件与 `.env`（配置来自 env/YAML，自行保管）、任何用户口令或设备令牌明文（口令从不落库；`wrapped_key` 是密文；设备令牌只存哈希；备份仍建议 600 权限并异地存放）。
- 不打包 `data/backups/` 目录本身（即使备份文件放在 `/data/backups/` 也不会递归）。

### 3.3 恢复流程与校验

1. 解包到临时目录（系统临时目录或 `dataDir` 同卷），白名单校验每个 entry：只允许 `manifest.json`、`db/obsremote.sqlite`、`blobs/` 下的普通文件；拒绝绝对路径、`..`、符号链接/目录项（目录由实现创建）。
2. `manifest.format == 1`；`files` 中每个文件存在且 sha256/size 匹配；没有 manifest 之外的多余可执行内容（白名单外条目直接拒绝）。
3. SQLite 校验：用驱动打开临时库，`PRAGMA integrity_check` 返回 `ok`，且 `schema_migrations` 表存在（确认是 Hub 库）。
4. 替换：当前 `dataDir/db`、`dataDir/blobs`（若存在）改名为 `db.pre-restore-<UTC 时间戳>`、`blobs.pre-restore-<UTC 时间戳>`（同一父目录下），再把临时目录中的 `db/`、`blobs/` 移入 `dataDir`。任一步失败时尽量把旧目录改回原名。
5. 文档要求：**先停 Hub**（`docker compose stop hub`），恢复后再 `docker compose start hub`；不要对运行中的进程做替换。

### 3.4 包与测试

- 新包 `hub/internal/backup`：
  - `Create(dataDir, outPath string, now time.Time, appVersion string) (CreateSummary, error)`
  - `Restore(dataDir, inPath string, now time.Time) (RestoreSummary, error)`
  - 内部函数：sqlite 快照（`VACUUM INTO`）、blob 目录复制、manifest 生成/校验、安全解包（路径白名单）、schema 版本查询。
- `hub/internal/admin`：新增 `backup`、`restore` 子命令（复用现有 `-config` 参数解析与数据目录定位方式）；`restore` 必须 `-yes`。
- 测试 `hub/internal/backup/backup_test.go`：用 store/blob 造数据（vault、wrapped_key、blob 文件、修订）→ Create → 验证 tar 内容与 manifest sha256 → 删除数据目录 → Restore → store/blog 可读且值一致、旧目录以 `.pre-restore-` 保留；另测：缺 manifest、sha256 篡改、`../evil` 路径、非 SQLite 文件、非 Hub SQLite、损坏 tar、格式版本未知。`admin/admin_test.go` 补 `restore` 无 `-yes` 拒绝与退出码。

## 4. 部署与配置变化

- `deploy/docker-compose.yml`：
  - `hub`：把命名卷改成 bind mount `${OBSREMOTE_DATA_PATH:-./data}:/data`（数据在宿主机便于备份/rsync/迁移；Linux 上需 `chown -R 10001:10001 <路径>`，文档写明；Docker Desktop 无需）。`healthcheck` 改用 `/readyz`。`logging: json-file`，`max-size: "10m"`、`max-file: "3"`。
  - `caddy`：端口改为 `${OBSREMOTE_HTTP_PORT:-80}:80`、`${OBSREMOTE_HTTPS_PORT:-443}:443`、`${OBSREMOTE_HTTPS_PORT:-443}:443/udp`；不加 ACME email（Caddy 不要求，避免未验证字段）；同样加日志轮转。
  - 保持 `restart: unless-stopped` 与 `depends_on: condition: service_healthy`。
- `deploy/.env.example`（新）：`OBSREMOTE_DOMAIN`、`OBSREMOTE_DATA_PATH`、`OBSREMOTE_HTTP_PORT`、`OBSREMOTE_HTTPS_PORT` 与说明注释。
- `hub/config.example.yaml`：补齐 `retention.blob_grace_hours`、`auth.redeem_per_minute`（可选加注释）。
- 迁移说明（已有命名卷的旧部署）：`docker compose down` → 用临时 alpine 容器把 `hub-data` 卷内容拷到 `./data` → 设 `OBSREMOTE_DATA_PATH=./data` → `chown 10001:10001` → `docker compose up -d --build`。

## 5. 运维文档（`docs/deploy.md` 新）

章节：准备（Linux、Docker Engine + compose v2、域名 A/AAAA 记录、开放 80/443）→ 配置（`.env`、数据目录权限）→ 启动（`docker compose up -d --build`、`ps`、`curl /healthz`）→ 创建 vault 与配对（`docker compose exec hub obsremote-hub admin vault create`，容器内执行）→ 插件接入（链接 README）→ 备份（`admin backup -out /data/backups/...`；一致性说明；crontab 示例：每日备份 + 把备份从宿主机拷到异地；备份权限 600）→ 恢复（停 hub → `admin restore -from ... -yes` → 起 hub；`.pre-restore-*` 保留）→ 升级（先备份 → `git fetch --tags` 检出新版本或 `git pull` → `docker compose up -d --build` → 验证 `/healthz`、`/readyz`；升级顺序：先 Hub 后插件（CDC 分块要求））→ 回滚（恢复旧备份 + 回退代码重建镜像）→ 日志与健康检查（`docker compose logs -f hub`、`/readyz` 就绪、日志轮转）→ 排错（端口占用、证书签发失败、`localhost` 自签说明、权限错误、卷迁移）→ 安全基线清单（HTTPS、只发布 80/443、不暴露 8787、卷权限、备份加密与异地、管理命令在服务器、限速）。

README：部署节改写为指向 `docs/deploy.md`；状态增加 M6。

## 6. 实现拆分（建议）

| 切片 | 内容 | 测试 |
|---|---|---|
| S1 | `hub/internal/backup`（Create/Restore + 校验） | `hub/internal/backup/backup_test.go` |
| S2 | `admin backup / restore` 子命令与 usage | `hub/internal/admin/admin_test.go` 增用例 |
| S3 | `deploy/docker-compose.yml`、`deploy/.env.example`、`hub/config.example.yaml` | CI `compose config`、`docker build`（本机无 Docker） |
| S4 | `docs/deploy.md`、README、`design.md` §8/§12、`m6-design.md` 实施记录 | 文档评审 |
| S5 | `.dev/m6-acceptance.ts` 端到端（起 Hub→同步→热备份→停→清空→恢复→再起→校验） | 本机可跑 |

## 7. 决策点（已确认：全部采用推荐）

| 编号 | 问题 | 推荐 | 备选 |
|---|---|---|---|
| D1 | 备份/恢复实现位置 | Hub 内建 `admin backup/restore`（Go 实现，跨平台、不依赖 `sqlite3` CLI，容器里也能跑） | 外置 shell 脚本 + `sqlite3 .backup` + tar（镜像无 sqlite3，本机也无 bash） |
| D2 | 备份一致性策略 | `VACUUM INTO` + 拷贝 blobs；文档写明「低峰/暂停写入时最佳、严格一致先停 hub」 | 强制停服才允许备份（不安全、不便） |
| D3 | 命令参数 | `admin backup -out <file>`；`admin restore -from <file> -yes`（缺 `-yes` 拒绝，exit 2） | 交互式确认（容器里/脚本中不便） |
| D4 | 备份格式 | 单个 `tar.gz` + `manifest.json`（sha256/size/format/schemaVersion/files） | 目录或 sqlite + blobs 分开放（搬运麻烦、易不一致） |
| D5 | 恢复保护 | 校验全部通过后，旧 `db`/`blobs` 改名 `*.pre-restore-<时间>` 保留，再替换；失败尽量回滚 | 直接覆盖（失败即丢数据） |
| D6 | 卷形态 | bind mount `${OBSREMOTE_DATA_PATH:-./data}:/data`（宿主机可见，备份/迁移方便；文档写 chown 10001） | 保留命名卷（无需 chown，但备份需 `docker cp`，迁移不便） |
| D7 | 端口与健康检查 | 发布 `${OBSREMOTE_HTTP_PORT:-80}`/`${OBSREMOTE_HTTPS_PORT:-443}`（含 udp），hub 不发布宿主端口，healthcheck 用 `/readyz` | 固定 80/443（端口被占无法改） |
| D8 | 备份存放与保留 | 由 `-out` 指定路径；文档建议放 `/data/backups/`（不被打包），crontab 自行删旧备份；不内建保留策略 | 内建清理（容易误删） |
| D9 | 是否提供升级脚本 | 不做 shell 脚本，文档给可复制命令（本机无 bash/Docker 无法真实验证脚本） | `deploy/upgrade.sh`（未验证的脚本风险高） |

## 8. 实施记录（已完成）

- S1 `hub/internal/backup/backup.go`：`Create(dataDir, out)` 以 `VACUUM INTO` 生成数据库快照（覆盖 `db`/`blobs` 目录），tar 包条目顺序为 `manifest.json`、`db/obsremote.sqlite`、`blobs/<vault>/<blob_id>`；`manifest.json` 含 `formatVersion=1`、`schemaVersion`（取 `db` 目录 `schema_migrations` 文件名版本号）、`files[]`（path/size/sha256）；`Validate(dataDir, archive)` 与 `Restore(dataDir, archive)`：先完整解压到临时目录并逐项校验（白名单条目、大小、sha、`PRAGMA integrity_check`），再把旧 `db`/`blobs` 改名为 `*.pre-restore-<时间>`（冲突时加序号）后替换，失败回滚。`admin restore` 未带 `-yes` 打印提示并以 exit 2 拒绝。
- S2 `hub/internal/admin/backup.go`：`admin backup -out <file.tar.gz>`（输出 `out/size_bytes/files/schema/blobs/db_bytes`）、`admin restore -from <file.tar.gz> [-yes]`（输出 `restored_files/schema/bytes/previous_db/previous_blobs`），`usageText` 已补两条命令。
- S3 部署：`deploy/docker-compose.yml` 改用绑定卷 `${OBSREMOTE_DATA_PATH:-./data}:/data`、发布 `${OBSREMOTE_HTTP_PORT:-80}`/`${OBSREMOTE_HTTPS_PORT:-443}`（含 udp）、Hub healthcheck 改用 `/readyz`、加 `logging` 轮转；新增 `deploy/.env.example`（域名/数据目录/端口/时区说明）；`hub/config.example.yaml` 补齐当前全部配置项（含 `limits.max_blob_bytes`、`observability.redeem_per_minute`、`gc.blob_grace_hours`）。CI `deploy` job 的 `docker compose config` + `docker build` 未变。
- S4 文档：`docs/deploy.md`（13 章）、README 部署节与状态、`docs/design.md` §8/§12 已更新为实况并链接 `docs/m6-design.md` 与 `docs/deploy.md`。
- S5 验收：`.dev/m6-acceptance.ts`（Node 文件系统模拟设备 + 真实 Hub 进程）实跑通过：`ALL M6 ACCEPTANCE PASSED`（热备份产出 `tar.gz` 3 文件 3838B；无 `-yes` 被拒且数据不变；清空后恢复 `restored_files=3 previous_db=- previous_blobs=-`；二次恢复保留 `db.pre-restore-*`/`blobs.pre-restore-*`；重起 Hub 后原设备令牌可上传/下载、内容一致；同步到不动点）。`go test ./...` 全绿。
- 备注：本机无 Docker/bash，`docker compose config` 与 `docker build` 由 CI（`.github/workflows/ci.yml` 的 `deploy` job）验证；备份文件建议放 `/data/backups/`（不被打包、不参与恢复）。

## 9. 真实部署验证（fnOS，2026-12-30）

- 部署位置：fnOS `192.168.0.114` 的 `/vol1/1000/composes/obsremote/`（`hub/` 源码 + `deploy/`）；宿主机 80/443 被 fnOS nginx 占用，故用 `OBSREMOTE_HTTP_PORT=18080`、`OBSREMOTE_HTTPS_PORT=18443`、`OBSREMOTE_DOMAIN=localhost`（Caddy 内部 CA 自签证书），`data/` 已 `chown 10001:10001`。
- 因 fnOS 拉 `golang:1.27-alpine` 过慢，本次在 Hub 目录用 `GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build` 交叉编译二进制并加了本机覆盖文件 `deploy/docker-compose.override.yml` + `hub/Dockerfile.prebuilt`（仅部署目录内使用，未进仓库；仓库多阶段 `hub/Dockerfile` 仍以 CI 为准）。
- 结果：`docker compose config -q` 通过；`docker compose up -d --build` 后 hub `healthy`、caddy 启动；`curl -k https://localhost:18443/healthz` 返回 `{"protocolVersion":1,"status":"ok","version":"0.0.1-dev"}`、`/readyz` 200（HTTP 18080 会 308 跳到 https 的 443，非标准端口时直接访问 HTTPS 端口）；`admin vault create` 生成 vault/配对码，PUT/POST 经 Caddy `pair/redeem` 返回 200 与设备令牌；`admin backup` 产出 `tar.gz`（schema=2）。
- 发现并修复的问题 1：`backup.Restore` 原先把解压临时目录建在 `data_dir` 的父目录（`os.MkdirTemp(filepath.Dir(absData), ...)`），容器里 `data_dir=/data` 时父目录 `/` 对 uid 10001 不可写 → `mkdir /.obsremote-restore-…: permission denied`。已改为建在 `data_dir` 内（`os.MkdirTemp(absData, ".obsremote-restore-*")`），并新增回归测试 `TestRestoreWorksWhenParentDirIsNotWritable`（Unix 非 root 下 chmod 父目录 0555）。
- 发现并修复的问题 2：文档里 `docker compose run --rm --no-deps hub obsremote-hub admin restore ...` 会变成 `obsremote-hub obsremote-hub admin restore`（镜像 ENTRYPOINT 已是 `obsremote-hub`），结果启动成服务而不是恢复。正确写法是 `docker compose run --rm --no-deps hub admin restore ...`；`docker compose exec` 则要写完整命令名。已更新 `docs/deploy.md` 全部相关示例与排错表。
- 修复后实测恢复：`docker compose stop hub` → `docker compose run --no-deps hub admin restore -from /data/backups/m6-verify.tar.gz -yes` → `restored_files=1 schema=2 previous_db=/data/db.pre-restore-20261230-093011 previous_blobs=/data/blobs.pre-restore-20261230-093011`；`docker compose start hub` 后 `/healthz` 200，`admin vault list` 仍见原 vault（设备 1 台）。旧目录在 `data/` 中保留。
