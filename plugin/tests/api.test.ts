import { describe, expect, it } from 'vitest';
import {
  HubApiError,
  HubClient,
  type HttpRequestInit,
  type HttpResponseInit,
  type Transport,
  type VaultKeyBundle,
} from '../src/remote/api';

class FakeTransport {
  readonly requests: HttpRequestInit[] = [];

  constructor(private readonly handler: (req: HttpRequestInit) => HttpResponseInit) {}

  readonly transport: Transport = async (req) => {
    this.requests.push(req);
    return this.handler(req);
  };
}

function json(status: number, body: unknown): HttpResponseInit {
  return { status, text: JSON.stringify(body) };
}

const BUNDLE: VaultKeyBundle = {
  kdfAlg: 'argon2id13',
  kdfOps: 3,
  kdfMemKib: 262144,
  kdfSalt: 'AAAAAAAAAAAAAAAAAAAAAA==',
  wrappedKey: 'AQE=',
  wrappedVer: 1,
  keyVersion: 1,
};

describe('HubClient', () => {
  it('redeems a pairing code and returns the device token', async () => {
    const fake = new FakeTransport(() =>
      json(200, { vaultId: 'v1', deviceId: 'd1', token: 'tok' }),
    );
    const client = new HubClient('https://hub.test/', fake.transport);
    const result = await client.redeem('ABCDE-FGHJK');
    expect(result).toEqual({ vaultId: 'v1', deviceId: 'd1', token: 'tok' });
    expect(fake.requests).toHaveLength(1);
    const req = fake.requests[0];
    expect(req.url).toBe('https://hub.test/api/v1/pair/redeem');
    expect(req.method).toBe('POST');
    expect(req.headers?.['Content-Type']).toBe('application/json');
    expect(req.headers?.Authorization).toBeUndefined();
    expect(JSON.parse(req.body ?? '{}')).toEqual({ code: 'ABCDE-FGHJK' });
  });

  it('maps API errors to HubApiError with the error code', async () => {
    const fake = new FakeTransport(() => json(401, { error: 'invalid_code' }));
    const client = new HubClient('https://hub.test', fake.transport);
    await expect(client.redeem('ABCDE-FGHJK')).rejects.toMatchObject({
      name: 'HubApiError',
      status: 401,
      code: 'invalid_code',
    });
  });

  it('describes an expired device token clearly', async () => {
    const fake = new FakeTransport(() => json(401, { error: 'token_expired' }));
    const client = new HubClient('https://hub.test', fake.transport, 'tok');
    const error = await client.getVaultKey('v1').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HubApiError);
    expect(error).toMatchObject({ status: 401, code: 'token_expired' });
    expect((error as Error).message).toContain('续期');
  });

  it('handles non-JSON error bodies', async () => {
    const fake = new FakeTransport(() => ({ status: 502, text: '<html>bad gateway</html>' }));
    const client = new HubClient('https://hub.test', fake.transport);
    await expect(client.redeem('ABCDE-FGHJK')).rejects.toMatchObject({
      status: 502,
      code: 'http_502',
    });
  });

  it('rejects an incomplete redeem response', async () => {
    const fake = new FakeTransport(() => json(200, { vaultId: 'v1' }));
    const client = new HubClient('https://hub.test', fake.transport);
    await expect(client.redeem('ABCDE-FGHJK')).rejects.toMatchObject({
      code: 'bad_response',
    });
  });

  it('wraps transport failures as network errors', async () => {
    const failing: Transport = async () => {
      throw new Error('connection refused');
    };
    const client = new HubClient('https://hub.test', failing);
    const error = await client.redeem('ABCDE-FGHJK').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HubApiError);
    expect(error).toMatchObject({ status: 0, code: 'network' });
    expect((error as Error).message).toContain('connection refused');
  });

  it('treats 404 no_key as "no bundle yet"', async () => {
    const fake = new FakeTransport(() => json(404, { error: 'no_key' }));
    const client = new HubClient('https://hub.test', fake.transport, 'tok');
    await expect(client.getVaultKey('v1')).resolves.toBeNull();
    const req = fake.requests[0];
    expect(req.url).toBe('https://hub.test/api/v1/vaults/v1/key');
    expect(req.headers?.Authorization).toBe('Bearer tok');
  });

  it('returns the bundle with all fields', async () => {
    const fake = new FakeTransport(() => json(200, BUNDLE));
    const client = new HubClient('https://hub.test', fake.transport, 'tok');
    await expect(client.getVaultKey('v1')).resolves.toEqual(BUNDLE);
  });

  it('throws on a 403 from another vault', async () => {
    const fake = new FakeTransport(() => json(403, { error: 'forbidden' }));
    const client = new HubClient('https://hub.test', fake.transport, 'tok');
    await expect(client.getVaultKey('v2')).rejects.toMatchObject({
      status: 403,
      code: 'forbidden',
    });
  });

  it('sends the bundle on PUT and surfaces 409', async () => {
    const fake = new FakeTransport(() => json(409, { error: 'key_exists' }));
    const client = new HubClient('https://hub.test', fake.transport, 'tok');
    await expect(client.putVaultKey('v1', BUNDLE)).rejects.toMatchObject({
      status: 409,
      code: 'key_exists',
    });
    const req = fake.requests[0];
    expect(req.method).toBe('PUT');
    expect(req.headers?.Authorization).toBe('Bearer tok');
    expect(JSON.parse(req.body ?? '{}')).toEqual(BUNDLE);
  });

  it('rejects invalid base urls', () => {
    const transport: Transport = async () => json(200, {});
    expect(() => new HubClient('ftp://hub.test', transport)).toThrow('Hub 地址不合法');
    expect(() => new HubClient('https://hub.test/?x=1', transport)).toThrow('Hub 地址不合法');
    expect(() => new HubClient('', transport)).toThrow('Hub 地址不合法');
  });
});
