export const MIN_PASSPHRASE_LENGTH = 10;

/** 校验口令本身；合法返回 null，否则返回中文错误说明。 */
export function validatePassphrase(value: string): string | null {
  if (value.length < MIN_PASSPHRASE_LENGTH) {
    return `口令至少需要 ${MIN_PASSPHRASE_LENGTH} 个字符`;
  }
  return null;
}

/** 校验两次输入；合法返回 null，否则返回中文错误说明。 */
export function validatePassphraseConfirm(value: string, confirm: string): string | null {
  const base = validatePassphrase(value);
  if (base) return base;
  if (value !== confirm) return '两次输入的口令不一致';
  return null;
}
