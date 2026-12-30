import { describe, expect, it } from 'vitest';
import sodium from 'libsodium-wrappers-sumo';
import {
  createKdfParams,
  deriveKek,
  deriveSubkeys,
  fromBase64,
  generateVdk,
  keyWrapAad,
  toBase64,
  unwrapVdk,
  wrapVdk,
  type KdfParams,
} from '../src/crypto/keys';

async function fastParams(): Promise<KdfParams> {
  await sodium.ready;
  return {
    kdfAlg: 'argon2id13',
    kdfOps: 1,
    kdfMemKib: 8192,
    salt: sodium.randombytes_buf(sodium.crypto_pwhash_SALTBYTES),
  };
}

async function roundTripFixture() {
  const params = await fastParams();
  const kek = await deriveKek('correct horse battery staple', params);
  const vdk = await generateVdk();
  const aad = keyWrapAad('vault-1');
  const frame = await wrapVdk(vdk, kek, aad);
  return { params, kek, vdk, aad, frame };
}

describe('vault key wrapping', () => {
  it('wraps and unwraps the vault data key', async () => {
    const { kek, vdk, aad, frame } = await roundTripFixture();
    expect(frame[0]).toBe(1);
    expect(frame[1]).toBe(1);
    expect(frame.length).toBe(2 + 24 + 32 + 16);

    const unwrapped = await unwrapVdk(frame, kek, aad);
    expect(Array.from(unwrapped)).toEqual(Array.from(vdk));
  });

  it('produces a different frame each time (random nonce)', async () => {
    const { kek, vdk, aad } = await roundTripFixture();
    const frameA = await wrapVdk(vdk, kek, aad);
    const frameB = await wrapVdk(vdk, kek, aad);
    expect(Array.from(frameA)).not.toEqual(Array.from(frameB));
    expect(Array.from(await unwrapVdk(frameB, kek, aad))).toEqual(Array.from(vdk));
  });

  it('rejects a wrong passphrase', async () => {
    const { params, aad, frame } = await roundTripFixture();
    const wrongKek = await deriveKek('wrong passphrase here', params);
    await expect(unwrapVdk(frame, wrongKek, aad)).rejects.toThrow('口令错误，无法解封数据密钥');
  });

  it('rejects a different vault id in the AAD', async () => {
    const { kek, aad, frame } = await roundTripFixture();
    await expect(unwrapVdk(frame, kek, keyWrapAad('vault-2'))).rejects.toThrow(
      '口令错误，无法解封数据密钥',
    );
    expect((await unwrapVdk(frame, kek, aad)).length).toBe(32);
  });

  it('rejects a tampered frame', async () => {
    const { kek, aad, frame } = await roundTripFixture();
    const tampered = new Uint8Array(frame);
    tampered[tampered.length - 1] ^= 0xff;
    await expect(unwrapVdk(tampered, kek, aad)).rejects.toThrow('口令错误，无法解封数据密钥');
  });

  it('rejects malformed frames', async () => {
    const { kek, aad } = await roundTripFixture();
    await expect(unwrapVdk(new Uint8Array(10), kek, aad)).rejects.toThrow('密钥包裹数据过短');
    const wrongVersion = new Uint8Array(2 + 24 + 32 + 16);
    wrongVersion[0] = 2;
    wrongVersion[1] = 1;
    await expect(unwrapVdk(wrongVersion, kek, aad)).rejects.toThrow('不支持的密钥包裹格式');
  });
});

describe('subkeys', () => {
  it('derives deterministic, distinct, 32-byte subkeys', async () => {
    const vdk = await generateVdk();
    const a = await deriveSubkeys(vdk);
    const b = await deriveSubkeys(vdk);
    const values = [a.contentKey, a.manifestKey, a.blobIdKey, a.indexKey];
    for (const key of values) expect(key.length).toBe(32);
    expect(Array.from(a.contentKey)).toEqual(Array.from(b.contentKey));
    expect(Array.from(a.manifestKey)).toEqual(Array.from(b.manifestKey));
    expect(Array.from(a.blobIdKey)).toEqual(Array.from(b.blobIdKey));
    expect(Array.from(a.indexKey)).toEqual(Array.from(b.indexKey));
    const hex = new Set(values.map((k) => Buffer.from(k).toString('hex')));
    expect(hex.size).toBe(4);
    // 与 libsodium 直接调用一致
    expect(Array.from(a.contentKey)).toEqual(
      Array.from(sodium.crypto_kdf_derive_from_key(32, 1, 'OBSR_CNT', vdk)),
    );
  });
});

describe('kdf defaults', () => {
  it('uses libsodium MODERATE Argon2id parameters', async () => {
    const params = await createKdfParams();
    expect(params.kdfAlg).toBe('argon2id13');
    expect(params.kdfOps).toBe(sodium.crypto_pwhash_OPSLIMIT_MODERATE);
    expect(params.kdfOps).toBe(3);
    expect(params.kdfMemKib).toBe(sodium.crypto_pwhash_MEMLIMIT_MODERATE / 1024);
    expect(params.kdfMemKib).toBe(262144);
    expect(params.salt.length).toBe(16);
  });

  it('rejects unsupported kdf algorithm', async () => {
    const params = await fastParams();
    await expect(
      deriveKek('correct horse battery staple', { ...params, kdfAlg: 'scrypt' as never }),
    ).rejects.toThrow('不支持的 KDF 算法');
  });
});

describe('base64 helpers', () => {
  it('round-trips bytes', async () => {
    const bytes = sodium.randombytes_buf(66);
    const text = await toBase64(bytes);
    expect(text).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(Array.from(await fromBase64(text))).toEqual(Array.from(bytes));
  });
});
