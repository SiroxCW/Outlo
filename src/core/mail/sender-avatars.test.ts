import { describe, expect, it, vi } from 'vitest';
import {
  candidateDomains,
  extractIconLinks,
  parseBimiRecord,
  SenderAvatars,
} from './sender-avatars';

describe('candidateDomains and personal filtering', () => {
  it('excludes personal webmail domains', () => {
    expect(candidateDomains('gmail.com')).toEqual([]);
    expect(candidateDomains('outlook.de')).toEqual([]);
    expect(candidateDomains('gmx.net')).toEqual([]);
  });

  it('includes subdomain and registrable base domain while respecting co.uk', () => {
    expect(candidateDomains('mail.stripe.com')).toEqual(['mail.stripe.com', 'stripe.com']);
    expect(candidateDomains('news.amazon.co.uk')).toEqual(['news.amazon.co.uk', 'amazon.co.uk']);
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
