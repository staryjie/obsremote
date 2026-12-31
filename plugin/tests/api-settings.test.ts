import { describe, expect, it } from 'vitest';
import {
  HubApiError,
  HubClient,
  type HttpRequestInit,
  type HttpResponseInit,
} from '../src/remote/api';

function makeClient(handler: (req: HttpRequestInit) => HttpResponseInit) {
  const requests: HttpRequestInit[] = [];
  const client = new HubClient(
    'https://hub.test',
    async (req) => {
      requests.push(req);
      return handler(req);
    },
    'tok',
  );
  return { client, requests };
}

describe('HubClient vault settings', () => {
  it('reads the shared vault settings', async () => {
    const { client, requests } = makeClient(() => ({
      status: 200,
      text: JSON.stringify({ crdtEnabled: true }),
    }));
    await expect(client.getVaultSettings('v1')).resolves.toEqual({ crdtEnabled: true });
    expect(requests[0].method).toBe('GET');
    expect(requests[0].url).toBe('https://hub.test/api/v1/vaults/v1/settings');
    expect(requests[0].headers?.Authorization).toBe('Bearer tok');
  });

  it('writes crdtEnabled to the hub', async () => {
    const { client, requests } = makeClient((req) => ({ status: 200, text: req.body ?? '' }));
    await expect(client.putVaultSettings('v1', { crdtEnabled: false })).resolves.toEqual({
      crdtEnabled: false,
    });
    expect(requests[0].method).toBe('PUT');
    expect(requests[0].url).toBe('https://hub.test/api/v1/vaults/v1/settings');
    expect(JSON.parse(requests[0].body ?? '{}')).toEqual({ crdtEnabled: false });
  });

  it('rejects an incomplete settings response', async () => {
    const { client } = makeClient(() => ({ status: 200, text: JSON.stringify({}) }));
    await expect(client.getVaultSettings('v1')).rejects.toMatchObject({
      code: 'bad_response',
    });
    await expect(client.getVaultSettings('v1')).rejects.toBeInstanceOf(HubApiError);
  });
});

describe('HubClient device status report', () => {
  it('PUTs the device status to /api/v1/devices/self/status', async () => {
    const { client, requests } = makeClient(() => ({ status: 200, text: JSON.stringify({ ok: true }) }));
    await client.reportDeviceStatus({
      name: '我的电脑',
      cursorSeq: 12,
      pendingUploads: 2,
      lastSyncAt: 1700000000000,
      lastError: '',
      platform: 'desktop',
      appVersion: '0.0.14',
    });
    expect(requests[0].method).toBe('PUT');
    expect(requests[0].url).toBe('https://hub.test/api/v1/devices/self/status');
    expect(requests[0].headers?.Authorization).toBe('Bearer tok');
    expect(JSON.parse(requests[0].body ?? '{}')).toEqual({
      name: '我的电脑',
      cursorSeq: 12,
      pendingUploads: 2,
      lastSyncAt: 1700000000000,
      lastError: '',
      platform: 'desktop',
      appVersion: '0.0.14',
    });
  });
});
