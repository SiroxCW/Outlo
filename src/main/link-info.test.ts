import { describe, expect, it } from 'vitest';
import { linkChoices, MAX_SHOWN_ADDRESS, shownAddress } from './link-info';

describe('shownAddress', () => {
  it('shows an address as it is', () => {
    expect(shownAddress('https://example.com/path?x=1#part')).toBe(
      'https://example.com/path?x=1#part',
    );
    expect(shownAddress('mailto:ann@x.example?subject=Hi')).toBe('mailto:ann@x.example?subject=Hi');
    expect(shownAddress('')).toBe('');
    expect(shownAddress('not an address')).toBe('not an address');
  });

  it('leaves out a name and password that make the address read like another one', () => {
    expect(shownAddress('https://bank.example@evil.example/login')).toBe(
      'https://evil.example/login',
    );
    expect(shownAddress('https://bank.example:443@evil.example/')).toBe('https://evil.example/');
  });

  it('cuts an address that is too long', () => {
    const long = `https://example.com/${'a'.repeat(5000)}`;
    expect(shownAddress(long)).toBe(long.slice(0, MAX_SHOWN_ADDRESS));
  });
});

describe('linkChoices', () => {
  it('offers to open and to copy a web address', () => {
    expect(linkChoices('https://example.com/path?x=1')).toEqual([
      { label: 'Open link', open: 'https://example.com/path?x=1' },
      { label: 'Copy link', copy: 'https://example.com/path?x=1' },
    ]);
  });

  it('copies the real address, with all that is in it', () => {
    const url = 'https://bank.example@evil.example/login';
    expect(linkChoices(url)[1]).toEqual({ label: 'Copy link', copy: url });
  });

  it('offers a new mail and the address of a mail link', () => {
    expect(linkChoices('mailto:ann@x.example?subject=Hi')).toEqual([
      { label: 'New mail', open: 'mailto:ann@x.example?subject=Hi' },
      { label: 'Copy email address', copy: 'ann@x.example' },
    ]);
    expect(linkChoices('mailto:ann@x.example,bob@x.example')[1]).toEqual({
      label: 'Copy email address',
      copy: 'ann@x.example, bob@x.example',
    });
    // A mail link without an address has only itself to copy.
    expect(linkChoices('mailto:?subject=Hi')[1]).toEqual({
      label: 'Copy link',
      copy: 'mailto:?subject=Hi',
    });
  });

  it('offers nothing where there is no link, or one the app does not open', () => {
    expect(linkChoices('')).toEqual([]);
    expect(linkChoices('javascript:alert(1)')).toEqual([]);
    expect(linkChoices('file:///etc/passwd')).toEqual([]);
    expect(linkChoices('app://outlo/index.html')).toEqual([]);
  });
});
