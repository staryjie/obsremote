# 部署与运维指南（Docker Compose，默认局域网 HTTP）

本文档覆盖自托管部署的完整流程：准备、配置、启动、创建 vault、备份、恢复、升级、回滚、日志与排错。

**默认部署只跑 `hub`，直接发布宿主机端口（默认 8787），局域网内用 `http://<服务器IP>:8787` 访问，不经 Caddy、不使用 TLS。**  
需要 HTTPS 时使用可选配置 `docker-compose.https.yml`（Caddy 反代 + 自动证书），见第 14 节。

命令默认在仓库的 `deploy/` 目录执行（`docker compose` 会读取同目录的 `docker-compose.yml` 与 `.env`）。

## 1. 准备

- Linux 服务器（x86_64 或 arm64），已安装 Docker Engine 与 Docker Compose v2（`docker compose version` 可用）。
- 防火墙/安全组放行入站 **TCP 8787**（或你在 `.env` 里自定义的 `OBSREMOTE_LAN_PORT`）。
- 服务器上有 git（或把仓库内容拷过去）。
- ⚠️ 默认 HTTP 是明文传输：仅限可信局域网使用，不要把端口映射到公网。

## 2. 配置

```bash
git clone <仓库地址> obsremote
cd obsremote/deploy
cp .env.example .env
# 编辑 .env
```

`.env` 变量（默认部署）：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `OBSREMOTE_DATA_PATH` | `./data` | 宿主机数据目录（相对 `deploy/` 或绝对路径），挂载到容器 `/data` |
| `OBSREMOTE_LAN_PORT` | `8787` | 宿主机发布的 hub 端口；局域网内访问 `http://<服务器IP>:<端口>` |
| `OBSREMOTE_ADMIN_TOKEN` | 空 | 管理 Web 界面 `/admin/` 的登录令牌；留空则管理面禁用（404），非空须 ≥16 个字符 |
| `OBSREMOTE_AUTH_DEVICE_TOKEN_TTL_DAYS` | `30` | 设备令牌有效期（天）；`0` 表示永不过期；剩余不足一半时自动滑动续期 |

> HTTPS 模式还有 `OBSREMOTE_DOMAIN` / `OBSREMOTE_HTTP_PORT` / `OBSREMOTE_HTTPS_PORT`，见第 14 节。

> `OBSREMOTE_AUTH_DEVICE_TOKEN_TTL_DAYS`（或配置文件 `auth.device_token_ttl_days`）是设备令牌有效期（天），默认 30；`0` 表示永不过期。设备每次成功请求时，若剩余有效期不足一半会自动滑动续期到完整 TTL；已过期设备返回 401 `token_expired`，需要在管理界面/CLI 续期或重新配对（见第 4 节）。

创建数据目录并授权（容器内以 uid 10001 运行；Linux 上必须做，否则 hub 无法写库与 blob）：

```bash
mkdir -p ./data
sudo chown -R 10001:10001 ./data
```

> Docker Desktop（macOS/Windows）上的绑定挂载不需要 chown。

## 3. 启动

```bash
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:8787/healthz   # 期望 200，返回 {"status":"ok",...}
curl -fsS http://127.0.0.1:8787/readyz    # 期望 200，数据库可连通
curl -fsS http://<服务器IP>:8787/healthz  # 从另一台设备验证局域网可达
```

- `hub` 是唯一服务，直接发布 `${OBSREMOTE_LAN_PORT:-8787}:8787`。
- 查看日志：`docker compose logs -f hub`。
- 停止/重启：`docker compose stop` / `docker compose start` / `docker compose down`（`down` 不删数据目录）。

首次启动时 hub 会自动创建 `data/db/obsremote.sqlite` 并执行数据库迁移。

## 4. 创建 vault 与配对

admin 命令在 hub 容器内执行（命令名是 `obsremote-hub`，`admin` 是子命令）：

```bash
docker compose exec hub obsremote-hub admin vault create -name "我的笔记库"
# 输出：
# vault_id=<uuid>
# name=我的笔记库
# pairing_code=XXXXX-XXXXX
# pairing_expires_at=<RFC3339>
```

- `-name` 可选：只是给管理界面/命令行看的识别名称（最多 64 个字符，去掉首尾空白），不影响协议与插件——插件、文件路径与数据库外键一律只认 `vault_id`。省略或留空即为未命名。

其他常用管理命令：

```bash
# 为已有 vault 再签一个一次性配对码（默认有效期来自配置，600 秒）
docker compose exec hub obsremote-hub admin pairing create -vault <vault_id> [-ttl 秒]

docker compose exec hub obsremote-hub admin vault list
docker compose exec hub obsremote-hub admin vault rename -vault <vault_id> -name "我的笔记库"   # 留空即清除名称
docker compose exec hub obsremote-hub admin pairing list [-vault <vault_id>]
docker compose exec hub obsremote-hub admin device list  [-vault <vault_id>]
docker compose exec hub obsremote-hub admin device revoke -device-id <device_id>
docker compose exec hub obsremote-hub admin device renew -device-id <device_id>   # 续期设备令牌（重置为完整 TTL）
docker compose exec hub obsremote-hub admin device disable -device-id <device_id> # 禁用（可逆；在线连接立即断开）
docker compose exec hub obsremote-hub admin device enable -device-id <device_id>  # 解除禁用（到期时间不变）
docker compose exec hub obsremote-hub admin device delete -device-id <device_id>  # 永久删除设备记录与同步状态
docker compose exec hub obsremote-hub admin device prune                          # 删除全部已吊销与已过期的设备
docker compose exec hub obsremote-hub admin vault delete -vault <vault_id> -yes   # 同时删除数据库记录与该 vault 的密文目录 data/blobs/<vault_id>
docker compose exec hub obsremote-hub admin gc [-window-days N] [-max-revisions-per-file N] \
    [-events-retention-days N] [-max-events-per-vault N] [-doc-grace-hours N]
docker compose exec hub obsremote-hub admin blobs prune [-dry-run]   # 清理 DB 已无对应行的残留密文文件（可选先 -dry-run 查看）
```

- 配对码一次性使用；过期或已用后重新签发即可。
- 除 `backup`/`restore` 外，admin 命令可直接操作在线数据库；`backup` 也可在线执行（见下），`restore` 必须先停 hub。
- 设备令牌默认 30 天过期，到期后该设备访问会返回 401（插件提示设备令牌已过期）；可 `admin device renew -device-id <id>`、管理界面「续期」或让该设备重新配对。`device list` 会显示 `expires_at` 与 `status=expired`。已吊销/已过期的设备可用 `device delete` 或 `device prune`（管理界面「清理已失效设备」）清除；活跃设备可先 `device disable`（可逆，令牌立即返回 401 `device_disabled` 并断开在线连接），需要时再 `device enable`；吊销返回 `device_revoked`。

## 4.1 管理 Web 界面（可选）

在 `deploy/.env` 里设置 `OBSREMOTE_ADMIN_TOKEN`（至少 16 个字符）后 `docker compose up -d` 重建 hub，
然后浏览器打开 `http://<服务器IP>:8787/admin/`，输入该令牌登录：

- 可以创建/改名/删除 vault（创建时可选填一个识别名称，默认留空）、签发配对码、查看/续期/吊销/禁用/启用/删除设备与「清理已失效设备」（设备表显示到期时间与状态）、手动触发 GC、创建/下载/上传备份、登记或取消待恢复的备份。
- 删除 vault 需要在页面上输入完整的 vault id；操作失败会在页面顶部显示原因。
- 会话 cookie 为 HttpOnly、12 小时后过期；退出请点右上角「退出」。
- **恢复（restore）采用两阶段**：在 Web 的 Backups 页选择已有备份或上传一个 `.tar.gz`，输入完整备份名确认登记；Hub **不会**在运行期间换库，需随后 `docker compose restart hub`（或 `stop` 再 `up -d`），Hub 在启动、打开数据库之前执行恢复并记录结果，回到页面即可看到成功/失败要点。等价 CLI 方式见第 7 节。
- 令牌只保存在 `deploy/.env`（不要提交 git）。默认 HTTP 模式下 `/admin/` 为明文传输，**只在可信局域网内使用**；不要把 8787 直接映射到公网。需要 HTTPS 请改用第 14 节的 Caddy 配置。

## 5. 插件接入

见 [README「插件接入与同步流程」](../README.md#插件接入与同步流程m1--m2--m3--m4)：

1. 拿到 `vault_id`（确认已存在）与 `pairing_code`；
2. Obsidian 设置 → Obsremote：填 Hub 地址 `http://<服务器IP>:8787`（或 HTTP 模式下自定义的端口）与配对码，点「连接并解锁」；
3. 首台设备输入两次 vault 口令（≥10 字符）并创建 vault 数据密钥；其他设备输入同一口令解锁；
4. 升级顺序：**先升级 Hub，再升级插件**（例如 CDC 分块要求 Hub 先支持 `chunkBlobIds`，旧 Hub 会丢弃未知字段并导致块被 GC）。

## 6. 备份

把数据库与 blobs 打成一个 `tar.gz`（恢复时只认这个格式）：

```bash
docker compose exec hub obsremote-hub admin backup -out /data/backups/obsremote-$(date -u +%Y%m%d-%H%M%S).tar.gz
```

- `/data/backups/...` 对应宿主机 `$OBSREMOTE_DATA_PATH/backups/...`。
- stdout 输出：`out=`、`size_bytes=`、`files=`、`db_bytes=`、`schema=`、`blobs=`。
- 内容：`db/obsremote.sqlite`（`VACUUM INTO` 一致性快照，无 `-wal/-shm`）、`blobs/`（密文块原样）、`manifest.json`（格式版本、创建时间、应用版本、schema 版本、每个文件的 sha256/size）。
- 不包含：`.env`、配置文件、任何口令或设备令牌明文（口令从不落库；设备令牌只存哈希；`wrapped_key` 是密文）。备份仍含 vault 元数据与设备哈希，请按敏感数据保管、设 600 权限并异地存放。
- **一致性**：在线备份得到的是某一时刻的一致 SQLite 快照；GC 删除 blob 与复制并发时存在极小窗口（备份可能缺一个刚被删的文件）。要求严格一致时先停服：

```bash
docker compose stop hub
docker compose run --rm --no-deps hub admin backup -out /data/backups/obsremote-$(date -u +%Y%m%d-%H%M%S).tar.gz
docker compose start hub
```

> 注意 `docker compose run` 时不要再写 `obsremote-hub`（镜像 ENTRYPOINT 已是它，重复写会变成启动服务）。

- 自动备份示例（宿主机 crontab，每天 03:00 备份、04:00 删除 14 天前的本地备份；路径与 `%` 转义按实际调整）：

```cron
0 3 * * * cd /opt/obsremote/deploy && docker compose exec -T hub obsremote-hub admin backup -out /data/backups/obsremote-$(date -u +\%Y\%m\%d-\%H\%M\%S).tar.gz >> /var/log/obsremote-backup.log 2>&1
0 4 * * * find /opt/obsremote/deploy/data/backups -name 'obsremote-*.tar.gz' -mtime +14 -delete
```

- 备份文件建议定期拷到另一台机器或对象存储（异地）。
- 自动清理：Hub 按 `retention.backup_keep_days`（默认 7 天）与 `retention.backup_keep_max`（默认 5 份）在启动时与每日 GC 时清理 `data/backups/` 下的备份（按文件名中的 UTC 时间、无时间戳按文件 mtime，从最旧删起；最新一份与待恢复请求引用的备份始终保留；配置为 0 表示不限制）。清理范围含 `data/backups/` 下 CLI 手动备份与 Web 备份（`backup-*.tar.gz`、`obsremote-*.tar.gz` 等合法 `.tar.gz` 名称），手动执行：`docker compose exec hub obsremote-hub admin backup prune -dry-run`（去掉 `-dry-run` 即真删）。上面 crontab 的 `find -mtime` 清理行可按需保留或去掉。

## 7. 恢复

两种方式等价，任选其一。恢复都会替换 `data_dir` 下的数据库与 `blobs`，**不能让 Hub 在恢复期间运行**。

**方式 A（Web 在线恢复）**：在 `Backups` 页点「恢复」或「上传备份」后登记待恢复，Hub 会在进程内自动重启并执行恢复；页面自动重连后可查看结果：

```bash
docker compose ps
curl -fsS http://127.0.0.1:8787/readyz
```

- 登记时 Hub 用 `backup.Validate` 完整校验（tar 白名单、manifest sha256/size、SQLite `integrity_check`、schema 版本一致），校验不通过不会写入恢复请求。
- 登记成功后 Hub 收到通知，优雅停止 HTTP/SSE/WS 与数据库，在 `store.Open` 之前执行 `backup.ApplyPendingRestore`：成功或失败都会写入 `data/restore-result.json` 并移除 `data/restore-request.json`；失败时旧数据保持，页面显示错误。管理会话保留，页面无需重新登录。
- 若 Hub 未在运行（或内部重启失败），待恢复请求会保留，下次启动时执行；此时可用页面的「取消待恢复」撤销。

**方式 B（CLI，先停 hub）**：

```bash
docker compose stop hub
docker compose run --rm --no-deps hub admin restore -from /data/backups/obsremote-20261230-160000.tar.gz -yes
docker compose start hub
docker compose ps
curl -fsS http://127.0.0.1:8787/readyz
```

- `-yes` 必填（缺省直接拒绝并返回退出码 2）；`-from` 路径在容器内解析，备份需放在数据目录内（如 `/data/backups/`）或额外挂载。
- 恢复前会完整校验：tar 路径白名单（拒绝 `../`、绝对路径、非普通文件）、`manifest.json` 格式与 sha256/size、SQLite `PRAGMA integrity_check`、`schema_migrations` 存在且与 manifest 记录一致；全部通过前不改动现有数据。
- 校验通过后，旧目录改名为 `db.pre-restore-<UTC时间>`、`blobs.pre-restore-<UTC时间>`（同名自动加 `-1`）保留，再替换；任一步失败会尽量把旧目录改回。
- 恢复后检查：`docker compose exec hub obsremote-hub admin vault list`、`device list`，并让客户端解锁同步一次。
- 需要额外磁盘空间：备份文件大小 + 旧数据一份（旧目录不会被自动删除；确认无误后手动清理 `data/db.pre-restore-*`、`data/blobs.pre-restore-*`）。

## 8. 升级

```bash
cd obsremote && git fetch --tags && git checkout <版本 tag>
cd deploy
docker compose exec -T hub obsremote-hub admin backup -out /data/backups/pre-upgrade-$(date -u +%Y%m%d-%H%M%S).tar.gz
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:8787/readyz
```

- 升级前先备份；数据库迁移在 hub 启动时自动执行。
- 顺序：先更新 Hub 并确认 `/readyz` 正常，再更新插件。
- 验证通过后再删除旧备份；失败按下一节回滚。

## 9. 回滚

**完整回滚（推荐，避免新版迁移后的库被旧二进制打开）**：

```bash
cd /opt/obsremote/deploy
docker compose stop hub
docker compose run --rm --no-deps hub admin restore -from /data/backups/pre-upgrade-XXXX.tar.gz -yes
cd .. && git checkout <旧版本 tag> && cd deploy
docker compose up -d --build
curl -fsS http://127.0.0.1:8787/readyz
```

**仅回退代码**（仅在确认本次升级未改变数据库结构或迁移向后兼容时）：`git checkout <旧版本 tag>` 后 `docker compose up -d --build`。

## 10. 日志、健康检查与日常

- `/healthz`：进程存活；`/readyz`：数据库可连通（compose healthcheck 每 30 秒检查 `/readyz`，连续 3 次失败后容器标记为不健康）。
- `docker compose logs -f hub`；日志用 `json-file` 轮转（`max-size 10m`、`max-file 3`）。
- 每日自动 GC 在 hub 进程内运行（过期修订、孤儿 blob、过期事件、CRDT 文档层按 `retention.doc_grace_hours` 默认 24 小时清理）；也可以手动执行 `docker compose exec hub obsremote-hub admin gc`。`-doc-grace-hours` 传 0 表示使用配置值、传负数表示本次不清理文档层。
- 定期做恢复演练：把备份恢复到一个临时数据目录/临时容器验证可读，再依赖它作为灾备依据。

## 11. 从旧版命名卷（hub-data）迁移

早期部署把数据放在命名卷 `hub-data:/data`。升级到绑定目录：

```bash
cd deploy
docker compose down
mkdir -p ./data
docker volume ls | grep hub-data     # 确认卷名，通常为 deploy_hub-data
docker run --rm --entrypoint sh -v deploy_hub-data:/from:ro alpine -c 'cd /from && tar cf - .' | tar xf - -C ./data
sudo chown -R 10001:10001 ./data
# 在 .env 里确认 OBSREMOTE_DATA_PATH=./data，然后：
docker compose up -d --build
docker compose exec hub obsremote-hub admin vault list   # 确认数据可见
# 验证无误后删除旧卷（可选）：docker volume rm deploy_hub-data
```

## 12. 排错

| 现象 | 检查与处理 |
|---|---|
| 局域网访问不了 `http://<服务器IP>:8787` | 先在本机 `curl -fsS http://127.0.0.1:8787/healthz`；看 `docker compose ps` 端口映射（应 `0.0.0.0:8787->8787/tcp`）与宿主机防火墙是否放行 TCP 8787；端口冲突时改 `.env` 的 `OBSREMOTE_LAN_PORT` 后 `docker compose up -d` |
| hub 写入 `/data` 报 permission denied | Linux 上执行 `sudo chown -R 10001:10001 <数据目录>` |
| hub healthcheck 一直不健康 | `docker compose logs hub`；检查数据目录权限、磁盘空间、`/readyz` 返回值 |
| 插件连不上 Hub | 用 `curl -fsS http://<服务器IP>:8787/healthz` 确认；插件 Hub 地址填 `http://<服务器IP>:8787`（不带路径）；再看 `docker compose logs hub` |
| 备份文件找不到 / 恢复报文件不存在 | 容器内路径：备份放 `$OBSREMOTE_DATA_PATH/backups/` 即容器 `/data/backups/`；或 `docker compose run --rm --no-deps -v <宿主机目录>:/backup hub admin restore -from /backup/xxx.tar.gz -yes` |
| admin 命令不存在 / 参数不对 | 在 `deploy/` 目录执行。`docker compose exec hub obsremote-hub admin ...` 要写完整命令名；`docker compose run ... hub admin ...` 不用写（镜像 ENTRYPOINT 已是 `obsremote-hub`，重复写会变成启动服务） |
| 恢复后客户端提示重同步 | 正常：设备列表与事件序列来自备份时刻，客户端重连后按事件补齐/对账即可 |
| 从 HTTPS（Caddy）切到 HTTP 后，`/admin/` 每次登录都提示「会话已过期，请重新登录」 | 之前 HTTPS 部署时浏览器存了带 `Secure` 的同名 cookie（`obsremote_admin`，Path=/admin）；按 Cookie 规范，HTTP 响应不能用非 Secure 的同名 cookie 覆盖它，导致登录成功的 `Set-Cookie` 被丢弃、后续请求不带会话。在浏览器里清除该站点的 Cookie/站点数据后重新登录即可（Chrome：地址栏左侧图标 → 网站设置 → 清除数据；或 F12 → Application → Storage → Clear site data），可先用无痕窗口验证 |
| 想改用 HTTPS / 已有 Caddy 配置失联 | 见第 14 节；HTTPS 相关排错（80/443 占用、证书申请失败、IP 访问握手失败 `SEC_E_ILLEGAL_MESSAGE`、内部 CA 不受信 `ERR_CERT_AUTHORITY_INVALID`）也列在第 14 节 |

## 13. 安全基线

- 默认只跑 hub 并发布 `OBSREMOTE_LAN_PORT`（默认 8787）；仅在可信局域网内使用，**不要把端口映射到公网**。
- HTTP 是明文传输：设备令牌、配对码、密文都可被内网旁路看到（内容仍为端到端密文，Hub 零知识）；对不可信网络或公网请改用第 14 节的 HTTPS 配置。
- 数据目录只给 uid 10001 写权限（`chown -R 10001:10001`，必要时 `chmod -R go-rwx`）。
- 备份文件 `chmod 600`，异地保存；备份没有口令或令牌明文，但含 vault 元数据，按敏感数据管理。
- 管理命令只在服务器上执行，不要对外暴露任何 admin API。
- vault 口令 ≥10 字符，请离线保管；零知识设计下口令丢失无法恢复内容。
- 设备令牌默认 30 天过期，过期后需续期或重新配对；可在管理界面或 `admin device renew` 续期。禁用/吊销/删除设备会立即断开其在线连接；已失效设备应定期清理或删除。
- 定期升级基础镜像与镜像内系统包，升级前先备份。

## 14. 可选：HTTPS（Caddy，`docker-compose.https.yml`）

需要 HTTPS 时改用可选配置（数据目录与项目名相同，与默认栈共用数据，切换前先停掉另一套）：

```bash
# 默认栈 → HTTPS 栈（数据保留）
docker compose down
docker compose -f docker-compose.https.yml up -d --build
docker compose -f docker-compose.https.yml ps
curl -kfsS https://<域名或IP>:<HTTPS_PORT>/healthz
```

- `deploy/Caddyfile`：`{$OBSREMOTE_DOMAIN:localhost} { reverse_proxy hub:8787 }`，外加全局 `default_sni {$OBSREMOTE_DOMAIN:localhost}`（见下）。
- 可选变量：`OBSREMOTE_DOMAIN`（域名，或局域网 IP）、`OBSREMOTE_HTTP_PORT`（默认 80）、`OBSREMOTE_HTTPS_PORT`（默认 443，同时发布 UDP 供 HTTP/3）。
- `hub` 在 HTTPS 栈里只 `expose: 8787` 不发布宿主端口，由 `caddy` 反代。
- `caddy` 自动为域名申请证书；`localhost` 时是自签证书（`curl` 需加 `-k`）。
- 查看日志：`docker compose -f docker-compose.https.yml logs -f hub caddy`。
- 切回默认栈：`docker compose -f docker-compose.https.yml down` 再 `docker compose up -d`（切回后浏览器里旧的 `Secure` 会话 cookie 可能让 `/admin/` 登录提示会话已过期，清掉该站点 Cookie 即可，见第 12 节排错表）。
- 管理界面地址相应变为 `https://<域名或IP>:<HTTPS_PORT>/admin/`；插件 Hub 地址填 `https://<域名或IP>:<HTTPS_PORT>`（`normalizeServerUrl` 接受带端口的 http/https 地址）。

### 14.1 局域网 IP + HTTPS（无域名，Caddy 内部 CA）

1. 在 `deploy/.env` 里把 `OBSREMOTE_DOMAIN` 设为该 IP（如 `192.168.0.114`），然后重建 Caddy 让站点地址生效：
   ```bash
   docker compose -f docker-compose.https.yml up -d caddy
   ```
   Caddy 对 IP 站点自动使用内部 CA 签发带 IP SAN 的证书（`deploy/Caddyfile` 的 `default_sni` 已处理「IP 访问不发 SNI」的握手问题）。
2. 先确认服务本身正常（忽略证书校验也应返回 200）：
   ```bash
   curl -kfsS https://192.168.0.114:18443/healthz
   ```
3. 导出内部 CA 根证书（在 `caddy-data` 卷里，容器内路径 `/data/caddy/pki/authorities/local/root.crt`）：
   ```bash
   docker compose -f docker-compose.https.yml exec caddy cat /data/caddy/pki/authorities/local/root.crt > obsremote-root.crt
   ```
4. 把 `obsremote-root.crt` 装到使用 Obsidian 的设备上，之后客户端（Obsidian 的 `requestUrl` 同样校验证书链）才会信任这张证书：
   - **Windows**：双击 `obsremote-root.crt` →「安装证书」→ 存储位置选「当前用户」→「将所有的证书都放入下列存储」→「受信任的根证书颁发机构」→ 完成；或在 PowerShell 里执行 `certutil -user -addstore -f Root obsremote-root.crt`。然后**彻底退出并重开 Obsidian**（仅关窗口不够，需从托盘退出）。
   - **macOS / iOS**：把证书导入「钥匙串访问」并设为「始终信任」（macOS）；iOS 需安装描述文件，再到「设置 → 通用 → 关于本机 → 证书信任设置」启用该根证书的完全信任。
   - **Android**：用户自行安装的 CA 在 Android 7+ 上默认不被应用信任，Obsidian 可能仍报错；这种情况改用 Cloudflare Quick Tunnel 等受信证书入口。
5. 验证：浏览器打开 `https://192.168.0.114:18443/healthz` 应无证书警告；插件 Hub 地址填 `https://192.168.0.114:18443`。

> 根证书与私钥一起生成在 `caddy-data` 卷里；Wi-Fi 与有线网卡可能不是同一个 IP，换 IP 后要同步改 `.env` 并重建 Caddy。

### 14.2 HTTPS 排错

| 现象 | 检查与处理 |
|---|---|
| 80/443 被占用 | 先停掉占用服务。修改 `OBSREMOTE_HTTP_PORT/HTTPS_PORT` 只改变宿主端口映射，但 Caddy 申请 Let's Encrypt 证书仍需要公网 80/443，所以端口被占时优先腾出 80/443；或改用 DNS 验证（默认 Caddyfile 未配置） |
| 证书申请失败 | 检查 DNS A/AAAA 是否生效（`dig +short 域名`）、安全组/防火墙是否放行 80/443、域名拼写；`docker compose -f docker-compose.https.yml logs caddy` |
| 用局域网 IP 打开 `https://<IP>:<HTTPS_PORT>/admin/` 握手失败（Windows 报 `SEC_E_ILLEGAL_MESSAGE`，`curl` 000） | 浏览器对 IP 地址不发 SNI，Caddy 按 SNI 选站点会直接拒绝握手。仓库内 `deploy/Caddyfile` 已带 `default_sni {$OBSREMOTE_DOMAIN:localhost}` 解决；若改了 `.env` 里的 `OBSREMOTE_DOMAIN` 后仍有此现象，先 `docker compose -f docker-compose.https.yml up -d caddy` 让 Caddy 重建（环境变量只在重建时注入），再刷新页面。IP 作为站点地址时证书由 Caddy 内部 CA 签发，浏览器首次访问需点「高级 → 继续前往」 |
| 插件填 `https://<IP>:<HTTPS_PORT>` 报 `net::ERR_CERT_AUTHORITY_INVALID` | 证书是 Caddy 内部 CA 签发的，设备尚未信任；确认 `.env` 的 `OBSREMOTE_DOMAIN` 已是该 IP（否则证书名是 `localhost`，信任 CA 后仍会报 `ERR_CERT_COMMON_NAME_INVALID`），按 14.1 导出 `root.crt` 装进设备受信任根，再彻底重开 Obsidian |
