import { describe, expect, it } from 'vitest';
import {
  StateAdapter,
  SyncState,
  deviceShortNameOf,
  emptyState,
  loadState,
  saveState,
  stateDirPath,
  stateFilePath,
} from '../src/sync/state';

class FakeAdapter implements StateAdapter {
  files = new Map<string, string>();
  dirs = new Set<string>();
  mkdirCalls: string[] = [];

  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.dirs.has(path);
  }
  async read(path: string): Promise<string> {
    const value = this.files.get(path);
    if (value === undefined) throw new Error(`missing ${path}`);
    return value;
  }
  async write(path: string, data: string): Promise<void> {
    this.files.set(path, data);
  }
  async mkdir(path: string): Promise<void> {
    this.mkdirCalls.push(path);
    this.dirs.add(path);
  }
}

const VAULT = 'plugins/obsremote';
const VAULT_ID = 'v-1';
const STATE_FILE = `${VAULT}/state/${VAULT_ID}.json`;

describe('state paths', () => {
  it('stateDirPath/stateFilePath 拼接', () => {
    expect(stateDirPath(VAULT)).toBe('plugins/obsremote/state');
    expect(stateDirPath('plugins/obsremote/')).toBe('plugins/obsremote/state');
    expect(stateFilePath(VAULT, VAULT_ID)).toBe(STATE_FILE);
  });
});

describe('loadState / saveState', () => {
  it('文件不存在时返回 null', async () => {
    const adapter = new FakeAdapter();
    expect(await loadState(adapter, VAULT, VAULT_ID)).toBeNull();
  });

  it('保存后能读回同一状态，并创建 state 目录', async () => {
    const adapter = new FakeAdapter();
    const state: SyncState = {
      ...emptyState(VAULT_ID, 'dev-1', 'Laptop'),
      cursor: 7,
      files: {
        'file-a': { path: 'a.md', rev: 'rev-1', hash: 'h', size: 3, mtimeMs: 1000 },
      },
    };
    await saveState(adapter, VAULT, VAULT_ID, state);
    expect(adapter.mkdirCalls).toEqual(['plugins/obsremote/state']);
    expect(adapter.files.has(STATE_FILE)).toBe(true);
    expect(await loadState(adapter, VAULT, VAULT_ID)).toEqual(state);
  });

  it('目录已存在时不重复 mkdir', async () => {
    const adapter = new FakeAdapter();
    adapter.dirs.add('plugins/obsremote/state');
    await saveState(adapter, VAULT, VAULT_ID, emptyState(VAULT_ID, 'dev-1', 'Laptop'));
    expect(adapter.mkdirCalls).toEqual([]);
  });

  it('JSON 损坏时抛错而非静默重置', async () => {
    const adapter = new FakeAdapter();
    adapter.files.set(STATE_FILE, '{not json');
    await expect(loadState(adapter, VAULT, VAULT_ID)).rejects.toThrow(/损坏/);
  });

  it('结构不合法时抛错', async () => {
    const adapter = new FakeAdapter();
    adapter.files.set(STATE_FILE, JSON.stringify({ schema: 2, vaultId: 'v-1' }));
    await expect(loadState(adapter, VAULT, VAULT_ID)).rejects.toThrow(/格式不合法/);
    adapter.files.set(
      STATE_FILE,
      JSON.stringify({
        schema: 1,
        vaultId: VAULT_ID,
        deviceId: 'd',
        deviceShortName: 'n',
        cursor: 0,
        files: { 'f-1': { path: 1 } },
      }),
    );
    await expect(loadState(adapter, VAULT, VAULT_ID)).rejects.toThrow(/条目损坏：f-1/);
  });
});

describe('deviceShortNameOf', () => {
  it('去非法字符与空白并截断 8 字符', () => {
    expect(deviceShortNameOf('My Laptop/1', 'dev-1234')).toBe('MyLaptop');
    expect(deviceShortNameOf('Laptop', 'x')).toBe('Laptop');
    expect(deviceShortNameOf('我的笔记本', 'x')).toBe('我的笔记本');
    expect(deviceShortNameOf('a:b*c?d"e<f>g|h', 'x')).toBe('abcdefgh');
  });

  it('清洗后为空时退回 dev-<设备短ID>', () => {
    expect(deviceShortNameOf('   ', 'abcd1234-xxxx')).toBe('dev-abcd');
  });
});

describe('emptyState', () => {
  it('空状态结构', () => {
    expect(emptyState('v', 'd', 'Dev')).toEqual({
      schema: 1,
      vaultId: 'v',
      deviceId: 'd',
      deviceShortName: 'Dev',
      cursor: 0,
      files: {},
    });
  });
});
