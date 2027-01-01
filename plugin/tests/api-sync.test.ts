import { describe, expect, it } from 'vitest';
import {
  HubApiError,
  HubClient,
  type BinaryRequest,
  type BinaryResponse,
  type BinaryTransport,
  type HttpRequestInit,
  type HttpResponseInit,
  type Transport,
} from '../src/remote/api';

const V = 'v1';
const FILE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REV = '11111111-1111-4111-8111-111111111111';
const BLOB = 'a'.repeat(32);
const MNF = 'b'.repeat(32);

function revisionJSON(overrides: Record<string, unknown> = {}) {
  return {
    revId: REV,
    fileId: FILE,
    deviceId: 'dev-1',
    createdAt: 1700000000000,
    seq: 5,
    blobId: BLOB,
    manifestBlobId: MNF,
    ciphertextBytes: 12,
    parents: [],
    ...overrides,
  };
}

const okText = (parsed: unknown, status = 200): HttpResponseInit => ({ status, text: JSON.stringify(parsed) });
const errText = (code: string, status: number): HttpResponseInit => ({ status, text: JSON.stringify({ error: code }) });

describe('HubClient sync endpoints (text)', () => {
  it('listFiles and listRevisions parse revisions and build the query', async () => {
    const seen: { url: string; method: string; auth?: string }[] = [];
    const transport: Transport = async (req: HttpRequestInit) => {
      seen.push({ url: req.url, method: req.method, auth: req.headers?.Authorization });
      if (req.url.endsWith('/files')) {
        return okText({ files: [{ fileId: FILE, heads: [revisionJSON()] }] });
      }
      if (req.url.includes('/revisions?')) {
        return okText({ revisions: [revisionJSON({ blobId: null, ciphertextBytes: 0, parents: [REV] })] });
      }
      throw new Error(`unexpected ${req.url}`);
    };
    const api = new HubClient('https://hub.example', transport, 'tok-1');

    const files = await api.listFiles(V);
    expect(files).toHaveLength(1);
    expect(files[0].fileId).toBe(FILE);
    expect(files[0].heads[0]).toMatchObject({
      revId: REV,
      fileId: FILE,
      deviceId: 'dev-1',
      createdAt: 1700000000000,
      seq: 5,
      blobId: BLOB,
      manifestBlobId: MNF,
      ciphertextBytes: 12,
      parents: [],
    });

    const revs = await api.listRevisions(V, FILE, { limit: 10, before: 42 });
    expect(revs).toHaveLength(1);
    expect(revs[0].blobId).toBeNull();
    expect(revs[0].parents).toEqual([REV]);

    expect(seen[0].url).toBe('https://hub.example/api/v1/vaults/v1/files');
    expect(seen[0].method).toBe('GET');
    expect(seen[0].auth).toBe('Bearer tok-1');
    expect(seen[1].url).toBe(
      `https://hub.example/api/v1/vaults/v1/revisions?file_id=${FILE}&limit=10&before=42`,
    );
  });

  it('putRevision reports created flag and maps error codes', async () => {
    const responses: HttpResponseInit[] = [
      okText({ revId: REV, seq: 7, created: true }, 201),
      okText({ revId: REV, seq: 7, created: false }, 200),
      errText('parent_missing', 400),
      errText('blob_missing', 400),
    ];
    const transport: Transport = async () => {
      const next = responses.shift();
      if (!next) throw new Error('no scripted response');
      return next;
    };
    const api = new HubClient('https://hub.example', transport, 'tok-1');
    const input = { revId: REV, fileId: FILE, parents: [], blobId: BLOB, manifestBlobId: MNF, ciphertextBytes: 12 };

    expect(await api.putRevision(V, input)).toEqual({ revId: REV, seq: 7, created: true });
    expect(await api.putRevision(V, input)).toEqual({ revId: REV, seq: 7, created: false });

    await expect(api.putRevision(V, input)).rejects.toMatchObject({ status: 400, code: 'parent_missing' });
    await expect(api.putRevision(V, input)).rejects.toMatchObject({ status: 400, code: 'blob_missing' });
  });

  it('rejects malformed responses with bad_response', async () => {
    const transport: Transport = async (req) => {
      if (req.url.endsWith('/files')) return okText({ files: [{ fileId: FILE, heads: [{ nope: 1 }] }] });
      return okText({ revId: REV, seq: 1 });
    };
    const api = new HubClient('https://hub.example', transport);
    await expect(api.listFiles(V)).rejects.toMatchObject({ status: 200, code: 'bad_response' });
    await expect(api.putRevision(V, { revId: REV, fileId: FILE, parents: [], blobId: null, manifestBlobId: MNF, ciphertextBytes: 0 })).rejects.toMatchObject({ status: 200, code: 'bad_response' });
  });

  it('putRevision forwards chunkBlobIds for CDC revisions', async () => {
    let bodyText = '';
    const transport: Transport = async (req) => {
      bodyText = req.body ?? '';
      return okText({ revId: REV, seq: 8, created: true }, 201);
    };
    const api = new HubClient('https://hub.example', transport, 'tok-1');
    await api.putRevision(V, {
      revId: REV,
      fileId: FILE,
      parents: [],
      blobId: BLOB,
      manifestBlobId: MNF,
      ciphertextBytes: 12,
      chunkBlobIds: ['c'.repeat(32), 'd'.repeat(32)],
    });
    expect(JSON.parse(bodyText)).toMatchObject({
      chunkBlobIds: ['c'.repeat(32), 'd'.repeat(32)],
    });
  });
});

describe('HubClient binary blob transport', () => {
  function fakeBinary(
    handler: (req: BinaryRequest) => BinaryResponse,
    calls?: BinaryRequest[],
  ): BinaryTransport {
    return async (req) => {
      calls?.push(req);
      return handler(req);
    };
  }

  const buf = (bytes: number[]): ArrayBuffer => new Uint8Array(bytes).buffer;

  it('heads, puts and gets blobs with expected status semantics', async () => {
    const calls: BinaryRequest[] = [];
    let putCount = 0;
    const binary = fakeBinary((req) => {
      if (req.method === 'HEAD') {
        if (req.url.endsWith('/' + BLOB)) return { status: 200, bytes: new ArrayBuffer(0), contentLength: 7 };
        return { status: 404, bytes: new ArrayBuffer(0) };
      }
      if (req.method === 'PUT') {
        const isFirst = putCount++ === 0 && req.url.endsWith(BLOB);
        return {
          status: isFirst ? 201 : 200,
          bytes: buf([...new TextEncoder().encode(JSON.stringify({ ok: true, size: 3 }))]),
        };
      }
      if (req.method === 'GET') {
        if (req.url.endsWith('/' + BLOB)) return { status: 200, bytes: buf([1, 2, 3]) };
        return { status: 404, bytes: buf([...new TextEncoder().encode(JSON.stringify({ error: 'blob_not_found' }))]) };
      }
      throw new Error(`unexpected ${req.method} ${req.url}`);
    }, calls);
    const api = new HubClient('https://hub.example', async () => okText({}), 'tok-1', binary);

    expect(await api.headBlob(V, BLOB)).toEqual({ exists: true, size: 7 });
    expect(await api.headBlob(V, 'c'.repeat(32))).toEqual({ exists: false, size: 0 });

    expect(await api.putBlob(V, BLOB, new Uint8Array([1, 2, 3]))).toEqual({ created: true, size: 3 });
    expect(await api.putBlob(V, BLOB, new Uint8Array([1, 2, 3]))).toEqual({ created: false, size: 3 });

    expect(await api.getBlob(V, BLOB)).toEqual(new Uint8Array([1, 2, 3]));
    expect(await api.getBlob(V, 'c'.repeat(32))).toBeNull();

    // 请求带 token，body 是独立的 ArrayBuffer
    const putCall = calls.find((c) => c.method === 'PUT');
    expect(putCall?.headers?.Authorization).toBe('Bearer tok-1');
    expect(putCall?.headers?.['Content-Type']).toBe('application/octet-stream');
    expect(new Uint8Array(putCall!.body!)).toEqual(new Uint8Array([1, 2, 3]));
    const headCall = calls.find((c) => c.method === 'HEAD');
    expect(headCall?.headers?.Authorization).toBe('Bearer tok-1');
  });

  it('maps binary error status and network failures', async () => {
    const binaryFail = fakeBinary(() => ({
      status: 413,
      bytes: buf([...new TextEncoder().encode(JSON.stringify({ error: 'payload_too_large' }))]),
    }));
    const api = new HubClient('https://hub.example', async () => okText({}), 'tok-1', binaryFail);
    await expect(api.putBlob(V, BLOB, new Uint8Array([1]))).rejects.toMatchObject({
      status: 413,
      code: 'payload_too_large',
    });
    await expect(api.getBlob(V, BLOB)).rejects.toBeInstanceOf(HubApiError);

    const offline: BinaryTransport = async () => {
      throw new Error('connection refused');
    };
    const api2 = new HubClient('https://hub.example', async () => okText({}), 'tok-1', offline);
    await expect(api2.headBlob(V, BLOB)).rejects.toMatchObject({ status: 0, code: 'network' });

    const api3 = new HubClient('https://hub.example', async () => okText({}), 'tok-1');
    await expect(api3.getBlob(V, BLOB)).rejects.toMatchObject({ status: 0, code: 'misconfigured' });
  });
});

describe('HubClient getFileHeads', () => {
  it('查询单个文件 heads，404 映射为 null', async () => {
    const seen: string[] = [];
    const transport: Transport = async (req: HttpRequestInit) => {
      seen.push(`${req.method} ${req.url}`);
      if (req.url.endsWith(`/files/${FILE}`)) {
        return okText({ fileId: FILE, heads: [revisionJSON()] });
      }
      if (req.url.endsWith('/files/nope')) {
        return errText('file_not_found', 404);
      }
      throw new Error(`unexpected ${req.url}`);
    };
    const api = new HubClient('https://hub.example', transport, 'tok-1');
    const fh = await api.getFileHeads(V, FILE);
    expect(fh?.fileId).toBe(FILE);
    expect(fh?.heads[0].revId).toBe(REV);
    expect(seen[0]).toBe(`GET https://hub.example/api/v1/vaults/v1/files/${FILE}`);
    expect(await api.getFileHeads(V, 'nope')).toBeNull();
  });
});
