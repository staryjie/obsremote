import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const manifestPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'manifest.json');

describe('manifest', () => {
  it('不限制仅桌面端加载：isDesktopOnly 为 false（移动端同样可装）', () => {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { isDesktopOnly?: boolean };
    expect(manifest.isDesktopOnly).toBe(false);
  });
});
