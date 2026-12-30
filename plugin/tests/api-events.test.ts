import { describe, expect, it } from 'vitest';
import {
  HubApiError,
  HubClient,
  type HttpRequestInit,
  type HttpResponseInit,
  type Transport,
} from '../src/remote/api';

const V = 'v1';
const okText = (parsed: unknown, status = 200): HttpResponseInit => ({ status, text: JSON.stringify(parsed) });
const errText = (code: string, status: number): HttpResponseInit => ({ status, text: JSON.stringify({ error: code }) });

function json(overrides: Record<string, unknown> = {}) {
  return {
    seq: 9,
    kind: 'revision',
    fileId: 'f1',
    revId: 'r1',
    deviceId: 'd1',
    createdAt: 1700000000000,
    ...overrides,
  };
}

describe('HubClient event endpoints', () => {
  it('listEvents builds query with since and limit and sends auth', async () => {
    const seen: { url: string; method: string; auth?: string }[] = [];
    const transport: Transport = async (req: HttpRequestInit) => {
      seen.push({ url: req.url, method: req.method, auth: req.headers?.Authorization });
      return okText({ seq: 9, since: 3, resyncRequired: false, events: [json(), json({ seq: 10, kind: 'delete', fileId: null, revId: null })] });
    };
    const api = new HubClient('https://hub.example', transport, 'tok-1');

    const page = await api.listEvents(V, 3, 50);

    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://hub.example/api/v1/vaults/v1/events?since=3&limit=50');
    expect(seen[0].method).toBe('GET');
    expect(seen[0].auth).toBe('Bearer tok-1');
    expect(page).toEqual({
      seq: 9,
      since: 3,
      resyncRequired: false,
      events: [
        { ...json(), updateId: null },
        { seq: 10, kind: 'delete', fileId: null, revId: null, deviceId: 'd1', updateId: null, createdAt: 1700000000000 },
      ],
    });
  });

  it('listEvents defaults limit to 100 and surfaces resyncRequired', async () => {
    let url = '';
    const transport: Transport = async (req: HttpRequestInit) => {
      url = req.url;
      return okText({ seq: 42, since: 0, resyncRequired: true, events: [] });
    };
    const api = new HubClient('https://hub.example', transport, 'tok');
    const page = await api.listEvents(V, 0);
    expect(url).toBe('https://hub.example/api/v1/vaults/v1/events?since=0&limit=100');
    expect(page.resyncRequired).toBe(true);
    expect(page.events).toEqual([]);
  });

  it('listEvents maps 401/403 and malformed responses to HubApiError', async () => {
    const err = (status: number, code: string): Transport => async () => errText(code, status);
    const api401 = new HubClient('https://hub.example', err(401, 'unauthorized'), 'tok');
    await expect(api401.listEvents(V, 0)).rejects.toMatchObject({ status: 401, code: 'unauthorized' });

    const api403 = new HubClient('https://hub.example', err(403, 'forbidden'), 'tok');
    await expect(api403.listEvents(V, 0)).rejects.toMatchObject({ status: 403, code: 'forbidden' });

    const apiBad = new HubClient('https://hub.example', async () => okText({ seq: 1 }), 'tok');
    await expect(apiBad.listEvents(V, 0)).rejects.toMatchObject({ status: 200, code: 'bad_response' });

    const badEvent = new HubClient('https://hub.example', async () => okText({ seq: 1, since: 0, resyncRequired: false, events: [{ nope: true }] }), 'tok');
    await expect(badEvent.listEvents(V, 0)).rejects.toBeInstanceOf(HubApiError);
  });

  it('createWsTicket posts without body and parses ticket/expiresAt', async () => {
    const seen: { url: string; method: string; body?: string }[] = [];
    const transport: Transport = async (req: HttpRequestInit) => {
      seen.push({ url: req.url, method: req.method, body: req.body });
      return okText({ ticket: 'abc', expiresAt: 1700000060 });
    };
    const api = new HubClient('https://hub.example', transport, 'tok-1');

    const ticket = await api.createWsTicket(V);

    expect(seen[0]).toEqual({
      url: 'https://hub.example/api/v1/vaults/v1/ws-ticket',
      method: 'POST',
      body: undefined,
    });
    expect(ticket).toEqual({ ticket: 'abc', expiresAt: 1700000060 });
  });

  it('createWsTicket maps 401/403 and malformed responses', async () => {
    const api401 = new HubClient('https://hub.example', async () => errText('invalid_ticket', 401), 'tok');
    await expect(api401.createWsTicket(V)).rejects.toMatchObject({ status: 401, code: 'invalid_ticket' });

    const apiBad = new HubClient('https://hub.example', async () => okText({ ticket: 1 }), 'tok');
    await expect(apiBad.createWsTicket(V)).rejects.toMatchObject({ status: 200, code: 'bad_response' });
  });
});
