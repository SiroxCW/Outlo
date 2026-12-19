import { describe, expect, it, vi } from 'vitest';
import {
  extractIconLinks,
  isReservedDomain,
  logoDomain,
  parseBimiRecord,
  SenderAvatars,
} from './sender-avatars';

describe('logoDomain', () => {
  it('has no logo for domains where everyone has a mailbox of their own', () => {
    expect(logoDomain('gmail.com')).toBeNull();
    expect(logoDomain('outlook.de')).toBeNull();
    expect(logoDomain('gmx.net')).toBeNull();
  });

  it('is the domain the sender registered, never a name below it', () => {
    expect(logoDomain('stripe.com')).toBe('stripe.com');
    expect(logoDomain('mail.stripe.com')).toBe('stripe.com');
    // A name for one recipient would tell the sender who asked.
    expect(logoDomain('u12345.news.acme.com')).toBe('acme.com');
    expect(logoDomain('u12345.abc.de')).toBe('abc.de');
    expect(logoDomain('news.amazon.co.uk')).toBe('amazon.co.uk');
    expect(logoDomain('shop.example.com.au')).toBe('example.com.au');
  });

  it('asks nothing about domains that are not on the internet', () => {
    for (const domain of ['demo.example', 'mail.test', 'printer.local', 'localhost', '10.0.0.7']) {
      expect(isReservedDomain(domain)).toBe(true);
      expect(logoDomain(domain)).toBeNull();
    }
    expect(isReservedDomain('acme.com')).toBe(false);
  });
});

describe('BIMI and icon link parsing', () => {
  it('extracts HTTPS BIMI logo URLs', () => {
    expect(parseBimiRecord('v=BIMI1; l=https://cdn.stripe.com/logo.svg; a=')).toBe(
      'https://cdn.stripe.com/logo.svg',
    );
    expect(parseBimiRecord('v=BIMI1; l=http://insecure.example/logo.svg')).toBeNull();
  });

  it('ranks apple-touch-icon and SVG icons from HTML link tags', () => {
    const html = `
      <html><head>
        <link rel="icon" href="/small.ico">
        <link rel="icon" type="image/svg+xml" href="/brand.svg">
        <link rel="apple-touch-icon" sizes="180x180" href="https://cdn.acme.com/touch.png">
      </head></html>`;
    expect(extractIconLinks(html, 'https://acme.com/')).toEqual([
      'https://cdn.acme.com/touch.png',
      'https://acme.com/brand.svg',
      'https://acme.com/small.ico',
    ]);
  });

  it('takes no icon that is not fetched over HTTPS from the internet', () => {
    const html = `
      <head>
        <link rel="icon" href="http://acme.com/plain.ico">
        <link rel="icon" href="https://192.168.1.1/router.ico">
        <link rel="icon" href="https://printer.local/icon.png">
        <link rel="icon" href="/fine.ico">
      </head>`;
    expect(extractIconLinks(html, 'https://acme.com/')).toEqual(['https://acme.com/fine.ico']);
  });

  // A sender picks what its website answers. Patterns that backtrack took half a minute here.
  it.each([
    ['head tags that never end', '<head '.repeat(170_000)],
    ['link tags that never end', `<head>${'<link '.repeat(170_000)}</head>`],
  ])('reads a page of a megabyte of %s in one pass', (_name, html) => {
    const start = performance.now();
    expect(extractIconLinks(html, 'https://acme.com/')).toEqual([]);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});

describe('SenderAvatars', () => {
  it('prefers BIMI logo and caches per domain', async () => {
    const loadImage = vi.fn(async (url: string) => {
      if (url === 'https://acme.com/bimi.svg') {
        return {
          contentType: 'image/svg+xml',
          data: Buffer.from('<svg><script>bad()</script></svg>'),
        };
      }
      return null;
    });
    const avatars = new SenderAvatars({
      loadImage,
      resolveTxt: async () => [['v=BIMI1; l=https://acme.com/bimi.svg']],
    });

    const result = await avatars.fetch(['billing@acme.com', 'support@acme.com']);
    expect(Object.keys(result)).toEqual(['billing@acme.com', 'support@acme.com']);
    expect(result['billing@acme.com']).toMatch(/^data:image\/svg\+xml;base64,/);
    const decoded = Buffer.from(result['billing@acme.com']!.split(',')[1]!, 'base64').toString();
    expect(decoded).toBe('<svg></svg>');
    expect(loadImage).toHaveBeenCalledTimes(1);
  });

  it('falls back to site apple-touch-icon when BIMI is missing', async () => {
    const avatars = new SenderAvatars({
      loadImage: async (url) =>
        url === 'https://stripe.com/apple-touch-icon.png'
          ? { contentType: 'image/png', data: new Uint8Array([1, 2, 3]) }
          : null,
      resolveTxt: async () => [],
    });

    const result = await avatars.fetch(['receipts@mail.stripe.com']);
    expect(result['receipts@mail.stripe.com']).toBe('data:image/png;base64,AQID');
  });

  it('asks the registered domain only, over HTTPS, and checks every redirect', async () => {
    const requested: string[] = [];
    const redirects: boolean[] = [];
    const names: string[] = [];
    const avatars = new SenderAvatars({
      loadImage: async (url, options) => {
        requested.push(url);
        redirects.push(
          options.allowRedirect('https://www.acme.com/'),
          options.allowRedirect('http://www.acme.com/'),
          options.allowRedirect('https://192.168.1.1/'),
        );
        // The start page names an icon. It is fetched like a picture, with the same checks.
        return url === 'https://acme.com/'
          ? {
              contentType: 'text/html; charset=utf-8',
              data: Buffer.from('<head><link rel="icon" href="/brand.png"></head>'),
            }
          : url === 'https://acme.com/brand.png'
            ? { contentType: 'image/png', data: new Uint8Array([7]) }
            : null;
      },
      resolveTxt: async (name) => {
        names.push(name);
        return [];
      },
    });

    const result = await avatars.fetch(['news@u12345.mail.acme.com']);
    expect(result['news@u12345.mail.acme.com']).toBe('data:image/png;base64,Bw==');
    expect(names).toEqual(['default._bimi.acme.com']);
    expect(requested).toEqual([
      'https://acme.com/apple-touch-icon.png',
      'https://acme.com/favicon.svg',
      'https://acme.com/favicon.ico',
      'https://acme.com/',
      'https://acme.com/brand.png',
    ]);
    expect(new Set(redirects.filter((_, index) => index % 3 === 0))).toEqual(new Set([true]));
    expect(redirects.filter((_, index) => index % 3 !== 0)).not.toContain(true);
  });

  it('asks nothing about the senders of the demo', async () => {
    const loadImage = vi.fn(async () => null);
    const resolveTxt = vi.fn(async () => []);
    const avatars = new SenderAvatars({ loadImage, resolveTxt });
    expect(
      await avatars.fetch(['ann@demo.example', 'bob@mail.test', 'printer@office.local']),
    ).toEqual({});
    expect(loadImage).not.toHaveBeenCalled();
    expect(resolveTxt).not.toHaveBeenCalled();
  });

  it('checks Gravatar only for personal domains', async () => {
    const requested: string[] = [];
    const avatars = new SenderAvatars({
      loadImage: async (url) => {
        requested.push(url);
        return { contentType: 'image/png', data: new Uint8Array([9]) };
      },
      resolveTxt: async () => [],
    });

    const result = await avatars.fetch(['alex@gmail.com']);
    expect(requested).toHaveLength(1);
    expect(requested[0]).toMatch(
      /^https:\/\/www\.gravatar\.com\/avatar\/[0-9a-f]{64}\?s=96&d=404$/,
    );
    expect(result['alex@gmail.com']).toBe('data:image/png;base64,CQ==');
  });
});
