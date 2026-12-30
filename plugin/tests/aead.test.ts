import { describe, expect, it } from 'vitest';
import sodium from 'libsodium-wrappers-sumo';
import {
  aadFor,
  blobIdFor,
  contentHash,
  decryptBlob,
  encryptBlob,
  isBlobId,
  isContentHash,
} from '../src/crypto/aead';
import { deriveSubkeys, generateVdk } from '../src/crypto/keys';

const V = '588024c7-3320-4fc2-a247-ddffaef3a0b1';

async function fixture() {
  await sodium.ready;
  const vdk = await generateVdk();
  const keys = await deriveSubkeys(vdk);
  const plaintext = new TextEncoder().encode('hello 世界\n');
  const blobId = await blobIdFor(plaintext, keys.blobIdKey);
  const aad = aadFor('blob', V, blobId);
  const frame = await encryptBlob(plaintext, keys.contentKey, aad);
  return { keys, plaintext, blobId, aad, frame };
}

describe('aead', () => {
  it('derives deterministic 32-hex blob ids and 64-hex content hashes', async () => {
    await sodium.ready;
    const vdk = await generateVdk();
    const keys = await deriveSubkeys(vdk);
    const bytes = new TextEncoder().encode('same plaintext');
    const id1 = await blobIdFor(bytes, keys.blobIdKey);
    const id2 = await blobIdFor(bytes, keys.blobIdKey);
    expect(id1).toBe(id2);
    expect(isBlobId(id1)).toBe(true);
    expect(id1).toHaveLength(32);

    const h1 = await contentHash(bytes);
    const h2 = await contentHash(bytes);
    expect(h1).toBe(h2);
    expect(isContentHash(h1)).toBe(true);
    expect(h1).toHaveLength(64);
    // 不同明文 → 不同 id/hash
    expect(await blobIdFor(new TextEncoder().encode('other'), keys.blobIdKey)).not.toBe(id1);
    expect(await contentHash(new TextEncoder().encode('other'))).not.toBe(h1);
  });

  it('blob_id depends on the blobIdKey (keyed hash)', async () => {
    await sodium.ready;
    const keys = await deriveSubkeys(await generateVdk());
    const other = await deriveSubkeys(await generateVdk());
    const bytes = new TextEncoder().encode('x');
    expect(await blobIdFor(bytes, keys.blobIdKey)).not.toBe(await blobIdFor(bytes, other.blobIdKey));
  });

  it('builds distinct AAD per role/vault/blob', () => {
    const text = (u: Uint8Array) => new TextDecoder().decode(u);
    expect(text(aadFor('blob', V, 'a'.repeat(32)))).toBe(`obsremote:v1:blob:${V}:${'a'.repeat(32)}`);
    expect(text(aadFor('manifest', V, 'a'.repeat(32)))).toBe(`obsremote:v1:manifest:${V}:${'a'.repeat(32)}`);
    expect(aadFor('blob', V, 'a'.repeat(32))).not.toEqual(aadFor('manifest', V, 'a'.repeat(32)));
    expect(aadFor('blob', V, 'a'.repeat(32))).not.toEqual(aadFor('blob', 'other', 'a'.repeat(32)));
  });

  it('encrypts to a versioned frame and decrypts back', async () => {
    const { keys, plaintext, aad, frame } = await fixture();
    expect(frame[0]).toBe(1);
    expect(frame[1]).toBe(1);
    expect(frame.length).toBe(2 + 24 + plaintext.length + 16);
    const out = await decryptBlob(frame, keys.contentKey, aad);
    expect(out).toEqual(plaintext);
  });

  it('rejects tampered ciphertext, wrong AAD, wrong key, bad frame header and short frame', async () => {
    const { keys, aad, frame } = await fixture();

    const tampered = frame.slice();
    tampered[tampered.length - 1] ^= 0xff;
    await expect(decryptBlob(tampered, keys.contentKey, aad)).rejects.toThrow('密文校验失败');

    await expect(decryptBlob(frame, keys.contentKey, aadFor('manifest', V, 'x'))).rejects.toThrow('密文校验失败');

    const otherKey = (await deriveSubkeys(await generateVdk())).contentKey;
    await expect(decryptBlob(frame, otherKey, aad)).rejects.toThrow('密文校验失败');

    const badHeader = frame.slice();
    badHeader[0] = 9;
    await expect(decryptBlob(badHeader, keys.contentKey, aad)).rejects.toThrow('不支持的密文格式');
    const badAlg = frame.slice();
    badAlg[1] = 9;
    await expect(decryptBlob(badAlg, keys.contentKey, aad)).rejects.toThrow('不支持的密文格式');

    await expect(decryptBlob(frame.subarray(0, 10), keys.contentKey, aad)).rejects.toThrow('密文数据过短');
  });
});
