import { describe, expect, it } from 'vitest';
import {
  MIN_PASSPHRASE_LENGTH,
  validatePassphrase,
  validatePassphraseConfirm,
} from '../src/util/passphrase';

describe('validatePassphrase', () => {
  it('长度不足返回错误', () => {
    expect(validatePassphrase('123456789')).toBe(`口令至少需要 ${MIN_PASSPHRASE_LENGTH} 个字符`);
  });

  it('空口令返回错误', () => {
    expect(validatePassphrase('')).not.toBeNull();
  });

  it('恰好 10 个字符通过', () => {
    expect(validatePassphrase('1234567890')).toBeNull();
  });
});

describe('validatePassphraseConfirm', () => {
  it('两次一致通过', () => {
    expect(validatePassphraseConfirm('correct horse', 'correct horse')).toBeNull();
  });

  it('两次不一致返回提示', () => {
    expect(validatePassphraseConfirm('correct horse', 'correct hours')).toBe('两次输入的口令不一致');
  });

  it('先校验基础长度规则', () => {
    expect(validatePassphraseConfirm('short', 'short')).toContain('至少');
  });
});
