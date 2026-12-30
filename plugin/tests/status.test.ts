import { describe, expect, it } from 'vitest';
import { connectionState, shortId } from '../src/status';

const base = { unlocked: false, paired: false, hubUrl: '', vaultId: '', deviceId: '' };

describe('connectionState', () => {
  it('未配对时为未连接', () => {
    const state = connectionState(base);
    expect(state.tone).toBe('idle');
    expect(state.label).toBe('未连接');
    expect(state.text).toBe('obsremote: 未连接');
    expect(state.detail).toContain('尚未配对');
    expect(state.tooltip).toContain('未填写 Hub 地址');
  });

  it('已配对但未解锁时为已锁定', () => {
    const state = connectionState({
      ...base,
      paired: true,
      deviceId: '2b5d3f0a-1111-2222-3333-444455556666',
      hubUrl: 'https://sync.example.com',
    });
    expect(state.tone).toBe('locked');
    expect(state.label).toBe('已锁定');
    expect(state.text).toBe('obsremote: 已锁定');
    expect(state.detail).toContain('2b5d3f0a');
    expect(state.tooltip).toContain('https://sync.example.com');
  });

  it('解锁后显示 vault 与设备短 ID', () => {
    const state = connectionState({
      ...base,
      unlocked: true,
      paired: true,
      vaultId: '41294db2-38ae-4d72-bcd6-abc3403bd4fa',
      deviceId: 'd1e2f3a4-0000-0000-0000-000000000000',
      hubUrl: 'https://sync.example.com',
    });
    expect(state.tone).toBe('unlocked');
    expect(state.text).toBe('obsremote: 已解锁');
    expect(state.detail).toContain('41294db2');
    expect(state.tooltip).toContain('d1e2f3a4');
  });

  it('连接中优先于其它状态', () => {
    const state = connectionState({ ...base, unlocked: true, busy: true, error: 'x' });
    expect(state.tone).toBe('busy');
    expect(state.text).toBe('obsremote: 连接中…');
  });

  it('同步中显示同步文案（优先于错误与已解锁）', () => {
    const state = connectionState({
      ...base,
      unlocked: true,
      paired: true,
      syncing: true,
      error: 'x',
      hubUrl: 'https://sync.example.com',
      vaultId: '41294db2-38ae-4d72-bcd6-abc3403bd4fa',
    });
    expect(state.tone).toBe('busy');
    expect(state.label).toBe('同步中…');
    expect(state.text).toBe('obsremote: 同步中…');
    expect(state.detail).toContain('双向同步');
  });

  it('连接中优先于同步中', () => {
    const state = connectionState({ ...base, unlocked: true, busy: true, syncing: true });
    expect(state.text).toBe('obsremote: 连接中…');
  });

  it('错误状态附带失败原因与重试提示', () => {
    const state = connectionState({ ...base, error: '口令至少需要 10 个字符' });
    expect(state.tone).toBe('error');
    expect(state.label).toBe('连接失败');
    expect(state.detail).toContain('口令至少需要 10 个字符');
    expect(state.tooltip).toContain('点击重试');
  });
});

describe('shortId', () => {
  it('截取前 8 位', () => {
    expect(shortId('41294db2-38ae-4d72-bcd6-abc3403bd4fa')).toBe('41294db2');
  });

  it('短 ID 原样返回并去掉首尾空白', () => {
    expect(shortId('  abc123  ')).toBe('abc123');
  });
});
