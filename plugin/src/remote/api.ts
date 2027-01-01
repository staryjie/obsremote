import { normalizeServerUrl } from '../util/url';

/** 服务端保存的密钥包裹信息（字符串均为 base64）。 */
export interface VaultKeyBundle {
  kdfAlg: string;
  kdfOps: number;
  kdfMemKib: number;
  kdfSalt: string;
  wrappedKey: string;
  wrappedVer: number;
  keyVersion: number;
}

export interface PairRedeemResult {
  vaultId: string;
  deviceId: string;
  token: string;
}

/** vault 级共享设置（存在 Hub，所有设备共用同一份）。 */
export interface VaultSettings {
  crdtEnabled: boolean;
}

/** 设备运行状态上报（同步游标、待上传数、最近错误等）。 */
export interface DeviceStatusReport {
  name: string;
  cursorSeq: number;
  pendingUploads: number;
  lastSyncAt?: number;
  lastError: string;
  platform: string;
  appVersion: string;
}

export interface HttpRequestInit {
  url: string;
  method: 'GET' | 'POST' | 'PUT';
  headers?: Record<string, string>;
  body?: string;
  contentType?: string;
}

export interface HttpResponseInit {
  status: number;
  text: string;
}

/** 传输层抽象：Obsidian 里用 requestUrl 实现，测试里用假实现。 */
export type Transport = (req: HttpRequestInit) => Promise<HttpResponseInit>;

/** 二进制请求（密文块的 PUT / GET / HEAD 不走 JSON 文本通道）。 */
export interface BinaryRequest {
  url: string;
  method: 'GET' | 'PUT' | 'HEAD';
  headers?: Record<string, string>;
  body?: ArrayBuffer;
}

export interface BinaryResponse {
  status: number;
  bytes: ArrayBuffer;
  /** HEAD 请求没有响应体，内容长度从响应头解析后带回来。 */
  contentLength?: number;
}

/** 二进制通道抽象：Obsidian 里用 requestUrl(arrayBuffer)，测试里用假实现。 */
export type BinaryTransport = (req: BinaryRequest) => Promise<BinaryResponse>;

export interface RevisionInfo {
  revId: string;
  fileId: string;
  deviceId: string;
  createdAt: number;
  seq: number;
  blobId: string | null;
  manifestBlobId: string;
  ciphertextBytes: number;
  parents: string[];
}

export interface RevisionInput {
  revId: string;
  fileId: string;
  parents: string[];
  blobId: string | null;
  manifestBlobId: string;
  ciphertextBytes: number;
  /** 分块修订的 chunk blob id 列表（CDC 大文件）；省略表示旧式单 blob 修订。 */
  chunkBlobIds?: string[];
}

export interface FileHeads {
  fileId: string;
  heads: RevisionInfo[];
}

export interface RevisionCreated {
  revId: string;
  seq: number;
  created: boolean;
}

export interface EventInfo {
  seq: number;
  kind: string;
  fileId: string | null;
  revId: string | null;
  deviceId: string | null;
  /** 仅 kind='doc_update' 有值（M8）。 */
  updateId: string | null;
  createdAt: number;
}

export interface EventsPage {
  seq: number;
  since: number;
  resyncRequired: boolean;
  events: EventInfo[];
}

export interface DocSnapshotInfo {
  snapshotId: string;
  coveredSeq: number;
  blobId: string;
  ciphertextBytes: number;
  createdAt: number;
}

export interface DocInfo {
  fileId: string;
  initialized: boolean;
  latestSnapshot: DocSnapshotInfo | null;
  maxUpdateSeq: number;
}

export interface DocUpdate {
  updateId: string;
  seq: number;
  blobId: string;
  ciphertextBytes: number;
  deviceId: string;
  createdAt: number;
}

export interface DocUpdateInput {
  updateId: string;
  blobId: string;
  ciphertextBytes: number;
}

export interface DocSnapshotInput {
  snapshotId: string;
  blobId: string;
  coveredSeq: number;
  ciphertextBytes: number;
}

export interface DocUpdatePage {
  updates: DocUpdate[];
  limit: number;
  hasMore: boolean;
}

export class HubApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message?: string,
  ) {
    super(
      message ??
        (code === 'token_expired'
          ? '设备令牌已过期：请在 Hub 管理界面为该设备续期，或解除配对后重新配对'
          : code === 'device_revoked'
            ? '设备已被 Hub 吊销：请解除配对后重新配对'
            : code === 'device_disabled'
              ? '设备已被 Hub 禁用：请在 Hub 管理界面启用该设备，或解除配对后重新配对'
              : `Hub 请求失败（${status}${code ? `，${code}` : ''}）`),
    );
    this.name = 'HubApiError';
  }
}

function errorCodeOf(parsed: unknown, status: number): string {
  if (typeof parsed === 'object' && parsed !== null && 'error' in parsed) {
    const value = (parsed as { error: unknown }).error;
    if (typeof value === 'string') return value;
  }
  return `http_${status}`;
}

function bytesToArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function decodeText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function parseRevision(raw: unknown): RevisionInfo {
  const body = raw as Partial<RevisionInfo> | null;
  if (
    !body ||
    typeof body.revId !== 'string' ||
    typeof body.fileId !== 'string' ||
    typeof body.deviceId !== 'string' ||
    typeof body.createdAt !== 'number' ||
    typeof body.seq !== 'number' ||
    (body.blobId !== null && typeof body.blobId !== 'string') ||
    typeof body.manifestBlobId !== 'string' ||
    typeof body.ciphertextBytes !== 'number' ||
    !Array.isArray(body.parents)
  ) {
    throw new HubApiError(200, 'bad_response', 'Hub 返回的修订信息不完整');
  }
  return {
    revId: body.revId,
    fileId: body.fileId,
    deviceId: body.deviceId,
    createdAt: body.createdAt,
    seq: body.seq,
    blobId: body.blobId ?? null,
    manifestBlobId: body.manifestBlobId,
    ciphertextBytes: body.ciphertextBytes,
    parents: body.parents.filter((p): p is string => typeof p === 'string'),
  };
}

/** Hub REST 客户端（M1 只需要配对与 vault 密钥两个接口）。 */
export class HubClient {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly transport: Transport,
    private readonly token?: string,
    private readonly binaryTransport?: BinaryTransport,
  ) {
    const normalized = normalizeServerUrl(baseUrl);
    if (!normalized) throw new Error('Hub 地址不合法');
    this.baseUrl = normalized;
  }

  private async request(method: HttpRequestInit['method'], path: string, body?: unknown): Promise<unknown> {
    const headers: Record<string, string> = {};
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let text: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      text = JSON.stringify(body);
    }
    let res: HttpResponseInit;
    try {
      res = await this.transport({ url: `${this.baseUrl}${path}`, method, headers, body: text });
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      throw new HubApiError(0, 'network', `无法连接 Hub：${detail}`);
    }
    let parsed: unknown = null;
    if (res.text) {
      try {
        parsed = JSON.parse(res.text);
      } catch {
        parsed = null;
      }
    }
    if (res.status < 200 || res.status >= 300) {
      throw new HubApiError(res.status, errorCodeOf(parsed, res.status));
    }
    return parsed;
  }

  /** 用一次性配对码换取 device_id + 设备令牌。 */
  async redeem(code: string): Promise<PairRedeemResult> {
    const parsed = await this.request('POST', '/api/v1/pair/redeem', { code });
    const body = parsed as Partial<PairRedeemResult> | null;
    if (
      !body ||
      typeof body.vaultId !== 'string' ||
      typeof body.deviceId !== 'string' ||
      typeof body.token !== 'string'
    ) {
      throw new HubApiError(200, 'bad_response', 'Hub 返回的配对结果不完整');
    }
    return { vaultId: body.vaultId, deviceId: body.deviceId, token: body.token };
  }

  /** 读取 vault 密钥包裹；尚未创建时返回 null。 */
  async getVaultKey(vaultId: string): Promise<VaultKeyBundle | null> {
    try {
      const parsed = await this.request('GET', `/api/v1/vaults/${encodeURIComponent(vaultId)}/key`);
      const body = parsed as Partial<VaultKeyBundle> | null;
      if (
        !body ||
        typeof body.kdfAlg !== 'string' ||
        typeof body.kdfOps !== 'number' ||
        typeof body.kdfMemKib !== 'number' ||
        typeof body.kdfSalt !== 'string' ||
        typeof body.wrappedKey !== 'string' ||
        typeof body.wrappedVer !== 'number' ||
        typeof body.keyVersion !== 'number'
      ) {
        throw new HubApiError(200, 'bad_response', 'Hub 返回的密钥信息不完整');
      }
      return {
        kdfAlg: body.kdfAlg,
        kdfOps: body.kdfOps,
        kdfMemKib: body.kdfMemKib,
        kdfSalt: body.kdfSalt,
        wrappedKey: body.wrappedKey,
        wrappedVer: body.wrappedVer,
        keyVersion: body.keyVersion,
      };
    } catch (e) {
      if (e instanceof HubApiError && e.status === 404 && e.code === 'no_key') return null;
      throw e;
    }
  }

  /** 首台设备上传密钥包裹；已存在时 Hub 返回 409。 */
  async putVaultKey(vaultId: string, bundle: VaultKeyBundle): Promise<void> {
    await this.request('PUT', `/api/v1/vaults/${encodeURIComponent(vaultId)}/key`, bundle);
  }

  /** 读取 vault 级共享设置（协同编辑开关等）。 */
  async getVaultSettings(vaultId: string): Promise<VaultSettings> {
    const parsed = await this.request('GET', `${this.vaultPath(vaultId)}/settings`);
    return parseVaultSettings(parsed);
  }

  /** 写入 vault 级共享设置；成功返回 Hub 保存后的值。 */
  async putVaultSettings(vaultId: string, settings: VaultSettings): Promise<VaultSettings> {
    const parsed = await this.request('PUT', `${this.vaultPath(vaultId)}/settings`, {
      crdtEnabled: settings.crdtEnabled,
    });
    return parseVaultSettings(parsed);
  }

  /** 上报本设备的同步状态（设备名、游标、待上传数、最近错误、平台与版本）。 */
  async reportDeviceStatus(report: DeviceStatusReport): Promise<void> {
    await this.request('PUT', '/api/v1/devices/self/status', report);
  }

  private vaultPath(vaultId: string): string {
    return `/api/v1/vaults/${encodeURIComponent(vaultId)}`;
  }

  /** 列出 vault 内所有文件及其 head 修订。 */
  async listFiles(vaultId: string): Promise<FileHeads[]> {
    const parsed = await this.request('GET', `${this.vaultPath(vaultId)}/files`);
    const body = parsed as { files?: unknown } | null;
    if (!body || !Array.isArray(body.files)) {
      throw new HubApiError(200, 'bad_response', 'Hub 返回的文件列表不完整');
    }
    return body.files.map((raw) => {
      const f = raw as { fileId?: unknown; heads?: unknown };
      if (typeof f.fileId !== 'string' || !Array.isArray(f.heads)) {
        throw new HubApiError(200, 'bad_response', 'Hub 返回的文件条目不完整');
      }
      return { fileId: f.fileId, heads: f.heads.map(parseRevision) };
    });
  }

  /** 查询单个文件的 head 修订（增量同步用）；文件不存在时返回 null。 */
  async getFileHeads(vaultId: string, fileId: string): Promise<FileHeads | null> {
    let parsed: unknown;
    try {
      parsed = await this.request(
        'GET',
        `${this.vaultPath(vaultId)}/files/${encodeURIComponent(fileId)}`,
      );
    } catch (e) {
      if (e instanceof HubApiError && e.status === 404) return null;
      throw e;
    }
    const body = parsed as { fileId?: unknown; heads?: unknown } | null;
    if (!body || typeof body.fileId !== 'string' || !Array.isArray(body.heads)) {
      throw new HubApiError(200, 'bad_response', 'Hub 返回的文件条目不完整');
    }
    return { fileId: body.fileId, heads: body.heads.map(parseRevision) };
  }

  /** 列出某个文件的历史修订（seq 降序）。 */
  async listRevisions(
    vaultId: string,
    fileId: string,
    opts?: { limit?: number; before?: number },
  ): Promise<RevisionInfo[]> {
    const query = new URLSearchParams({ file_id: fileId });
    if (opts?.limit !== undefined) query.set('limit', String(opts.limit));
    if (opts?.before !== undefined) query.set('before', String(opts.before));
    const parsed = await this.request('GET', `${this.vaultPath(vaultId)}/revisions?${query.toString()}`);
    const body = parsed as { revisions?: unknown } | null;
    if (!body || !Array.isArray(body.revisions)) {
      throw new HubApiError(200, 'bad_response', 'Hub 返回的修订列表不完整');
    }
    return body.revisions.map(parseRevision);
  }

  private async requestBinary(
    method: BinaryRequest['method'],
    path: string,
    body?: Uint8Array,
  ): Promise<{ status: number; bytes: Uint8Array; contentLength?: number }> {
    if (!this.binaryTransport) throw new HubApiError(0, 'misconfigured', 'Hub 客户端未配置二进制传输层');
    const headers: Record<string, string> = {};
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body) headers['Content-Type'] = 'application/octet-stream';
    let res: BinaryResponse;
    try {
      res = await this.binaryTransport({
        url: `${this.baseUrl}${path}`,
        method,
        headers,
        body: body ? bytesToArrayBuffer(body) : undefined,
      });
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      throw new HubApiError(0, 'network', `无法连接 Hub：${detail}`);
    }
    return { status: res.status, bytes: new Uint8Array(res.bytes), contentLength: res.contentLength };
  }

  private carrierError(status: number, bytes: Uint8Array): HubApiError {
    let parsed: unknown = null;
    const text = decodeText(bytes);
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    return new HubApiError(status, errorCodeOf(parsed, status));
  }

  /** 查询密文块是否存在（HEAD，返回大小）。 */
  async headBlob(vaultId: string, blobId: string): Promise<{ exists: boolean; size: number }> {
    const res = await this.requestBinary('HEAD', `${this.vaultPath(vaultId)}/blobs/${blobId}`);
    if (res.status === 200) return { exists: true, size: res.contentLength ?? 0 };
    if (res.status === 404) return { exists: false, size: 0 };
    throw this.carrierError(res.status, res.bytes);
  }

  /** 上传密文块；已存在（200）时 created=false。 */
  async putBlob(vaultId: string, blobId: string, bytes: Uint8Array): Promise<{ created: boolean; size: number }> {
    const res = await this.requestBinary('PUT', `${this.vaultPath(vaultId)}/blobs/${blobId}`, bytes);
    if (res.status !== 200 && res.status !== 201) throw this.carrierError(res.status, res.bytes);
    const text = decodeText(res.bytes);
    let parsed = { ok: false, size: bytes.byteLength };
    try {
      parsed = JSON.parse(text) as { ok: boolean; size: number };
    } catch {
      // 保持默认值：响应体为空或非 JSON 时按尺寸推断
    }
    return { created: res.status === 201, size: typeof parsed.size === 'number' ? parsed.size : bytes.byteLength };
  }

  /** 读取密文块；404 返回 null。 */
  async getBlob(vaultId: string, blobId: string): Promise<Uint8Array | null> {
    const res = await this.requestBinary('GET', `${this.vaultPath(vaultId)}/blobs/${blobId}`);
    if (res.status === 404) return null;
    if (res.status !== 200) throw this.carrierError(res.status, res.bytes);
    return res.bytes;
  }

  /** 提交一条修订（rev_id 幂等：重放返回 created=false）。 */
  async putRevision(vaultId: string, input: RevisionInput): Promise<RevisionCreated> {
    const parsed = await this.request('POST', `${this.vaultPath(vaultId)}/revisions`, input);
    const body = parsed as Partial<RevisionCreated> | null;
    if (!body || typeof body.revId !== 'string' || typeof body.seq !== 'number' || typeof body.created !== 'boolean') {
      throw new HubApiError(200, 'bad_response', 'Hub 返回的修订创建结果不完整');
    }
    return { revId: body.revId, seq: body.seq, created: body.created };
  }

  /** 拉取自 since 之后的事件页（游标失效时 resyncRequired=true）。 */
  async listEvents(vaultId: string, since: number, limit = 100): Promise<EventsPage> {
    const query = new URLSearchParams({ since: String(since), limit: String(limit) });
    const parsed = await this.request('GET', `${this.vaultPath(vaultId)}/events?${query.toString()}`);
    const body = parsed as { seq?: unknown; since?: unknown; resyncRequired?: unknown; events?: unknown } | null;
    if (
      !body ||
      typeof body.seq !== 'number' ||
      typeof body.since !== 'number' ||
      typeof body.resyncRequired !== 'boolean' ||
      !Array.isArray(body.events)
    ) {
      throw new HubApiError(200, 'bad_response', 'Hub 返回的事件列表不完整');
    }
    return {
      seq: body.seq,
      since: body.since,
      resyncRequired: body.resyncRequired,
      events: body.events.map(parseEvent),
    };
  }

  /** 申请一次性 WebSocket ticket（60 秒内有效，绑定当前设备与 vault）。 */
  async createWsTicket(vaultId: string): Promise<{ ticket: string; expiresAt: number }> {
    const parsed = await this.request('POST', `${this.vaultPath(vaultId)}/ws-ticket`);
    const body = parsed as { ticket?: unknown; expiresAt?: unknown } | null;
    if (!body || typeof body.ticket !== 'string' || typeof body.expiresAt !== 'number') {
      throw new HubApiError(200, 'bad_response', 'Hub 返回的 WebSocket ticket 不完整');
    }
    return { ticket: body.ticket, expiresAt: body.expiresAt };
  }

  private docPath(vaultId: string, fileId: string, suffix: string): string {
    return `${this.vaultPath(vaultId)}/files/${encodeURIComponent(fileId)}/${suffix}`;
  }

  /** 文档协同意状态（M8）。 */
  async getDocInfo(vaultId: string, fileId: string): Promise<DocInfo> {
    const parsed = await this.request('GET', this.docPath(vaultId, fileId, 'doc'));
    const body = parsed as {
      fileId?: unknown;
      initialized?: unknown;
      latestSnapshot?: unknown;
      maxUpdateSeq?: unknown;
    } | null;
    if (
      !body ||
      typeof body.fileId !== 'string' ||
      typeof body.initialized !== 'boolean' ||
      typeof body.maxUpdateSeq !== 'number'
    ) {
      throw new HubApiError(200, 'bad_response', 'Hub 返回的文档状态不完整');
    }
    let latest: DocSnapshotInfo | null = null;
    if (body.latestSnapshot !== null && body.latestSnapshot !== undefined) {
      const snap = body.latestSnapshot as Partial<DocSnapshotInfo>;
      if (
        typeof snap.snapshotId !== 'string' ||
        typeof snap.coveredSeq !== 'number' ||
        typeof snap.blobId !== 'string' ||
        typeof snap.ciphertextBytes !== 'number' ||
        typeof snap.createdAt !== 'number'
      ) {
        throw new HubApiError(200, 'bad_response', 'Hub 返回的文档快照不完整');
      }
      latest = {
        snapshotId: snap.snapshotId,
        coveredSeq: snap.coveredSeq,
        blobId: snap.blobId,
        ciphertextBytes: snap.ciphertextBytes,
        createdAt: snap.createdAt,
      };
    }
    return {
      fileId: body.fileId,
      initialized: body.initialized,
      latestSnapshot: latest,
      maxUpdateSeq: body.maxUpdateSeq,
    };
  }

  /** 初始化文档（首个设备；已有文档时 Hub 回 409 doc_exists）。 */
  async initDoc(vaultId: string, fileId: string, input: DocSnapshotInput): Promise<{ snapshotId: string; coveredSeq: number }> {
    const parsed = await this.request('POST', this.docPath(vaultId, fileId, 'doc'), input);
    const body = parsed as { snapshotId?: unknown; coveredSeq?: unknown } | null;
    if (!body || typeof body.snapshotId !== 'string' || typeof body.coveredSeq !== 'number') {
      throw new HubApiError(200, 'bad_response', 'Hub 返回的文档初始化结果不完整');
    }
    return { snapshotId: body.snapshotId, coveredSeq: body.coveredSeq };
  }

  /** 按 seq 升序拉取 doc updates 一页。 */
  async listDocUpdates(vaultId: string, fileId: string, opts: { since?: number; limit?: number } = {}): Promise<DocUpdatePage> {
    const query = new URLSearchParams({
      since: String(opts.since ?? 0),
      limit: String(opts.limit ?? 200),
    });
    const parsed = await this.request('GET', `${this.docPath(vaultId, fileId, 'updates')}?${query.toString()}`);
    const body = parsed as { updates?: unknown; limit?: unknown; hasMore?: unknown } | null;
    if (!body || !Array.isArray(body.updates) || typeof body.limit !== 'number' || typeof body.hasMore !== 'boolean') {
      throw new HubApiError(200, 'bad_response', 'Hub 返回的文档更新列表不完整');
    }
    const updates: DocUpdate[] = body.updates.map((raw) => {
      const u = raw as Partial<DocUpdate> | null;
      if (
        !u ||
        typeof u.updateId !== 'string' ||
        typeof u.seq !== 'number' ||
        typeof u.blobId !== 'string' ||
        typeof u.ciphertextBytes !== 'number' ||
        typeof u.deviceId !== 'string' ||
        typeof u.createdAt !== 'number'
      ) {
        throw new HubApiError(200, 'bad_response', 'Hub 返回的文档更新条目不完整');
      }
      return {
        updateId: u.updateId,
        seq: u.seq,
        blobId: u.blobId,
        ciphertextBytes: u.ciphertextBytes,
        deviceId: u.deviceId,
        createdAt: u.createdAt,
      };
    });
    return { updates, limit: body.limit, hasMore: body.hasMore };
  }

  /** 提交一条 doc update（updateId 幂等）。 */
  async putDocUpdate(vaultId: string, fileId: string, input: DocUpdateInput): Promise<{ updateId: string; seq: number }> {
    const parsed = await this.request('POST', this.docPath(vaultId, fileId, 'updates'), input);
    const body = parsed as { updateId?: unknown; seq?: unknown } | null;
    if (!body || typeof body.updateId !== 'string' || typeof body.seq !== 'number') {
      throw new HubApiError(200, 'bad_response', 'Hub 返回的文档更新创建结果不完整');
    }
    return { updateId: body.updateId, seq: body.seq };
  }

  /** 追加一个压缩快照（coveredSeq 不得超过当前最大 update seq）。 */
  async putDocSnapshot(vaultId: string, fileId: string, input: DocSnapshotInput): Promise<{ snapshotId: string }> {
    const parsed = await this.request('POST', this.docPath(vaultId, fileId, 'snapshots'), input);
    const body = parsed as { snapshotId?: unknown } | null;
    if (!body || typeof body.snapshotId !== 'string') {
      throw new HubApiError(200, 'bad_response', 'Hub 返回的文档快照创建结果不完整');
    }
    return { snapshotId: body.snapshotId };
  }
}

function parseVaultSettings(raw: unknown): VaultSettings {
  const body = raw as { crdtEnabled?: unknown } | null;
  if (!body || typeof body.crdtEnabled !== 'boolean') {
    throw new HubApiError(200, 'bad_response', 'Hub 返回的 vault 设置不完整');
  }
  return { crdtEnabled: body.crdtEnabled };
}

function parseEvent(raw: unknown): EventInfo {
  const body = raw as Partial<EventInfo> | null;
  if (
    !body ||
    typeof body.seq !== 'number' ||
    typeof body.kind !== 'string' ||
    (body.fileId !== null && typeof body.fileId !== 'string') ||
    (body.revId !== null && typeof body.revId !== 'string') ||
    (body.deviceId !== null && typeof body.deviceId !== 'string') ||
    (body.updateId !== null && body.updateId !== undefined && typeof body.updateId !== 'string') ||
    typeof body.createdAt !== 'number'
  ) {
    throw new HubApiError(200, 'bad_response', 'Hub 返回的事件条目不完整');
  }
  return {
    seq: body.seq,
    kind: body.kind,
    fileId: body.fileId ?? null,
    revId: body.revId ?? null,
    deviceId: body.deviceId ?? null,
    updateId: body.updateId ?? null,
    createdAt: body.createdAt,
  };
}
