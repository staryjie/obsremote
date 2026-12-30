import { describe, expect, it } from 'vitest';
import {
  decodeUtf8,
  encodeUtf8,
  isMergeableText,
  mergeText,
  splitLinesKeepEnds,
} from '../src/sync/merge';

function merge(base: string, local: string, remote: string) {
  return mergeText(base, local, remote);
}

describe('decodeUtf8 / isMergeableText', () => {
  it('合法 UTF-8 解码', () => {
    expect(decodeUtf8(encodeUtf8('你好\r\nworld'))).toBe('你好\r\nworld');
  });

  it('非法字节返回 null', () => {
    expect(decodeUtf8(new Uint8Array([0xff, 0xfe, 0x00]))).toBeNull();
  });

  it('只有 text 且合法 UTF-8 才可合并', () => {
    const good = encodeUtf8('abc');
    const bad = new Uint8Array([0xff, 0xfe]);
    expect(isMergeableText('text', good)).toBe(true);
    expect(isMergeableText('text', bad)).toBe(false);
    expect(isMergeableText('binary', good)).toBe(false);
  });
});

describe('splitLinesKeepEnds', () => {
  it('保留每行换行符，兼容 CRLF 与无末尾换行', () => {
    expect(splitLinesKeepEnds('a\r\nB\r\n')).toEqual(['a\r\n', 'B\r\n']);
    expect(splitLinesKeepEnds('a\nb')).toEqual(['a\n', 'b']);
    expect(splitLinesKeepEnds('')).toEqual([]);
  });
});

describe('mergeText 文本三方合并', () => {
  it('无冲突：两侧各改不同行（中间隔未改行）', () => {
    const r = merge('a\nb\nc\nd\n', 'a\nB\nc\nd\n', 'a\nb\nc\nD\n');
    expect(r).toEqual({ content: 'a\nB\nc\nD\n', conflicted: false });
  });

  it('相邻行的两侧改动按 diff3 语义视为冲突（不自动合并）', () => {
    const r = merge('a\nb\nc\n', 'a\nB\nc\n', 'a\nb\nC\n');
    expect(r.conflicted).toBe(true);
    expect(r.content).toBe('a\nB\nc\n');
  });

  it('冲突：改同一行取本地版本且无标记行', () => {
    const r = merge('1\n2\n3\n', '1\nL\n3\n', '1\nR\n3\n');
    expect(r).toEqual({ content: '1\nL\n3\n', conflicted: true });
    expect(r.content).not.toContain('<<<<<<<');
  });

  it('两侧相同直接短路', () => {
    expect(merge('base\n', 'same\n', 'same\n')).toEqual({ content: 'same\n', conflicted: false });
  });

  it('本地未改取远端，远端未改取本地', () => {
    expect(merge('base\n', 'base\n', 'remote\n')).toEqual({ content: 'remote\n', conflicted: false });
    expect(merge('base\n', 'local\n', 'base\n')).toEqual({ content: 'local\n', conflicted: false });
  });

  it('保留 CRLF 行尾', () => {
    const r = merge('a\r\nb\r\nc\r\n', 'a\r\nB\r\nc\r\n', 'a\r\nb\r\nc\r\nD');
    expect(r.conflicted).toBe(false);
    expect(r.content).toBe('a\r\nB\r\nc\r\nD');
  });

  it('保留无末尾换行', () => {
    const r = merge('a\nb\nc\nd', 'a\nB\nc\nd', 'a\nb\nc\nD');
    expect(r.conflicted).toBe(false);
    expect(r.content).toBe('a\nB\nc\nD');
  });

  it('冲突段与独立段混合：独立段采用远端，冲突段本地', () => {
    const base = 'a\nb\nc\nd\ne\n';
    const local = 'a\nB\nc\nd\ne\n';
    const remote = 'a\nB2\nc\nD\ne\n';
    const r = merge(base, local, remote);
    expect(r.conflicted).toBe(true);
    expect(r.content).toBe('a\nB\nc\nD\ne\n');
  });

  it('整文件重写（无共同行）两侧都改 → 冲突取本地整段', () => {
    const r = merge('a\nb\n', 'x\n', 'y\n');
    expect(r.conflicted).toBe(true);
    expect(r.content).toBe('x\n');
  });
});
