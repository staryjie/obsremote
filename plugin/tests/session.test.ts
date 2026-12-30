import { describe, expect, it } from 'vitest';
import sodium from 'libsodium-wrappers-sumo';
import type { KdfParams } from '../src/crypto/keys';
import type { Transport, VaultKeyBundle } from '../src/remote/api';
import { connectVault } from '../src/session';

interface FakeHub {
  transport: Transport;
  codes: Map<string, string>;
  keys: Map<string, VaultKeyBundle>;
}

/** 内存版 Hub：实现 pair/redeem 与 vault key 的 GET/PUT，反映真实服务端语义。 */
function createFakeHub(): FakeHub {
  const codes = new Map<string, string>();
  const keys = new Map<string, VaultKeyBundle>();
  const tokens = new Map<string, string>();
  let deviceSeq = 0;
  const reply = (status: number, body: unknown) => ({ status, text: JSON.stringify(body) });

  const transport: Transport = async (req) => {
    const path = new URL(req.url).pathname;
    if (req.method === 'POST' && path === '/api/v1/pair/redeem') {
      const code = (JSON.parse(req.body ?? '{}') as { code?: string }).code ?? '';
      const vaultId = codes.get(code);
      if (!vaultId) return reply(401, { error: 'invalid_code' });
      codes.delete(code);
      const token = `token-${++deviceSeq}`;
      tokens.set(token, vaultId);
      return reply(200, { vaultId, deviceId: `device-${deviceSeq}`, token });
    }
    const match = /^\/api\/v1\/vaults\/([^/]+)\/key$/.exec(path);
    if (!match) return reply(404, { error: 'not_implemented' });
    const vaultId = decodeURIComponent(match[1]);
    const token = (req.headers?.Authorization ?? '').replace(/^Bearer /, '');
    if (tokens.get(token) !== vaultId) return reply(401, { error: 'unauthorized' });
    if (req.method === 'GET') {
      const bundle = keys.get(vaultId);
      return bundle ? reply(200, bundle) : reply(404, { error: 'no_key' });
    }
    if (req.method === 'PUT') {
      if (keys.has(vaultId)) return reply(409, { error: 'key_exists' });
      keys.set(vaultId, JSON.parse(req.body ?? '{}') as VaultKeyBundle);
      return reply(201, { ok: true });
    }
    return reply(404, { error: 'not_implemented' });
  };
  return { transport, codes, keys };
}

async function fastParams(): Promise<KdfParams> {
  await sodium.ready;
  return {
    kdfAlg: 'argon2id13',
    kdfOps: 1,
    kdfMemKib: 8192,
    salt: sodium.randombytes_buf(sodium.crypto_pwhash_SALTBYTES),
  };
}

const HUB = 'https://hub.test';
const PASSPHRASE = 'correct horse battery staple';

describe('connectVault', () => {
  it('bootstraps a vault from the first device', async () => {
    const hub = createFakeHub();
    hub.codes.set('ABCDE-FGHJK', 'vault-1');
    const result = await connectVault({
      hubUrl: HUB,
      pairingCode: 'ABCDE-FGHJK',
      passphrase: PASSPHRASE,
      transport: hub.transport,
      createParams: fastParams,
    });
    expect(result.created).toBe(true);
    expect(result.vaultId).toBe('vault-1');
    expect(result.deviceId).toBe('device-1');
    expect(result.deviceToken).toBe('token-1');
    expect(result.vdk.length).toBe(32);
    expect(result.keyBundle.wrappedVer).toBe(1);
    expect(result.keyBundle.keyVersion).toBe(1);
    expect(result.keyBundle.kdfSalt).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(hub.keys.get('vault-1')).toEqual(result.keyBundle);
    expect(hub.codes.has('ABCDE-FGHJK')).toBe(false);
  });

  it('lets a second device unlock the same vault data key', async () => {
    const hub = createFakeHub();
    hub.codes.set('ABCDE-FGHJK', 'vault-1');
    const first = await connectVault({
      hubUrl: HUB,
      pairingCode: 'ABCDE-FGHJK',
      passphrase: PASSPHRASE,
      transport: hub.transport,
      createParams: fastParams,
    });
    hub.codes.set('ZZZZZ-ZZZZZ', 'vault-1');
    const second = await connectVault({
      hubUrl: HUB,
      pairingCode: 'ZZZZZ-ZZZZZ',
      passphrase: PASSPHRASE,
      transport: hub.transport,
      createParams: fastParams,
    });
    expect(second.created).toBe(false);
    expect(second.vaultId).toBe('vault-1');
    expect(Array.from(second.vdk)).toEqual(Array.from(first.vdk));
    // 已有设备令牌时不再需要配对码
    const third = await connectVault({
      hubUrl: HUB,
      passphrase: PASSPHRASE,
      vaultId: 'vault-1',
      deviceId: second.deviceId,
      deviceToken: second.deviceToken,
      transport: hub.transport,
    });
    expect(third.created).toBe(false);
    expect(Array.from(third.vdk)).toEqual(Array.from(first.vdk));
  });

  it('falls back to the existing bundle when another device wins the race', async () => {
    const hub = createFakeHub();
    hub.codes.set('AAAAA-AAAAA', 'vault-1');
    hub.codes.set('BBBBB-BBBBB', 'vault-1');
    const first = await connectVault({
      hubUrl: HUB,
      pairingCode: 'AAAAA-AAAAA',
      passphrase: PASSPHRASE,
      transport: hub.transport,
      createParams: fastParams,
    });
    // 在第二台设备读到 no_key 之后、PUT 之前，另一台设备写入密钥
    let firstGet = true;
    const racing: Transport = async (req) => {
      if (req.method === 'GET' && req.url.includes('/key') && firstGet) {
        firstGet = false;
        return { status: 404, text: JSON.stringify({ error: 'no_key' }) };
      }
      return hub.transport(req);
    };
    const second = await connectVault({
      hubUrl: HUB,
      pairingCode: 'BBBBB-BBBBB',
      passphrase: PASSPHRASE,
      transport: racing,
      createParams: fastParams,
    });
    expect(second.created).toBe(false);
    expect(Array.from(second.vdk)).toEqual(Array.from(first.vdk));
    expect(second.keyBundle).toEqual(first.keyBundle);
  });

  it('rejects a wrong passphrase for an existing vault', async () => {
    const hub = createFakeHub();
    hub.codes.set('ABCDE-FGHJK', 'vault-1');
    await connectVault({
      hubUrl: HUB,
      pairingCode: 'ABCDE-FGHJK',
      passphrase: PASSPHRASE,
      transport: hub.transport,
      createParams: fastParams,
    });
    hub.codes.set('ZZZZZ-ZZZZZ', 'vault-1');
    await expect(
      connectVault({
        hubUrl: HUB,
        pairingCode: 'ZZZZZ-ZZZZZ',
        passphrase: 'another passphrase here',
        transport: hub.transport,
        createParams: fastParams,
      }),
    ).rejects.toThrow('口令错误，无法解封数据密钥');
  });

  it('validates inputs before talking to the hub', async () => {
    const hub = createFakeHub();
    await expect(
      connectVault({ hubUrl: HUB, pairingCode: 'X', passphrase: 'short', transport: hub.transport }),
    ).rejects.toThrow('口令至少需要 10 个字符');
    await expect(
      connectVault({ hubUrl: HUB, passphrase: PASSPHRASE, transport: hub.transport }),
    ).rejects.toThrow('请输入配对码');
    await expect(
      connectVault({
        hubUrl: 'not a url',
        pairingCode: 'X',
        passphrase: PASSPHRASE,
        transport: hub.transport,
      }),
    ).rejects.toThrow('Hub 地址不合法');
  });

  it('propagates hub errors such as an invalid pairing code', async () => {
    const hub = createFakeHub();
    await expect(
      connectVault({
        hubUrl: HUB,
        pairingCode: 'ZZZZZ-ZZZZZ',
        passphrase: PASSPHRASE,
        transport: hub.transport,
      }),
    ).rejects.toMatchObject({ status: 401, code: 'invalid_code' });
  });
});
