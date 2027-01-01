# obsremote 设计文档（v0.2，9 项决策已确认）

> 状态：草稿，等待用户确认 · 日期：2026-12-30
> 决策来源：与用户的交互式问答（2026-12-29 ~ 2026-12-30），本文件是这些决策的固化记录。

## 0. 一页纸概要

**产品**：Obsidian 插件 `obsremote`（显示名 **Obsidian Remote Sync**）+ 自建 Hub 服务端（Go）。

**目标**：多台**桌面**设备间秒级双向同步；端到端零知识加密（内容、文件名、路径全加密）；文件级三方合并 + 冲突副本；版本历史与回滚；同步 `.obsidian` 配置（排除设备相关文件）。

> M2（单设备同步）的详细设计见 [docs/m2-design.md](./m2-design.md)。
> M3（自动同步与实时事件）的详细设计见 [docs/m3-design.md](./m3-design.md)。
> M5（版本历史与回滚）的详细设计见 [docs/m5-design.md](./m5-design.md)（已完成）。
> M6（部署：Docker Compose、备份与恢复、运维文档）的详细设计与决策点见 [docs/m6-design.md](./m6-design.md)。

**已确认技术选型**：

| 项 | 决定 |
|---|---|
| 插件 | TypeScript + esbuild 打包成 `main.js`；`minAppVersion` 1.8.7；桌面 Electron 优先 |
| 服务端 | Go + Gin + SQLite（WAL）+ 本地目录存密文 blob；部署 Docker Compose（默认仅局域网 HTTP；可选 Caddy HTTPS） |
| 加密 | `libsodium-wrappers-sumo` 0.9.0（ISC）：Argon2id 派生 KEK，XChaCha20-Poly1305 AEAD |
| 分块 | 协议从 v0.1 就预留 chunk 列表字段；首版整文件 = 1 个块；CDC 分块已在 M2 之后补上（见 [cdc-design.md](./cdc-design.md)） |
| 合并 | 文件级三方合并 + 冲突副本；冲突副本命名 `<原名>.conflict-YYYYMMDD-HHmmss-<设备短名>.md` |
| 触发 | 输入停歇 debounce 800ms + 保存事件立即上传 |
| 客户端状态 | 插件目录下 JSON 快照（`state/<vault_id>.json`），不进同步 |
| 租户 | 单用户，但数据模型从第一天带 `vault_id` |
| 认证 | 一次性配对码兑换设备令牌（device token） |
| 历史保留 | 时间 + 版本数双上限（默认 30 天 / 每文件 50 版，可配置） |
| 仓库 | 本地 git：`main`（里程碑）+ `develop` + `feature/*`/`fix/*`，squash merge；托管以后再说 |
| 命名 | 仓库目录 `obsremote`，插件 id `obsremote`，显示名 Obsidian Remote Sync |

**依赖版本（已通过 npm registry 核实）**：`libsodium-wrappers-sumo` 0.9.0 (ISC)、`node-diff3` 4.0.0 (MIT)、`yjs` 13.6.33 (MIT，M8 协同使用，见 [docs/crdt-design.md](./crdt-design.md))。
**Obsidian 最新桌面版**：1.16.2（obsidian-releases/desktop-releases.json，2026-12-30 查询）。

---

## 1. 目标与非目标

### 1.1 v0.1 目标
1. 自托管 Hub，数据只走自己的服务器。
2. 端到端零知识：服务端拿不到明文内容、文件名、路径。
3. 在线设备秒级可见（WebSocket 推送）。
4. 文件级三方合并 + 冲突副本，尽量不丢内容。
5. 版本历史与回滚（历史在服务端，客户端解密查看/恢复）。
6. 整个 vault 同步（笔记 + 附件 + `.obsidian` 配置），默认排除设备相关文件。
7. 桌面端 Windows / macOS / Linux。

### 1.2 非目标（v0.1）
- 移动端（iOS/Android）——先用可移植 API，后续做。
- 多用户/多租户、团队共享 vault。
- 笔记级字符级协同编辑（CRDT/Yjs）——v0.1 不做，已由 M8 支持（默认关闭），见 [docs/crdt-design.md](./crdt-design.md)。
- 公网分享、服务端全文搜索（零知识下服务端本就不可做）。
- Obsidian 未运行时同步（插件只在 Obsidian 运行期间活动；下次启动时做对账补齐）。

---

## 2. 系统架构

```
Obsidian 插件 (obsremote)                     自建 Hub (Go + Gin)
┌────────────────────────────┐  HTTPS REST   ┌──────────────────────────────┐
│ Vault 事件监听              │ ◄───────────► │ /api/v1/...                  │
│ Sync Engine（队列/合并/状态机）│               │ Auth（配对码→设备令牌）      │
│ Crypto（libsodium）          │   WSS 推送    │ Event Hub（按 vault 广播）    │
│ Local State（JSON 快照）     │ ◄──────────── │ MetadataStore（SQLite WAL）  │
│ Vault Adapter（读写本地文件） │               │ BlobStore（本地目录，密文）   │
└────────────────────────────┘               └──────────────────────────────┘
        │                                              │
        ▼                                              ▼
  本地普通文件目录（Obsidian 照常读写）          Docker volume（db + blobs）
```

- **本地优先（local-first）**：vault 始终是普通本地文件夹；插件只做“本地 ↔ Hub”同步，停用插件后数据完好。
- **零知识的必然推论**：Hub 不能解密，因此**合并/冲突判定只能在客户端做**；服务端只存密文与修订关系图（DAG）。

---

## 3. 威胁模型与加密设计

### 3.1 服务端可见 / 不可见

| 可见 | 不可见 |
|---|---|
| `vault_id`、`file_id`、`rev_id`、修订父子关系（DAG）、事件序号 | 文件名、路径、目录结构、内容明文 |
| 设备 id、时间戳、密文大小 | 笔记长度（仅能由密文大小近似推断） |
| blob 标识（若采用 keyed-hash 会泄露“同 vault 内重复块相等”） | 跨 vault 关联（每个 vault 密钥不同，无法关联） |

> 设备名称**不上送服务端**（已确认）：只保存在客户端本地，用于设备标识与冲突副本后缀；服务端只认设备 id。

### 3.2 密钥层次

```
用户口令 ──Argon2id(salt 16B, MODERATE 档)──► KEK (32B)
                                                              │ wrap/unwrap (XChaCha20-Poly1305)
                                                              ▼
                                            VDK（Vault Data Key，32B 随机）
                                              │ crypto_kdf_derive_from_key 派生子密钥
                                              ▼
                           contentKey / manifestKey / blobIdKey / indexKey
```

- **VDK** 每 vault 一把随机 256-bit；只存在客户端内存（解锁时输入口令临时派生 KEK 解封，**不落盘**）。
- 服务端只存：Argon2id 参数 + salt + `wrapped_key`（KEK 包住 VDK 的密文）。**改口令只需重包 VDK，不用重加密全库**。
- 新设备接入：输入配对码（换设备令牌）+ 输入口令 → 拉取 `wrapped_key` → 本地解封得到 VDK。
- 设备令牌与加密密钥**解耦**：令牌只授权传输通道；没有口令/VDK 拿到密文也解不开。吊销设备 = 吊销令牌。
- 派生密钥用途：`contentKey`（blob 加密）、`manifestKey`（manifest 加密）、`blobIdKey`（blob 标识 HMAC）、`indexKey`（如需本地索引 HMAC）。
- 当前实现参数（M1）：`kdfAlg = 'argon2id13'`，salt 16B 随机，`kdfOps = crypto_pwhash_OPSLIMIT_MODERATE`（3），`kdfMemKib = crypto_pwhash_MEMLIMIT_MODERATE / 1024`（262144）；`crypto_pwhash(32, 口令, salt, ops, memKib*1024, ALG_ARGON2ID13)` 得 KEK。
- `wrapped_key` 帧：`version(1B)=1 ‖ alg(1B)=1 ‖ nonce(24B) ‖ ciphertext(32B)+tag(16B)`；AEAD 为 XChaCha20-Poly1305 IETF，AAD = UTF-8 字符串 `obsremote:v1:keywrap:<vault_id>`（绑定 vault，防把 A 库包裹挪给 B 库）。
- 子密钥：对 VDK 调 `crypto_kdf_derive_from_key(32, id, ctx, VDK)`，各 32B：`id=1 'OBSR_CNT'` → contentKey，`2 'OBSR_MNF'` → manifestKey，`3 'OBSR_BID'` → blobIdKey，`4 'OBSR_IDX'` → indexKey。
- 客户端插件内置 `libsodium-wrappers-sumo` 0.9.0：其 ESM 命名空间只有少数静态导出，完整 API 在 default 导出对象上、且要等 `ready` 解析后才挂上；CJS 构建同理。插件代码统一从 default/模块本体取对象并在每次调用前 `await ready`。

### 3.3 加密算法与格式

- AEAD：`crypto_aead_xchacha20poly1305_ietf_encrypt/decrypt`，**每条消息随机 24 字节 nonce**（192-bit nonce，无计数器状态）。
- **AAD 绑定**（M2 修正，详见 [m2-design.md §2.1](./m2-design.md)）：`obsremote:v1:<role>:<vault_id>:<blob_id>`，`role ∈ {blob, manifest}`，`blob_id = hex(crypto_generichash(16, 明文, blobIdKey))`。不再含 file_id/rev_id：blob 内容寻址去重会在不同修订/文件间复用同一密文，AAD 若含这些字段会导致解密失败。
- 密文帧：`version(1B) ‖ alg(1B) ‖ nonce(24B) ‖ ciphertext+tag`。
- Manifest 明文 JSON（加密后上传）：
  ```json
  {
    "v": 1,
    "path": "笔记/foo.md",
    "kind": "text",            // text | binary
    "size": 1234,               // 明文字节数（客户端用）
    "contentHash": "<BLAKE2b hex>",  // 客户端判定“是否改动”用
    "chunks": [{ "blobId": "...", "size": 1234 }],  // v0.1 恒为 1 个元素；预留
    "deleted": false,
    "mtime": 1735550000000
  }
  ```
- `chunks` 字段从 v0.1 存在；CDC 分块已落地（≥2 块时修订带 `chunkBlobIds`，manifest v1 结构不变）。
- 明文路径**只在客户端**出现；服务端永远看不到。

### 3.4 服务端存储的元信息（不加密，属于协议元数据）
`rev_id`（随机 UUID）、`file_id`（随机 UUID）、`parent_revs`、`device_id`、`vault_id`、`created_at`、`seq`、`ciphertext_bytes`。这是“谁在何时基于哪个版本提交了哪份密文”，**不含文件名/路径/内容**。

### 3.5 blob 标识（keyed-hash 去重，已确认）
- `blob_id = HMAC-BLAKE2b(blobIdKey, 明文)` 截断；可幂等上传 + 同 vault 内去重。
- 已知泄露：服务端知道“同 vault 内哪些块内容相同”（跨 vault 无法关联，因每个 vault 密钥不同）。
- 去重收益明显，泄露面在单用户自托管下可接受；代码中不要把 blob_id 直接当文件名之外的东西使用。

---

## 4. Hub 数据模型（SQLite + 本地目录）

### 4.1 表结构（示意，迁移脚本落地）

```sql
-- vault 与密钥材料
CREATE TABLE vaults (
  vault_id       TEXT PRIMARY KEY,
  created_at     INTEGER NOT NULL,
  kdf_alg        TEXT,                    -- 可空：vault 由 admin 先创建，密钥材料由首台配对设备上传后才填
  kdf_ops        INTEGER,
  kdf_mem_kib    INTEGER,
  kdf_salt       BLOB,
  wrapped_key    BLOB,
  wrapped_ver    INTEGER NOT NULL DEFAULT 1,
  key_version    INTEGER NOT NULL DEFAULT 1
);

-- 设备与令牌（只存哈希）
CREATE TABLE devices (
  device_id      TEXT PRIMARY KEY,
  vault_id       TEXT NOT NULL,
  token_hash     BLOB NOT NULL,
  created_at     INTEGER NOT NULL,
  last_seen_at   INTEGER,
  revoked_at     INTEGER,
  name           TEXT NOT NULL DEFAULT '',   -- 迁移 0007：设备名（管理标签，可空）
  expires_at     INTEGER,                    -- 迁移 0006：NULL = 永不过期
  disabled_at    INTEGER                     -- 迁移 0008：NULL = 未禁用（禁用可逆）
);

-- 设备上报的同步状态（迁移 0007）
CREATE TABLE device_status (
  device_id       TEXT PRIMARY KEY,
  vault_id        TEXT NOT NULL,
  cursor_seq      INTEGER NOT NULL DEFAULT 0,
  pending_uploads INTEGER NOT NULL DEFAULT 0,
  reported_at     INTEGER NOT NULL,
  last_sync_at    INTEGER,
  last_error      TEXT NOT NULL DEFAULT '',
  platform        TEXT NOT NULL DEFAULT '',
  app_version     TEXT NOT NULL DEFAULT ''
);

-- 一次性配对码：code_hash 用于校验；code 仅在有效期内保留明文供管理页再次查看，消费或过期后清空
CREATE TABLE pairing_codes (
  code_hash      BLOB PRIMARY KEY,
  code           TEXT NOT NULL DEFAULT '',
  vault_id       TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  expires_at     INTEGER NOT NULL,
  used_at        INTEGER
);

-- 文件（身份）
CREATE TABLE files (
  file_id        TEXT PRIMARY KEY,
  vault_id       TEXT NOT NULL,
  created_at     INTEGER NOT NULL
);

-- 修订（DAG）
CREATE TABLE revisions (
  rev_id          TEXT PRIMARY KEY,
  vault_id        TEXT NOT NULL,
  file_id         TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  seq             INTEGER NOT NULL,
  blob_id         TEXT NOT NULL,          -- 整文件密文（v0.1）
  manifest_blob_id TEXT NOT NULL,         -- 加密 manifest
  ciphertext_bytes INTEGER NOT NULL
);

CREATE TABLE revision_parents (
  rev_id        TEXT NOT NULL,
  parent_rev_id TEXT NOT NULL,
  PRIMARY KEY (rev_id, parent_rev_id)
);

-- 密文对象（引用计数）
CREATE TABLE blobs (
  blob_id     TEXT PRIMARY KEY,
  vault_id    TEXT NOT NULL,
  size        INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  refcount    INTEGER NOT NULL DEFAULT 0
);

-- 事件日志（客户端游标）
CREATE TABLE events (
  seq        INTEGER PRIMARY KEY AUTOINCREMENT,
  vault_id   TEXT NOT NULL,
  kind       TEXT NOT NULL,      -- 'revision' | 'doc_update'（M8）
  file_id    TEXT NOT NULL,
  rev_id     TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  update_id  TEXT,               -- 仅 doc_update 有值（迁移 0003 加列）
  created_at INTEGER NOT NULL
);

-- 文档协同（M8，迁移 0003）
CREATE TABLE doc_updates (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,  -- 同时作为 events.seq
  update_id       TEXT NOT NULL UNIQUE,
  vault_id        TEXT NOT NULL,
  file_id         TEXT NOT NULL,
  device_id       TEXT NOT NULL,
  blob_id         TEXT NOT NULL,
  ciphertext_bytes INTEGER NOT NULL,
  created_at      INTEGER NOT NULL
);

CREATE TABLE doc_snapshots (
  snapshot_id      TEXT PRIMARY KEY,
  vault_id         TEXT NOT NULL,
  file_id          TEXT NOT NULL,
  device_id        TEXT NOT NULL,
  covered_seq      INTEGER NOT NULL,   -- 该快照覆盖到的 update seq
  blob_id          TEXT NOT NULL,
  ciphertext_bytes INTEGER NOT NULL,
  created_at       INTEGER NOT NULL
);

-- 命令：admin 创建 vault 时生成首个配对码
```

说明：
- **删除**与**回滚**都是“新修订”：删除 = manifest 内 `deleted:true`；回滚 = 用旧修订内容重新提交新修订（`parents=[当前 head]`）。服务端不理解语义，只存 DAG。
- 多父节点（`revision_parents` 多行）表示一次合并提交。
- `seq` 全局单调递增，作为客户端游标与事件顺序。
- 迁移清单：`0001_init.sql`（上表主体）→ `0002_revision_chunks.sql`（CDC 分块）→ `0003_crdt.sql`（`doc_updates`/`doc_snapshots`/`events.update_id`）→ `0004_vault_name.sql` → `0005_vault_crdt.sql`（`vaults.crdt_enabled`）→ `0006_device_token_expiry.sql`（`devices.expires_at`）→ `0007_device_status.sql`（`devices.name`、`device_status`）→ `0008_device_disable.sql`（`devices.disabled_at`）；`doc_updates`/`doc_snapshots` 的 blob 计入 `blobs.refcount`，`DeleteVault` 同步清理；GC 按每文件最新快照的 `covered_seq` 与 `retention.doc_grace_hours`（默认 24h）清理已被覆盖且超宽限期的更新与旧快照（见 crdt-design D8）。

### 4.2 Blob 存储布局
```
data/
├─ db/obsremote.sqlite   (WAL: -wal / -shm)
└─ blobs/<vault_id>/<xx>/<blob_id>   xx = blob_id 的前两位
```
- 写入：写临时文件 → fsync → rename（原子替换）；读取时由客户端校验 AEAD tag。
- 不做服务端内容校验（看不到明文），只按大小做上限保护。

---

## 5. 同步协议（REST + WebSocket）

### 5.1 接口（前缀 `/api/v1`，除 pair/redeem 外均需 `Authorization: Bearer <device token>`）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/pair/redeem` | {code} → {vaultId, deviceId, token}（设备名不上送；错误 invalid_request 400 / invalid_code 401 / rate_limited 429） |
| GET | `/vaults/{vault_id}/key` | 取 KDF 参数 + wrapped_key（新设备解锁用）；200 {kdfAlg,kdfOps,kdfMemKib,kdfSalt,wrappedKey,wrappedVer,keyVersion}（base64 标准编码），未注册 404 no_key，跨 vault 403 forbidden |
| PUT | `/vaults/{vault_id}/key` | 首个设备注册 wrapped_key（仅当为空）；201 {ok:true}，已存在 409 key_exists，校验失败 400 invalid_request |
| GET | `/vaults/{vault_id}/files` | 文件列表 + 各文件 head 修订（客户端据 manifest 解密还原路径/删除状态） |
| GET | `/vaults/{vault_id}/files/{file_id}` | 单个文件的 head 修订（增量对账用；文件不在该 vault 则 404 `file_not_found`） |
| GET | `/vaults/{vault_id}/revisions?file_id=&limit=&before=` | 修订历史（按 seq 倒序） |
| GET | `/vaults/{vault_id}/blobs/{blob_id}` | 取密文（manifest 或文件块） |
| HEAD/PUT | `/vaults/{vault_id}/blobs/{blob_id}` | 幂等上传密文（存在即 200，免重复上传） |
| POST | `/vaults/{vault_id}/revisions` | 提交新修订 {file_id, parents[], blob_id, manifest_blob_id, ciphertext_bytes} → {rev_id, seq} |
| GET | `/vaults/{vault_id}/files/{file_id}/doc` | 文档协同状态 {initialized, latestSnapshot, maxUpdateSeq}（M8） |
| POST | `/vaults/{vault_id}/files/{file_id}/doc` | 初始化文档（snapshot + coveredSeq=0，CAS：已有则 409 doc_exists） |
| GET | `/vaults/{vault_id}/files/{file_id}/updates?since=&limit=` | 按 seq 升序拉 doc updates（limit 默认 200，上限 500） |
| POST | `/vaults/{vault_id}/files/{file_id}/updates` | 提交 doc update {updateId, blobId, ciphertextBytes} → 201 {updateId, seq}（同 updateId 重放 200，冲突 400） |
| POST | `/vaults/{vault_id}/files/{file_id}/snapshots` | 追加压缩快照 {snapshotId, blobId, coveredSeq, ciphertextBytes}（coveredSeq 不得超过当前最大 seq） |
| GET/PUT | `/vaults/{vault_id}/settings` | 读取/更新 vault 级设置 {crdtEnabled: bool}（GET 返回当前值；PUT 必须带该字段，缺字段 400 invalid_request） |
| PUT | `/devices/self/status` | 设备上报同步状态 `{name, cursorSeq, pendingUploads, lastSyncAt, lastError, platform, appVersion}` → 200 `{ok:true}`；设备名与状态均为管理标签，不上报路径、文件名或内容；校验失败 400 |
| GET | `/vaults/{vault_id}/events?since=&limit=` | 补事件（断线重连/落后补齐） |
| POST | `/vaults/{vault_id}/ws-ticket` | 取一次性短期 WS ticket（避免 token 进 URL） |
| WS | `/vaults/{vault_id}/events/ws?ticket=&since=` | 实时推送（ticket 鉴权；`since` 用于 hello 的 resyncRequired） |

### 5.2 事件推送（WS）
- 连接成功服务端发 `{type:"hello", seq}`；之后推送 `{type:"revision", seq, file_id, rev_id, device_id}`（不含内容）。M8 的 `doc_update` 事件复用 `type:"revision"` 帧，负载额外带 `kind:"doc_update"` 与 `update_id`/`updateId`。
- 心跳：服务端按 30s 发 ping，确认客户端存活；客户端断线指数退避（1s→2s→4s…→60s + jitter）重连。
- 重连带 `since=<本地 cursor>`：服务端回缺失事件；若游标已被清理 → 返回 `resync_required: true`，客户端走**全量对账**（拉 `/files` + 全部 head manifest 比对）。
- 慢消费者：服务端发送缓冲区满 → 断开连接并标记，客户端重连后按游标补齐。
- 事件保留：默认 7 天 / 每 vault 上限 100k 条，可配置；清理后旧游标触发全量对账。

### 5.3 本地修改上传流程（无冲突快路径）

1. Vault 事件（create/modify/rename/delete）→ 入队，按路径去重（coalesce），debounce 800ms；保存事件立即冲刷。
2. 读文件（`vault.read` / `vault.readBinary`）→ 由明文算 `contentHash`。
3. 与本地状态记录的已同步 hash 相同 → 忽略（**也用于过滤自己写入产生的回显事件**）。**本地有未同步改动**时才继续。
4. `base` = 本地状态里该 file_id 已知的 head 修订。
5. 加密 manifest + blob；`chunks` 就一个元素（整文件）。
6. `PUT blob`（幂等）；`PUT manifest_blob`。
7. `POST revisions`，`parents=[base]`。服务端接受即分配 `seq` 并广播。
8. 更新本地状态：file_id/path/rev/hash/size + 祖先链。

> 并发写入允许：服务端不拒绝“同 file 出现多个 head”。客户端收到新 head 后走冲突处理（§5.5）。

### 5.4 远端变更落地流程（无冲突快路径）
- 收到事件 → 拉 manifest 密文 → 解密 → 对照本地状态：
  - 本地文件 hash == 本地状态里的已同步 hash（本地无改动）→ 直接落盘：`vault.modify` / `vault.modifyBinary` / `vault.createBinary` / `vault.rename` / `vault.delete`（或 `trash`），然后更新状态。
  - 本地有未同步改动 或 base 不匹配 → 冲突处理（§5.5）。
- **回显屏蔽**：落盘前登记 `applied[path] = {hash, expiresAt}`；Vault 事件到来时命中且 hash 相同 → 丢弃该事件。

### 5.5 冲突处理（文件级三方合并）
- 触发条件：a) 本地有未上传改动且远端来了另一 head；b) 两个 head 的公共祖先与双方都不相同。
- 找 merge-base：沿 `parents` 回溯求最近公共祖先（LCA）。本地状态保存“最近同步点 rev + 祖先链”，必要时向服务端请求祖先。
- **可合并类型（文本 `.md` 等）**：以 base 为共同祖先做 **diff3**（已确认采用 `node-diff3` 4.0.0，MIT，无依赖）。
  - 无冲突 → 写入合并内容 → 新修订 `parents=[local, remote]` 上传。
  - 有冲突（**已确认：本地优先 + 只生成冲突副本**）：主文件写入 diff3 自动合并结果（冲突段取本地版本），**不写 `<<<<<<<` 冲突标记**；远端完整版本另存为冲突副本文件，并在冲突后另提交一次新修订。
- **不可合并类型（二进制/图片/附件等）**：不合并。**主路径保留本地版本（本地优先，已确认）**，远端版本落地为冲突副本 `<原名>.conflict-YYYYMMDD-HHmmss-<设备短名>.<扩展名>`。设备短名取**生成副本的本机设备短名**（设备名不上送，无法得知远端设备名）。
- **删除 vs 修改**（**已确认：修改优先**）：保留修改后的内容，不生成冲突副本（编辑不丢）。
- **重命名 vs 修改**：文件身份是 `file_id`，重命名 = manifest.path 变化；并发“改名 + 改内容”合并为“新路径 + 新内容”。
- 冲突副本落地后是**新 file_id 的新文件**，按正常同步流程参与同步。

### 5.6 删除与重命名
- 删除：不物理删历史；提交新修订 manifest `{deleted:true}`。其他设备收到后 `vault.trash/delete` 本地文件（是否进回收站可配置）。所有历史修订仍在（受保留策略约束）。
- 重命名：`Vault.on('rename')` 给出 `(file, oldPath)`；用本地状态 `path → file_id` 找到身份；manifest.path 更新为新路径提交新修订；远端收到 path 变化 → `vault.rename`。客户端维护 `file_id ↔ path` 索引。

### 5.7 版本历史与回滚
- 历史列表：`/revisions?file_id=` → 客户端分页（每页 20 条）逐个解密 manifest 得到时间、设备短 ID、大小、路径变化、删除/当前/不可用状态；界面展示在 Modal 中（文本只读预览，二进制不预览）。
- 恢复：客户端解密所选旧修订内容（复用分块下载与校验）→ 作为新修订提交，`parents` 为**当前全部 heads**（与 M4 多 head 收敛一致），`manifest.path` 取当前 head 的路径；成功后写入本地并触发一次同步。删除修订不可作为恢复来源；已删除文件可从 `/files` 列出并恢复到最后一个非删除版本。
- 保留策略（服务端 GC）：每文件保留“最近 30 天内的修订”且“最多 50 个修订”，**至少保留最新 1 个 head**；GC 时删 revisions → 减 blobs.refcount → 删 0 引用的 blob 文件 → 清 events。每日跑一次（可手动 `admin gc`）。

> 详细设计（Modal 结构、恢复语义 `parents=[当前全部 heads]`、入口、实现拆分与决策点）见 [docs/m5-design.md](./m5-design.md)。

---

## 6. 客户端（插件）设计

### 6.1 仓库目录结构

```
obsremote/
├─ plugin/                     # Obsidian 插件（TypeScript）
│  ├─ src/
│  │  ├─ main.ts               # 插件入口：onload/onunload、命令、设置页、状态栏
│  │  ├─ settings.ts
│  │  ├─ sync/
│  │  │  ├─ engine.ts          # 队列、状态机、防抖、回显屏蔽
│  │  │  ├─ planner.ts         # 本地↔远端差异规划（谁该拉/该推/该合并）
│  │  │  ├─ merger.ts          # diff3 合并 + 冲突副本生成
│  │  │  ├─ state.ts           # JSON 快照读写（原子写）
│  │  │  ├─ exclude.ts         # 排除规则
│  │  │  └─ vaultIo.ts         # 经 vault API/adapter 的读写/建删/改名
│  │  ├─ crypto/
│  │  │  ├─ keys.ts            # Argon2id→KEK、wrap/unwrap VDK、子密钥派生
│  │  │  └─ aead.ts            # XChaCha20-Poly1305 + AAD 绑定
│  │  └─ remote/
│  │     ├─ api.ts             # REST 封装（requestUrl）
│  │     └─ ws.ts              # WebSocket 客户端（重连/游标）
│  ├─ manifest.json            # id=obsremote, minAppVersion=1.8.7
│  ├─ styles.css
│  ├─ package.json / tsconfig.json / esbuild.config.mjs
│  └─ tests/                   # Vitest
├─ hub/                        # Go 服务端（golang-standards 风格）
│  ├─ cmd/obsremote-hub/main.go
│  ├─ internal/
│  │  ├─ httpapi/              # Gin 路由与处理器
│  │  ├─ auth/                 # 令牌、配对码、限速
│  │  ├─ store/                # SQLite（schema、迁移、查询）
│  │  ├─ blob/                 # 文件系统密文存储（原子写、GC）
│  │  ├─ events/               # seq 分配 + 订阅广播
│  │  └─ config/               # Viper + zap
│  ├─ migrations/              # SQL 迁移
│  └─ go.mod
├─ deploy/                     # docker-compose.yml（局域网 HTTP）+ 可选 docker-compose.https.yml / Caddyfile
├─ docs/                       # 设计文档（本文件）等
├─ .gitignore                  # 含 .research/
└─ README.md
```

### 6.2 客户端本地状态（JSON 快照）
路径：`<vault>/.obsidian/plugins/obsremote/state/<vault_id>.json`（经 `vault.adapter` 写入，临时文件+重命名原子替换；**列入同步排除**）。
另：从 Hub 下载的密文 blob 帧缓存在 `state/cache/<vault_id>/<blob_id>`（仅密文、不落明文；默认上限 128 MiB，超出按 mtime 淘汰；解除配对时清空；同样不参与同步）。命中缓存时不重复请求 Hub，校验（contentHash/AAD）照常进行。

```json
{
  "schema": 1,
  "vaultId": "...",
  "deviceId": "...",
  "deviceShortName": "laptop",
  "cursor": 12345,
  "files": {
    "<file_id>": {
      "path": "笔记/foo.md",
      "rev": "<rev_id>",
      "baseRev": "<rev_id>",
      "hash": "<BLAKE2b hex>",
      "size": 1234,
      "ancestors": ["..."]
    }
  },
  "applied": []
}
```
- **不存口令 / VDK**（VDK 仅内存）；设备令牌存 `data.json`（同样排除同步）。
- 改动判定以 hash 为准（v0.1 每次事件读全文件算 hash；后续可加 mtime/size 快筛）。

### 6.3 默认排除规则（可配置）
- `.obsidian/workspace.json`、`.obsidian/workspace-mobile.json`
- `.obsidian/cache`、`.trash/`、`.git/`、`node_modules/`
- 本插件：`.obsidian/plugins/obsremote/data.json`、`state/`
- 用户自定义 glob 排除列表

### 6.4 事件与队列
- 在 `Workspace.onLayoutReady` 之后注册 `Vault.on('create'|'modify'|'delete'|'rename')`——避免启动时对已有文件的 create 风暴被误判（官方 API 明确 create 在加载时对每个已存在文件触发）。
- 队列按 path 去重合并（coalesce），debounce 800ms；`rename`/`delete` 立即处理以保序。
- 单 worker 串行执行，避免同一文件并发。
- 回显屏蔽见 §5.4。

### 6.5 用户界面
- 状态栏/Ribbon：状态（已连接/同步中/离线/错误）+ 待同步计数。
- 命令：立即同步、重试、打开设置、查看当前文件的历史（Modal：时间/设备/大小/恢复）。
- 冲突时 Notice 提示冲突副本路径。

### 6.6 设置项
- Hub 地址、配对码（一次性输入框）、vault_id（只读显示）
- 口令（不持久化，仅解锁时输入，内存中保留 VDK 到 Obsidian 退出）
- 设备名、排除规则、debounce 时长
- 连接诊断（WS 状态、cursor、最近同步时间）

---

## 7. Hub 服务端设计

- **HTTP**：Gin；中间件：请求 ID（`X-Request-Id` 透传/生成）、访问日志（zap 结构化：方法、路由模板、状态码、耗时、客户端 IP、请求 ID，**不记录**请求体、`Authorization` 与配对码）、panic 恢复、鉴权（Bearer）、限速、请求体大小上限（blob 上传，如 512 MiB 可配）。
- **运维探针**：`/healthz` 存活（版本 + 协议版本，不依赖存储）；`/readyz` 就绪（检查 SQLite 连通，失败返回 503）。
- **SQLite 驱动**：优先 `modernc.org/sqlite`（纯 Go，免 CGO，便于静态构建/Docker 小镜像）；如遇性能问题再评估 `mattn/go-sqlite3`。
- **迁移**：`migrations/*.sql`，启动时检查版本并执行；`schema_migrations` 记录。当前迁移：`0001_init.sql` … `0007_device_status.sql`、`0008_device_disable.sql`。
- **管理 CLI**（同一二进制）：
  - `obsremote-hub admin vault create [-ttl 秒] [-name 名称]` → 输出 vault_id + name + 一次性配对码（TTL）
  - `obsremote-hub admin vault list` → 各 vault 的名称/密钥/设备/待用配对码计数
  - `obsremote-hub admin vault rename -vault <id> -name <名称>` → 修改或清空 vault 的识别名称（仅管理标签，协议与插件只认 vault_id）
  - `obsremote-hub admin vault delete -vault <id> -yes` → 删除 vault 及其密钥包裹、设备、配对码与同步记录，并删除该 vault 的密文目录 `data/blobs/<vault_id>`（不带 `-yes` 拒绝执行；密文目录删除失败时数据库记录已删、命令返回 1，残留文件可用 `admin blobs prune` 或管理界面「清理残留密文」清理）
  - `obsremote-hub admin pairing create -vault <id> [-ttl 秒]` → 新配对码
  - `obsremote-hub admin pairing list [-vault <id>]` → 配对码状态（active/used/expired）
  - `obsremote-hub admin device list [-vault <id>]` → 设备、到期时间与吊销/过期/禁用状态
  - `obsremote-hub admin device revoke -device-id <id>`
  - `obsremote-hub admin device renew -device-id <id>` → 续期设备令牌（从当前时间重置为完整 TTL）
  - `obsremote-hub admin device disable -device-id <id>` → 禁用设备（可逆；令牌立即 401 `device_disabled`、在线 WS 连接断开）
  - `obsremote-hub admin device enable -device-id <id>` → 解除禁用（令牌恢复可用，到期时间不变）
  - `obsremote-hub admin device delete -device-id <id>` → 永久删除设备及其同步状态
  - `obsremote-hub admin device prune` → 删除全部已吊销与已过期的设备
  - `obsremote-hub admin gc [-window-days N] [-max-revisions-per-file N] [-events-retention-days N] [-max-events-per-vault N]` → 按保留策略清理历史修订、孤立 blob 元数据与过期事件（各参数 0=用配置文件值，负数=该项不限制）
  - `obsremote-hub admin blobs prune [-config path] [-dry-run]` → 扫描 blob 物理目录，删除找不到 `blobs` 行的残留密文文件（GC 或 vault 删除时 DB 行已删但文件删失败的残留）；输出 `blob_rows`/`blob_files`/`orphan_files`/`deleted`/`deleted_bytes`/`failed`
- **配置**：YAML（Viper）+ env 覆盖；关键项见 §7.3。
- **日志**：zap JSON；禁止打印 token / 配对码 / 密文。

### 7.1 认证与接入
- 配对码：随机 8–10 位 base32（去易混字符），以 SHA-256 哈希校验；有效期内另存明文（`pairing_codes.code`，迁移 0009）供管理页再次查看，消费后立即清空、过期后由 GC 清空；TTL 10 分钟、一次性、失败限速。
- 设备令牌：32 字节随机，`Authorization: Bearer`，服务端存 SHA-256 哈希，可吊销。默认有效期 `auth.device_token_ttl_days`=30 天（0=永不过期）；过期返回 401 `token_expired`；剩余有效期不足一半时自动滑动续期到完整 TTL；管理员可通过 `device renew` / 管理界面续期。设备另有可逆的「禁用」（`devices.disabled_at`）：禁用后令牌访问返回 401 `device_disabled` 并立即断开在线 WS，重新启用后恢复；吊销（不可逆）返回 401 `device_revoked`；设备不存在返回 401 `unauthorized`。已吊销与已过期设备可删除或批量清理（`device prune` / 管理界面「清理已失效设备」）。
- WS：用一次性 ticket（30s TTL）换连接，避免 token 出现在 URL。
- 默认仅局域网 HTTP（明文，限可信内网）；可选 Caddy HTTPS（自动签发或内部 CA），见 [docs/deploy.md](./deploy.md) §14。

### 7.2 保留与 GC
- `retention.window_days=30`、`retention.max_revisions_per_file=50`；每个文件的全部 head（不被任何修订作为父的修订）恒保留，其余历史修订只保留“窗口内且数量不超过上限”的最新若干个（按 `seq` 从新到旧计数）。
- `events.retention_days=7`、`events.max_events_per_vault=100000`；先按时间删过期事件，再按每 vault 数量上限只留最新若干条。
- GC 同时清理：已删修订的父子边、按引用重算 `blobs.refcount` 后 0 引用的 blob 元数据行（blob 磁盘文件由 M2 blob 存储层负责清理）。
- blob 文件删除失败的残留（DB 行已删、磁盘文件仍在）不阻塞 GC；由 `admin blobs prune` 或管理界面维护页按「DB 无对应行」判定清理。
- 备份保留：`retention.backup_keep_days=7`、`retention.backup_keep_max=5`；Hub 启动与每日 GC 时清理 `data/backups/` 下合法备份包（按名称中的 UTC 时间，无时间戳则按文件 mtime，从最旧删起；最新一份与待恢复请求引用的备份始终保留；任一项 `<=0` 表示该维度不限制），手动 `admin backup prune [-dry-run]`；管理页 Backups 读取 `GET /admin/api/backups` 的 `retention` 字段显示策略。
- 每日自动 GC（Hub 进程内每 24 小时一次，结果写结构化日志）+ 手动 `admin gc`（可带上面的覆盖参数）。
- 限速：配对码兑换按客户端 IP 固定窗口限速，`auth.redeem_per_minute` 可配（默认 10），超限返回 429 `rate_limited`；过期桶在 bucket 数超过 1024 时清扫。

### 7.3 配置示意
```yaml
listen: 0.0.0.0:8787
data_dir: /data
retention:
  window_days: 30
  max_revisions_per_file: 50
  backup_keep_days: 7
  backup_keep_max: 5
events:
  retention_days: 7
  max_events_per_vault: 100000
auth:
  pairing_ttl_seconds: 600
  redeem_per_minute: 10
  device_token_ttl_days: 30
limits:
  max_blob_bytes: 536870912
```

---

## 8. 部署（Docker Compose）

- 默认服务只有 `hub`（单二进制 + SQLite 卷），直接发布宿主机端口（默认 8787，明文 HTTP，仅局域网）；可选 `docker-compose.https.yml` 增加 `caddy`（反代 + 自动 HTTPS）。
- 数据目录：`${OBSREMOTE_DATA_PATH:-./data}` 绑定挂载到 `/data`，内含 `db/obsremote.sqlite`（SQLite）与 `blobs/`（密文块）；容器以 uid 10001 运行，Linux 宿主机需 `chown -R 10001:10001 ./data`。
- 端口与健康检查：默认 `hub` 发布 `${OBSREMOTE_LAN_PORT:-8787}:8787`，compose healthcheck 用 `/readyz`；HTTPS 模式下 `caddy` 发布 `${OBSREMOTE_HTTP_PORT:-80}`、`${OBSREMOTE_HTTPS_PORT:-443}`（含 UDP），`hub` 只 `expose: 8787` 不对外。
- 备份/恢复：Hub 内建 `admin backup -out <file.tar.gz>`（`VACUUM INTO` 一致性快照 + blobs + `manifest.json` sha256）与 `admin restore -from <file> -yes`（必须先停 hub；校验后旧目录改名 `*.pre-restore-<时间>` 保留）。细节与命令见 [docs/deploy.md](./deploy.md) 与 [docs/m6-design.md](./m6-design.md)。
- 配置通过 compose env（`deploy/.env`，示例 `deploy/.env.example`）+ YAML（`hub/config.example.yaml`）。

---

## 9. 版本与兼容

- REST 前缀 `/api/v1`；协议版本放响应字段 `protocolVersion`。
- manifest schema `v:1`；密文帧 `v1`。
- 向前兼容：未知字段忽略；`chunks` 字段先行预留。

---

## 10. 安全注意事项

- VDK 不落盘、不写日志；口令用后尽量清除内存引用。
- 强制口令强度（建议 ≥10 字符）+ 明确显示 Argon2id 参数（**已确认 MODERATE 档**；具体 `OPSLIMIT/MEMLIMIT` 常数以 libsodium 官方文档/常量导出为准，实现时从库里读取，不硬编码猜值）。
- nonce 随机生成禁止复用；AAD 绑定必做。
- **路径校验**：manifest.path 不接受绝对路径、`..`、盘符等（防目录穿越写到 vault 外）——服务端看不到路径，这道校验在客户端做。
- 服务端不做解密，但要做：请求大小上限、速率限制、令牌哈希存储；默认局域网 HTTP 部署按可信内网对待，跨不可信网络/公网时改用可选 Caddy HTTPS。

---

## 11. 测试策略（已确认沿用）

- 插件：Vitest 单测（crypto / merge / state / 队列 / exclude），只 mock 外部依赖（网络/时间），用假 Vault 适配器做引擎级测试。
- Hub：Go `go test ./...`，SQLite 临时库 + `httptest`；并发冲突场景表驱动。
- 端到端：docker compose 起 Hub + 脚本模拟两台客户端（复用插件纯逻辑层）跑上传/下载/冲突/回滚。
- 覆盖率门槛：整体 ≥80%，核心（crypto/merge/sync）≥90%。

---

## 12. 里程碑

- **M0 骨架**：git init（main/develop，已完成）、目录结构、CI（lint/test/build）、插件空壳可在 Obsidian 加载、Hub `/healthz` + docker compose 能起。
- **M1 密钥与接入（已完成）**：Argon2id/VDK 封装、配对码→设备令牌、wrapped_key 存取、设置页与接入流程。
- **M2 单设备同步（已完成）**：blob 存储 `HEAD`/`GET`/`PUT`、`/files` 与 `/revisions` 端点、路径索引、排除规则、状态引擎与手动同步命令。详细设计见 [docs/m2-design.md](./m2-design.md)，实施差异记录见该文档 §9。
- **M3 实时事件与自动同步（已完成）**：Hub 提供 `/events`、一次性 `ws-ticket` 与 `/events/ws` 推送；插件侧自动同步（事件监听、去抖、指数退避重连、游标补齐、周期对账、状态栏与设置项）已实现并通过端到端验收。详细设计与实施记录见 [docs/m3-design.md](./m3-design.md)。
- **M4 冲突处理**：三方合并 + 冲突副本 + rename/delete 冲突。已完成，详细设计见 [docs/m4-design.md](./m4-design.md)。
- **M5 历史与回滚（已完成）**：修订列表、只读预览与恢复（以当前全部 heads 为 parents 提交新修订）、已删除文件入口；历史弹窗、命令/右键菜单与设置页入口已实现。详细设计与实施记录见 [docs/m5-design.md](./m5-design.md)。
- **M6 部署（已完成）**：Docker Compose（默认仅局域网 HTTP，可选 Caddy HTTPS）、绑定目录数据卷与可配端口、`admin backup/restore`、`docs/deploy.md` 运维文档。详细设计与实施记录见 [docs/m6-design.md](./m6-design.md)。
- **M2 补充：CDC 分块（已完成）**：Gear-CDC 固定参数切块、`revision_chunks` 表、`PUT /revisions` 的 `chunkBlobIds`、插件分块上传与逐块校验下载；详细设计与实施记录见 [docs/cdc-design.md](./cdc-design.md)。
- **M7 管理 Web 界面（已完成）**：Hub 同一二进制内嵌 `/admin/` 页面，用管理令牌登录后完成 vault 新建/删除、配对码生成、设备续期/吊销/禁用/启用/删除与失效设备批量清理、GC、残留密文清理、备份创建/下载/上传等原 CLI 功能；备份恢复为 Web 登记并校验后 Hub 进程内自动重启、在重新打开数据库前执行 `backup.Restore`（页面自动重连并显示结果），CLI `admin restore` 仍可用。详细设计与实施记录见 [docs/webui-design.md](./webui-design.md)。
- **M8 笔记级 CRDT 协同（已完成）**：vault 级「协同编辑」开关（存 Hub、默认关闭、各设备共享）下对 `.md` 启用 Yjs 文档层（文档级 Y.Text 字符合并、`doc_updates`/`doc_snapshots`、`doc_update` 事件、物化修订快照与历史/恢复联动），Hub 仍零知识。插件端协调器、CM6 编辑器绑定、设置与命令均已实现，真实验收通过；编辑器绑定对 CM6/Obsidian API 做运行时能力检测，缺失或不兼容时自动降级为文件同步并提示。详细设计与决策点见 [docs/crdt-design.md](./crdt-design.md)。
- **后续**：移动端（iOS/Android）。

---

## 13. 已确认决策（2026-12-30 用户逐项拍板）

1. **冲突时主文件保留谁**：本地优先——本机未上传的编辑留在主路径，远端版本落为冲突副本。
2. **冲突形态**：只用冲突副本，主文件写 diff3 自动合并结果，不写 `<<<<<<<` 标记。
3. **删除 vs 修改**：修改优先，保留修改后的内容，不生成冲突副本。
4. **blob 标识**：keyed-hash 去重（`HMAC-BLAKE2b(blobIdKey, 明文)`）。
5. **合并库**：`node-diff3` 4.0.0（MIT，无依赖；npm registry 已核实 4.0.0，dependencies 为空）。
6. **Argon2id 参数**：libsodium MODERATE 档（常数从 libsodium 常量读取）。
7. **设备名称**：不上送服务端，只存客户端本地。
8. **管理 CLI 形态**：服务器上跑 `obsremote-hub admin ...` 生成 vault 与配对码；Web 管理界面已在 M7 实现（见 [docs/webui-design.md](./webui-design.md)）。
9. **测试策略与覆盖率门槛**：按 §11 执行——整体 ≥80%，核心（crypto/merge/sync）≥90%。

---

## 14. 信息来源

- Obsidian API 类型定义：`obsidianmd/obsidian-api` → `obsidian.d.ts`（本地 `.research/obsidian.d.ts`）
  - Vault 事件：10491–10516 行；`create` 加载时触发说明：10492–10494 行
  - `FileSystemAdapter.getBasePath`：4492–4503 行；`Platform`：7078–7098 行
  - `requestUrl`（无 CORS 限制）：7859–7887 行
  - `registerEditorExtension`：7331–7345 行
  - Vault 写接口：`createBinary` 10329、`createFolder` 10337、`readBinary` 10362、`delete` 10378、`trash` 10386、`rename` 10395、`modifyBinary` 10413、`process` 10447
- obsidian-sample-plugin README（Node ≥18、build、发布文件要求、安装路径）
- Self-hosted LiveSync README（CouchDB / 对象存储 / WebRTC P2P 三种后端；分块 + 修订、E2E；CouchDB 实时；对象存储周期/保存时；自建 CouchDB 移动端需 HTTPS）
- Remotely Save README（S3/WebDAV 等；定时+手动；E2E；移动端 ≥50MB 性能问题）
- 版本信息：`obsidian-releases/desktop-releases.json`（latestVersion 1.16.2）；npm registry（libsodium-wrappers-sumo 0.9.0、node-diff3 4.0.0、yjs 13.6.33）
- M2 详细设计：`docs/m2-design.md`（AAD 修正、接口字段、store/blob 设计、插件模块拆分、测试与验收清单）
- CDC 分块详细设计：`docs/cdc-design.md`
- M5 版本历史详细设计：`docs/m5-design.md`
- M6 部署与运维详细设计：`docs/m6-design.md`（备份/恢复命令与格式、compose 配置、运维文档）
- M3 实时事件详细设计：`docs/m3-design.md`；M4 冲突处理详细设计：`docs/m4-design.md`
- M6 部署详细设计：`docs/m6-design.md`
- M7 管理 Web 界面详细设计：`docs/webui-design.md`
