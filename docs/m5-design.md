# M5 版本历史与回滚详细设计

- 状态：待确认（2026-12-30）；决策点见 §9，均带推荐值。
- 依据：`docs/design.md` §5.7（历史与回滚）/ §6.2（状态文件）/ §12（里程碑）；现有实现：Hub `hub/internal/store/store_sync.go`（`ListFileHeads`、`ListRevisions`）、`hub/internal/httpapi/sync.go`（`GET /files`、`GET /revisions`）；插件 `plugin/src/remote/api.ts`（`listFiles`、`listRevisions`、`getBlob`）、`plugin/src/sync/engine.ts`（`loadManifest` / `downloadContent` / `uploadRevision` 私有）、`plugin/src/sync/state.ts`（`state.files` 以 `file_id` 为键）、`plugin/src/main.ts`（命令与调度器）、`plugin/src/ui/*Modal.ts`。
- 结论先行：**M5 只改插件端**（1 个纯函数模块 + 引擎上 3 个公开方法 + 1 个历史 Modal + 命令/右键接线 + 样式），**Hub 不需要新接口、新表、新迁移**：历史列表用现有 `GET /revisions?file_id=&limit=&before=`，内容用现有 `GET /blob`，回滚就是「带 `parents=[当前全部 heads]` 的新修订」，保留策略 GC 与 `admin gc` 已实现。

## 1. 目标与验收标准

目标：用户能在 Obsidian 里查看任意已同步文件的历史版本（时间、大小、设备、路径变化、删除标记），预览文本内容，并把某个历史版本恢复为一次新修订（可回滚，历史不丢失）。

| 编号 | 场景 | 期望 |
|---|---|---|
| A1 | 当前文件历史列表 | 右键文件或命令面板「查看文件历史」打开 Modal，显示该 `file_id` 的修订（seq 倒序）。每行：本地时间 `YYYY-MM-DD HH:mm`、大小、设备短 ID（本机标「本机」）、路径（与当前不同则标「原路径 <path>」）、标记（当前 / 删除 / 不可用）。 |
| A2 | 分页 | 每页 20 条，底部「加载更多」以 `before=最后一条的 seq` 拉下一页；到末尾隐藏。 |
| A3 | 预览 | 点击行显示该版本内容（文本只读等宽、不渲染 Markdown；二进制只显示大小）；分块内容逐块校验（复用现有下载语义）；内容不可用则提示并禁用恢复。 |
| A4 | 恢复 | 选中可用且非删除的版本点「恢复此版本」→ 确认弹窗 → 旧内容作为新修订上传（同一 `file_id`，`parents` = 当前全部 heads），写本地文件、更新状态、触发一次同步让其他设备收敛。 |
| A5 | 已删除文件 | 命令「查看已删除文件的历史」列出 head 为墓碑的已同步文件，可打开历史并恢复其中的非删除版本（本地重新落盘）。 |
| A6 | 收敛与幂等 | 恢复后再 `syncOnce()` 不产生多余上传；其他设备同步后拿到恢复后的内容；重复同步到不动点。 |
| A7 | 本地有未同步修改 | 确认弹窗额外警告「本地未同步修改将被覆盖（历史保留）」，确认才执行恢复。 |
| A8 | 保留策略 | 已被 GC 的版本标「不可用（已过期）」，不可预览/不可恢复；最新 head 恒可用。 |
| A9 | 状态与错误 | 未解锁时入口提示先解锁、不发请求；离线/401/403/404 等错误在 Modal 内显示并可重试。 |
| A10 | 回归 | 现有 185 个测试保持通过；`npm run typecheck`、`npm run build` 全绿；新增测试覆盖模型与引擎恢复逻辑。 |

非目标（见 §7）：删除历史版本、版本 diff 对比、整库按时间点回滚、跨文件事务、移动端 UI。

## 2. 对总体设计（design.md）的修正与补充

1. **§5.7「回滚 = 用旧修订内容重新提交新修订（`parents=[当前 head]`）」细化为 `parents = 该 file_id 当前全部 heads`**：多 head 并存时（M4 语义）全部作为父；恢复后下一轮同步按 M4 多 head 规则收敛。若只有 1 个 head，等价于原表述。
2. **§5.7 恢复目标路径**：恢复到该文件**当前 head 的 `manifest.path`**（若 head 已删除则用所选历史版本的 `path`）。历史里的旧路径只展示不回退，避免「旧名复活」和意外重命名。
3. **§6.2 状态文件不新增字段**（仍 `schema: 1`）：恢复只更新对应 `file_id` 的 `FileState`（path/rev/hash/size/mtimeMs），不引入 schema 迁移。
4. **§5.7「界面展示在 Modal 中」**：本文 §4.4 明确 Modal 结构、行字段、预览与恢复按钮。
5. **历史元数据（时间、大小、路径、删除标记）服务端不存明文**：每条修订都要客户端用 `manifestBlobId` 拉 manifest blob 并解密，因此「加载一页 = 1 次 /revisions + N 次 manifest getBlob + 解密」。每页 20 条在本地 Hub 上 < 1 s，可接受；不为此改 Hub 接口。

## 3. 现状（代码依据）

| 能力 | 位置 | 现状 |
|---|---|---|
| 修订历史分页 | `hub/internal/httpapi/sync.go:206` `handleListRevisions` → `store.ListRevisions` | `GET /revisions?file_id=&limit=&before=`，seq 降序；limit 默认 50、上限 200；`before` 为该 seq 之前的游标；返回 `RevisionInfo`（无 path/size/deleted 明文） |
| 每个文件的 heads | `hub/internal/store/store_sync.go:312` `ListFileHeads` / `GET /files` | 每个 `file_id` 的全部 head（含墓碑），按 seq 升序；无 path 字段 |
| 内容读取 | `plugin/src/remote/api.ts` `getBlob`；`plugin/src/sync/engine.ts` `downloadContent`（私有） | 支持单 blob 与 CDC 分块（逐块校验、`chunk_missing`/`chunk_corrupt` 等 reason） |
| manifest 读取 | `engine.ts` `loadManifest(manifestBlobId)`（私有） | 解密 + `parseManifest` 校验，失败返回 reason `manifest_missing` / `manifest_invalid` |
| 上传新修订 | `engine.ts` `uploadRevision`（私有） | 传入 `parents`，生成 manifest/chunks、加密上传 blob、`putRevision`；随后写本地文件与 `state.files[fileId]` |
| 状态 | `plugin/src/sync/state.ts` | `SyncState.files` 以 `file_id` 为键：`{ path, rev, hash, size, mtimeMs }`；`loadState`/`saveState` |
| 命令与入口 | `plugin/src/main.ts` | 已有 `addCommand`（sync-now/connect-and-unlock/lock）、`addRibbonIcon`；`isUnlocked()`、`connectAndUnlock()`、`syncNow()`、`scheduler.notifyLocal(immediate)` |
| 确认弹窗 | `plugin/src/ui/confirmModal.ts` `confirmAction(app, {title, body, cta, danger})` | 可直接复用（M4/M1 用） |
| 保留策略 | `hub/internal/store/store_gc.go` | `window_days=30`、`max_revisions_per_file=50`，head 恒保留；`admin gc` 与每日任务执行 |

## 4. 插件端设计

### 4.1 模块与文件改动

新增：

- `plugin/src/history/model.ts`（纯函数，无 obsidian 依赖，vitest 直测）：
  - `interface HistoryEntry { revId; fileId; deviceId; deviceShort; isLocalDevice; createdAt; seq; size; path; pathChanged; deleted; current; available; manifestError?: string; parents; blobId; manifestBlobId; ciphertextBytes }`
  - `buildHistoryEntry(rev, manifest, { heads, localDeviceId, currentPath? }): HistoryEntry`
  - `buildUnavailableEntry(rev, { heads, localDeviceId, currentPath? }, reason): HistoryEntry`（manifest 拉取/解密失败时 `available=false`、`manifestError=reason`，其余字段来自 rev）
  - `formatTime(ms)`（本地时区 `YYYY-MM-DD HH:mm`，补零）、`formatSize(bytes)`（`B / KiB / MiB / GiB`，保留 1 位小数）、`shortDevice(deviceId)`（前 8 位，空→`未知`）
  - `nextCursor(revs)` / `pageHasMore(revs, limit)`（不足 limit 即到底）
- `plugin/src/ui/historyModal.ts`：`class HistoryModal extends Modal`，`static open(app, engine, fileId, title, currentPath?)`；布局见 §4.4。
- 可选 `plugin/src/ui/deletedFilesModal.ts`：已删除文件选择列表（D1 推荐做）。

修改：

- `plugin/src/sync/engine.ts`：新增 3 个公开方法（§4.3），复用现有私有 `loadManifest` / `downloadContent` / `uploadRevision` 与 `loadState` / `saveState`（不改现有同步流程）。
- `plugin/src/main.ts`：注册命令与 `file-menu` 事件、入口的解锁检查、恢复成功后触发同步与刷新。需要时在 `onload` 里保存 `this.engine` 引用（当前 `syncNow()` 内构造引擎，需改为可复用或把恢复后的刷新做成回调）。
- `plugin/styles.css`：`.obsremote-history-*` 样式（行、选中态、预览 `<pre>`、徽标、按钮）。
- `plugin/tests/`：`history-model.test.ts` 新增；`engine.test.ts` 的 `FakeHubApi` 需复用（复制到新测试文件或抽成 helper）。

### 4.2 历史模型的纯函数规则

- `current`：`heads.some(h => h.revId === rev.revId)`（当前 head，含墓碑）。
- `deleted`：`manifest.deleted`；`available`：manifest 成功解密并通过 `parseManifest`。
- `pathChanged`：`currentPath !== undefined && manifest.path !== currentPath`。
- `isLocalDevice`：`deviceId === localDeviceId`，界面显示「本机」而不显示短 ID。
- `deviceShort`：`deviceId.slice(0, 8)`（Hub 只返回 deviceId，没有设备名；与 vault id 短展示一致）。
- `formatSize`：0 → `0 B`；`< 1024` → `n B`；否则 `KiB/MiB/GiB` 取 1 位小数。
- `nextCursor`：条目按 seq 降序 → 最后一条的 seq；空页 → `null`。

### 4.3 SyncEngine 公开方法（D5 推荐）

```ts
interface HistoryPage { entries: HistoryEntry[]; nextBefore: number | null; }

listHistory(fileId, opts?: { limit?: number; before?: number; currentPath?: string }): Promise<HistoryPage>
  // 1) api.listRevisions(vaultId, fileId, {limit: opts.limit ?? 20, before})
  // 2) api.listFiles(vaultId) 找该 fileId 的 heads（找不到则 heads=[]）
  // 3) 对每条 rev 调 loadManifest(rev.manifestBlobId)：成功→parseManifest→buildHistoryEntry；失败→buildUnavailableEntry
  // 4) nextBefore = 本页满 limit 时最后一条的 seq，否则 null
  // manifest 拉取用受限并发（≤4）避免一次开 20 个请求

readVersion(rev, manifest): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; reason: string }>
  // 复用 downloadContent(manifest, rev)：单 blob 或 CDC 逐块校验；
  // reason 沿用：blob_missing / chunk_missing / decrypt_failed / integrity_mismatch / manifest_missing 等

restoreVersion(input: {
  fileId: string;
  rev: RevisionInfo;          // 要恢复的历史修订（非删除）
  manifest: Manifest;         // 已解密的该修订 manifest
  targetPath: string;         // 目标路径（当前 head 的 path；head 已删除用历�� path）
  heads: RevisionInfo[];      // 该 fileId 当前全部 heads
}): Promise<{ ok: true; revId: string; path: string } | { ok: false; reason: string }>
  // 1) readVersion → bytes（失败直接返回 reason，不动本地/状态）
  // 2) 新 manifest 在上传流程中重建：path=targetPath、kind/size/contentHash 来自本次 bytes、deleted=false、mtime=now
  //    （复用 uploadRevision，让它按现有规则切块/加密/带 chunkBlobIds）
  // 3) uploadRevision 的 parents = heads.map(h => h.revId)（无 heads 时用 state.files[fileId]?.rev；都没有则 []）
  // 4) vaultIo.write(targetPath, bytes)；更新 state.files[fileId] = { path: targetPath, rev: newRevId, hash: contentHash(bytes), size, mtimeMs: 写后 stat 或 now }；saveState
  // 5) 顺序固定为「先上传 → 再写本地 → 最后写状态」：任一步失败后，下一轮同步都能按 M4 规则收敛，不丢内容
```

- `uploadRevision` 现在接收 `parents: string[]` 参数；恢复时直接传 heads 即可（细节在实现时对照 `engine.ts` 的 `uploadRevision` 签名确认）。
- 不改 `SyncReport` 结构（恢复本身不经 `syncOnce`；由调用方在恢复后触发 `notifyLocal(true)` 或 `flushNow()`）。

### 4.4 历史 Modal 布局与交互

- Modal：`titleEl` 文案 `历史：<currentPath 或末条 path>`（`modalEl.addClass('obsremote-modal')`，复用现有弹窗样式）。
- 列表区（左/上）：每条行
  - 主行：`2026-12-30 14:05 · 12.3 KiB · 本机 · 当前` / `… · dev-a3f1 · 原路径 notes/old.md` / `… · 删除`
  - 徽标：当前（`obsremote-badge-current`）、删除（`obsremote-badge-deleted`）、不可用（`obsremote-badge-unavailable`，title=manifestError）
  - 不可用与删除行可选中查看提示，但「恢复」按钮禁用。
- 预览区：选中行后异步 `readVersion`；文本 → `pre.obsremote-history-preview`（`textContent` 赋值，不解析 HTML/Markdown）；二进制 → 提示「二进制文件，大小 X，无法预览」；加载中/失败（含原因）文案。
- 底部：`加载更多`（`nextBefore !== null` 时显示）、`重试`（加载失败时）、关闭。
- 恢复流程：`恢复此版本` → `confirmAction`（title「恢复历史版本」，body 含时间/大小 + 若 dirty 追加警告）→ 调 `restoreVersion` → 成功 Notice「已恢复为 <时间> 的版本」、关闭并触发同步；失败 Notice 原因。
- Modal 状态字段：`entries`、`nextBefore`、`selectedRevId`、`preview`（idle/loading/ok/error）、`busy`、`dirty`（打开时算一次：目标路径本地文件 hash ≠ state.files[fileId].hash，或路径与 state 不同）。

### 4.5 入口与命令（D1 推荐）

- 命令 `obsremote: 查看当前文件历史`：取 `app.workspace.getActiveFile()`；沿 `state.files` 反向查 `path === activePath` 的 `file_id`（状态以 file_id 为键）；找不到时可选退化：拉 `/files` 逐 head 解 manifest 匹配 path（仅在找不到时做一次，失败就 Notice「该文件尚未同步」）。插件自身目录与排除路径直接提示无历史。
- 右键菜单：`app.workspace.on('file-menu', (menu, file) => …)`：仅 `file instanceof TFile`、已解锁、能找到 fileId 时添加「查看同步历史」（icon `history`）；未同步文件不显示该项（或显示但点击提示）。
- 命令 `obsremote: 查看已删除文件的历史`：`api.listFiles` → 对每个 file 的 heads 调 `loadManifest` → 全部 head 都 `deleted` 的文件进入选择列表（显示最后一次 path + 时间）→ 选中后打开 `HistoryModal`（`currentPath = 最后 path`，目标路径用所选版本 path）。
- 入口统一先检查 `isUnlocked()`；未解锁直接提示「请先解锁（或先连接并解锁）」。
- 设置页（可选）：状态卡片下加一行「历史与恢复」说明 + 按钮「查看已删除文件的历史」；不做也能用命令。

### 4.6 恢复语义细节

- 恢复不删除任何旧修订：旧内容仍在历史里，可再次恢复；恢复 = 追加新修订。
- `parents = 当前全部 heads`：若其他 head 尚未被处理，下一轮同步走 M4 多 head 归并，最终单 head 收敛。
- 目标路径（D3）：有非删除 head → 用其 `manifest.path`；全部 head 删除 → 用所选历史版本的 `path`。若所选版本原路径与目标路径不同，新修订 `manifest.path` 写目标路径（内容恢复，路径不回退）。
- 若目标路径正被另一个已跟踪的 `file_id` 占用（状态里另一个 fileId 的 path 等于目标路径）：拒绝恢复并提示（避免洗掉别的文件状态）；此情况极少。
- 本地有未同步修改（dirty）：确认弹窗明确警告覆盖，确认后覆盖本地；历史仍保留该修改前的已同步版本（未同步的本地内容会被覆盖，提示足够明确）。
- 写本地成功但状态保存失败 / 上传成功但写本地失败：都留给下一轮同步按 M4 规则收敛（不产生丢内容的路径）。
- 恢复与 GC 竞态：`readVersion` 失败（blob 被 GC）→ 提示「该版本内容已被保留策略清理，无法恢复」，不改本地与状态。
- 恢复不需要 Hub 权限或密钥变更（VDK 已在内存）。

### 4.7 错误与边界

- 空历史（新文件只有 1 条）：显示 1 行「当前」；无「加载更多」。
- 全部版本 `unavailable`：提示「历史版本内容不可用（可能已被保留策略清理）」。
- 未解锁 / 网络失败 / 401 / 403 / 404：Modal 内错误文案与「重试」；不抛到控制台未捕获。
- Hub 返回 `revisions=[]`（未知 file_id 或已过期）：显示「没有历史记录」。
- 大文件预览：文本直接显示（滚动），二进制不预览；`readVersion` 对分块逐块校验，缺块/篡改按现有 reason 提示。

## 5. 服务端：不改

- 复用：`GET /files`、`GET /revisions?file_id=&limit=&before=`、`GET /blob/:blob_id`、`PUT /blob`、`POST /revisions`。
- 不需要新接口/新表/迁移：历史元数据（path/size/deleted）是 manifest 明文，由客户端解密；服务端只存 DAG 与 blob。
- 保留策略与 GC 已有（`design.md` §7.2、`admin gc`、每日任务）；M5 只读取与追加。

## 6. 安全与隐私

- 历史全部在客户端解密（VDK 派生子密钥，与同步一致）；明文只在内存（预览），不落盘缓存。
- 预览用 `textContent`，绝不 `innerHTML` 渲染 vault 内容。
- 恢复上传走现有加密流程；Hub 访问日志不记录正文（已确认 `observability.go` 只记方法/路由/状态码/耗时等）。
- Modal 不显示口令/令牌；设备只显示短 ID 与「本机」。

## 7. 非目标

- 删除/清理历史（由服务端保留策略决定；客户端只读）。
- 版本 diff 对比、按时间点整库回滚、跨文件原子恢复。
- 历史版本改名/移动（只恢复内容与当前路径）。
- 移动端 UI 与已删除文件回收站管理。

## 8. 实现拆分（建议）

| 切片 | 内容 | 测试 |
|---|---|---|
| S1 | `plugin/src/history/model.ts` | `tests/history-model.test.ts`：字段推导、pathChanged/deleted/current/unavailable、`formatTime/formatSize/shortDevice`、`nextCursor/pageHasMore` |
| S2 | `engine.ts` 新增 `listHistory/readVersion/restoreVersion`（复用私有 helper） | `tests/engine-history.test.ts`（FakeHubApi + 内存 VaultIo）：分页与 before 游标、manifest 失败→unavailable、readVersion 文本/二进制/缺块、restore 的 parents/新 manifest.path/本地写入/状态更新/上游失败不改本地、dirty 判定 |
| S3 | `ui/historyModal.ts` + `styles.css`（可选 `deletedFilesModal.ts`） | 手动验证（DOM 交互不写单测；纯逻辑已由 S1/S2 覆盖） |
| S4 | `main.ts` 命令、右键菜单、解锁检查、恢复后触发同步、settings 说明 | 手动验证 |
| S5 | 文档（`design.md` §5.7/§12/README）+ `.dev/m5-acceptance.ts` 端到端 | 脚本：A 上传 v1/v2/v3 → B 查看历史并恢复 v1 → A 收敛为 v1 内容；删除后恢复 |

## 9. 决策点（已确认，均按推荐实施）

| 编号 | 问题 | 推荐 | 备选 |
|---|---|---|---|
| D1 | 历史入口 | 命令（当前文件）+ 文件右键菜单 + 命令（已删除文件历史）+ 设置页「查看已删除文件的历史」按钮 | 只做命令面板（少交互发现性）；或只做右键 |
| D2 | 历史行字段 | 时间/大小/设备短 ID（本机标「本机」）/路径变化/删除/当前/不可用 | 只显示时间与大小（信息少，难分辨） |
| D3 | 恢复目标路径 | 当前 head 的 `manifest.path`（head 已删除则用所选版本 `path`） | 恢复到所选版本原路径（会复活旧路径、可能与现路径冲突） |
| D4 | 恢复的 parents | 当前全部 heads（与 M4 多 head 收敛一致） | 仅当前最大 seq 的 head |
| D5 | 实现位置 | 直接加在 `SyncEngine`（复用 `loadManifest`/`downloadContent`/`uploadRevision`，不暴露私有 helper 面） | 独立 `HistoryService` 复制加密流程（重复且易漂移） |
| D6 | 恢复后是否立即同步 | 恢复方法只做上传+本地+状态；由 `main` 成功后 `notifyLocal(true)` / `flushNow()` 触发一轮同步收敛 | 不自动，等用户手动同步 |
| D7 | 预览方式 | 文本原文只读等宽（`textContent`，不渲染 Markdown）；二进制不预览 | Markdown 渲染（引入渲染安全与依赖）；base64 十六进制转储 |
| D8 | 设备显示 | `deviceId` 前 8 位，本机标「本机」（Hub 无设备名） | 显示完整 deviceId（太长） |
| D9 | 删除版本能否恢复 | 删除修订（墓碑）不可作为恢复来源、按钮禁用；找回已删除文件用删除前最近的**非删除**历史版本 | 允许恢复墓碑（没有内容，无意义） |
| D10 | 已删除文件列表来源 | `/files` + 解密各 head manifest 得到（无新接口）；仅在该命令打开时做 | 服务端新增接口（增加明文/密钥面，不必要） |

## 10. 实施记录

| 切片 | 结果 |
|---|---|
| S1 | `plugin/src/history/model.ts`：`buildHistoryEntry`/`buildUnavailableEntry`/`formatTime`/`formatSize`/`shortDevice`/`nextCursor`/`pageHasMore`；`tests/history-model.test.ts` 13 例（提交 `c0a263a`） |
| S2 | `engine.ts`：`listHistory`（分页 20 条，每页临时解密 manifest）、`readVersion`（复用 manifest 解密与分块校验下载，失败返回原因）、`restoreVersion`（`parents=全部 heads`、`manifest.path` 用目标路径、本地写+状态更新，上游失败不改本地）；`tests/engine-history.test.ts`（提交 `9eadbf7`） |
| S3 | `ui/historyModal.ts`（分页、行徽标、只读文本预览、恢复确认与失败原因）、`ui/deletedFilesModal.ts`、`styles.css` 历史弹窗样式；`engine.ts` 增加界面辅助 `heads` 返回、`readHistoryVersion`/`restoreHistoryVersion`/`isHistoryTargetDirty`/`listDeletedFiles`/`findFileByPath`（提交 `c3ec4e8`） |
| S4 | `main.ts`：命令「查看当前文件历史」「查看已删除文件」、文件右键菜单「查看版本历史」、解锁/同步中保护、恢复后 `syncNow()` 收敛；`settings.ts` 版本历史入口（未解锁或忙禁用） |
| S5 | `design.md` §5.7/§12 更新、README 补历史入口；端到端脚本见 `.dev/m5-acceptance.ts`（A/B 两设备：v1/v2/v3 → B 恢复 v1 → A 收敛；删除后恢复） |

验证：`npm run typecheck` 退出 0；`npm test` 23 文件 **215 用例全过**（含 history-model 13、engine-history 17、engine 26）；`npm run build` 退出 0（`main.js` 811510 字节）。
