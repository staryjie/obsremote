/** 配对码在页面上显示为 XXXXX-XXXXX（10 位）。 */
export const PAIRING_CODE_LENGTH = 10;

/** 把输入整理成大写、无分隔；只保留字母数字。 */
export function normalizePairingCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** 输入框格式化：大写、字母数字、前 5 位后加连字符、最多 10 位。 */
export function formatPairingCodeInput(raw: string): string {
  const clean = normalizePairingCode(raw).slice(0, PAIRING_CODE_LENGTH);
  return clean.length > 5 ? `${clean.slice(0, 5)}-${clean.slice(5)}` : clean;
}
