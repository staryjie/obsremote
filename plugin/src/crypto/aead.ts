import * as sodiumNamespace from 'libsodium-wrappers-sumo';

type SodiumApi = typeof sodiumNamespace;

/** 同 crypto/keys.ts：完整 API 在 default 导出对象上，ready 后才逐步补全。 */
function resolveSodium(ns: SodiumApi): SodiumApi {
  const holder = ns as unknown as { default?: SodiumApi };
  return holder.default ?? ns;
}

const sodium: SodiumApi = resolveSodium(sodiumNamespace);

export const BLOB_FRAME_VERSION = 1;
export const BLOB_FRAME_ALG_XCHACHA20 = 1;

const NONCE_BYTES = 24;
const TAG_BYTES = 16;
const HASH_BYTES = 32;
const BLOB_ID_BYTES = 16;
const CONTENT_KEY_BYTES = 32;

/** blob 的角色：内容、manifest、awareness 使用不同 AAD 前缀，防止互换密文。 */
export type BlobRole = 'blob' | 'manifest' | 'awareness';

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

/** 明文内容的 BLAKE2b-256（keyed 为空），64 个 hex 字符，写入 manifest.contentHash 与本地状态 hash。 */
export async function contentHash(bytes: Uint8Array): Promise<string> {
  await sodium.ready;
  const digest = sodium.crypto_generichash(HASH_BYTES, bytes, null);
  if (digest.length !== HASH_BYTES) throw new Error('哈希长度不合法');
  return toHex(digest);
}

/** 明文到 blob_id 的 keyed-hash：BLAKE2b-128（16 字节 keyed），32 个 hex 字符。 */
export async function blobIdFor(bytes: Uint8Array, blobIdKey: Uint8Array): Promise<string> {
  await sodium.ready;
  if (blobIdKey.length !== CONTENT_KEY_BYTES) throw new Error('blobIdKey 长度必须为 32 字节');
  const digest = sodium.crypto_generichash(BLOB_ID_BYTES, bytes, blobIdKey);
  return toHex(digest);
}

/**
 * blob / manifest 的 AAD：`obsremote:v1:<role>:<vaultId>:<blobId>`。
 * 绑定 vault 与 blob_id（由明文 hash 得到，跨修订复用），因此 AAD 不含 rev_id / file_id。
 */
export function aadFor(role: BlobRole, vaultId: string, blobId: string): Uint8Array {
  return new TextEncoder().encode(`obsremote:v1:${role}:${vaultId}:${blobId}`);
}

/** 加密明文为帧：version(1)=1 | alg(1)=1 | nonce(24) | ciphertext+tag(16)。 */
export async function encryptBlob(plaintext: Uint8Array, key: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  await sodium.ready;
  if (key.length !== CONTENT_KEY_BYTES) throw new Error('内容密钥长度必须为 32 字节');
  const nonce = sodium.randombytes_buf(NONCE_BYTES);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(plaintext, aad, null, nonce, key);
  const frame = new Uint8Array(2 + NONCE_BYTES + ct.length);
  frame[0] = BLOB_FRAME_VERSION;
  frame[1] = BLOB_FRAME_ALG_XCHACHA20;
  frame.set(nonce, 2);
  frame.set(ct, 2 + NONCE_BYTES);
  return frame;
}

/** 解密密文帧；长度/版本/算法/认证任一不符都抛中文错误。 */
export async function decryptBlob(frame: Uint8Array, key: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  await sodium.ready;
  if (key.length !== CONTENT_KEY_BYTES) throw new Error('内容密钥长度必须为 32 字节');
  if (frame.length < 2 + NONCE_BYTES + TAG_BYTES) throw new Error('密文数据过短');
  if (frame[0] !== BLOB_FRAME_VERSION || frame[1] !== BLOB_FRAME_ALG_XCHACHA20) {
    throw new Error('不支持的密文格式');
  }
  const nonce = frame.subarray(2, 2 + NONCE_BYTES);
  const ct = frame.subarray(2 + NONCE_BYTES);
  try {
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ct, aad, nonce, key);
  } catch {
    throw new Error('密文校验失败');
  }
}

/** 校验 hex 字符串是否为 32 位小写 hex（blob_id 形态）。 */
export function isBlobId(hex: string): boolean {
  return /^[0-9a-f]{32}$/.test(hex);
}

/** 校验 hex 字符串是否为 64 位小写 hex（contentHash 形态）。 */
export function isContentHash(hex: string): boolean {
  return /^[0-9a-f]{64}$/.test(hex);
}
