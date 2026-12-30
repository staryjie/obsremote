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

export class HubApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message?: string,
  ) {
    super(message ?? `Hub 请求失败（${status}${code ? `，${code}` : ''}）`);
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

/** Hub REST 客户端（M1 只需要配对与 vault 密钥两个接口）。 */
export class HubClient {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly transport: Transport,
    private readonly token?: string,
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
}
