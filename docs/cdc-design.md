# obsremote — CDC 分块上传（大文件）详细设计

> 版本 v0.1（2026-12-30）。对应总体设计 [design.md](./design.md) 中的「后续：CDC 分块」一项。
> 状态：待用户确认 §8 决策点后实施。

## 1. 背景与现状

总体设计里 manifest 的 `chunks` 从 v0.1 起就是预留结构：
`"chunks": [{ "blobId": "...", "size": 1234 }]  // v0.1 恒为 1 个元素`，并注明「未来升级 CDC 分块只换实现，不改协议结构」。

当前实现（M4 结束时的代码）：

- `parseManifest`（`plugin/src/sync/engine.ts`）已经接受任意长度的 `chunks` 数组，manifest `v` 仍为 1。
- `uploadRevision` 整文件一个 blob：`blobId = blobIdFor(内容)`，manifest 的 `chunks` 恒为 `[{blobId, size}]`，`revision.blobId = blobId`。
- `downloadContent` 只在 `chunks.length === 1 && chunks[0].blobId === head.blobId` 时能下载，否则返回 `reason: 'unsupported_chunks'` 并跳过该文件。
- Hub 的 `revisions` 只有 `blob_id` 与 `manifest_blob_id` 两列参与引用计数；`blobs.refcount` 由 GC 按这两个列重算，`refcount = 0` 且超过 `blob_grace_hours` 的 blob 会被清理。

这带来三个实际问题：

1. 单个大文件必须完整读入内存、整块加密、整块 HTTP 上传；超过 Hub `limits.max_blob_bytes`（默认 512 MiB）直接 413，无法同步。
2. 大文件改一处，整块重新上传，没有块级去重。
3. 协议里预留的 `chunks` 一直是死字段。

## 2. 目标与非目标

### 目标（验收标准）

| 编号 | 验收项 |
|---|---|
| A1 | 大于 Hub `max_blob_bytes` 的内容可以上传与下载（由多个 chunk blob 组成），每个 chunk blob 不超过 chunk 上限。 |
| A2 | 内容被修改后，只上传变化了的 chunk；未变化的 chunk 通过 `HEAD /blobs/{id}` 去重，不重复 PUT。 |
| A3 | 下载时逐个校验 chunk 的 blob id、chunk 长度、拼接后的整文件大小与 `contentHash`；任何一步失败都整个文件跳过，不写入半截文件。 |
| A4 | 小块文件行为不变：CDC 只产出一个 chunk 时走现有单 blob 路径，manifest 与 revision 结构与今天一致。 |
| A5 | 旧 Hub（不认识新字段）不会丢失文件：同步协议保持「未知字段忽略」；升级顺序写进文档（Hub 先行）。 |
| A6 | 旧插件遇到多 chunk 的 manifest 继续 `unsupported_chunks` 跳过，不破坏本地文件。 |
| A7 | GC / `admin gc` 正确保护被引用的 chunk blob，并最终回收无引用的 chunk blob；历史版本清理逻辑不变。 |
| A8 | 单元测试覆盖分块确定性、边界、上传/下载/失败路径、Hub 校验与 GC；本地端到端验收覆盖大文件双设备同步。 |

### 非目标

- 不做流式读写（`VaultIo.read` 仍返回完整 `Uint8Array`，分块只解决传输、去重、校验与 GC）。流式接口留到以后。
- 不改 manifest 版本号、不改整文件 `contentHash` 语义、不改冲突合并逻辑。
- 不做服务端可见的分块策略协商（服务端只看到一串不透明 blob id）。

## 3. 分块算法（D1 / D2）

使用**基于滚动哈希的内容定义分块（Gear-CDC，FastCDC 风格）**，确定性、无第三方依赖：

- 参数：`MIN_CHUNK = 256 KiB`、`MAX_CHUNK = 4 MiB`、`AVG_CHUNK = 1 MiB`（掩码 `(1 << 20) - 1`）。
- Gear 表：256 个 `uint32`，在模块加载时由固定种子 LCG 生成（`state = (state * 1664525 + 1013904223) >>> 0`，种子取一个常量），所有设备得到同一张表 —— 跨设备去重依赖分块确定性，表不能随机。
- 切分：从块起点开始，跳过 `MIN_CHUNK` 后开始滚动 `fp = (fp << 1) + gear[byte] >>> 0`（32 位截断），遇到 `(fp & MASK) === 0` 即在此切块；每个块最多 `MAX_CHUNK`，最后一块取剩余。
- 规则：全空内容不切块（走「删除」路径）；非空内容一律经过同一个分块函数，产出 1 个 chunk 时保持现有单 blob 路径（`chunk.blobId === blobIdFor(整文件)`），所以小文件 manifest 与 revision 不变。
- 切块大小记录进 manifest（`size`），下载时用来校验解密后的明文长度。

## 4. 加密与完整性（D3）

沿用现有 blob 帧与 AAD，**不引入新的密码学结构**：

- 每个 chunk 单独加密成一个 blob：`blobId_chunk = blobIdFor(chunk 明文)`，`encryptBlob` 使用 `contentKey`，AAD 仍为 `obsremote:v1:blob:<vaultId>:<blobId_chunk>`，nonce 每块随机。
- 整文件的「内容 id」仍按 `blobIdFor(完整明文)` 计算，写进 `revision.blobId` 作为内容身份；分块路径下它**不要求**在 `blobs` 表里存在（它没有对应的 blob 行）。
- manifest 加密方式不变（`manifestKey`，AAD `obsremote:v1:manifest:<vaultId>:<manifestBlobId>`），只是 `chunks` 可以有 N 个元素，`size` 为整文件大小。
- 下载校验顺序：取 manifest → 逐个 `GET /blobs/{chunkId}` → `decryptBlob` → 校验 `blobIdFor(明文) === chunk.blobId` 且明文长度 === `chunk.size` → 拼接 → 校验总长度 === `manifest.size` 且 `contentHash(拼接) === manifest.contentHash`。任何一步失败：返回失败 reason，引擎按现有 `downloadContent.ok === false` 分支跳过并记录（`chunk_missing` / `chunk_corrupt`）。
- 服务端可见的元数据：blob id 列表、数量、每个 chunk 的密文大小、revision 的 `chunks` 引用。这些属于已有威胁模型里的「大小/时间/数量」侧信道，不新增内容泄漏。

## 5. Hub 协议与存储变更（D4 / D5 / D6）

### 5.1 `PUT /api/v1/files/{file_id}/revisions` 请求体

在现有字段上增加可选字段：

```json
{
  "revId": "...", "fileId": "...", "parents": ["..."],
  "blobId": "内容 id（分块路径下为虚拟 id）",
  "manifestBlobId": "...",
  "ciphertextBytes": 12345,
  "chunkBlobIds": ["chunk blob id 1", "chunk blob id 2", "..."]
}
```

- 不提供 `chunkBlobIds`（或空数组）：**完全沿用现有语义**（`blobId` 必须存在、`blobId` 与 `manifestBlobId` 都参与引用计数）。小块文件（单 chunk）走这条。
- 提供 `chunkBlobIds`（非空）：分块路径。
  - 每个 id 必须匹配 `^[0-9a-f]{32}$` 且在该 vault 的 `blobs` 表存在，否则 404 `blob_not_found`；数量上限 4096，超出 400 `invalid_request`；服务端去重。
  - `blobId` 不要求存在（只是内容身份），但仍写入 `revisions.blob_id`。
  - 该修订对 `manifestBlobId` 与每个（去重后的）chunk blob 各贡献一次引用计数。
  - `chunkBlobIds` 非空而 `blobId` 为空 → 400 `invalid_request`；`deleted=true`（`blobId=null`）时不允许带 `chunkBlobIds`。
- 重放（同 `revId` 再提交）语义不变：返回既有修订，不重复计数。

### 5.2 迁移 `0002_revision_chunks.sql`

```sql
CREATE TABLE revision_chunks (
  rev_id  TEXT NOT NULL,
  blob_id TEXT NOT NULL,
  PRIMARY KEY (rev_id, blob_id)
);
CREATE INDEX idx_revision_chunks_blob ON revision_chunks(blob_id);
```

`CreateRevision` 在分块路径下：校验 chunk blob → 插 `revisions` → 插 `revision_chunks` → 引用计数 `+1`（`manifestBlobId` 一次、每个去重 chunk 一次；若某 chunk id 与 `manifestBlobId` 相同则只加一次）。

### 5.3 GC 重算规则（`store_gc.go`）

```sql
UPDATE blobs SET refcount =
  (SELECT COUNT(*) FROM revisions r
    WHERE r.blob_id = blobs.blob_id
      AND NOT EXISTS (SELECT 1 FROM revision_chunks c WHERE c.rev_id = r.rev_id))
  + (SELECT COUNT(*) FROM revisions r2 WHERE r2.manifest_blob_id = blobs.blob_id)
  + (SELECT COUNT(*) FROM revision_chunks c2 WHERE c2.blob_id = blobs.blob_id);
```

- 第一项只统计「没有 chunk 行」的旧式修订，避免分块修订的虚拟内容 id 恰好与某个旧单块 blob 同 id 时被多计一次、导致该 blob 永不回收。
- 清理边时同步删除孤儿 `revision_chunks` 行（与 `revision_parents` 同样处理：`rev_id NOT IN (SELECT rev_id FROM revisions)`）。
- 去孤儿 blob 的逻辑（`refcount = 0 AND created_at < graceCutoff`）与 `DeletedBlob` 返回、`admin gc` 的磁盘删除都复用现状。

### 5.4 兼容与升级顺序

- manifest `v` 仍为 1，`chunks` 多元素对旧插件是 `unsupported_chunks`（跳过，不破坏文件）。
- 旧 Hub 不认识 `chunkBlobIds` 会按「未知字段忽略」处理，导致 chunk blob 的 refcount 为 0，24 小时后被 GC —— 所以**要求先升级 Hub，再升级插件**，写入 README 部署说明（M6 部署文档也会提到）。
- 不做运行时能力探测（不新增 `/info` 能力字段）；以文档约束为准。

## 6. 插件引擎变更（D4 插件侧）

`plugin/src/sync/engine.ts`：

- 新增 `chunks.ts`：`CHUNK_MIN` / `CHUNK_AVG` / `CHUNK_MAX`、`gearTable`、`splitChunks(bytes): ChunkSlice[]`（纯函数，可测）。
- `uploadRevision`：内容明文经 `splitChunks`；
  - 1 块 → 现有逻辑不变（`blobId = blobIdFor(content)`，manifest 单元素，不带 `chunkBlobIds`）；
  - ≥2 块 → 每块 `blobId = blobIdFor(chunk)`，先 `headBlob` 存在则复用（`ciphertextBytes += existing.size`），否则 `encryptBlob` + `putBlob` 并累加密文长度；manifest `chunks = [{ blobId, size }, ...]`；`blobId = blobIdFor(完整内容)`；`putRevision` 带 `chunkBlobIds`（去重）。
- `downloadContent`：去掉 `head.blobId` 依赖（它只是历史遗留，分块路径里不存在 blob 行）；按 `manifest.chunks` 逐块下载解密校验；单块且 `chunk.blobId === head.blobId` 时路径与今天一致；失败 reason 增加 `chunk_missing` / `chunk_corrupt`。
- 去重：`hit` 之外，跨修订、跨文件的相同 chunk 不重复上传；`SyncReport` 文案不变。
- 下载并发：保持串行（每块 ~1 MiB，简单、内存可控）。

## 7. 实现拆分（建议）

| 切片 | 内容 | 测试 |
|---|---|---|
| S1 | Hub：迁移 0002、`RevisionInput.ChunkBlobIDs`、`CreateRevision` 分块路径、GC 规则 | store 测试：分块引用计数、重放、chunk 不存在 → `ErrBlobNotFound`、虚拟 blobId 不计数、GC 删孤儿行、grace 保护 |
| S2 | Hub HTTP：解析/校验 `chunkBlobIds` | httpapi 测试：201、404 blob_not_found、400 invalid_request、超限 |
| S3 | 插件：`chunks.ts` + 单测 | 确定性、min/avg/max 边界、拼接还原、插入字节后的重同步率 |
| S4 | 插件引擎上传/下载分块 + 失败原因 | engine 测试（FakeHubApi 计数 putBlob、块缺失/篡改、单块路径不变） |
| S5 | 文档与验收：README、design.md 里程碑、`.dev` 端到端大文件双设备 | 验收脚本 |

## 8. 决策点（待确认，均带推荐）

| 编号 | 问题 | 推荐 | 备选 |
|---|---|---|---|
| D1 | 分块算法与参数 | Gear-CDC（FastCDC 风格），min 256 KiB / avg 1 MiB / max 4 MiB，固定种子生成 gear 表（无第三方依赖） | 固定 1 MiB 切块（更简单，但中间插字节后所有块都变，去重差）；或引入 FastCDC 库（多一个依赖） |
| D2 | 何时走分块路径 | 所有内容经过同一个切块器；产出 1 块时保持现有单 blob 路径，≥2 块走分块路径 | 固定阈值（如 >4 MiB 才分块，实现分叉） |
| D3 | chunk 加密与 AAD | 沿用现有 blob 帧/AAD（每块独立随机 nonce），整文件 `blobId` 仍写入 revision 作内容身份 | AAD 带 chunk 序号（多一种协议形状，无必要） |
| D4 | 修订协议 | 给 `PUT /revisions` 加可选 `chunkBlobIds`，不提供就完全沿用旧语义 | 新开 `/revisions/{id}/chunks` 端点（多一次往返、多一套错误码） |
| D5 | 存储与 GC | 新表 `revision_chunks` + GC 重算时三类来源相加（旧式 blob_id、manifest、chunk），清理孤儿行 | 不建表，靠 grace 窗口兜底（会丢块，不可行） |
| D6 | 兼容与升级顺序 | manifest v1 不变；文档要求先升 Hub 再升插件；不做能力探测 | 增加 `/info` capabilities（多一个待维护接口） |
| D7 | 下载失败处理 | 任何 chunk 缺失/校验失败 → 整个文件跳过（reason `chunk_missing` / `chunk_corrupt`），不写半截文件 | 重试若干次后跳过（增加重试状态） |
| D8 | 下载并发 | 串行下载 chunk | 并发 4（复杂度高，收益有限） |

## 9. 实施记录（S1–S5 已完成 2026-12-30）

- 最终算法参数（S3 实际）：min 256 KiB / avg 1 MiB（mask `0xFFFFF`）/ max 4 MiB；`GEAR_TABLE` 由固定种子 `0x9e3779b1` 的 LCG 生成 256 项；切块规则：跳过前 `CHUNK_MIN` 字节后 `fp = ((fp << 1) + GEAR_TABLE[bytes[i]]) >>> 0`，`(fp & CHUNK_MASK) === 0` 为边界；空内容返回 0 块。
- Hub（S1/S2）：迁移 `0002_revision_chunks.sql` 建 `revision_chunks(rev_id, blob_id REFERENCES blobs ON DELETE CASCADE, PRIMARY KEY(rev_id, blob_id))`；`RevisionInput.ChunkBlobIDs`；`PUT /revisions` 校验 `chunkBlobIds` 不得超过 4096 个、不得重复、须为合法 blobId，不满足 → `400 invalid_request`；任一引用的 blob 未登记 → `404 blob_missing`。分块修订的 `blobId` 仅作内容身份，不要求存在 blob 行、也不计入引用计数；manifest 与 chunk 各自计引用。
- GC：三类来源（旧式 `revisions.blob_id`、`revisions.manifest_blob_id`、`revision_chunks.blob_id`）重算 `blobs.refcount`，孤儿 `revision_chunks` 行随修订删除；0 引用 blob 仍受 grace（`blob_grace_hours`，默认 24h）保护后删元数据与磁盘文件。
- 引擎（S4）：CDC 产出 ≥2 块时走分块上传（每块先 `headBlob` 复用、否则加密 `putBlob`；`blobId = blobIdFor(完整内容)`；`putRevision` 带去重后的 `chunkBlobIds`），否则维持旧的单 blob 路径（不带 `chunkBlobIds`）；下载按 `manifest.chunks` 串行逐块，任一缺失 → `chunk_missing`、校验/解密失败 → `chunk_corrupt`，整个文件跳过不写半截文件。
- 兼容（D6）：manifest v1 未改；升级顺序要求先升 Hub 再升插件（旧 Hub 会忽略未知字段导致块不被保护）。
- 测试：Hub `go test ./...` 全绿（store_chunks_test.go 4 例、httpapi chunks_test.go 3 例）；插件 185 用例全过（chunks 7、engine 26 等），`plugin/main.js` 785918B。
- 端到端验收：`.dev/cdc-acceptance.ts`（真实 Hub 进程 + 两台虚拟设备的 5 MiB 大文件上传/下载/还原校验）。
