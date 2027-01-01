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

  it('调度器 syncing/pending 都显示同步中', () => {
    const syncing = connectionState({ ...base, unlocked: true, schedulerState: 'syncing' });
    const pending = connectionState({ ...base, unlocked: true, schedulerState: 'pending' });
    expect(syncing.text).toBe('obsremote: 同步中…');
    expect(pending.text).toBe('obsremote: 同步中…');
    expect(syncing.tooltip).toContain('事件通道：未启用');
  });

  it('同步失败显示原因，优先于已同步与已解锁', () => {
    const state = connectionState({
      ...base,
      unlocked: true,
      schedulerState: 'error',
      syncError: '无法连接 Hub：offline',
      lastSyncAt: 1_000,
      nowMs: 2_000,
      wsState: 'reconnecting',
    });
    expect(state.tone).toBe('error');
    expect(state.label).toBe('同步失败');
    expect(state.text).toBe('obsremote: 同步失败');
    expect(state.detail).toContain('无法连接 Hub：offline');
    expect(state.tooltip).toContain('重连中');
  });

  it('5 分钟内成功同步过显示已同步，超时回落为已解锁', () => {
    const baseInput = {
      ...base,
      unlocked: true,
      paired: true,
      hubUrl: 'https://sync.example.com',
      vaultId: '41294db2-38ae-4d72-bcd6-abc3403bd4fa',
      deviceId: 'd1e2f3a4-0000-0000-0000-000000000000',
      wsState: 'connected' as const,
      lastSyncAt: 1_000_000,
    };
    const synced = connectionState({ ...baseInput, nowMs: 1_000_000 + 4 * 60 * 1000 });
    expect(synced.tone).toBe('unlocked');
    expect(synced.label).toBe('已同步');
    expect(synced.text).toBe('obsremote: 已同步');
    expect(synced.detail).toContain('最近同步');
    expect(synced.tooltip).toContain('事件通道：已连接');

    const stale = connectionState({ ...baseInput, nowMs: 1_000_000 + 6 * 60 * 1000 });
    expect(stale.label).toBe('已解锁');
    expect(stale.text).toBe('obsremote: 已解锁');
  });

  it('已解锁的 tooltip 包含事件通道状态', () => {
    const state = connectionState({
      ...base,
      unlocked: true,
      paired: true,
      wsState: 'connecting',
      hubUrl: 'https://sync.example.com',
    });
    expect(state.tooltip).toContain('事件通道：连接中');
  });

  it('事件通道重连中显示重连中，不显示为已同步', () => {
    const state = connectionState({
      ...base,
      unlocked: true,
      paired: true,
      wsState: 'reconnecting',
      hubUrl: 'https://sync.example.com',
      lastSyncAt: 1_000,
      nowMs: 2_000,
    });
    expect(state.tone).toBe('busy');
    expect(state.label).toBe('重连中');
    expect(state.text).toBe('obsremote: 重连中');
    expect(state.detail).toContain('自动重连');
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
