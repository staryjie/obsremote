# M4 冲突处理详细设计

- 状态：已完成（2026-12-30）；§9 决策点全部按推荐实施，实施记录见 §10。
- 依据：`docs/design.md` §5.5 / §5.6 / §12 / §13；现有实现 `plugin/src/sync/engine.ts`（542 行）、`plugin/src/sync/state.ts`（121 行）、`plugin/src/remote/api.ts`（422 行）；Hub 端 `hub/internal/store/store_sync.go`（345 行）。
- 结论先行：**M4 只改插件端，Hub 不需要新接口/新表**（多父修订已支持，修订图可从已有 `GET /revisions` 取得）；改动集中在冲突解决算法、本地重命名识别、SyncReport 与提示文案。

## 1. 目标与验收标准

目标：把 M2/M3 里「检测到冲突只报告并跳过」改成「自动解决或生成冲突副本，并收敛为单个 head」，且不丢任何一方的内容。

验收标准（全部用 vitest + 引擎测试覆盖，真实环境再手动验一次）：

| 编号 | 场景 | 期望 |
|---|---|---|
| A1 | 两端改同一文本文件、改动段不重叠 | diff3 无冲突 → 自动合并为新修订（单 head），主文件为合并结果，**不生成**冲突副本 |
| A2 | 两端改同一文本文件、改动段重叠 | 主文件写 diff3 合并结果且冲突段取本地版本（**不含 `<<<<<<<` 标记**）；远端完整版本落为冲突副本；heads 收敛为 1（resolution 修订 parents=[各 head]） |
| A3 | 二进制/图片两侧都改 | 主文件保留本地字节；远端字节落冲突副本；heads 收敛为 1 |
| A4 | 远端删除 + 本地修改 | 修改优先：本地内容保留并以墓碑 head 为父提交复活修订；**不生成**冲突副本；另一端收敛为「文件存在」 |
| A5 | 本地删除 + 远端修改 | 修改优先：本地恢复远端内容（单 head 直接拉取；多 head 合并裁决）；不生成冲突副本 |
| A6 | 本地重命名 + 远端改内容 | 不产生墓碑；结果 = 新路径 + 合并内容（或冲突副本）；另一端收敛 |
| A7 | 同路径两个不同 file_id（本地新建占用远端路径） | 本地文件占住原路径；远端文件被挪到冲突副本路径（发布 path 变化修订）；两端收敛、无丢内容 |
| A8 | 幂等 | 连续 `syncOnce()` 到不动点不再产生新修订；冲突副本不重复生成 |
| A9 | base 被 GC 或 blob 缺失 | 不合并，降级为「本地优先 + 远端各 head 落冲突副本」，仍收敛；不抛错中断整轮 |
| A10 | 回归 | 现有 128 个插件测试保持通过，`npm run typecheck`、`npm run build` 全绿 |

非目标（见 §7）：逐行手工冲突 UI、写 conflict markers、CRDT、跨文件事务。

## 2. 对总体设计（design.md）的修正与补充

1. **§6.2 状态 schema 不存 `ancestors` 链**：改为冲突时按需从 Hub 拉修订图求 LCA（§4.2），本地 `SyncState` 保持 schema 1 不变（避免迁移与状态膨胀）。`design.md:365-374` 示例里的 `baseRev`/`ancestors` 视为“未实现，按本文件执行”。
2. **§5.5 补充「路径冲突」规则**（`path_occupied` / `path_collision` / 远端 rename 目标被本地占用）：design.md 只写了“跳过”，M4 定为「本地占路径、远端文件改名到冲突副本路径」（§4.5.4）。
3. **§5.6 本地重命名**：design.md 假设 rename 有 `manifest.path` 变化，但当前引擎是全量对账、没有接收 rename 事件的路径映射（`plugin/src/main.ts:112` 只是触发一次同步；`engine.ts` 里没有本地 rename 识别），本地重命名会被当作「新 file_id + 旧 file_id 墓碑」。M4 必须先按内容 hash 推断本地重命名（§4.6），否则“租金改名 vs 修改”无法成立。
4. **§5.5「冲突后另提交一次新修订」**：明确为一次 resolution 修订（parents = 所有冲突 head 的 rev_id，可附加本地已知 rev），让 heads 收敛为 1；冲突副本各自是新 file_id 的新文件（parent 为空）。
5. 冲突解决产生的修订与副本是否计入 `uploaded`：**不计入**（`uploaded` 仍表示普通上传），单独用 `merged`（主文件解决数）与 `copies`（副本路径清单）统计（§4.7）。

## 3. 现状（代码依据）与 M4 行为对照

| 冲突原因（`SyncReport.conflicts[].reason`） | 现状位置 | 现状 | M4 行为 |
|---|---|---|---|
| `multiple_heads` | `engine.ts:215-219` | 报告并跳过 | 合并/裁决所有 head → 主文件与单 head 收敛（§4.5.2） |
| `remote_changed_while_local_dirty` | `engine.ts:283,290,294`（阶段 A） | 报告并跳过 | 文本 diff3 合并（冲突段本地优先）；二进制本地优先；远端版本落副本（§4.5.1） |
| `remote_ahead` | `engine.ts:350-354`（阶段 B 本地脏 + 远端前进） | 报告并跳过 | 与上同一条解决路径（阶段 A 在前，通常先被处理） |
| `delete_vs_modify`（远端删、本地改） | `engine.ts:275-277` | 报告并跳过 | 修改优先：以墓碑 head 为父提交本地内容复活（§4.5.3），不生成副本 |
| `remote_changed_while_local_deleted` | `engine.ts:415-417` | 报告并跳过 | 修改优先：恢复远端内容（§4.5.3） |
| `path_occupied` | `engine.ts:237-239,297-299` | 报告并跳过 | 同 hash → 静默采纳；否则本地占路径，远端文件改名到冲突副本路径（§4.5.4） |
| `path_collision` | `engine.ts:377-379` | 报告并跳过 | 本地新文件占路径，远端文件改名到冲突副本路径（§4.5.4） |
| （无）本地重命名 | 无识别；阶段 B/C 变成新 file_id + 墓碑 | 身份断裂 | 内容 hash 唯一匹配推断 rename（§4.6） |
| 其他 `skipped`（`manifest_missing`/`decrypt_failed`…） | 各处 | 跳过 | 保持跳过，不属 M4 |

## 4. 插件端设计

### 4.1 模块与文件改动

新增：

- `plugin/src/sync/merge.ts`（纯函数，无 obsidian 依赖，便于 vitest）：
  - `isMergeableText(kind: ManifestKind, bytes: Uint8Array): boolean` —— `kind === 'text'` 且 `new TextDecoder('utf-8', { fatal: true })` 能解码。
  - `mergeText(base: string, local: string, remote: string): { content: string; conflicted: boolean }` —— 用 `diff3MergeRegions(local, base, remote)` 组装：`stable: true` 取 `bufferContent`；`stable: false`（冲突）取 `aContent`（本地侧），**绝不**输出标记行。按行切分保留换行符（`text.split(/(?<=\n)/)`），保证 CRLF/LF 与末尾换行不变。
  - `decodeUtf8(bytes: Uint8Array): string | null`（fatal 解码失败返回 null）。
- `plugin/src/sync/history.ts`（纯函数）：
  - `findRevision(revisions, revId)`；`computeBase(revisions, headRevs, localRev?): string | null` —— 从各 head（及本地已知 rev，若存在）沿 `parents` 求最深公共祖先（LCA）；没有任何公共祖先 → `null`。
- `plugin/src/sync/conflictNames.ts`（纯函数）：
  - `conflictCopyPath(originalPath: string, nowMs: number, deviceShortName: string, taken: ReadonlySet<string>): string`（§4.4）。
  - `formatConflictTimestamp(nowMs: number): string`（本地时区 `YYYYMMDD-HHmmss`）。

修改：

- `plugin/src/sync/engine.ts`：
  - `SyncHubApi` 增加 `listRevisions(vaultId, fileId, opts?): Promise<RevisionInfo[]>`（`HubClient` 已有同名方法，`api.ts:275-289`）。
  - `SyncReport` 增加 `merged: number; copies: string[]`；`emptyReport()` 同步更新。
  - `uploadRevision` 的参数从 `parent: string | null` 改为 `parents: string[]`（内部方法，调用点一并调整）：上传 resolution 修订时传多个 parent；普通上传传 `[base]` 或 `[]`。
  - 新增私有方法：`fetchRevisionContent(rev: RevisionInfo) → {manifest, bytes} | {ok:false, reason}`（按 rev 的 `manifestBlobId`/`blobId` 解密 + 完整性校验，复用现有 `loadManifest`/`downloadContent` 的校验逻辑）；`resolveConflict(fileId, st, heads, ...)`；`publishCopy(originalPath, bytes, ...)`。
- `plugin/src/main.ts`：`describeSyncReport`（`main.ts:23-36`）文案更新（§4.7）。
- `plugin/package.json`：`dependencies` 增加 `node-diff3: "^4.0.0"`（已核实：MIT、无依赖、`exports.import`/`require` 都指向 `dist/js/diff3.mjs`，类型在 `dist/ts/diff3.d.ts`；本次设计已核对 `diff3MergeRegions`/`diff3Merge` 的 d.ts 字段）。
- 新增测试：`tests/merge.test.ts`、`tests/history.test.ts`、`tests/conflictNames.test.ts`，以及 `tests/engine.test.ts` 追加用例（假 `SyncHubApi` 增加 `listRevisions`、多 head 种子数据）。

### 4.2 修订图与 merge base

- 取法：`listRevisions(vaultId, fileId, { limit: 200 })`（Hub `store.ListRevisions` 默认 50、上限 200；GC 默认每文件最多保留 50 个修订 → 通常一页够），若返回 200 条再按 `before = 最小 seq` 分页，最多 2 页（400 条）。任何一次请求失败或页内缺 `parents` → 视为 base 不可用（降级，不抛错）。
- `computeBase`：候选集合 = 所有非删除 head 的 rev_id + 本地 `st.rev`（如果存在）。对每个候选求其祖先集合，取公共祖先中按「到候选的最大距离」最深者；若公共集合为空 → `null`。
  - 常见情形（本地脏 + 单远端 head）：结果就是 `st.rev`，与直觉一致。
  - 重组（merge 后的 resolution 成为共同祖先）也能正确取到。
- base 内容获取：候选 rev 的 `manifestBlobId` → `api.getBlob` + `decryptBlob(manifestKey, aadFor('manifest', vaultId, blobId))` → `parseManifest` → `chunks[0].blobId` → `api.getBlob` + `decryptBlob(contentKey, aadFor('blob', vaultId, blobId))` → 校验 `blobIdFor(...) === blobId`、`plain.length === manifest.size`、`contentHash(plain) === manifest.contentHash`（与现有 `engine.ts:451-472` 的校验一致）。任一步失败或 `chunks.length !== 1` → base 不可用。
- 判定能否文本合并：base/local/remote 三份都能 UTF-8 解码且对应 `manifest.kind === 'text'`。

### 4.3 文本合并语义（mergeText）

- `diff3MergeRegions(a = 本地行, o = base 行, b = 远端行)`：
  - `stable: true` → 用 `bufferContent`（哪一侧改了就用哪一侧）；
  - `stable: false` → 用 `aContent`（冲突段取本地版本），`conflicted = true`。
- 不生成任何 conflict marker；不修改两侧相同的内容；行尾与末尾换行保持输入原样。
- 输入短路：`local === remote` / `base === local` / `base === remote` 直接返回对应版本，`conflicted=false`。
- 三个输入均为字符串 → 用 `new TextEncoder().encode(content)` 回写。

### 4.4 冲突副本命名（conflictCopyPath）

- 格式（沿用 design.md §5.5）：`<stem>.conflict-YYYYMMDD-HHmmss-<设备短名>.<ext>`
  - 时间取本次同步时刻的本地时间（`now()`，`YYYYMMDD-HHmmss`，本地时区）。
  - 设备短名 = `SyncEngineOptions.deviceShortName`（已由 `deviceShortNameOf` 清洗过非法字符；再用 `[\\/:*?"<>|]` 过滤一次、截断 16 字符以防长路径）。
  - 扩展名 = 最后一个 `/` 之后最后一个 `.` 之后的部分；没有扩展名、或点在文件名开头（如 `.gitignore`）→ `<name>.conflict-<ts>-<dev>`（不带尾部点）。
  - 位置 = 原文件同目录；相对路径不合法 → 退化到 vault 根。
  - 若候选路径已存在（`taken` 集：本地已知路径 + 远端已知路径 + 本轮已生成名）→ 依次尝试 `-2`、`-3`…，插在扩展名之前。
  - 单段文件名超过 200 字符时截断 stem，保证可落盘。
- 测试覆盖：带扩展名/无扩展名/点开头/多级目录/重名递增/非法字符设备名/长文件名。

### 4.5 解决流程

统一符号：`mine` = 本地工作副本字节（文件存在时）；`st` = 本地状态；`heads` = 该 file_id 的远端 head 修订（`FileHeads.heads`，可能是空数组——无 head 时跳过）；`base` = §4.2 求得的修订；`baseBytes` = 其内容（可能不可用）。

#### 4.5.1 本地有改动 + 远端 head 前进（`remote_changed_while_local_dirty` / `remote_ahead`）

1. 取远端 heads 的 manifest 与内容（`fetchRevisionContent`；取不到 → 保持 `skipped` 语义，`conflicts` 记录原因为未解决）。
2. 计算 `base` 与 `baseBytes`；`mergeable` = 可文本合并（§4.2 末尾）。
3. 从「本地侧」开始：`merged = mine`（若本地文件已不存在但按 §4.5.3 修改优先路径处理，见后）。
   - 依 `seq` 升序处理每个非删除 head：
     - 该 head 内容 hash 与 `merged` 相同 → 跳过；
     - `mergeable` → `r = mergeText(baseText, mergedText, theirsText)`；`merged = r.content`（**冲突段取本地/当前优先**）；`r.conflicted` → 该 head 的完整内容入 `copies`；
     - 不可合并（二进制）→ `merged` 不变（本地优先），该 head 完整内容入 `copies`。
   - 删除态 head（`manifest.deleted`）：不参与内容合并，但计入 resolution 的 `parents`。
   - 若本地不存在 `mine`（本地删除 + 远端修改，§4.5.3）→ 先不适用本流程。
4. 发布 **resolution 修订**：`fileId` 不变，`parents = dedupe([...heads.map(h => h.revId), 若 st.rev 存在且不在 heads 中则加上 st.rev])`，内容 = `merged`；路径见下。
5. 主文件路径：默认用「最后一个（seq 最大）非删除 head 的 `manifest.path`」；若与本地 `st.path` 不同（远端重命名）→ 主文件用远端新路径（本地旧路径 `rename` 或写新路径后删旧路径），即“改名 + 改内容”合并为“新路径 + 合并内容”。
6. 写盘：把 `merged` 写入主路径；`state.files[fileId] = { path, rev: resolutionRevId, hash: contentHash(merged), size, mtimeMs: this.now() }`；`report.merged += 1`。
7. 冲突副本：每个 `copies` 条目：`copyPath = conflictCopyPath(原名 = 该 head 的 manifest.path, now, deviceShortName, taken)`；本地写 `copyPath`；上传为新 file_id 的新修订（`parents: []`，内容 = head 字节）；`state.files[newFileId] = {...}`；`report.copies.push(copyPath)`。
8. 先后顺序：先上传 resolution 与副本，再写盘/存状态（失败重试收敛，见 §6）。`taken` 集在每生成一个副本后加入新名字。

#### 4.5.2 本地无改动 + 多个 head（`multiple_heads`）

- 本地内容 hash == `st.hash`（或 st 不存在但本地文件 hash == 某个 head 内容 hash）：
  - 只有 1 个非删除 head → 快进（现状逻辑：落盘 + `state.rev = head.revId`，`downloaded += 1`）。
  - 多个非删除 head → 以 **seq 最大的 head** 作为“本地侧”`merged`，其余 head 按 seq 升序依次做 `mergeText(base, merged, theirs)`（base = 这些 head 的公共祖先）；冲突段保留当前 `merged`（即先到者/最新者内容）；有冲突的其余 head 入 `copies`；发布 resolution（parents = 所有 heads，含墓碑）并落盘主文件；`report.merged += 1`。
  - head 全是墓碑（deleted）→ 落地删除（现状：删本地文件 + 删 state）。
  - 某 head 的 manifest 解不开/内容缺失 → 不参与合并，若它影响“是否有非删除 head”判断则保留 `skipped`/`conflicts`，不要静默把删除态当成结论。

#### 4.5.3 删除与修改（修改优先）

- 远端有墓碑 head + 本地无改动（hash == st.hash）→ 删除本地文件、删 state（现状 `engine.ts:270-274`）。
- 远端有墓碑 head + 本地已修改 → **复活**：`uploadRevision(fileId, parents = 所有 heads（含墓碑）+ 必要的 st.rev, path = st.path, bytes = 本地字节, deleted = false)`；不上传副本；`report.merged += 1`；state 更新为 resolution rev。
- 本地文件已删除 + 远端非删除 head：单 head → 直接下载恢复（`downloaded += 1`，state 更新，删除 `remote_changed_while_local_deleted` 冲突）；多 head → 同 §4.5.2 的多 head 裁决（以 seq 最大 head 为基准），冲突的其余 head 落副本；`report.merged += 1`。
- 本地删除 + 远端全墓碑 → 删 state（收敛，`deletedRemote`/`deletedLocal` 计数按现有语义）。

#### 4.5.4 路径冲突（`path_occupied` / `path_collision` / 远端 rename 目标被占）

规则一句话：**本地文件占住当前路径，远端文件改到冲突副本路径**（发布该远端 file_id 的 path 变化修订，内容不变）。

- 阶段 A `. !st`（远端有文件、本地路径被未跟踪文件占）：
  1. 读本地占用文件 hash；若 == `manifest.contentHash` → 静默采纳（写 state，不写盘、不冲突）。
  2. 否则：为远端文件生成 `copyPath = conflictCopyPath(manifest.path, ...)`；发布该 fileId 的修订 `parents=[head.revId]`、`manifest.path = copyPath`、内容不变（`manifest.kind` 按新路径重算）；把远端内容写到 `copyPath`；`state.files[fileId] = {path: copyPath, rev: 新 rev, ...}`；`report.copies.push(copyPath)`；`remotePaths.add(copyPath)`（原路径从 `remotePaths` 移除）。原路径留给本地未跟踪文件，阶段 B 按“新文件”上传（新 fileId）。
- 阶段 A `st` 存在、远端 rename 目标被本地未跟踪文件占（`engine.ts:297-300`）：同上，把远端文件挪到以 `manifest.path` 为原名生成的冲突副本路径（发布 path 变化修订），本地占用不动。
- 阶段 B `path_collision`（本地未跟踪文件与远端已知路径重名）：先按上一条把远端文件挪到冲突副本（下载 + state + 发布），再从 `remotePaths` 移除该路径；然后正常上传本地新文件（新 fileId，`parents: []`）。
- `path_occupied` 也不覆盖已跟踪 state 的另一文件：若本地占用文件属于 state 的另一 path，则视为（本地已占）同样走副本路径处理。
- 任何情况下不删除本地占用文件。

### 4.6 本地重命名识别（新增，§5.6 的前置补齐）

背景：`main.ts:112` 的 rename 事件只触发同步；`engine.ts` 是全量对账，本地改名表现为“旧路径消失 + 新路径未跟踪”。M4 在阶段 B 前做推断：

- 数据：`tracked`（state 里的 file_id ↔ path）中「本地路径不存在」的条目；`untracked`（本地存在、未跟踪、未排除、路径合法）条目及其内容 hash（已读）。
- 匹配规则：`st.hash == untracked.hash` 且**两边都恰好唯一** → 标记 `renamedTo[fileId] = 新路径`。多对多或零匹配 → 不推断（按删除+新建现状）。
- 处理：
  - 远端未前进（`head` 不存在或 `head.revId === st.rev`）：发布 path 变化修订 `uploadRevision(fileId, parents=[st.rev], path=新路径, bytes=本地字节, deleted=false)`；state 更新 path/rev/hash。
  - 远端已前进：走 §4.5.1 的合并（`mine` = 新路径内容，`base` = `st.rev` 内容，`theirs` = head 内容），结果路径用**新路径**（本地改名优先）；发布 resolution（parents 含 head 与 st.rev）；冲突副本按远端 manifest.path 生成。
  - 阶段 C 中已标记 `renamedTo` 的条目不再发墓碑；未标记的照旧。
- 若新路径同时与远端另一文件冲突（`remotePaths.has(新路径)`）→ 先按 §4.5.4 把远端文件挪到副本路径，再处理重命名。

### 4.7 报告与用户提示

- `SyncReport` 增加：`merged: number`（完成冲突解决的主文件数）、`copies: string[]`（本轮生成的冲突副本相对路径）；初始值 0 / []。
- `describeSyncReport`（`main.ts:23-36`）改为：
  - 第一行：`obsremote: 同步完成：上传 X · 下载 Y · 本地删除 K · 远端删除 W` +（`merged > 0` 时追加 ` · 合并 ${merged}`）；
  - `copies.length > 0` → `已生成 ${n} 个冲突副本：p1、p2、p3`（超过 3 条追加 `… 其余 N 个`）；
  - `conflicts.length > 0` → `${n} 个文件未解决（已跳过）：- path（reason）…`（列前 3 条）；
  - `skipped.length > 0` → 保持现有「N 个文件被跳过」。
- Notice 时长：`copies.length > 0 || conflicts.length > 0` → 10000ms，否则 5000ms（与现有冲突时长一致，`main.ts:286,379`）。
- 设置页状态卡片与状态栏不变；无需新增设置项。

## 5. Hub 端：无功能改动

- 多父修订已支持：`store_sync.go:149-159` 校验每个 parent 存在且属于同一 vault / 同一文件（`ErrParentNotFound`），`store_sync.go:231-241` 去重后插入 `revision_parents`（多行）。因此 `parents=[head1, head2, …]` 的 resolution 修订可以直接提交。
- 修订图可取：`api.ts:54-64` 的 `RevisionInfo` 已含 `parents`、`manifestBlobId`、`blobId`、`seq`；`api.ts:275-289` 的 `listRevisions` 已实现分页（`store.ListRevisions` 默认 50、上限 200）。
- 不改 DB schema、不加端点、不改 `admin`。GC 策略不变（每文件最近 N 版），所以 base 可能缺失 → 走 §6 降级。
- 说明：Hub 不阻止“同 file 多个 head”（已有设计），所以 resolution 只靠客户端收敛；若两个设备同时各自发布 resolution，会形成新的多 head，下一次同步再按 §4.5.2 收敛（幂等，最终一致）。

## 6. 错误语义与恢复

| 情形 | 处理 |
|---|---|
| `listRevisions` 失败 / 缺页 / 公共祖先为空 | `base` 不可用 → 不合并，走“本地优先 + 远端 heads 落副本”，发布 resolution（parents=所有 heads）；不中断整轮 |
| base 或某 head 的 blob 缺失 / 解密失败 / 完整性校验失败 | 同上降级；若连需要落副本的 head 内容都取不到 → 该 head 记入 `skipped`（原因为 `manifest_missing`/`decrypt_failed`/`blob_missing`），其余照常 |
| `chunks.length !== 1` | 该修订按不可合并处理（现有 `unsupported_chunks` 语义），不崩溃 |
| 文本 UTF-8 解码失败（fatal） | 按二进制处理 |
| diff3 抛异常 | 捕获后按二进制处理（不丢内容） |
| resolution 上传成功但状态未落盘（中途崩溃/断网） | 下次同步：本地已是 `merged`、`st.rev` 仍是旧 rev、远端 head 已是 resolution → 走 §4.5.1，`mine === theirs` 时 `mergeText` 短路成无冲突，产出内容一致的修订；多一个重复修订但收敛，可接受（与 m2-design §5 的“重复修订”说明一致） |
| 副本文件写盘成功但上传失败 | 本地副本文件无 state → 下次阶段 B 作为新文件上传（path_collision 已解除，因为远端没有该路径）→ 收敛 |
| 副本文件上传成功但 state 未落盘 | 下次阶段 A 看到远端 fileId 的路径 = 本地已存在的副本文件 → `path_occupied` 判同 hash → 静默采纳 |
| 冲突副本重名 | `conflictCopyPath` 的 `taken` 集递增 `-2`/`-3`（§4.4） |
| 不自动删除冲突副本 | 由用户自行清理（与设计一致） |

## 7. 已知限制与不做的事

- 不做逐行/逐段交互式冲突解决 UI；不写 `<<<<<<<` 标记（已确认决策）。
- 不做真正的 CRDT；文本合并基于行级 diff3，行级粒度。
- 不做跨文件事务：每个文件独立提交、独立收敛。
- `multiple_heads` 超过 2 个时按 seq 升序归并（冲突段取先到者 / 本地侧），结果确定但可能不是用户直觉上的“最新优先”，已在 §4.5.1/§4.5.2 写明。
- 本地重命名只按内容 hash 推断（内容改了的改名：hash 不同 → 不推断，退化为删+建；这是 §4.6 的已知限制）。
- 历史列表/回滚仍 M5；CDC 分块、移动端、性能优化仍后续。
- 冲突副本以生成它的设备短名为后缀（设备名不上送，无法得知远端设备名，沿用 design.md §5.5）。

## 8. 实现拆分（每步 typecheck / test / build 全绿再提交，squash 合 develop）

- **S1 合并与命名工具**：`node-diff3` 依赖、`merge.ts`、`conflictNames.ts` + 对应测试（`tests/merge.test.ts`、`tests/conflictNames.test.ts`）。
- **S2 修订图与 base**：`history.ts`（`findRevision`、`computeBase`）、`SyncHubApi.listRevisions`、`tests/history.test.ts`。
- **S3 引擎冲突解决**：`SyncReport` 字段、`uploadRevision` 多 parents、`fetchRevisionContent`、§4.5.1/4.5.2/4.5.3/4.5.4 全流程 + `tests/engine.test.ts` 新增用例。
- **S4 本地重命名识别**：§4.6 + 引擎测试（A6）。
- **S5 报告与文档**：`main.ts` 文案、`README.md` M4 小节、`docs/design.md` §12 里程碑改为已完成并链接本文件、本文件 §10 实施记录。
- **S6（可选，不入库）**：`.dev` 下双设备脚本/真实 Obsidian 手动验收 A1–A9。

## 9. 已确认的决策点（全部按推荐实施）

| 编号 | 决策 | 推荐 | 备选 |
|---|---|---|---|
| D1 | 文本冲突主文件内容 | 冲突段取**本地**版本，不写 conflict markers（沿用 §13 已确认） | 写 markers 交给用户手改 |
| D2 | 二进制冲突 | 主文件=本地字节；远端字节落冲突副本；主文件也发布 resolution 修订（parents=所有 head）收敛 | 只留多 head 不收敛 |
| D3 | 删除 vs 修改 | 修改优先：不生成副本；远端删+本地改→以墓碑为父提交复活；本地删+远端改→恢复远端（无副本） | 删除优先 / 生成副本 |
| D4 | 路径被占用/碰撞 | 本地文件占住路径；远端文件改名到冲突副本路径（发布 path 变化修订） | 远端占路径、本地改名 |
| D5 | 冲突副本命名 | `<原名>.conflict-YYYYMMDD-HHmmss-<设备短名>.<扩展名>`（沿用 §13），重名追加 `-2`；时间用本地时区；无扩展名/点开头不加尾部点 | 序号后缀 / ULID |
| D6 | merge base 来源 | 按需拉 Hub 修订图求 LCA（不改状态 schema）；取不到就降级为「本地优先+副本」 | 在 state 里存祖先链（schema 2） |
| D7 | 本地重命名识别 | 内容 hash 唯一匹配才推断为 rename；不唯一则删+建 | 用 rename 事件 + 状态记录 pending rename |
| D8 | 依赖 | `node-diff3` 4.0.0 加入 `plugin/package.json` dependencies（已核实 MIT、无依赖） | 自写 diff3（不推荐） |
| D9 | 多 head（>2）合并次序 | seq 升序归并，冲突段取先到者；本地无改动时以 seq 最大 head 为基准 | 只取最新 head 报道其余为副本 |
| D10 | Hub 改动 | 不改 Hub（不改 schema/端点/GC）；纯插件端实现 | 加服务端 merge/锁接口 |

## 10. 实施记录

- 分支 `feature/m4-conflicts`（自 `develop@d927648`）：
  - `fa53fa9` S1 合并与命名工具：`plugin/src/sync/merge.ts`（`mergeText` 包装 `node-diff3` diff3Merge）、`plugin/src/sync/conflictNames.ts`（`formatConflictTimestamp`、`sanitizeDeviceShortName`、`splitFileName`、`conflictCopyPath`）、`tests/merge.test.ts`（13 用例）、`tests/conflictNames.test.ts`（9 用例）。
  - `f22d445` S2 修订图与 base：`plugin/src/sync/history.ts`（`findRevision` 分页、`computeBase` LCA）、`SyncHubApi.listRevisions`；`tests/history.test.ts`（10 用例）。
  - `66d2379` S3+S4 引擎冲突解决：`engine.ts` 重写（1097 行）——phase A 快路径、B0 本地重命名复用 file_id、B 删除-修改裁决、C 远端下载、D 冲突解决（自动合并 / 本地优先 + 远端副本 / 路径占用挪副本 / 多 head 归并）、E 本地上传；`uploadRevision` 多 parents 并去重、`fetchRevisionContent`；`merge.ts` 对 unstable 段做内容相等判定；`resolveWithMerge` 以 seq 最大 head 为起点跳过自身。`tests/engine.test.ts` 更新 3 个旧用例 + 新增 12 个 M4 用例。
  - `8be87ee` S5 报告与文档：`plugin/src/sync/report.ts`（`describeSyncReport`、`syncNoticeDuration`）、`tests/report.test.ts`（4 用例）、`main.ts` 接入、`README.md` M4 小节。
- 验证：`npx tsc --noEmit` 无输出；`npm test` 20 文件 173 用例全过；`npm run build` 退出 0。Hub 未改动（D10）。
- 与设计偏差：本地重命名识别并入 S3 同步实现（S4 仅补充测试）；重命名目标被本地占用、`st` 存在时，除把远端文件挪副本外还会移除旧本地路径以避免重复上传；多 head 且仅 1 个存活 head 时可解析时走 resolution 修订而非纯快进，以保证收敛。
- 验收：A1–A9 由 `tests/engine.test.ts` 对应用例覆盖（自动合并不出副本、冲突段本地优先 + 远端副本、二进制、删除-修改双向、重命名两侧收敛、路径占用、二次同步不动点、base 不可用降级）；真实环境双设备脚本在 `.dev` 下另跑（不入库）。
