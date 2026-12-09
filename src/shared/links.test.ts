import { describe, expect, it } from 'vitest';
import { isSafeExternalUrl, parseMailtoUrl, toLinkUrl } from './links';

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

describe('parseMailtoUrl', () => {
  it('parses a plain address and multiple recipients', () => {
    expect(parseMailtoUrl('mailto:anna@example.com')).toEqual({
      to: [{ name: '', address: 'anna@example.com' }],
      cc: [],
      bcc: [],
      subject: '',
      body: '',
    });
    expect(parseMailtoUrl('MAILTO:anna@example.com,ben@example.com;cara@example.com')).toEqual({
      to: [
        { name: '', address: 'anna@example.com' },
        { name: '', address: 'ben@example.com' },
        { name: '', address: 'cara@example.com' },
      ],
      cc: [],
      bcc: [],
      subject: '',
      body: '',
    });
  });

  it('parses query fields, named addresses, plus signs and percent-encoding', () => {
    const url =
      'mailto:Anna%20Berg%20%3Canna+work@example.com%3E' +
      '?TO=ben@example.com&cc=cara@example.com&bcc=dan@example.com' +
      '&Subject=C%2B%2B%201+1&body=Line%201%0D%0ALine%202';
    expect(parseMailtoUrl(url)).toEqual({
      to: [
        { name: 'Anna Berg', address: 'anna+work@example.com' },
        { name: '', address: 'ben@example.com' },
      ],
      cc: [{ name: '', address: 'cara@example.com' }],
      bcc: [{ name: '', address: 'dan@example.com' }],
      subject: 'C++ 1+1',
      body: 'Line 1\nLine 2',
    });
  });

  it('handles empty mailto, stray percent signs, duplicates and invalid addresses', () => {
    expect(parseMailtoUrl('mailto:')).toEqual({
      to: [],
      cc: [],
      bcc: [],
      subject: '',
      body: '',
    });
    expect(
      parseMailtoUrl(
        'mailto:anna@example.com,not-an-address?to=ANNA@example.com&subject=50%25%20f%C3%BCr%20dich%0Anow&body=100% off',
      ),
    ).toEqual({
      to: [{ name: '', address: 'anna@example.com' }],
      cc: [],
      bcc: [],
      subject: '50% für dich now',
      body: '100% off',
    });
  });

  it('takes control characters out of the text, but keeps its lines and tabs', () => {
    const url =
      'mailto:ann@example.com?subject=Hi%00%1B%0D%0ABcc:%20x@example.com' +
      '&body=one%00two%1B[31m%0Cthree%0D%0Afour%09five%7F%0Bsix%0Dseven';
    expect(parseMailtoUrl(url)).toEqual({
      to: [{ name: '', address: 'ann@example.com' }],
      cc: [],
      bcc: [],
      subject: 'Hi Bcc: x@example.com',
      body: 'onetwo[31mthree\nfour\tfivesix\nseven',
    });
  });

  it('returns null for non-mailto URLs', () => {
    expect(parseMailtoUrl('https://example.com')).toBeNull();
    expect(parseMailtoUrl('javascript:alert(1)')).toBeNull();
    expect(parseMailtoUrl('not a url')).toBeNull();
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
