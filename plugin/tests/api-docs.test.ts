import { describe, expect, it } from 'vitest';
import {
  HubClient,
  type HttpRequestInit,
  type HttpResponseInit,
  type Transport,
} from '../src/remote/api';

const V = 'v1';
const FILE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SET = 'snap-1';
const upd = (overrides: Record<string, unknown> = {}) => ({
  updateId: 'upd-1',
  seq: 7,
  blobId: 'a'.repeat(32),
  ciphertextBytes: 64,
  deviceId: 'dev-1',
  createdAt: 1700000000000,
  ...overrides,
});

const okText = (parsed: unknown, status = 200): HttpResponseInit => ({ status, text: JSON.stringify(parsed) });
const errText = (code: string, status: number): HttpResponseInit => ({ status, text: JSON.stringify({ error: code }) });

function scripted(responses: HttpResponseInit[], seen?: HttpRequestInit[]): Transport {
  return async (req) => {
    seen?.push(req);
    const next = responses.shift();
    if (!next) throw new Error('no scripted response');
    return next;
  };
}

describe('HubClient CRDT doc endpoints', () => {
  it('getDocInfo parses snapshot info and uninitialized docs', async () => {
    const responses = [
      okText({
        fileId: FILE,
        initialized: true,
        latestSnapshot: { snapshotId: SET, coveredSeq: 3, blobId: 'a'.repeat(32), ciphertextBytes: 10, createdAt: 1700000000000 },
        maxUpdateSeq: 5,
      }),
      okText({ fileId: FILE, initialized: false, latestSnapshot: null, maxUpdateSeq: 0 }),
    ];
    const seen: HttpRequestInit[] = [];
    const api = new HubClient('https://hub.example', scripted(responses, seen), 'tok-1');
    expect(await api.getDocInfo(V, FILE)).toEqual({
      fileId: FILE,
      initialized: true,
      latestSnapshot: { snapshotId: SET, coveredSeq: 3, blobId: 'a'.repeat(32), ciphertextBytes: 10, createdAt: 1700000000000 },
      maxUpdateSeq: 5,
    });
    expect(await api.getDocInfo(V, FILE)).toEqual({ fileId: FILE, initialized: false, latestSnapshot: null, maxUpdateSeq: 0 });
    expect(seen[0].url).toBe(`https://hub.example/api/v1/vaults/v1/files/${FILE}/doc`);
    expect(seen[0].method).toBe('GET');
  });

  it('initDoc submits a snapshot and surfaces doc_exists conflicts', async () => {
    const seen: HttpRequestInit[] = [];
    const api = new HubClient(
      'https://hub.example',
      scripted([okText({ snapshotId: SET, coveredSeq: 0 }, 201), errText('doc_exists', 409)], seen),
      'tok-1',
    );
    expect(await api.initDoc(V, FILE, { snapshotId: SET, blobId: 'a'.repeat(32), coveredSeq: 0, ciphertextBytes: 10 })).toEqual({
      snapshotId: SET,
      coveredSeq: 0,
    });
    expect(seen[0].method).toBe('POST');
    expect(seen[0].url).toBe(`https://hub.example/api/v1/vaults/v1/files/${FILE}/doc`);
    expect(new TextDecoder().decode(new TextEncoder().encode(seen[0].body ?? '')).includes('snapshotId')).toBe(true);
    await expect(
      api.initDoc(V, FILE, { snapshotId: SET, blobId: 'a'.repeat(32), coveredSeq: 0, ciphertextBytes: 10 }),
    ).rejects.toMatchObject({ status: 409, code: 'doc_exists' });
  });

  it('listDocUpdates builds the query and parses pages', async () => {
    const seen: HttpRequestInit[] = [];
    const api = new HubClient(
      'https://hub.example',
      scripted([okText({ updates: [upd()], limit: 200, hasMore: true })], seen),
      'tok-1',
    );
    const page = await api.listDocUpdates(V, FILE, { since: 6, limit: 50 });
    expect(page).toEqual({ updates: [upd()], limit: 200, hasMore: true });
    expect(seen[0].url).toBe(`https://hub.example/api/v1/vaults/v1/files/${FILE}/updates?since=6&limit=50`);
  });

  it('putDocUpdate and putDocSnapshot send inputs and return ids', async () => {
    const seen: HttpRequestInit[] = [];
    const api = new HubClient(
      'https://hub.example',
      scripted([okText({ updateId: 'upd-1', seq: 8 }), okText({ snapshotId: SET }, 201)], seen),
      'tok-1',
    );
    expect(await api.putDocUpdate(V, FILE, { updateId: 'upd-1', blobId: 'b'.repeat(32), ciphertextBytes: 12 })).toEqual({
      updateId: 'upd-1',
      seq: 8,
    });
    expect(await api.putDocSnapshot(V, FILE, { snapshotId: SET, blobId: 'c'.repeat(32), coveredSeq: 8, ciphertextBytes: 99 })).toEqual({
      snapshotId: SET,
    });
    expect(seen[0].url).toBe(`https://hub.example/api/v1/vaults/v1/files/${FILE}/updates`);
    expect(seen[0].method).toBe('POST');
    expect(seen[1].url).toBe(`https://hub.example/api/v1/vaults/v1/files/${FILE}/snapshots`);
  });

  it('rejects malformed doc responses with bad_response', async () => {
    const api = new HubClient(
      'https://hub.example',
      scripted([
        okText({ fileId: FILE }),
        okText({ updates: [{ seq: 1 }], limit: 10, hasMore: false }),
        okText({ snapshotId: 5 }),
      ]),
      'tok-1',
    );
    await expect(api.getDocInfo(V, FILE)).rejects.toMatchObject({ status: 200, code: 'bad_response' });
    await expect(api.listDocUpdates(V, FILE)).rejects.toMatchObject({ status: 200, code: 'bad_response' });
    await expect(api.putDocSnapshot(V, FILE, { snapshotId: SET, blobId: 'c'.repeat(32), coveredSeq: 0, ciphertextBytes: 0 })).rejects.toMatchObject({
      status: 200,
      code: 'bad_response',
    });
  });
});
