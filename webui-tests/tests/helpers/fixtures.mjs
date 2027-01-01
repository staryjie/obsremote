// 管理页测试夹具：与 app.js 期望的 /admin/api 响应形状保持一致，避免测试悄悄脱离真实接口。
export const VAULT_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
export const VAULT_ID_2 = '11111111-2222-3333-4444-555555555555';
export const DEVICE_ID = 'device-1111-2222-3333-444444444444';
export const DEVICE_ID_2 = 'device-5555-6666-7777-888888888888';

export function makeStatus(overrides = {}) {
  return {
    protocolVersion: 1,
    version: '0.0.28',
    counts: { vaults: 2, keyedVaults: 1, activeDevices: 3, onlineDevices: 1, pendingPairings: 2 },
    ...overrides,
  };
}

export function makeVault(overrides = {}) {
  return {
    vaultId: VAULT_ID,
    name: 'Aio',
    createdAt: '2026-12-31T10:00:00Z',
    keySet: true,
    crdtEnabled: false,
    activeDevices: 1,
    devices: 2,
    onlineDevices: 1,
    pendingDevices: 0,
    pendingPairings: 1,
    lastActivityAt: '2027-01-01T10:00:00Z',
    blobBytes: 2048,
    files: 5,
    ...overrides,
  };
}

export function makeDevice(overrides = {}) {
  return {
    deviceId: DEVICE_ID,
    vaultId: VAULT_ID,
    name: '我的手机',
    platform: 'ios',
    appVersion: '0.0.28',
    status: 'active',
    online: true,
    reportedAt: '2027-01-01T10:00:00Z',
    cursorSeq: 42,
    lag: 0,
    pendingUploads: 0,
    lastSyncAt: '2027-01-01T10:01:00Z',
    lastError: '',
    lastSeenAt: '2027-01-01T10:02:00Z',
    expiresAt: '2027-01-31T10:00:00Z',
    disabledAt: null,
    revokedAt: null,
    ...overrides,
  };
}

export function makePairing(overrides = {}) {
  return {
    id: 'PAIR-CODE',
    vaultId: VAULT_ID,
    createdAt: '2027-01-01T09:00:00Z',
    expiresAt: '2027-01-01T09:10:00Z',
    usedAt: null,
    status: 'active',
    ...overrides,
  };
}

export function makeBackup(overrides = {}) {
  return {
    name: 'backup-20270101-010000.tar.gz',
    sizeBytes: 4096,
    createdAt: '2027-01-01T01:00:00Z',
    ...overrides,
  };
}

export function makeBackupsResponse(overrides = {}) {
  return {
    backups: [makeBackup()],
    retention: { keepDays: 7, keepMax: 5 },
    restore: { pending: null, last: null },
    ...overrides,
  };
}

export function makeVaultStatus(overrides = {}) {
  return {
    vault: { vaultId: VAULT_ID, name: 'Aio', crdtEnabled: true },
    stats: {
      onlineDevices: 1, files: 5, revisions: 12, docFiles: 2, docUpdates: 8, docSnapshots: 1,
      blobCount: 6, blobBytes: 2048, latestSeq: 30, pendingDevices: 1,
      lastActivityAt: '2027-01-01T10:05:00Z',
    },
    online: { count: 1, deviceIds: [DEVICE_ID] },
    devices: [makeDevice()],
    ...overrides,
  };
}

export function makeGcResult(overrides = {}) {
  return {
    revisions: 1, revisionParents: 2, revisionChunks: 3, blobs: 4, events: 5,
    docUpdates: 6, docSnapshots: 7, blobFilesDeleted: 8, blobFileErrors: 0,
    ...overrides,
  };
}

export function makePruneResult(overrides = {}) {
  return {
    blobRows: 10, blobFiles: 12, orphanFiles: 2, deleted: 2, deletedBytes: 4096, failed: 0,
    ...overrides,
  };
}
