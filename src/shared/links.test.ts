import { describe, expect, it } from 'vitest';
import { isSafeExternalUrl, toLinkUrl } from './links';

describe('isSafeExternalUrl', () => {
  it.each(['https://example.com/a?b=c', 'http://example.com', 'mailto:someone@example.com'])(
    'allows %s',
    (url) => {
      expect(isSafeExternalUrl(url)).toBe(true);
    },
  );

  it.each([
    'file:///etc/passwd',
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'smb://server/share',
    'app://outlo/index.html',
    'not a url',
    '',
  ])('blocks %s', (url) => {
    expect(isSafeExternalUrl(url)).toBe(false);
  });
});

describe('toLinkUrl', () => {
  it('completes what the user typed as the address of a link', () => {
    expect(toLinkUrl(' example.com/page ')).toBe('https://example.com/page');
    expect(toLinkUrl('http://example.com')).toBe('http://example.com');
    expect(toLinkUrl('anna@example.com')).toBe('mailto:anna@example.com');
    expect(toLinkUrl('mailto:anna@example.com')).toBe('mailto:anna@example.com');
    expect(toLinkUrl('example.com:8080/x')).toBe('https://example.com:8080/x');
  });

  it('refuses what may not be a link', () => {
    expect(toLinkUrl('')).toBeNull();
    expect(toLinkUrl('two words')).toBeNull();
    expect(toLinkUrl('javascript:alert(1)')).toBeNull();
    expect(toLinkUrl('file:///etc/passwd')).toBeNull();
    expect(toLinkUrl('ftp://example.com')).toBeNull();
  });
});
