import {
  createKdfParams,
  deriveKek,
  fromBase64,
  generateVdk,
  keyWrapAad,
  toBase64,
  unwrapVdk,
  wipeBytes,
  wrapVdk,
  type KdfParams,
} from './crypto/keys';
import { HubApiError, HubClient, type Transport, type VaultKeyBundle } from './remote/api';
import { MIN_PASSPHRASE_LENGTH } from './util/passphrase';
import { normalizeServerUrl } from './util/url';

export { MIN_PASSPHRASE_LENGTH };

export interface ConnectOptions {
  hubUrl: string;
  passphrase: string;
  transport: Transport;
  pairingCode?: string;
  vaultId?: string;
  deviceId?: string;
  deviceToken?: string;
  /** 测试可注入更轻的 KDF 参数；生产用 libsodium MODERATE。 */
  createParams?: () => Promise<KdfParams>;
}

export interface ConnectResult {
  vaultId: string;
  deviceId: string;
  deviceToken: string;
  keyBundle: VaultKeyBundle;
  vdk: Uint8Array;
  created: boolean;
}

/** 用已有密钥包裹 + 口令解出 VDK（KEK 用完即擦）。 */
async function unlockBundle(bundle: VaultKeyBundle, passphrase: string, vaultId: string): Promise<Uint8Array> {
  const salt = await fromBase64(bundle.kdfSalt);
  const kek = await deriveKek(passphrase, {
    kdfAlg: bundle.kdfAlg as KdfParams['kdfAlg'],
    kdfOps: bundle.kdfOps,
    kdfMemKib: bundle.kdfMemKib,
    salt,
  });
  try {
    const frame = await fromBase64(bundle.wrappedKey);
    return await unwrapVdk(frame, kek, keyWrapAad(vaultId));
  } finally {
    await wipeBytes(kek);
  }
}

/**
 * 连接 vault：必要时用配对码兑换设备令牌；首台设备创建 VDK 并上传包裹，
 * 已有 vault 则用口令解封 VDK。成功后 VDK 只在内存里返回给调用方。
 */
export async function connectVault(options: ConnectOptions): Promise<ConnectResult> {
  const hubUrl = normalizeServerUrl(options.hubUrl);
  if (!hubUrl) throw new Error('Hub 地址不合法');
  if (options.passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`口令至少需要 ${MIN_PASSPHRASE_LENGTH} 个字符`);
  }

  let vaultId = options.vaultId ?? '';
  let deviceId = options.deviceId ?? '';
  let deviceToken = options.deviceToken ?? '';

  if (!deviceToken) {
    const code = (options.pairingCode ?? '').trim();
    if (!code) throw new Error('请输入配对码');
    const anonymous = new HubClient(hubUrl, options.transport);
    const redeemed = await anonymous.redeem(code);
    vaultId = redeemed.vaultId;
    deviceId = redeemed.deviceId;
    deviceToken = redeemed.token;
  }
  if (!vaultId) throw new Error('缺少 vault_id，请重新配对');

  const client = new HubClient(hubUrl, options.transport, deviceToken);
  let bundle = await client.getVaultKey(vaultId);
  let vdk: Uint8Array;
  let created = false;

  if (bundle) {
    vdk = await unlockBundle(bundle, options.passphrase, vaultId);
  } else {
    const params = await (options.createParams ?? createKdfParams)();
    const kek = await deriveKek(options.passphrase, params);
    try {
      const candidate = await generateVdk();
      const wrapped = await wrapVdk(candidate, kek, keyWrapAad(vaultId));
      const newBundle: VaultKeyBundle = {
        kdfAlg: params.kdfAlg,
        kdfOps: params.kdfOps,
        kdfMemKib: params.kdfMemKib,
        kdfSalt: await toBase64(params.salt),
        wrappedKey: await toBase64(wrapped),
        wrappedVer: 1,
        keyVersion: 1,
      };
      try {
        await client.putVaultKey(vaultId, newBundle);
        bundle = newBundle;
        vdk = candidate;
        created = true;
      } catch (e) {
        if (!(e instanceof HubApiError) || e.status !== 409) throw e;
        // 另一台设备抢先创建了密钥：改为读取并解封已存在的包裹。
        const existing = await client.getVaultKey(vaultId);
        if (!existing) {
          candidate.fill(0);
          throw new HubApiError(409, 'key_exists', '密钥已被其他设备创建，但无法重新读取');
        }
        candidate.fill(0);
        vdk = await unlockBundle(existing, options.passphrase, vaultId);
        bundle = existing;
      }
    } finally {
      await wipeBytes(kek);
    }
  }

  return { vaultId, deviceId, deviceToken, keyBundle: bundle, vdk, created };
}
