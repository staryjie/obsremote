# M2 单设备同步 · 详细设计（草案）

> 状态：待用户确认 · 日期：2026-12-30 · 分支：`docs/m2-design`
> 上游文档：[docs/design.md](./design.md)（总体设计 v0.2）。本文只细化 **M2（单设备手动同步）** 的范围、协议字段、数据结构、模块拆分与测试清单。

## 1. 目标与验收标准

M2 跑通最小闭环：**一个 vault 的本机文件（笔记、附件、`.obsidian` 配置）能手动上传到 Hub，并能在另一台空 vault 上完整还原；本地修改、删除能继续同步。**

验收（手动，Obsidian 桌面 + 本地 Hub）：

| 编号 | 场景 | 期望 |
|---|---|---|
| A1 | 空 vault 首次手动同步 | Hub 出现密文 blob、`files`/`revisions`/`events` 行；插件目录生成 `state/<vault_id>.json`；排除项未上传 |
| A2 | 改一个文件再同步 | 新增 1 条修订（`parents=[旧 rev]`，`seq` 递增），旧修订仍在，`blobs.refcount` 正确 |
| A3 | 删除一个文件再同步 | 新修订 manifest `deleted:true`、`blob_id=NULL`；本地状态条目移除 |
| A4 | 另一台空设备配对解锁后同步 | 本地得到完整目录树与内容，逐字节一致（含 `.obsidian` 中非排除的配置文件） |
| A5 | 上传中途断网，重试 | 收敛到一致状态（blob PUT 幂等、`rev_id` 幂等、状态按操作落盘） |
| A6 | 排除规则 | `workspace*.json`、`.trash/`、`.git/`、`node_modules/`、本插件 `state/` 与 `data.json` 不上传、不落地 |
| A7 | 本地改动 + 远端也改动（模拟） | 不覆盖本地、不丢远端；记入冲突报告并 Notice 提示（合并留给 M4） |

范围外（后续里程碑）：实时事件监听与 WS（M3）、多设备冲突合并（M4）、历史界面（M5）、CDC 分块。

## 2. 对总体设计的修正（需用户确认，见 §8）

### 2.1 blob AAD 与去重冲突（修正 design.md §3.3）
总体设计写「AAD 绑定 协议版本 ‖ vault_id ‖ file_id ‖ rev_id ‖ blob_id ‖ 角色」。但 `blob_id` 是 keyed-hash 去重：**同一明文在不同修订/文件里 blob_id 相同、密文复用**。若 AAD 含 `rev_id`/`file_id`，同一 blob 在不同修订下 AAD 不同，解密必然失败。

修正为（推荐）：

```
内容 blob AAD   = "obsremote:v1:blob:<vault_id>:<blob_id>"
manifest AAD    = "obsremote:v1:manifest:<vault_id>:<blob_id>"
blob_id         = hex( crypto_generichash(16, 明文, blobIdKey) )   // 32 个 hex 字符
```

- `blob_id` 对**明文**计算（manifest 明文是 JSON 字符串的 UTF-8 字节），先算出 `blob_id` 再做 AAD → 加密。
- 绑定 `vault_id` 防止跨 vault 挪用；绑定 `blob_id` 防止把 blob 密文挪到另一个 blob_id 上解密。文件/路径/修订身份由 manifest 内容与父链保证，不进 blob AAD。
- 代价：同 vault 内同明文 blob 密文互认（本来就是去重目标）。

### 2.2 `rev_id` 由客户端生成（UUIDv4），`POST /revisions` 幂等
服务端生成 rev_id 时，网络超时重试会产生重复修订（多 head）。改为客户端生成：同 `rev_id` 重复提交视为同一操作，返回原 `seq`（200，`created:false`）；首写 201（`created:true`）。

### 2.3 删除修订的 `blob_id = NULL`
`0001_init.sql` 的 `revisions.blob_id` 本来可空。删除修订不带内容 blob（`chunks:[]`、`blobId:null`、`ciphertextBytes:0`），服务端跳过内容 blob 校验。

### 2.4 GC 孤儿 blob 保护期（修正 `store.GC`，store.go:542）
现状 `DELETE FROM blobs WHERE refcount = 0` 会删掉「已 PUT、修订尚未提交」的 blob（每日 GC 与上传并发时）。M2 改为 `refcount = 0 AND created_at < now - grace`，新增配置 `retention.blob_grace_hours`（默认 24）。GC 同时返回被删 blob 的 `(vault_id, blob_id)`，供调用方删物理文件。

### 2.5 `events` 行提前到 M2 写入
`POST /revisions` 同事务写一行 `events(kind='revision')`，`revisions.seq = events.seq`（AUTOINCREMENT）。M3 直接加 `/events` 与 WS 接口即可。

## 3. Hub 端设计

### 3.1 密文存储 `hub/internal/blob`（现有 doc.go 占位）

```
data/blobs/<vault_id>/<blob_id[:2]>/<blob_id>
```

```go
type Store struct{ root string }
func Open(root string) (*Store, error)                       // MkdirAll
func (s *Store) Put(vaultID, blobID string, data []byte) (created bool, err error)
func (s *Store) Get(vaultID, blobID string) ([]byte, error)  // 不存在 → ErrNotFound
func (s *Store) Stat(vaultID, blobID string) (int64, error)
func (s *Store) Delete(vaultID, blobID string) error         // 不存在视为成功
func (s *Store) RemoveVault(vaultID string) error            // 递归删 blobs/<vault_id>
```

- **ID 校验**：`vault_id` 满足 `^[A-Za-z0-9_-]{1,64}$`；`blob_id` 满足 `^[0-9a-f]{32}$`；不满足返回 `ErrInvalidID`（防目录穿越）。
- **Put**：目标已存在 → `created=false` 直接返回（幂等，不覆盖）；否则写 `<blob_id>.tmp-<rand>` → `Sync` → `Close` → `Rename`（原子替换）。临时文件失败要清理。
- **大小上限**在 HTTP 层控制（`limits.max_blob_bytes`，默认 512 MiB，config.go:49 已有）。

### 3.2 store 增补（`hub/internal/store/store.go`）

```go
type Revision struct {
    RevID, VaultID, FileID, DeviceID string
    CreatedAt, Seq                   int64
    BlobID                           *string // 删除修订为 nil
    ManifestBlobID                   string
    CiphertextBytes                  int64
    Parents                          []string
}
type RevisionInput struct {
    RevID, FileID        string
    Parents              []string
    BlobID               *string
    ManifestBlobID       string
    CiphertextBytes      int64
}
type FileHeads struct {
    FileID string
    Heads  []Revision
}
```

- `CreateRevision(in RevisionInput, deviceID string, nowMs int64) (*Revision, created bool, err error)`，单事务：
  1. `rev_id` 已存在 → 读回并返回 `created=false`。
  2. 校验每个 parent：存在、`vault_id` 相同、`file_id` 与 `in.FileID` 相同，否则 `ErrParentNotFound`。
  3. 校验 `manifest_blob_id` 必须在 `blobs` 表且 vault 相同；`blob_id` 非 nil 时同样校验，否则 `ErrBlobNotFound`。
  4. `INSERT OR IGNORE INTO files(file_id, vault_id, created_at)`。
  5. `INSERT INTO events(kind='revision', vault_id, file_id, rev_id, device_id, created_at)` → `seq = LastInsertId`。
  6. 插 `revisions`（`seq` 用上一步）。
  7. 插 `revision_parents`。
  8. `UPDATE blobs SET refcount = refcount + 1 WHERE blob_id IN (内容 blob, manifest blob)`（增量；绝对值由 GC 重算）。
- `ListFileHeads(vaultID string) ([]FileHeads, error)`：`files` 全量 + 每个 file 的 heads（`NOT EXISTS revision_parents.parent_rev_id = rev_id`），heads 带 `Parents`；按 `file_id`、`seq` 升序。
- `ListRevisions(vaultID, fileID string, limit int, beforeSeq int64) ([]Revision, error)`：`seq DESC`；`beforeSeq>0` 为不含游标；limit 缺省 50、上限 200。
- `UpsertBlob(vaultID, blobID string, size, nowMs int64) error`：`INSERT OR IGNORE INTO blobs`（`refcount` 默认 0）。
- `GC`：签名改为 `(GCCounts, []DeletedBlob, error)`（`DeletedBlob{VaultID, BlobID string}`）；blob 删除加 `created_at < now - grace` 条件；`GCCounts` 其余不变。

### 3.3 HTTP 接口（`hub/internal/httpapi/router.go` 增补）

沿用现有约定：路由组 `/api/v1/vaults/:vault_id` + `requireDevice()` + `checkVault()`；错误体统一 `{"error": "<code>"}`；JSON 字段 camelCase。`Deps` 新增 `Blob *blob.Store`、`MaxBlobBytes int64`。

| 方法 | 路径 | 请求 | 成功 | 错误码 |
|---|---|---|---|---|
| POST | `/revisions` | JSON `{revId, fileId, parents[]{}, blobId\|null, manifestBlobId, ciphertextBytes}`（体 ≤ 64 KiB） | 201 `{revId, seq, created:true}`；重放 200 `created:false` | 400 `invalid_request` / `blob_missing` / `parent_missing`；401 `unauthorized`；403 `forbidden` |
| GET | `/files` | — | 200 `{files:[{fileId, heads:[Revision]}]}` | 同上鉴权 |
| GET | `/revisions?file_id=&limit=&before=` | `file_id` 必填 UUID；`limit` 1..200 默认 50；`before` 为正整数 seq | 200 `{revisions:[Revision]}`（seq 降序） | 400 `invalid_request` |
| PUT | `/blobs/:blob_id` | 原始字节 `application/octet-stream` | 201 `{ok:true, size}`（新建）/ 200（已存在） | 400 `invalid_request`；413 `payload_too_large`；404 无；401/403 |
| HEAD | `/blobs/:blob_id` | — | 200 + `Content-Length` | 404 `blob_not_found`（空体） |
| GET | `/blobs/:blob_id` | — | 200 `application/octet-stream` | 404 `blob_not_found` |

`Revision` JSON：`{revId, fileId, deviceId, createdAt, seq, blobId, manifestBlobId, ciphertextBytes, parents}`。

实现要点：
- PUT：先按 `Content-Length` 预检，再 `http.MaxBytesReader` 读；超限 413。先 `blob.Put`，成功后再 `store.UpsertBlob`；已存在时同样 `UpsertBlob`（幂等）。
- 校验：`revId`/`fileId`/`parents` 元素为 UUID；`blobId` 为 `null` 或 32 hex；`manifestBlobId` 32 hex；`ciphertextBytes` 在 `[0, MaxBlobBytes]`；`parents` 去重；请求体超 64 KiB → 400。
- `ciphertext_bytes` 语义：内容 blob 密文帧（`version|alg|nonce|ct+tag`）的字节数；删除修订为 0。

### 3.4 启动与 admin 接线

- `main.go`：`blob.Open(filepath.Join(cfg.DataDir, "blobs"))` → `httpapi.Deps{Blob, MaxBlobBytes: cfg.Limits.MaxBlobBytes}`；每日 GC 与 `admin gc` 用 GC 返回的 `DeletedBlob` 逐条 `blob.Delete`（失败只记日志并保留 DB 行？——不：DB 行已删，失败记 error 日志，残留文件留待 `admin blobs prune`（列入 backlog））。
- `admin vault delete`：`store.DeleteVault` 成功后 `blob.RemoveVault(vault_id)`；失败返回错误并提示手动删 `data/blobs/<vault_id>`。

### 3.5 Hub 测试清单

- blob 包：Put/Get 往返；重复 Put `created=false`；ID 非法（`../`、大写、长度不对）；Get 不存在；临时文件不残留；RemoveVault。
- store：CreateRevision 新建（file 自建、events seq 对齐、refcount+1）；同 revId 重放返回同 seq；parent 不存在/跨 file/跨 vault；blob 缺失；删除修订 `BlobID=nil`；ListFileHeads（单/多 head）；ListRevisions 游标与 limit；GC 保护期不删新孤儿、返回被删列表。
- httpapi：六个接口的状态码与体形状（见 3.3 表）；跨 vault 403；非法 token 401；超限 413；幂等 200。
- admin：vault delete 删 blobs 目录；gc 删物理 blob。

## 4. 插件端设计

### 4.1 加密与标识 `plugin/src/crypto/aead.ts`

```ts
export const FRAME_VERSION = 1;
export const FRAME_ALG_XCHACHA20 = 1;
export function contentHash(bytes: Uint8Array): Promise<string>;              // hex(crypto_generichash(32, bytes))
export function blobIdFor(bytes: Uint8Array, blobIdKey: Uint8Array): Promise<string>; // hex(crypto_generichash(16, bytes, blobIdKey))
export function aadFor(role: 'blob' | 'manifest', vaultId: string, blobId: string): Uint8Array;
export function encryptBlob(plaintext: Uint8Array, key: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
export function decryptBlob(frame: Uint8Array, key: Uint8Array, aad: Uint8Array): Promise<Uint8Array>;
```

- 帧：`version(1)=1 | alg(1)=1 | nonce(24, randombytes_buf) | ct+tag(16)`；AEAD 用 `crypto_aead_xchacha20poly1305_ietf_encrypt/decrypt`（签名已核对 `libsodium-wrappers-sumo` 的 d.ts：`encrypt(message, additional_data, secret_nonce, public_nonce, key)`、`crypto_generichash(hash_length, message, key)`、`randombytes_buf(length)`）。
- `decryptBlob`：长度 < 2+24+16、version/alg 不符、认证失败 → 抛中文错误（如「密文校验失败」）。sodium 取用方式沿用 `crypto/keys.ts` 的 `resolveSodium` + `await sodium.ready`。
- `contentHash` = BLAKE2b-256（`crypto_generichash(32, bytes, null)`，64 hex），存 manifest 的 `contentHash` 与本地状态 `hash`。

### 4.2 传输层扩展 `plugin/src/remote/api.ts`、`obsidianTransport.ts`

现有 `Transport` 只处理文本。新增二进制通道：

```ts
export interface BinaryRequest { url: string; method: 'GET' | 'PUT' | 'HEAD'; headers?: Record<string, string>; body?: ArrayBuffer }
export interface BinaryResponse { status: number; bytes: ArrayBuffer }
export type BinaryTransport = (req: BinaryRequest) => Promise<BinaryResponse>;
```

- `obsidianBinaryTransport`：`requestUrl({ url, method, headers, body: req.body, contentType: body ? 'application/octet-stream' : undefined, throw: false })`，返回 `{status, bytes: res.arrayBuffer}`（d.ts：`RequestUrlParam.body?: string | ArrayBuffer`（7922）、`throw?: boolean`（7937）、`RequestUrlResponse.arrayBuffer`（7964））。
- `HubClient` 增构造参数 `binaryTransport` 与以下方法：
  - `listFiles(vaultId): Promise<FileHeads[]>`
  - `listRevisions(vaultId, fileId, opts?: {limit?, before?}): Promise<RevisionInfo[]>`
  - `headBlob(vaultId, blobId): Promise<{exists: boolean; size: number}>`
  - `putBlob(vaultId, blobId, bytes: Uint8Array): Promise<{created: boolean; size: number}>`
  - `getBlob(vaultId, blobId): Promise<Uint8Array | null>`（404 → null）
  - `putRevision(vaultId, input: RevisionInput): Promise<{revId: string; seq: number; created: boolean}>`
- 错误映射：400/403/404/413/5xx → `HubApiError(status, code)`；网络异常 → `HubApiError(0, 'network')`。

### 4.3 本地状态 `plugin/src/sync/state.ts`

```ts
export interface FileState { path: string; rev: string; hash: string; size: number; mtimeMs: number }
export interface SyncState {
  schema: 1; vaultId: string; deviceId: string; deviceShortName: string; cursor: number;
  files: Record<string, FileState>;   // key = file_id
}
```

- 路径：`<插件目录>/state/<vaultId>.json`（插件目录取 `manifest.dir`，运行时即 `.obsidian/plugins/obsremote`）；不存口令/VDK；设备令牌仍在 `data.json`。
- `loadState(adapter, dir, vaultId): Promise<SyncState | null>`（不存在 → null；JSON 解析失败 → 抛错，**不静默重置**）；`saveState(...)`（`adapter.write` 整文件写）；`deviceShortNameOf(deviceName, deviceId)`：去空白与 `[\\/:*?"<>|]`，截断 8 字符，空则 `dev-<deviceId 前 4>`。
- `mtimeMs` 只用于本地快筛（mtime+size 未变则跳过读文件）。

### 4.4 排除规则 `plugin/src/sync/exclude.ts`

- `DEFAULT_EXCLUDES`：`.obsidian/workspace.json`、`.obsidian/workspace-mobile.json`、`.obsidian/cache`、`.trash/`、`.git/`、`node_modules/`、`.obsidian/plugins/obsremote/`（自身插件目录整排除，覆盖 `data.json` 与 `state/`）。
- `parseExcludes(text)`：按行（兼容逗号）切分、trim、去空、去重、`\` 统一为 `/`。
- `isExcluded(path, patterns)`：结尾 `/` 的目录规则按前缀匹配；其余 glob：`**`→`.*`（跨目录）、`*`→`[^/]*`、`?`→`[^/]`，整路径锚定，大小写敏感。
- 作用域：本地扫描与远端落地都过排除；被排除的远端路径不落地、不记状态。

### 4.5 路径安全 `plugin/src/sync/paths.ts`

`isSafeVaultPath(p)`：非空；无 NUL；不以 `/` 开头；无反斜杠；无盘符 `^[A-Za-z]:`；按 `/` 分段后每段非空、非 `.`、非 `..`（拒绝连续 `//`）；总长 ≤ 1024。manifest.path 不满足 → 该文件计入报告错误并跳过（不落盘）。另提供 `parentDirs(path)`。

### 4.6 Vault IO `plugin/src/sync/vaultIo.ts`

引擎不直接依赖 obsidian，注入接口：

```ts
export interface DirEntry { path: string; size: number; mtimeMs: number }
export interface VaultIo {
  list(): Promise<DirEntry[]>;                         // 递归，路径相对 vault、'/' 分隔，含 .obsidian
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<Uint8Array>;
  write(path: string, bytes: Uint8Array): Promise<void>;   // 自动建父目录
  remove(path: string): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  stat(path: string): Promise<DirEntry | null>;
}
```

- Obsidian 实现 `createObsidianVaultIo(app)`：列出用 `adapter.list` 递归（含 `.obsidian`）；读写对 vault 索引里存在的 `TFile` 走 `vault.readBinary/modifyBinary/createBinary`（保持 Obsidian 索引刷新），其余（`.obsidian/` 下文件）走 `adapter.readBinary/writeBinary`；建目录 `adapter.mkdir`（先 `exists`）；删除 `TFile` 用 `vault.trash(file, true)`（失败回退 `vault.delete`），非索引文件 `adapter.remove`。
- `Uint8Array` 转 `ArrayBuffer` 时用 `bytes.buffer.slice(byteOffset, byteOffset + byteLength)`（不传整 buffer）。

### 4.7 同步引擎 `plugin/src/sync/engine.ts`

依赖注入：`api`（HubClient 子集）、`vaultIo`、`vaultId`、`deviceId`、`deviceShortName`、`vaultDir`、`subkeys`、`excludes`、`newUuid?`、`now?`（默认 `crypto.randomUUID` / `Date.now`）。

`syncOnce(): Promise<SyncReport>`，`SyncReport = { uploaded, downloaded, deletedLocal, deletedRemote, conflicts: {path, reason}[], skipped: {path, reason}[] }`：

**阶段 A：远端 → 本地（快进）**
1. `state = loadState() ?? default`；`remote = api.listFiles()`。
2. 对每个 `{fileId, heads}`：
   - `heads.length > 1` → 冲突（`path` 未知，用 fileId 占位，`reason:'multiple_heads'`）跳过。
   - `head = heads[0]`；`st = state.files[fileId]` 且 `st.rev === head.revId` → 无远端变化，跳过（本地改动留给阶段 B）。
   - 否则 `getBlob(head.manifestBlobId)` → `decryptBlob(manifestKey, aadFor('manifest', vaultId, manifestBlobId))` → `parseManifest`（校验 `v===1`、字段类型、`isSafeVaultPath`）。收集可解密 `manifest.path` 入 `remoteKnownPaths`；被排除路径跳过。
   - `st` 不存在：`deleted` → 跳过；`vaultIo.exists(path)` 为真 → 冲突 `path_occupied`；否则下载内容（见下）→ `vaultIo.write` → 状态入 `{path, rev: head.revId, hash: manifest.contentHash, size, mtimeMs: now}`；`downloaded++`。
   - `st` 存在：
     - `deleted`：本地内容 `hash === st.hash`（或文件已不存在）→ `vaultIo.remove(st.path)`、删状态条目、`deletedLocal++`；否则冲突 `delete_vs_modify`。
     - 非删除：本地文件缺失或当前 hash ≠ `st.hash` → 冲突 `remote_changed_while_local_dirty`；否则快进：`path` 变了先 `rename`（目标存在 → 冲突）；下载并 `write`；更新状态；`downloaded++`。
   - 每处理完一个文件 `saveState()`。

**阶段 B：本地 → 远端（上传）**
3. `entries = vaultIo.list()`，去掉排除路径；`stateByPath` 由 `state.files` 反转得到。
4. 对每个本地文件：
   - 有状态：`mtimeMs/size` 与状态相同 → 跳过（快筛）；否则读文件算 `contentHash`；`hash === st.hash` → 只更新 `mtimeMs`；否则远端 head（阶段 A 已取）`revId !== st.rev` → 冲突 `remote_ahead`；否则 `uploadRevision({fileId: st.fileId, parent: st.rev, path, bytes, hash})` → 更新状态；`uploaded++`。
   - 无状态（本地新文件）：读文件算 hash；`remoteKnownPaths` 或 `stateByPath` 已有该 path → 冲突 `path_collision`；否则 `fileId = newUuid()`，`uploadRevision({fileId, parent: null, ...})` → 写状态；`uploaded++`。
   - 每个文件后 `saveState()`。
5. 本地删除：状态里有、本地文件已不在：`head.revId !== st.rev` → 冲突 `remote_changed_while_local_deleted`；否则 `uploadRevision({fileId, parent: st.rev, path, deleted: true})`，删状态条目；`deletedRemote++`；`saveState()`。

**上传单文件 `uploadRevision`**
1. `bytes` → `blobId = blobIdFor(bytes, blobIdKey)`。
2. `headBlob(blobId)` 不存在 → `encryptBlob(bytes, contentKey, aadFor('blob', vaultId, blobId))` → `putBlob`（已存在则复用）。
3. manifest 明文 JSON：`{v:1, path, kind, size, contentHash, chunks:[{blobId, size}], deleted, mtime}`；`manifestBlobId = blobIdFor(manifestUtf8, blobIdKey)`；加密（manifestKey + manifest AAD）→ `putBlob`。
4. `revId = newUuid()`；`putRevision({revId, fileId, parents: parent ? [parent] : [], blobId: deleted ? null : blobId, manifestBlobId, ciphertextBytes: deleted ? 0 : contentFrame.length})`。
5. `kind`：扩展名小写 ∈ `{md, txt, json, canvas, css, js, ts, html, xml, yaml, yml, csv, toml, ini}` → `text`，否则 `binary`。

**下载校验 `downloadContent(manifest, head)`**：M2 要求 `chunks.length === 1` 且 `chunks[0].blobId === head.blobId`；`getBlob(head.blobId)` → 解密（contentKey + blob AAD）→ 校验 `blobIdFor(明文) === head.blobId`、`len === manifest.size`、`contentHash === manifest.contentHash`，任一不符记 `skipped` 并跳过该文件。

**失败语义**：单个文件解密/校验/路径失败 → 记 `skipped`，继续其他文件；网络错误向上抛（`self.busy=false` 由调用方处理）；状态文件损坏 → 抛错拒绝同步。

### 4.8 主进程接线 `plugin/src/main.ts`、`settings.ts`、`status.ts`

- `status.ts`：`ConnectionInput` 增加 `syncing?: boolean`，`connectionState` 优先级 busy→syncing→…，文案「同步中…」（tone `busy`）。补测试。
- `main.ts`：
  - 新增 `private syncing = false`；`syncNow()`：未解锁 → 现有提示并 `connectAndUnlock()`；`syncing` 防重入；`syncing=true` 刷新状态；构造 `SyncEngine`（`subkeys` 必需、`vaultId/deviceId` 来自 settings、`deviceShortName = deviceShortNameOf(settings.deviceName, settings.deviceId)`、`vaultDir = this.manifest.dir ?? '.obsidian/plugins/obsremote'`、`excludes = parseExcludes(settings.excludePatterns)` + `DEFAULT_EXCLUDES`、`api = new HubClient(settings.hubUrl, obsidianTransport, settings.deviceToken, obsidianBinaryTransport)`）→ `await engine.syncOnce()` → Notice 报告（`同步完成：上传 N · 下载 M · 本地删除 K · 远端删除 W`；有冲突时追加「N 个文件存在冲突，已在 M4 处理」并列出前几条路径）；`finally` 复位、刷新状态与设置页。
  - 锁定/解除配对时保留现有行为（引擎每次按需构造，不缓存）。
- `settings.ts`：去掉「立即同步」占位（`setDisabled(true)`/tooltip「同步引擎将在 M2 实现」）→ 启用按钮，`onClick` 调 `plugin.syncNow()`，禁用条件为 `!unlocked || busy || syncing`；状态卡片同步中显示「同步中…」。
- 启动时不自动同步、不注册文件事件（M3）；命令/ribbon 已有。

### 4.9 插件测试清单（vitest，全纯函数 / Fake）

- `aead.test.ts`：contentHash/blobId 确定性；加解密往返；篡改密文、错 AAD、错 key、坏帧头 → 抛错。
- `exclude.test.ts`：默认规则；`**` 跨目录、`*` 不跨目录、结尾 `/` 目录前缀；行/逗号解析；`\` 归一。
- `paths.test.ts`：合法/非法路径表（`../x`、`/x`、`C:/x`、`a//b`、NUL、超长）。
- `state.test.ts`：不存在 → null；读写往返；损坏 JSON → 抛错；短设备名。
- `engine.test.ts`（FakeVaultIo + FakeHubApi 内存实现，可注入失败）：
  1. 首次同步上传全部文件（排除项跳过、manifest 可解密、`parents=[]`）；
  2. 二次同步无变化 → 0 上传；
  3. 改文件 → 新修订 `parents=[旧 rev]`；
  4. 删文件 → `deleted` manifest、`blobId=null`、状态删条目；
  5. 远端新文件 → 下载落地入状态；
  6. 远端删除 → 本地删除；本地已改 → 冲突且文件保留；
  7. 本地改 + 远端前进 → 冲突、不覆盖本地；
  8. 排除路径不落地；
  9. 上传中途失败 → 抛错，状态不出现「已上传」假记录；
  10. `path_collision`。
- `api.test.ts` 扩展：`listFiles/listRevisions/putBlob/getBlob/headBlob/putRevision` 正常与 401/403/404/413 映射；二进制传输。
- `status.test.ts`：`syncing` 文案。

## 5. 错误语义与恢复

| 场景 | 行为 |
|---|---|
| 断网/超时 | `syncOnce` 抛 `HubApiError(0,'network')` → Notice「同步失败：…」；已完成的文件操作已落盘，重试收敛 |
| blob 已上传、修订 POST 失败 | 下次重试：`headBlob` 命中复用；同一文件内容 hash 未变 → 生成新 `revId`（极端情况产生重复修订，M4 合并收敛；文档注明） |
| 远端 manifest/blob 缺失 | 记 `skipped`（`manifest_missing`/`blob_missing`），其他文件继续 |
| 状态文件损坏 | 抛错拒绝同步，不自动重建（避免把远端当新文件） |
| 多 head / 双向修改 | 记 `conflicts`，本地文件不动；Notice 列出路径 |
| 本地状态文件被删 | M2 已知限制：需手动处理（本地文件会被判 `path_collision` 不覆盖）；M3 全量对账解决 |

## 6. M2 已知限制

- 只手动同步；无文件事件监听、无 WS、无 `/events` 接口（M3）。
- 多设备并发：只报告冲突，不合并（M4）。
- 无历史界面（M5）。
- `chunks` 恒为 1 个整文件块（CDC 分块后续）。
- 无本地密文缓存：快进/新设备下载每个 blob 都走网络。
- `admin blobs prune`（DB 已删但物理文件删除失败的残留清理）列入 backlog。

## 7. 实现拆分（建议的提交顺序，每步测试/构建全绿再提交，squash 合 develop）

| 步骤 | 内容 | 验证 |
|---|---|---|
| S1 | `hub/internal/blob` + 测试 | `go test ./internal/blob` |
| S2 | store 同步方法、GC 保护期与返回列表、`blob_grace_hours` 配置 + 测试 | `go test ./internal/store ./internal/config` |
| S3 | httpapi 六个路由与校验 + 测试 | `go test ./internal/httpapi` |
| S4 | main.go / admin 接线（blob、GC 物理清理、vault delete）+ 测试 | `go test ./...`、`go vet` |
| S5 | plugin `crypto/aead.ts` + 测试 | `npm test` |
| S6 | plugin `remote/api.ts` 扩展、二进制传输 + 测试 | `npm test` |
| S7 | `sync/exclude.ts`、`sync/paths.ts`、`sync/state.ts`、`sync/vaultIo.ts` + 测试 | `npm test` |
| S8 | `sync/engine.ts` + 测试 | `npm test`（engine 用例） |
| S9 | main/settings/status 接线 + 构建 | `npm run typecheck && npm test && npm run build` |
| S10 | README（含手动验收步骤）、design.md 链接、端到端手测（本地 Hub + 两个测试库） | 手动 A1–A7 |

## 8. 待用户确认的决策点（每项带推荐）

| 编号 | 决策 | 推荐 | 备选 |
|---|---|---|---|
| D1 | blob AAD 改为 `obsremote:v1:<role>:<vaultId>:<blobId>`（`blob_id` 由明文 keyed-hash 得） | 采用（§2.1；保持跨修订去重） | 保留原设计（AAD 含 rev/file → 每修订不同 blob_id，失去去重） |
| D2 | `rev_id` 客户端生成 UUID，`POST /revisions` 幂等 | 采用（§2.2） | 服务端生成（重试可能重复修订） |
| D3 | 删除修订 `blobId=null`、`ciphertextBytes=0` | 采用（§2.3） | 删除也上传空 blob |
| D4 | `events` 行在 M2 的修订创建时写入 | 采用（§2.5） | M3 再补写 |
| D5 | GC 孤儿 blob 保护期 24h（`retention.blob_grace_hours`，默认 24） | 采用（§2.4） | 保护期 0（现状，存在并发误删） |
| D6 | 文本/二进制 `kind` 用小扩展名白名单 | 采用（§4.7） | 尝试 UTF-8 解码判定（成本高、易误判） |
| D7 | 状态文件损坏时拒绝同步、不自动重建 | 采用（§5） | 自动重置并按远端重建（可能产生 path_collision） |
| D8 | M2 冲突只报告、不合并 | 采用（沿用里程碑计划） | M2 就做 diff3 合并（扩大范围） |
| D9 | 上传 blob 前先 `HEAD` 判存在再 `PUT` | 采用（省流量；PUT 仍幂等兜底） | 直接 `PUT`（简单但多传数据） |
| D10 | 远端「未变」判定用 `state.rev === head.revId`，跳过拉 manifest | 采用 | 每次拉 manifest 解密对比（流量/解密开销） |

## 9. 实施记录（已完成）

- Hub：`hub/internal/blob`（按 `<vault>/<blob_id[:2]>/<blob_id>` 分片、临时文件+rename 原子写、`sync.Mutex` 防并发重复创建）、`store/store_sync.go`（`UpsertBlob`、`CreateRevision` 事务与幂等重放、`ListFileHeads`、`ListRevisions`）、`store/store_gc.go`（`GC` 额外返回孤儿 blob 文件列表，`retention.blob_grace_hours` 默认 24）、`httpapi/sync.go`（`PUT/GET/HEAD /blobs/:id`、`GET /files`、`POST/GET /revisions`、`/files` 与 `/revisions` 鉴权与 vault 校验）、`admin gc` 清理 blob 文件、`config` 新增 `blob_grace_hours`；测试覆盖编码/持久化、并发 PUT、单次与过期配对码、409 冲突、blob 孤儿保护期。
- 插件：`crypto/aead.ts`（XChaCha20-Poly1305 blob/密钥包裹封解、AAD 绑定、随机数校验）、`remote/api.ts` 增加 `headBlob/getBlob/putBlob`（二进制）与 `getFiles/putRevision/getRevisions`、`remote/obsidianTransport.ts` 用 `requestUrl` 二进制收发、`sync/{exclude,paths,state,aead,engine,vaultIo}.ts`、手动同步接线（设置页按钮/命令/状态栏「同步中…」）、`tests/{aead,api-sync,engine,exclude,paths,state}.test.ts`（共 99 测试通过）。
- 与设计的差异：`globToRegExp` 中 `**/` 匹配零层目录（`**/x` 同时匹配 `x` 与 `a/x`），`dir/**` 仍要求至少一层；下载校验同时核对 `blobId`、明文长度与 `contentHash`；状态文件以临时文件写入后替换（原子写）。
- 尚未实现（后续里程碑）：M3 自动同步（事件监听与去抖）、M4 冲突合并与冲突副本、多块修订上传（遇到 `chunks.length !== 1` 时跳过并报告 `unsupported_chunks`）。（后续均已实现：M3/M4 见对应设计文档，多块上传见 [docs/cdc-design.md](./cdc-design.md)。）
