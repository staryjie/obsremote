import * as sodiumNamespace from 'libsodium-wrappers-sumo';

type SodiumApi = typeof sodiumNamespace;

/**
 * libsodium-wrappers-sumo 的 ESM 命名空间不是 API 本体：完整 API 挂在 default 导出对象上，
 * 并且在 `ready` 解析后才会被逐个挂上。CJS 构建（esbuild 打包）的模块导出对象同理。
 * 这里统一拿到那个会被就地补全函数的本体对象；所有函数都先 await sodium.ready 再调用。
 */
function resolveSodium(ns: SodiumApi): SodiumApi {
  const holder = ns as unknown as { default?: SodiumApi };
  return holder.default ?? ns;
}

const sodium: SodiumApi = resolveSodium(sodiumNamespace);

/** KDF 算法标识（目前只有同一种）。 */
export type KdfAlg = 'argon2id13';

/** 派生 KEK 所需的参数；salt 是原始字节。 */
export interface KdfParams {
  kdfAlg: KdfAlg;
  kdfOps: number;
  kdfMemKib: number;
  salt: Uint8Array;
}

/** 由 VDK 派生的四把用途分离的子密钥。 */
export interface VaultSubkeys {
  contentKey: Uint8Array;
  manifestKey: Uint8Array;
  blobIdKey: Uint8Array;
  indexKey: Uint8Array;
}

export const KEY_FRAME_VERSION = 1;
export const KEY_FRAME_ALG_XCHACHA20 = 1;

const VDK_BYTES = 32;
const KEK_BYTES = 32;
const MIN_WRAPPED_BYTES = 2 + 24 + 16;
const MIN_KDF_MEM_KIB = 8 * 1024;

/**
 * 密钥包裹的 AAD：绑定 vault_id，防止把 A 库的包裹密钥挪给 B 库使用。
 * 帧格式：version(1B) | alg(1B) | nonce(24B) | ciphertext(32B)+tag(16B)。
 */
export function keyWrapAad(vaultId: string): Uint8Array {
  return new TextEncoder().encode(`obsremote:v1:keywrap:${vaultId}`);
}

/** 生成默认的 Argon2id 参数（libsodium MODERATE 档）。 */
export async function createKdfParams(): Promise<KdfParams> {
  await sodium.ready;
  return {
    kdfAlg: 'argon2id13',
    kdfOps: sodium.crypto_pwhash_OPSLIMIT_MODERATE,
    kdfMemKib: sodium.crypto_pwhash_MEMLIMIT_MODERATE / 1024,
    salt: sodium.randombytes_buf(sodium.crypto_pwhash_SALTBYTES),
  };
}

/** 用口令和 KDF 参数派生 32 字节 KEK（只用于加解封 VDK）。 */
export async function deriveKek(passphrase: string, params: KdfParams): Promise<Uint8Array> {
  await sodium.ready;
  if (params.kdfAlg !== 'argon2id13') {
    throw new Error(`不支持的 KDF 算法：${String(params.kdfAlg)}`);
  }
  if (params.salt.length !== sodium.crypto_pwhash_SALTBYTES) {
    throw new Error('KDF 盐长度不合法');
  }
  if (!Number.isInteger(params.kdfOps) || params.kdfOps < 1) {
    throw new Error('KDF ops 参数不合法');
  }
  if (!Number.isInteger(params.kdfMemKib) || params.kdfMemKib < MIN_KDF_MEM_KIB) {
    throw new Error('KDF 内存参数不合法');
  }
  return sodium.crypto_pwhash(
    KEK_BYTES,
    passphrase,
    params.salt,
    params.kdfOps,
    params.kdfMemKib * 1024,
    sodium.crypto_pwhash_ALG_ARGON2ID13,
  );
}

/** 生成随机的 vault 数据密钥（32 字节），只保存在内存中。 */
export async function generateVdk(): Promise<Uint8Array> {
  await sodium.ready;
  return sodium.randombytes_buf(VDK_BYTES);
}

/** 用 KEK 把 VDK 封装进带版本头的密文帧（XChaCha20-Poly1305 IETF）。 */
export async function wrapVdk(vdk: Uint8Array, kek: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  await sodium.ready;
  if (vdk.length !== VDK_BYTES) throw new Error('数据密钥长度必须为 32 字节');
  if (kek.length !== KEK_BYTES) throw new Error('KEK 长度必须为 32 字节');
  const nonce = sodium.randombytes_buf(sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(vdk, aad, null, nonce, kek);
  const frame = new Uint8Array(2 + nonce.length + ct.length);
  frame[0] = KEY_FRAME_VERSION;
  frame[1] = KEY_FRAME_ALG_XCHACHA20;
  frame.set(nonce, 2);
  frame.set(ct, 2 + nonce.length);
  return frame;
}

/** 用 KEK 解封 VDK；口令错误、AAD 不符或帧被篡改都会抛错。 */
export async function unwrapVdk(frame: Uint8Array, kek: Uint8Array, aad: Uint8Array): Promise<Uint8Array> {
  await sodium.ready;
  const nonceBytes = sodium.crypto_aead_xchacha20poly1305_ietf_NPUBBYTES;
  if (kek.length !== KEK_BYTES) throw new Error('KEK 长度必须为 32 字节');
  if (frame.length < MIN_WRAPPED_BYTES) throw new Error('密钥包裹数据过短');
  if (frame[0] !== KEY_FRAME_VERSION || frame[1] !== KEY_FRAME_ALG_XCHACHA20) {
    throw new Error('不支持的密钥包裹格式');
  }
  const nonce = frame.subarray(2, 2 + nonceBytes);
  const ct = frame.subarray(2 + nonceBytes);
  let vdk: Uint8Array;
  try {
    vdk = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, ct, aad, nonce, kek);
  } catch {
    throw new Error('口令错误，无法解封数据密钥');
  }
  if (vdk.length !== VDK_BYTES) {
    vdk.fill(0);
    throw new Error('解封出的数据密钥长度不合法');
  }
  return vdk;
}

/** 从 VDK 派生内容、manifest、blobId、索引四把子密钥。 */
export async function deriveSubkeys(vdk: Uint8Array): Promise<VaultSubkeys> {
  await sodium.ready;
  if (vdk.length !== VDK_BYTES) throw new Error('数据密钥长度不合法');
  return {
    contentKey: sodium.crypto_kdf_derive_from_key(32, 1, 'OBSR_CNT', vdk),
    manifestKey: sodium.crypto_kdf_derive_from_key(32, 2, 'OBSR_MNF', vdk),
    blobIdKey: sodium.crypto_kdf_derive_from_key(32, 3, 'OBSR_BID', vdk),
    indexKey: sodium.crypto_kdf_derive_from_key(32, 4, 'OBSR_IDX', vdk),
  };
}

/** 擦除内存中的密钥（sodium.memzero）。 */
export async function wipeBytes(bytes: Uint8Array): Promise<void> {
  await sodium.ready;
  sodium.memzero(bytes);
}

/** 标准 base64 编码（带填充），用于与 Hub 交换参数。 */
export async function toBase64(bytes: Uint8Array): Promise<string> {
  await sodium.ready;
  return sodium.to_base64(bytes, sodium.base64_variants.ORIGINAL);
}

/** 解码标准 base64。 */
export async function fromBase64(text: string): Promise<Uint8Array> {
  await sodium.ready;
  return sodium.from_base64(text, sodium.base64_variants.ORIGINAL);
}
