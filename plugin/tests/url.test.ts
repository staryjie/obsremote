import { describe, expect, it } from 'vitest';
import { normalizeServerUrl } from '../src/util/url';

describe('normalizeServerUrl', () => {
  it('keeps origin and strips trailing slashes', () => {
    expect(normalizeServerUrl(' https://sync.example.com/// ')).toBe('https://sync.example.com');
    expect(normalizeServerUrl('http://192.168.1.10:8787/hub/')).toBe('http://192.168.1.10:8787/hub');
  });

  it('rejects empty, non-http and credentialed urls', () => {
    expect(normalizeServerUrl('')).toBeNull();
    expect(normalizeServerUrl('ftp://example.com')).toBeNull();
    expect(normalizeServerUrl('https://user:pass@example.com')).toBeNull();
    expect(normalizeServerUrl('https://example.com?a=1')).toBeNull();
  });
});
