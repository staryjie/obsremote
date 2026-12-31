import { describe, expect, it } from 'vitest';
import { aadFor, blobIdFor, decryptBlob, encryptBlob } from '../src/crypto/aead';
import { deriveSubkeys, generateVdk, VaultSubkeys } from '../src/crypto/keys';
import type {
  DocInfo,
  DocSnapshotInfo,
  DocSnapshotInput,
  DocUpdate,
  DocUpdateInput,
  DocUpdatePage,
} from '../src/remote/api';
import { HubApiError } from '../src/remote/api';
import {
  CrdtCoordinator,
  type CrdtEngineBridge,
  type CrdtHubApi,
  type CrdtSettings,
} from '../src/crdt/coordinator';
import {
  applyTextChanges,
  diffTextToOps,
  docText,
  encodeFullState,
  encodeStateVector,
  encodeUpdateSince,
  newDocFromBytes,
  seedDoc,
} from '../src/crdt/doc';
import { loadCrdtIndex } from '../src/crdt/store';
import type { FileState } from '../src/sync/state';
import type { DirEntry, VaultIo } from '../src/sync/vaultIo';

const VAULT_ID = 'vault-1';
const VAULT_DIR = '.obsidian/plugins/obsremote';

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
function decode(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

class MemoryIo implements VaultIo {
  files = new Map<string, { bytes: Uint8Array; mtimeMs: number }>();
  private tick = 1000;
  put(path: string, text: string): void {
    this.tick += 1000;
    this.files.set(path, { bytes: encode(text), mtimeMs: this.tick });
  }
  text(path: string): string | null {
    const f = this.files.get(path);
    return f ? decode(f.bytes) : null;
  }
  async list(): Promise<DirEntry[]> {
    return [...this.files.entries()].map(([path, f]) => ({ path, size: f.bytes.length, mtimeMs: f.mtimeMs }));
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
  async read(path: string): Promise<Uint8Array> {
    const f = this.files.get(path);
    if (!f) throw new Error(`ENOENT ${path}`);
    return f.bytes;
  }
  async write(path: string, bytes: Uint8Array): Promise<void> {
    this.tick += 1000;
    this.files.set(path, { bytes, mtimeMs: this.tick });
  }
  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
  async rename(oldPath: string, newPath: string): Promise<void> {
    const f = this.files.get(oldPath);
    if (!f) throw new Error(`ENOENT ${oldPath}`);
    this.files.delete(oldPath);
    this.files.set(newPath, f);
  }
  async stat(path: string): Promise<DirEntry | null> {
    const f = this.files.get(path);
    return f ? { path, size: f.bytes.length, mtimeMs: f.mtimeMs } : null;
  }
}

class FakeCrdtHub implements CrdtHubApi {
  blobs = new Map<string, Uint8Array>();
  docs = new Map<string, { snapshot: DocSnapshotInfo | null; updates: DocUpdate[] }>();
  seq = 0;
  updateAttempts: string[] = [];
  failNextUpdate = false;
  forceInitConflictOnce = false;
  private raceUninitialized = false;

  doc(fileId: string): { snapshot: DocSnapshotInfo | null; updates: DocUpdate[] } {
    let d = this.docs.get(fileId);
    if (!d) {
      d = { snapshot: null, updates: [] };
      this.docs.set(fileId, d);
    }
    return d;
  }

  async getDocInfo(_vaultId: string, fileId: string): Promise<DocInfo> {
    if (this.raceUninitialized) {
      this.raceUninitialized = false;
      return { fileId, initialized: false, latestSnapshot: null, maxUpdateSeq: 0 };
    }
    const d = this.docs.get(fileId);
    if (!d || !d.snapshot) return { fileId, initialized: false, latestSnapshot: null, maxUpdateSeq: 0 };
    return {
      fileId,
      initialized: true,
      latestSnapshot: { ...d.snapshot },
      maxUpdateSeq: d.updates.reduce((m, u) => Math.max(m, u.seq), 0),
    };
  }

  async initDoc(_vaultId: string, fileId: string, input: DocSnapshotInput): Promise<{ snapshotId: string; coveredSeq: number }> {
    const d = this.doc(fileId);
    if (d.snapshot || this.forceInitConflictOnce) {
      this.forceInitConflictOnce = false;
      throw new HubApiError(409, 'doc_exists', '文档已初始化');
    }
    d.snapshot = {
      snapshotId: input.snapshotId,
      coveredSeq: input.coveredSeq,
      blobId: input.blobId,
      ciphertextBytes: input.ciphertextBytes,
      createdAt: 1700000000000,
    };
    return { snapshotId: input.snapshotId, coveredSeq: input.coveredSeq };
  }

  async listDocUpdates(_vaultId: string, fileId: string, opts?: { since?: number; limit?: number }): Promise<DocUpdatePage> {
    const d = this.doc(fileId);
    const since = opts?.since ?? 0;
    const limit = opts?.limit ?? 200;
    const all = d.updates.filter((u) => u.seq > since).sort((a, b) => a.seq - b.seq);
    return { updates: all.slice(0, limit).map((u) => ({ ...u })), limit, hasMore: all.length > limit };
  }

  async putDocUpdate(_vaultId: string, fileId: string, input: DocUpdateInput): Promise<{ updateId: string; seq: number }> {
    this.updateAttempts.push(input.updateId);
    if (this.failNextUpdate) {
      this.failNextUpdate = false;
      throw new Error('boom');
    }
    const d = this.doc(fileId);
    const existing = d.updates.find((u) => u.updateId === input.updateId);
    if (existing) return { updateId: existing.updateId, seq: existing.seq };
    const seq = ++this.seq;
    d.updates.push({
      updateId: input.updateId,
      seq,
      blobId: input.blobId,
      ciphertextBytes: input.ciphertextBytes,
      deviceId: 'dev-1',
      createdAt: 1700000000000,
    });
    return { updateId: input.updateId, seq };
  }

  async putDocSnapshot(_vaultId: string, fileId: string, input: DocSnapshotInput): Promise<{ snapshotId: string }> {
    const d = this.doc(fileId);
    d.snapshot = {
      snapshotId: input.snapshotId,
      coveredSeq: input.coveredSeq,
      blobId: input.blobId,
      ciphertextBytes: input.ciphertextBytes,
      createdAt: 1700000000000,
    };
    return { snapshotId: input.snapshotId };
  }

  async headBlob(_vaultId: string, blobId: string): Promise<{ exists: boolean; size: number }> {
    const b = this.blobs.get(blobId);
    return { exists: b !== undefined, size: b?.length ?? 0 };
  }
  async getBlob(_vaultId: string, blobId: string): Promise<Uint8Array | null> {
    return this.blobs.get(blobId) ?? null;
  }
  async putBlob(_vaultId: string, blobId: string, bytes: Uint8Array): Promise<{ created: boolean; size: number }> {
    const created = !this.blobs.has(blobId);
    this.blobs.set(blobId, bytes);
    return { created, size: bytes.length };
  }

  raceUninit(): void {
    this.raceUninitialized = true;
  }
}

class FakeEngine implements CrdtEngineBridge {
  tracked: Record<string, FileState> = {};
  materialized: { fileId: string; path: string; text: string }[] = [];
  async trackedFiles(): Promise<Record<string, FileState>> {
    return { ...this.tracked };
  }
  async materialize(input: { fileId: string; path: string; text: string }): Promise<{ revId: string }> {
    this.materialized.push(input);
    const st = this.tracked[input.fileId];
    if (st) st.path = input.path;
    return { revId: `rev-${this.materialized.length}` };
  }
}

interface Device {
  io: MemoryIo;
  hub: FakeCrdtHub;
  engine: FakeEngine;
  subkeys: VaultSubkeys;
  coordinator: CrdtCoordinator;
  notices: string[];
  settings: CrdtSettings;
}

async function makeDevice(opts?: {
  io?: MemoryIo;
  hub?: FakeCrdtHub;
  deviceId?: string;
  settings?: Partial<CrdtSettings>;
  sendAwareness?: (fileId: string, payload: Uint8Array) => void;
  awarenessThrottleMs?: number;
  awarenessHeartbeatMs?: number;
}): Promise<Device> {
  const io = opts?.io ?? new MemoryIo();
  const hub = opts?.hub ?? new FakeCrdtHub();
  const subkeys = hubSubkeys.get(hub) ?? (await deriveSubkeys(await generateVdk()));
  hubSubkeys.set(hub, subkeys);
  const engine = new FakeEngine();
  const notices: string[] = [];
  const settings: CrdtSettings = {
    enabled: true,
    excludes: [],
    crdtExcludes: [],
    ...opts?.settings,
  };
  const coordinator = new CrdtCoordinator({
    api: hub,
    vaultIo: io,
    vaultId: VAULT_ID,
    deviceId: opts?.deviceId ?? 'dev-1',
    deviceShortName: 'TestDev',
    vaultDir: VAULT_DIR,
    subkeys,
    engine,
    settings: () => settings,
    notify: (m) => notices.push(m),
    newUuid: (() => {
      let n = 0;
      return () => `id-${++n}`;
    })(),
    now: () => 1700000000000,
    pullDelayMs: 0,
    uploadDelayMs: 0,
    materializeDelayMs: 0,
    sendAwareness: opts?.sendAwareness,
    awarenessThrottleMs: opts?.awarenessThrottleMs,
    awarenessHeartbeatMs: opts?.awarenessHeartbeatMs ?? 0,
  });
  return { io, hub, engine, subkeys, coordinator, notices, settings };
}

const hubSubkeys = new WeakMap<FakeCrdtHub, VaultSubkeys>();

function track(engine: FakeEngine, fileId: string, path: string): void {
  const st: FileState = { path, rev: 'rev-1', hash: 'h1', size: 1, mtimeMs: 1 };
  engine.tracked[fileId] = st;
}

async function plainOf(device: Device, blobId: string): Promise<Uint8Array> {
  const frame = device.hub.blobs.get(blobId);
  if (!frame) throw new Error(`blob 缺失 ${blobId}`);
  return decryptBlob(frame, device.subkeys.contentKey, aadFor('blob', VAULT_ID, blobId));
}

describe('CrdtCoordinator（M8 §5）', () => {
  it('在线状态：编辑器绑定设置本地 awareness，加密帧对端可解密合并，解绑后移除', async () => {
    const hub = new FakeCrdtHub();
    const sent: { fileId: string; payload: Uint8Array }[] = [];
    let deliverToB: (fileId: string, payload: Uint8Array) => Promise<void> = async () => {};
    let deliverToA: (fileId: string, payload: Uint8Array) => Promise<void> = async () => {};
    const a = await makeDevice({
      hub,
      deviceId: 'dev-a',
      awarenessThrottleMs: 0,
      sendAwareness: (fileId, payload) => {
        sent.push({ fileId, payload });
        void deliverToB(fileId, payload);
      },
    });
    const b = await makeDevice({
      hub,
      deviceId: 'dev-b',
      awarenessThrottleMs: 0,
      sendAwareness: (fileId, payload) => {
        void deliverToA(fileId, payload);
      },
    });
    deliverToB = (fileId, payload) => b.coordinator.handleAwarenessFrame(fileId, payload);
    deliverToA = (fileId, payload) => a.coordinator.handleAwarenessFrame(fileId, payload);

    a.io.put('notes/a.md', 'base');
    track(a.engine, 'file-1', 'notes/a.md');
    await a.coordinator.pullAll();
    b.io.put('notes/a.md', 'base');
    track(b.engine, 'file-1', 'notes/a.md');
    await b.coordinator.pullAll();

    const aTarget = await a.coordinator.editorTarget('notes/a.md');
    const bTarget = await b.coordinator.editorTarget('notes/a.md');
    expect(aTarget?.awareness).toBeDefined();
    expect(bTarget?.awareness).toBeDefined();
    const clientA = aTarget!.awareness.clientID;

    a.coordinator.setEditorPresence('file-1', true);
    expect(aTarget!.awareness.getLocalState()).toMatchObject({ user: { name: 'TestDev' } });
    // 加密帧通过 sendAwareness 发出；AAD 绑定 vault + fileId，对端可解密并合并
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sent.length).toBeGreaterThan(0);
    const plain = await decryptBlob(sent[sent.length - 1].payload, a.subkeys.contentKey, aadFor('awareness', VAULT_ID, 'file-1'));
    expect(plain.length).toBeGreaterThan(0);
    expect(bTarget!.awareness.getStates().has(clientA)).toBe(true);
    expect(bTarget!.awareness.getStates().get(clientA)?.user).toMatchObject({ name: 'TestDev' });

    // 解绑：本地状态清空，移除帧传播到对端
    a.coordinator.setEditorPresence('file-1', false);
    expect(aTarget!.awareness.getLocalState()).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(bTarget!.awareness.getStates().has(clientA)).toBe(false);
  });

  it('首次初始化：以本地文本种入快照并落盘 index/doc', async () => {
    const d = await makeDevice();
    d.io.put('notes/a.md', 'hello crdt');
    track(d.engine, 'file-1', 'notes/a.md');
    await d.coordinator.pullAll();

    const doc = d.hub.doc('file-1');
    expect(doc.snapshot).not.toBeNull();
    const snapshotPlain = await plainOf(d, doc.snapshot!.blobId);
    expect(await blobIdFor(snapshotPlain, d.subkeys.blobIdKey)).toBe(doc.snapshot!.blobId);
    expect(docText(newDocFromBytes(snapshotPlain))).toBe('hello crdt');
    expect(doc.updates).toEqual([]);
    const index = await loadCrdtIndex(d.io, VAULT_DIR, VAULT_ID);
    expect(index!.files['file-1']).toMatchObject({ cursor: 0, snapshotId: doc.snapshot!.snapshotId, coveredSeq: 0, updatesSinceSnapshot: 0 });
    expect(d.coordinator.isCrdtFile('file-1')).toBe(true);
    expect(await d.coordinator.boundText('file-1')).toBe('hello crdt');
    // 首次初始化文本与本地一致，不需要额外物化修订
    expect(d.engine.materialized).toEqual([]);
  });

  it('本地文本变化生成 update 上传，原设备重放幂等', async () => {
    const d = await makeDevice();
    d.io.put('notes/a.md', 'base');
    track(d.engine, 'file-1', 'notes/a.md');
    await d.coordinator.pullAll();

    await d.coordinator.onLocalFileTextChange('file-1', 'notes/a.md', 'base edited');
    const doc = d.hub.doc('file-1');
    expect(doc.updates).toHaveLength(1);
    const updatePlain = await plainOf(d, doc.updates[0].blobId);
    const replay = newDocFromBytes(await plainOf(d, doc.snapshot!.blobId));
    const { applyUpdateBytes } = await import('../src/crdt/doc');
    applyUpdateBytes(replay, updatePlain, 'remote');
    expect(docText(replay)).toBe('base edited');
    expect(await d.coordinator.boundText('file-1')).toBe('base edited');

    // 同文本再次触发不产生新 update
    await d.coordinator.onLocalFileTextChange('file-1', 'notes/a.md', 'base edited');
    expect(doc.updates).toHaveLength(1);
  });

  it('编辑器绑定改 Y.Doc 时本地 update 自动上传并同步到另一端', async () => {
    const a = await makeDevice();
    a.io.put('notes/a.md', 'base\nline2\nline3\n');
    track(a.engine, 'file-1', 'notes/a.md');
    await a.coordinator.pullAll();

    const b = await makeDevice({ hub: a.hub, deviceId: 'dev-2' });
    b.io.put('notes/a.md', 'base\nline2\nline3\n');
    track(b.engine, 'file-1', 'notes/a.md');
    await b.coordinator.pullAll();

    // 模拟 yCollab 在编辑器里删除 line3：改动只进 Y.Doc，磁盘/文件事件尚未发生
    const doc = await a.coordinator.bindFile('file-1', 'notes/a.md');
    const ytext = doc!.getText('content');
    ytext.delete(ytext.toString().indexOf('line3'), 'line3\n'.length);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(a.hub.doc('file-1').updates).toHaveLength(1);

    await b.coordinator.onDocEvent('file-1');
    expect(await b.coordinator.boundText('file-1')).toBe('base\nline2\n');
    expect(b.io.text('notes/a.md')).toBe('base\nline2\n');
  });

  it('文件文本与 doc 一致但仍有待上传 update 时不会丢弃', async () => {
    const d = await makeDevice();
    d.io.put('notes/a.md', 'base');
    track(d.engine, 'file-1', 'notes/a.md');
    await d.coordinator.pullAll();

    const doc = await d.coordinator.bindFile('file-1', 'notes/a.md');
    d.hub.failNextUpdate = true;
    doc!.getText('content').insert(4, ' edited');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(d.hub.doc('file-1').updates).toHaveLength(0);
    expect(d.notices.some((n) => n.includes('协同更新上传失败'))).toBe(true);

    // 编辑器保存后文件与 doc 文本一致（applyLocalText 走「相等」分支），pending 必须补发
    await d.coordinator.onLocalFileTextChange('file-1', 'notes/a.md', 'base edited');
    expect(d.hub.doc('file-1').updates).toHaveLength(1);
    expect(await d.coordinator.boundText('file-1')).toBe('base edited');
  });

  it('第二设备加入：下载快照与 updates，本地离线文本差异转成 update', async () => {
    const a = await makeDevice();
    a.io.put('notes/a.md', 'base');
    track(a.engine, 'file-1', 'notes/a.md');
    await a.coordinator.pullAll();
    await a.coordinator.onLocalFileTextChange('file-1', 'notes/a.md', 'base from a');

    const b = await makeDevice({ hub: a.hub, deviceId: 'dev-2' });
    b.io.put('notes/a.md', 'b local text');
    track(b.engine, 'file-1', 'notes/a.md');
    await b.coordinator.pullAll();

    expect(await b.coordinator.boundText('file-1')).toBe('b local text');
    expect(a.hub.doc('file-1').updates).toHaveLength(2);
    // 设备 A 后续拉取能收敛到 B 的文本
    await a.coordinator.pull('file-1');
    expect(await a.coordinator.boundText('file-1')).toBe('b local text');
    expect(a.io.text('notes/a.md')).toBe('b local text');
  });

  it('文档合并：两设备并发编辑最终收敛为同一文本', async () => {
    const a = await makeDevice();
    a.io.put('notes/a.md', 'base\n');
    track(a.engine, 'file-1', 'notes/a.md');
    await a.coordinator.pullAll();
    const b = await makeDevice({ hub: a.hub, deviceId: 'dev-2' });
    b.io.put('notes/a.md', 'base\n');
    track(b.engine, 'file-1', 'notes/a.md');
    await b.coordinator.pullAll();

    await a.coordinator.onLocalFileTextChange('file-1', 'notes/a.md', 'base\na-edit\n');
    await b.coordinator.onLocalFileTextChange('file-1', 'notes/a.md', 'base\nb-edit\n');
    await a.coordinator.pull('file-1');
    await b.coordinator.pull('file-1');
    const ta = await a.coordinator.boundText('file-1');
    const tb = await b.coordinator.boundText('file-1');
    expect(ta).toBe(tb);
    expect(ta).toContain('a-edit');
    expect(ta).toContain('b-edit');
    expect(a.io.text('notes/a.md')).toBe(ta);
    expect(b.io.text('notes/a.md')).toBe(tb);
  });

  it('doc_update 事件触发拉取并写盘（未绑定编辑器）', async () => {
    const a = await makeDevice();
    a.io.put('notes/a.md', 'base');
    track(a.engine, 'file-1', 'notes/a.md');
    await a.coordinator.pullAll();
    const b = await makeDevice({ hub: a.hub, deviceId: 'dev-2' });
    b.io.put('notes/a.md', 'base');
    track(b.engine, 'file-1', 'notes/a.md');
    await b.coordinator.pullAll();

    await a.coordinator.onLocalFileTextChange('file-1', 'notes/a.md', 'base changed by a');
    const seq = a.hub.doc('file-1').updates[0].seq;
    await b.coordinator.onDocEvent('file-1');
    expect(await b.coordinator.boundText('file-1')).toBe('base changed by a');
    expect(b.io.text('notes/a.md')).toBe('base changed by a');
    const index = await loadCrdtIndex(b.io, VAULT_DIR, VAULT_ID);
    expect(index!.files['file-1'].cursor).toBe(seq);
  });

  it('编辑器绑定时不写盘（仅更新 doc 与游标）', async () => {
    const a = await makeDevice();
    a.io.put('notes/a.md', 'base');
    track(a.engine, 'file-1', 'notes/a.md');
    await a.coordinator.pullAll();
    const b = await makeDevice({ hub: a.hub, deviceId: 'dev-2' });
    b.io.put('notes/a.md', 'base');
    track(b.engine, 'file-1', 'notes/a.md');
    await b.coordinator.pullAll();
    // 第二台设备换一个带 isEditorBound 的协调器
    const io2 = new MemoryIo();
    io2.put('notes/a.md', 'base');
    const engine2 = new FakeEngine();
    track(engine2, 'file-1', 'notes/a.md');
    const bound = new CrdtCoordinator({
      api: a.hub,
      vaultIo: io2,
      vaultId: VAULT_ID,
      deviceId: 'dev-3',
      deviceShortName: 'Dev3',
      vaultDir: VAULT_DIR,
      subkeys: a.subkeys,
      engine: engine2,
      settings: () => ({ enabled: true, excludes: [], crdtExcludes: [] }),
      pullDelayMs: 0,
      uploadDelayMs: 0,
      materializeDelayMs: 0,
      isEditorBound: () => true,
    });
    await bound.pullAll();
    await a.coordinator.onLocalFileTextChange('file-1', 'notes/a.md', 'remote change');
    await bound.pull('file-1');
    expect(await bound.boundText('file-1')).toBe('remote change');
    // 绑定编辑器时协调器不写盘，磁盘保持旧文本
    expect(io2.text('notes/a.md')).toBe('base');
  });

  it('409 doc_exists：加入已有文档分支', async () => {
    const a = await makeDevice();
    a.io.put('notes/a.md', 'existing doc text');
    track(a.engine, 'file-1', 'notes/a.md');
    await a.coordinator.pullAll();

    const b = await makeDevice({ hub: a.hub, deviceId: 'dev-2' });
    b.io.put('notes/a.md', 'existing doc text');
    track(b.engine, 'file-1', 'notes/a.md');
    a.hub.raceUninit();
    await b.coordinator.pullAll();
    expect(await b.coordinator.boundText('file-1')).toBe('existing doc text');
    expect(b.notices).toEqual([]);
  });

  it('update 上传失败后以同一 updateId 重试', async () => {
    const d = await makeDevice();
    d.io.put('notes/a.md', 'base');
    track(d.engine, 'file-1', 'notes/a.md');
    await d.coordinator.pullAll();
    d.hub.failNextUpdate = true;
    await expect(d.coordinator.onLocalFileTextChange('file-1', 'notes/a.md', 'changed')).rejects.toThrow('boom');
    await d.coordinator.uploadPending('file-1');
    expect(d.hub.updateAttempts).toHaveLength(2);
    expect(d.hub.updateAttempts[0]).toBe(d.hub.updateAttempts[1]);
    expect(d.hub.doc('file-1').updates).toHaveLength(1);
  });

  it('大 update 触发快照：覆盖游标并重置计数', async () => {
    const d = await makeDevice();
    d.io.put('notes/a.md', 'base');
    track(d.engine, 'file-1', 'notes/a.md');
    await d.coordinator.pullAll();
    const firstSnapshot = d.hub.doc('file-1').snapshot!.snapshotId;
    const big = 'x'.repeat(600 * 1024);
    await d.coordinator.onLocalFileTextChange('file-1', 'notes/a.md', big);
    const doc = d.hub.doc('file-1');
    expect(doc.snapshot!.snapshotId).not.toBe(firstSnapshot);
    const index = await loadCrdtIndex(d.io, VAULT_DIR, VAULT_ID);
    expect(index!.files['file-1'].updatesSinceSnapshot).toBe(0);
    expect(index!.files['file-1'].bytesSinceSnapshot).toBe(0);
    const snapshotText = docText(newDocFromBytes(await plainOf(d, doc.snapshot!.blobId)));
    expect(snapshotText).toBe(big);
  });

  it('手动快照：snapshotNow 立即上传完整状态并重置计数', async () => {
    const d = await makeDevice();
    d.io.put('notes/a.md', 'base');
    track(d.engine, 'file-1', 'notes/a.md');
    await d.coordinator.pullAll();
    const first = d.hub.doc('file-1').snapshot!.snapshotId;

    await d.coordinator.onLocalFileTextChange('file-1', 'notes/a.md', 'base\nmanual');
    expect(d.hub.doc('file-1').snapshot!.snapshotId).toBe(first);
    expect((await loadCrdtIndex(d.io, VAULT_DIR, VAULT_ID))!.files['file-1'].updatesSinceSnapshot).toBe(1);

    const ok = await d.coordinator.snapshotNow('file-1');
    expect(ok).toBe(true);
    const doc = d.hub.doc('file-1');
    expect(doc.snapshot!.snapshotId).not.toBe(first);
    expect(doc.snapshot!.coveredSeq).toBe(doc.updates[doc.updates.length - 1].seq);
    const index = await loadCrdtIndex(d.io, VAULT_DIR, VAULT_ID);
    expect(index!.files['file-1']).toMatchObject({
      snapshotId: doc.snapshot!.snapshotId,
      coveredSeq: doc.snapshot!.coveredSeq,
      updatesSinceSnapshot: 0,
      bytesSinceSnapshot: 0,
    });
    expect(docText(newDocFromBytes(await plainOf(d, doc.snapshot!.blobId)))).toBe('base\nmanual');
  });

  it('本地游标落后于最新快照（服务端已裁剪更新）时用最新快照补齐', async () => {
    const d = await makeDevice();
    d.io.put('notes/a.md', 'base');
    track(d.engine, 'file-1', 'notes/a.md');
    await d.coordinator.pullAll();
    const before = await loadCrdtIndex(d.io, VAULT_DIR, VAULT_ID);
    expect(before!.files['file-1'].cursor).toBe(0);

    // 模拟其他设备推进文档并提交快照，随后服务端 GC 裁掉快照覆盖的旧 updates。
    const live = (d.coordinator as unknown as { docs: Map<string, import('yjs').Doc> }).docs.get('file-1');
    expect(live).toBeDefined();
    const snapDoc = newDocFromBytes(encodeFullState(live!));
    applyTextChanges(snapDoc, diffTextToOps(docText(snapDoc), 'base\nremote line'), 'remote-test');
    const snapPlain = encodeFullState(snapDoc);
    const snapBlobId = await blobIdFor(snapPlain, d.subkeys.blobIdKey);
    const frame = await encryptBlob(snapPlain, d.subkeys.contentKey, aadFor('blob', VAULT_ID, snapBlobId));
    d.hub.blobs.set(snapBlobId, frame);
    await d.hub.putDocSnapshot(VAULT_ID, 'file-1', {
      snapshotId: 'snap-advanced',
      blobId: snapBlobId,
      coveredSeq: 7,
      ciphertextBytes: frame.length,
    });
    d.hub.doc('file-1').updates.length = 0;

    await d.coordinator.pull('file-1');
    expect(await d.coordinator.boundText('file-1')).toBe('base\nremote line');
    expect(d.io.text('notes/a.md')).toBe('base\nremote line');
    const index = await loadCrdtIndex(d.io, VAULT_DIR, VAULT_ID);
    expect(index!.files['file-1']).toMatchObject({
      cursor: 7,
      snapshotId: 'snap-advanced',
      coveredSeq: 7,
      updatesSinceSnapshot: 0,
      bytesSinceSnapshot: 0,
    });
  });

  it('onFileDeleted 停止后续拉取；index 保留', async () => {
    const d = await makeDevice();
    d.io.put('notes/a.md', 'base');
    track(d.engine, 'file-1', 'notes/a.md');
    await d.coordinator.pullAll();
    d.coordinator.onFileDeleted('file-1');
    expect(await d.coordinator.boundText('file-1')).toBeNull();
    await d.coordinator.pull('file-1');
    expect(await d.coordinator.boundText('file-1')).toBeNull();
    expect(d.coordinator.isCrdtFile('file-1')).toBe(true);
    const index = await loadCrdtIndex(d.io, VAULT_DIR, VAULT_ID);
    expect(index!.files['file-1']).toBeDefined();
  });

  it('onRestoreHistory 用 replaceDocText 生成 update 并物化', async () => {
    const d = await makeDevice();
    d.io.put('notes/a.md', 'old');
    track(d.engine, 'file-1', 'notes/a.md');
    await d.coordinator.pullAll();
    await d.coordinator.onLocalFileTextChange('file-1', 'notes/a.md', 'new');
    await d.coordinator.onRestoreHistory('file-1', 'old');
    expect(await d.coordinator.boundText('file-1')).toBe('old');
    expect(d.hub.doc('file-1').updates).toHaveLength(2);
    expect(d.engine.materialized[d.engine.materialized.length - 1]).toEqual({ fileId: 'file-1', path: 'notes/a.md', text: 'old' });
  });

  it('index 损坏时提示一次并从 Hub 快照重建', async () => {
    const a = await makeDevice();
    a.io.put('notes/a.md', 'base');
    track(a.engine, 'file-1', 'notes/a.md');
    await a.coordinator.pullAll();

    const b = await makeDevice({ hub: a.hub, deviceId: 'dev-2' });
    b.io.put('notes/a.md', 'base');
    b.io.put(`${VAULT_DIR}/state/crdt/${VAULT_ID}/index.json`, '{broken');
    track(b.engine, 'file-1', 'notes/a.md');
    await b.coordinator.pullAll();
    expect(b.notices.join('\n')).toContain('损坏');
    expect(await b.coordinator.boundText('file-1')).toBe('base');
    const index = await loadCrdtIndex(b.io, VAULT_DIR, VAULT_ID);
    expect(index!.files['file-1']).toBeDefined();
  });

  it('协同关闭时不参与（不初始化、不拉取）', async () => {
    const d = await makeDevice({ settings: { enabled: false } });
    d.io.put('notes/a.md', 'base');
    track(d.engine, 'file-1', 'notes/a.md');
    await d.coordinator.pullAll();
    expect(d.hub.docs.size).toBe(0);
    expect(d.coordinator.isCrdtFile('file-1')).toBe(false);
  });

  it('editorTarget：解析协同路径的 Y.Text，非协同/关闭/未知路径返回 null', async () => {
    const d = await makeDevice();
    d.io.put('notes/a.md', 'hello editor');
    track(d.engine, 'file-1', 'notes/a.md');
    await d.coordinator.pullAll();

    const target = await d.coordinator.editorTarget('notes/a.md');
    expect(target?.fileId).toBe('file-1');
    expect(target?.ytext.toString()).toBe('hello editor');
    expect(await d.coordinator.editorTarget('notes/missing.md')).toBeNull();

    d.coordinator.setEnabled(false);
    expect(await d.coordinator.editorTarget('notes/a.md')).toBeNull();
  });

  it('editorTarget：内存索引尚未加载（重启后首次绑定）时先读取本地索引，不静默返回 null', async () => {
    const hub = new FakeCrdtHub();
    const io = new MemoryIo();
    const first = await makeDevice({ hub, io });
    first.io.put('notes/a.md', 'hello editor');
    track(first.engine, 'file-1', 'notes/a.md');
    await first.coordinator.pullAll();

    // 模拟重启：同一份本地磁盘（索引文件仍在）与 Hub，但新协调器的内存索引还是空的
    const second = await makeDevice({ hub, io });
    track(second.engine, 'file-1', 'notes/a.md');
    expect(second.coordinator.isCrdtFile('file-1')).toBe(false);
    const target = await second.coordinator.editorTarget('notes/a.md');
    expect(target?.fileId).toBe('file-1');
    expect(target?.ytext.toString()).toBe('hello editor');
    expect(target?.awareness).toBeDefined();
  });

  it('resetFromSnapshot：丢弃本地状态，用最新快照与后续 updates 重建', async () => {
    const d = await makeDevice();
    d.io.put('notes/a.md', 'base');
    track(d.engine, 'file-1', 'notes/a.md');
    await d.coordinator.pullAll();

    // 本地状态损坏：直接改动 live doc，产生一个待上传 update
    const internal = d.coordinator as unknown as {
      docs: Map<string, import('yjs').Doc>;
      pending: Map<string, Uint8Array[]>;
    };
    const live = internal.docs.get('file-1')!;
    applyTextChanges(live, diffTextToOps(docText(live), 'broken local'), 'local-test');
    expect(internal.pending.get('file-1')?.length).toBe(1);

    // 服务端：快照覆盖 seq 5，随后一条 seq 6 的 update
    const snapDoc = seedDoc('base\nserver line');
    const snapPlain = encodeFullState(snapDoc);
    const snapBlobId = await blobIdFor(snapPlain, d.subkeys.blobIdKey);
    const snapFrame = await encryptBlob(snapPlain, d.subkeys.contentKey, aadFor('blob', VAULT_ID, snapBlobId));
    d.hub.blobs.set(snapBlobId, snapFrame);
    await d.hub.putDocSnapshot(VAULT_ID, 'file-1', {
      snapshotId: 'snap-reset',
      blobId: snapBlobId,
      coveredSeq: 5,
      ciphertextBytes: snapFrame.length,
    });
    const afterSnap = newDocFromBytes(encodeFullState(snapDoc));
    applyTextChanges(afterSnap, diffTextToOps('base\nserver line', 'base\nserver line\nlater'), 'remote-test');
    const updatePlain = encodeUpdateSince(afterSnap, encodeStateVector(snapDoc));
    const updateBlobId = await blobIdFor(updatePlain, d.subkeys.blobIdKey);
    const updateFrame = await encryptBlob(updatePlain, d.subkeys.contentKey, aadFor('blob', VAULT_ID, updateBlobId));
    d.hub.blobs.set(updateBlobId, updateFrame);
    d.hub.seq = 5;
    await d.hub.putDocUpdate(VAULT_ID, 'file-1', {
      updateId: 'upd-after-snap',
      blobId: updateBlobId,
      ciphertextBytes: updateFrame.length,
    });

    const attempts = d.hub.updateAttempts.length;
    const ok = await d.coordinator.resetFromSnapshot('file-1');
    expect(ok).toBe(true);
    expect(await d.coordinator.boundText('file-1')).toBe('base\nserver line\nlater');
    expect(d.io.text('notes/a.md')).toBe('base\nserver line\nlater');
    const index = await loadCrdtIndex(d.io, VAULT_DIR, VAULT_ID);
    expect(index!.files['file-1']).toMatchObject({
      cursor: 6,
      snapshotId: 'snap-reset',
      coveredSeq: 5,
      updatesSinceSnapshot: 0,
      bytesSinceSnapshot: 0,
    });
    await d.coordinator.flushPendingUpload('file-1');
    expect(d.hub.updateAttempts.length).toBe(attempts);
    expect(d.notices.join('\n')).toContain('已从最新快照重置');
  });

  it('resetFromSnapshot：非协同文件与已暂停（远端删除）文件不支持', async () => {
    const d = await makeDevice();
    d.io.put('notes/a.md', 'base');
    track(d.engine, 'file-1', 'notes/a.md');
    await d.coordinator.pullAll();

    expect(await d.coordinator.resetFromSnapshot('file-unknown')).toBe(false);
    d.coordinator.onFileDeleted('file-1');
    expect(await d.coordinator.resetFromSnapshot('file-1')).toBe(false);
    expect(d.notices.join('\n')).toContain('远端删除');
  });
});
