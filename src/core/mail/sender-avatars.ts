import { createHash } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import type { Fetch } from '../graph/client';
import { isPublicHttpUrl, type ImageLoader } from './remote-images';

const MAX_AVATAR_BYTES = 512 * 1024;
const MAX_HTML_BYTES = 256 * 1024;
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

export interface SenderAvatarsDeps {
  loadImage: ImageLoader;
  fetch?: Fetch;
  resolveTxt?: (hostname: string) => Promise<string[][]>;
}

export function isPersonalDomain(domain: string): boolean {
  const lower = domain.toLowerCase();
  if (PERSONAL_DOMAINS.has(lower)) return true;
  if (/\.(example|test|invalid|localhost|local)$/i.test(lower)) return true;
  return /^(outlook|hotmail|live|msn|yahoo)\.[a-z]{2,3}(\.[a-z]{2})?$/i.test(lower);
}

// Returns [domain, baseDomain] without stripping down to a two-part public suffix like co.uk.
export function candidateDomains(domain: string): string[] {
  const lower = domain.toLowerCase().replace(/\.$/, '');
  if (!lower || !lower.includes('.') || isPersonalDomain(lower)) return [];
  const parts = lower.split('.');
  if (parts.length <= 2) return [lower];
  const sld = parts[parts.length - 2]!;
  const tld = parts[parts.length - 1]!;
  const baseLabels = tld.length === 2 && sld.length <= 3 && parts.length >= 3 ? 3 : 2;
  const base = parts.slice(-baseLabels).join('.');
  return base !== lower && !isPersonalDomain(base) ? [lower, base] : [lower];
}

export function parseBimiRecord(txt: string): string | null {
  if (!/\bv\s*=\s*BIMI1\b/i.test(txt)) return null;
  const match = /(?:^|;)\s*l\s*=\s*([^;\s]+)/i.exec(txt);
  const url = match?.[1]?.trim();
  if (!url || !url.startsWith('https://') || !isPublicHttpUrl(url)) return null;
  return url;
}

function unescapeAttr(value: string): string {
  return value.replaceAll('&amp;', '&').trim();
}

export function extractIconLinks(html: string, baseUrl: string): string[] {
  const head = /<head\b[\s\S]*?<\/head>/i.exec(html)?.[0] ?? html.slice(0, 32 * 1024);
  const scored: { url: string; score: number }[] = [];
  for (const match of head.matchAll(/<link\b([^>]+)>/gi)) {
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
    if (!isPublicHttpUrl(resolved)) continue;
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
  const cleaned = Buffer.from(raw)
    .toString('utf8')
    .replace(/<script\b[\s\S]*?<\/script>/gi, '')
    .replace(/<foreignObject\b[\s\S]*?<\/foreignObject>/gi, '')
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
  private readonly fetchFn: Fetch;
  private readonly txtFn: (hostname: string) => Promise<string[][]>;

  constructor(private readonly deps: SenderAvatarsDeps) {
    this.fetchFn = deps.fetch ?? ((url, init) => fetch(url, init));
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

    for (const candidate of candidateDomains(domain)) {
      const logo = await this.resolveDomainLogo(candidate);
      if (logo) return logo;
    }

    return this.resolveGravatar(address);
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

  private async fetchHomePage(url: string): Promise<{ html: string; url: string } | null> {
    if (!isPublicHttpUrl(url)) return null;
    try {
      const response = await this.fetchFn(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { Accept: 'text/html' },
      });
      if (!response.ok || !isPublicHttpUrl(response.url || url)) return null;
      const type = response.headers.get('content-type') ?? '';
      if (!/text\/html/i.test(type)) return null;
      const html = await response.text();
      return { html: html.slice(0, MAX_HTML_BYTES), url: response.url || url };
    } catch {
      return null;
    }
  }

  private async loadDataUrl(url: string): Promise<string | null> {
    if (!isPublicHttpUrl(url)) return null;
    try {
      const loaded = await this.deps.loadImage(url, {
        maxBytes: MAX_AVATAR_BYTES,
        timeoutMs: TIMEOUT_MS,
        allowRedirect: isPublicHttpUrl,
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
