import { createHash } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import { findElements, withoutElements } from '@shared/elements';
import { isPublicHttpUrl, type ImageLoader } from './remote-images';

// Profile pictures for the senders in the message list. They come from the internet, so they
// are only fetched when the user switched them on: the logo of a company from its own domain,
// the picture of a person from Gravatar. A sender must not learn from this who opened the
// list: only the domain a sender registered is asked, never a name below it that could stand
// for one recipient, and only over HTTPS.

const MAX_AVATAR_BYTES = 512 * 1024;
const MAX_HTML_BYTES = 1024 * 1024;
const MAX_CACHE_ENTRIES = 500;
const TIMEOUT_MS = 4000;
const PARALLEL = 4;
const AVATAR_TYPES = /^image\/(png|jpeg|gif|webp|bmp|avif|x-icon|vnd\.microsoft\.icon|svg\+xml)\b/i;

// Webmail and test domains where every user is an individual, not the mail host's brand.
const PERSONAL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'windowslive.com',
  'yahoo.com',
  'ymail.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'aol.com',
  'gmx.net',
  'gmx.de',
  'gmx.at',
  'gmx.ch',
  'web.de',
  't-online.de',
  'freenet.de',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'fastmail.com',
  'posteo.de',
  'mailbox.org',
  'zoho.com',
  'zoho.eu',
  'yandex.com',
  'yandex.ru',
  'mail.ru',
  'bk.ru',
  'inbox.ru',
  'list.ru',
  'hey.com',
  'tuta.com',
  'tutanota.com',
  'duck.com',
]);

// Names under which a country registers domains, as in co.uk or com.au.
const REGISTRY_NAMES = new Set(
  'co com net org gov edu ac or ne go gv mil nom ltd plc sch'.split(' '),
);

export interface SenderAvatarsDeps {
  loadImage: ImageLoader;
  resolveTxt?: (hostname: string) => Promise<string[][]>;
}

const isSecurePublicUrl = (url: string) => url.startsWith('https://') && isPublicHttpUrl(url);

export function isPersonalDomain(domain: string): boolean {
  const lower = domain.toLowerCase();
  if (PERSONAL_DOMAINS.has(lower)) return true;
  return /^(outlook|hotmail|live|msn|yahoo)\.[a-z]{2,3}(\.[a-z]{2})?$/i.test(lower);
}

// Domains that are not on the internet: those for examples and tests, as the demo uses them,
// and those of a local network. Nothing is asked about their senders.
export function isReservedDomain(domain: string): boolean {
  return (
    !/^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]+$/i.test(domain) ||
    /(^|\.)(example|test|invalid|localhost|local|internal|intranet|lan|home|corp|arpa)$/i.test(
      domain,
    )
  );
}

// The domain an organization registered, without the names below it, or null for a domain
// where everyone has a mailbox of their own. A sender can make a name below its domain for
// every recipient, like u123.news.acme.com, and would see who asked for it.
export function logoDomain(domain: string): string | null {
  const lower = domain.toLowerCase().replace(/\.$/, '');
  if (isReservedDomain(lower)) return null;
  const parts = lower.split('.');
  const country = parts[parts.length - 1]!.length === 2;
  const labels = country && parts.length >= 3 && REGISTRY_NAMES.has(parts.at(-2)!) ? 3 : 2;
  const base = parts.slice(-labels).join('.');
  return isPersonalDomain(base) ? null : base;
}

export function parseBimiRecord(txt: string): string | null {
  if (!/\bv\s*=\s*BIMI1\b/i.test(txt)) return null;
  const match = /(?:^|;)\s*l\s*=\s*([^;\s]+)/i.exec(txt);
  const url = match?.[1]?.trim();
  if (!url || !isSecurePublicUrl(url)) return null;
  return url;
}

function unescapeAttr(value: string): string {
  return value.replaceAll('&amp;', '&').trim();
}

export function extractIconLinks(html: string, baseUrl: string): string[] {
  const [found] = findElements(html, 'head', 1);
  const head = found ? html.slice(found.start, found.end) : html.slice(0, 32 * 1024);
  const scored: { url: string; score: number }[] = [];
  // A tag ends before the next one starts, so a page of tags that never end is read once.
  for (const match of head.matchAll(/<link\b([^<>]+)>/gi)) {
    const attrs = match[1] ?? '';
    const rel = /\brel\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]?.toLowerCase() ?? '';
    const tokens = rel.split(/\s+/);
    const isApple =
      tokens.includes('apple-touch-icon') || tokens.includes('apple-touch-icon-precomposed');
    const isIcon = tokens.includes('icon');
    if (!isApple && !isIcon) continue;
    const href = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    if (!href) continue;
    let resolved: string;
    try {
      resolved = new URL(unescapeAttr(href), baseUrl).toString();
    } catch {
      continue;
    }
    if (!isSecurePublicUrl(resolved)) continue;
    const type = /\btype\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]?.toLowerCase() ?? '';
    let score = isApple ? 300 : 100;
    if (type.includes('svg') || resolved.toLowerCase().endsWith('.svg')) score += 50;
    const sizeMatch = /\bsizes\s*=\s*["'](\d+)x\d+["']/i.exec(attrs);
    if (sizeMatch) score += Math.min(Number(sizeMatch[1]), 256);
    scored.push({ url: resolved, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return [...new Set(scored.map((entry) => entry.url))].slice(0, 4);
}

function sanitizeSvg(raw: Uint8Array): Uint8Array {
  const text = Buffer.from(raw).toString('utf8');
  const cleaned = withoutElements(withoutElements(text, 'script'), 'foreignObject')
    .replace(/\bon[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/javascript:/gi, '');
  return Buffer.from(cleaned, 'utf8');
}

function setBounded(map: Map<string, string | null>, key: string, value: string | null): void {
  map.set(key, value);
  if (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

export class SenderAvatars {
  private readonly domainCache = new Map<string, string | null>();
  private readonly emailCache = new Map<string, string | null>();
  private readonly pendingDomain = new Map<string, Promise<string | null>>();
  private readonly pendingEmail = new Map<string, Promise<string | null>>();
  private readonly txtFn: (hostname: string) => Promise<string[][]>;

  constructor(private readonly deps: SenderAvatarsDeps) {
    this.txtFn = deps.resolveTxt ?? resolveTxt;
  }

  async fetch(addresses: string[]): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    const normalized = [
      ...new Set(
        addresses.map((entry) => entry.trim().toLowerCase()).filter((e) => e.includes('@')),
      ),
    ];
    const worker = async () => {
      for (let address = normalized.shift(); address !== undefined; address = normalized.shift()) {
        const icon = await this.resolveAddress(address);
        if (icon) result[address] = icon;
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, normalized.length) }, worker));
    return result;
  }

  private async resolveAddress(address: string): Promise<string | null> {
    const at = address.lastIndexOf('@');
    if (at <= 0 || at === address.length - 1) return null;
    const domain = address.slice(at + 1);
    if (isReservedDomain(domain)) return null;

    const company = logoDomain(domain);
    const logo = company ? await this.resolveDomainLogo(company) : null;
    return logo ?? this.resolveGravatar(address);
  }

  private resolveDomainLogo(domain: string): Promise<string | null> {
    if (this.domainCache.has(domain)) return Promise.resolve(this.domainCache.get(domain) ?? null);
    let task = this.pendingDomain.get(domain);
    if (!task) {
      task = this.fetchDomainLogo(domain)
        .then((logo) => {
          setBounded(this.domainCache, domain, logo);
          return logo;
        })
        .finally(() => this.pendingDomain.delete(domain));
      this.pendingDomain.set(domain, task);
    }
    return task;
  }

  private async fetchDomainLogo(domain: string): Promise<string | null> {
    // 1. Official BIMI brand logo (default._bimi.<domain>).
    try {
      const records = await this.txtFn(`default._bimi.${domain}`);
      for (const chunks of records) {
        const bimiUrl = parseBimiRecord(chunks.join(''));
        if (bimiUrl) {
          const dataUrl = await this.loadDataUrl(bimiUrl);
          if (dataUrl) return dataUrl;
        }
      }
    } catch {
      // No BIMI record for this domain.
    }

    // 2. Direct standard site icons.
    const directCandidates = [
      `https://${domain}/apple-touch-icon.png`,
      `https://${domain}/favicon.svg`,
      `https://${domain}/favicon.ico`,
    ];
    for (const url of directCandidates) {
      const dataUrl = await this.loadDataUrl(url);
      if (dataUrl) return dataUrl;
    }

    // 3. HTML <link rel="icon"> discovery when direct paths are absent.
    const home = await this.fetchHomePage(`https://${domain}/`);
    if (home) {
      for (const link of extractIconLinks(home.html, home.url)) {
        const dataUrl = await this.loadDataUrl(link);
        if (dataUrl) return dataUrl;
      }
    }

    return null;
  }

  private resolveGravatar(address: string): Promise<string | null> {
    if (this.emailCache.has(address)) return Promise.resolve(this.emailCache.get(address) ?? null);
    let task = this.pendingEmail.get(address);
    if (!task) {
      const hash = createHash('sha256').update(address).digest('hex');
      const url = `https://www.gravatar.com/avatar/${hash}?s=96&d=404`;
      task = this.loadDataUrl(url)
        .then((avatar) => {
          setBounded(this.emailCache, address, avatar);
          return avatar;
        })
        .finally(() => this.pendingEmail.delete(address));
      this.pendingEmail.set(address, task);
    }
    return task;
  }

  // The start page of a domain, to find the icon it names. Fetched like a picture: without
  // cookies, and every redirect is checked before it is followed.
  private async fetchHomePage(url: string): Promise<{ html: string; url: string } | null> {
    if (!isSecurePublicUrl(url)) return null;
    try {
      const loaded = await this.deps.loadImage(url, {
        maxBytes: MAX_HTML_BYTES,
        timeoutMs: TIMEOUT_MS,
        allowRedirect: isSecurePublicUrl,
      });
      if (!loaded || !/text\/html/i.test(loaded.contentType)) return null;
      return { html: Buffer.from(loaded.data).toString('utf8'), url };
    } catch {
      return null;
    }
  }

  private async loadDataUrl(url: string): Promise<string | null> {
    if (!isSecurePublicUrl(url)) return null;
    try {
      const loaded = await this.deps.loadImage(url, {
        maxBytes: MAX_AVATAR_BYTES,
        timeoutMs: TIMEOUT_MS,
        allowRedirect: isSecurePublicUrl,
      });
      const type = AVATAR_TYPES.exec(loaded?.contentType.trim() ?? '')?.[0]?.toLowerCase();
      if (
        !loaded ||
        !type ||
        loaded.data.byteLength === 0 ||
        loaded.data.byteLength > MAX_AVATAR_BYTES
      ) {
        return null;
      }
      const bytes = type === 'image/svg+xml' ? sanitizeSvg(loaded.data) : loaded.data;
      return `data:${type};base64,${Buffer.from(bytes).toString('base64')}`;
    } catch {
      return null;
    }
  }
}
