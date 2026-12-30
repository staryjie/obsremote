import { describe, expect, it } from 'vitest';
import { formatPairingCodeInput, normalizePairingCode } from '../src/util/pairingCode';

describe('formatPairingCodeInput', () => {
  it('小写与连字符输入被格式化为大写 XXXXX-XXXXX', () => {
    expect(formatPairingCodeInput('zuw9a-jrdje')).toBe('ZUW9A-JRDJE');
  });

  it('无连字符输入在前 5 位后补连字符', () => {
    expect(formatPairingCodeInput('ZUW9AJRDJE')).toBe('ZUW9A-JRDJE');
  });

  it('过滤非字母数字并截断到 10 位', () => {
    expect(formatPairingCodeInput('!z u 9 a j r d j e 7 7')).toBe('ZU9AJ-RDJE7');
    expect(formatPairingCodeInput('abcdefghijkl')).toBe('ABCDE-FGHIJ');
  });

  it('不足 5 位不加连字符', () => {
    expect(formatPairingCodeInput('abc')).toBe('ABC');
    expect(formatPairingCodeInput('')).toBe('');
  });
});

describe('normalizePairingCode', () => {
  it('去掉分隔与空白并转大写', () => {
    expect(normalizePairingCode(' zuw9a-jrdje ')).toBe('ZUW9AJRDJE');
  });
});
