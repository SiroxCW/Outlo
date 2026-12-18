import type { MxRecord, SrvRecord } from 'node:dns';
import { resolveMx, resolveSrv } from 'node:dns/promises';
import type { AutoconfigResult, AutoconfigSource, MailSecurity } from '@shared/api';
import {
  defaultImapPort,
  defaultSmtpPort,
  emailDomain,
  guessImapConfig,
  isMicrosoftDomain,
  presetForDomain,
} from '@shared/accounts';

const LOOKUP_TIMEOUT_MS = 3000;
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_CONFIG_REDIRECTS = 3;
// What XML leaves out, up to its end or to the end of the file when it has none.
const XML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const HOSTNAME = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;

interface ServerBlock {
  hostname: string;
  port: number;
  security: MailSecurity;
  username: string;
  auths: string[];
}

export interface DiscoveryDeps {
  fetchText?: (url: string) => Promise<string | null>;
  resolveMx?: (domain: string) => Promise<MxRecord[]>;
  resolveSrv?: (name: string) => Promise<SrvRecord[]>;
}

function unescapeXml(value: string): string {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .trim();
}

function firstTag(block: string, tag: string): string {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
  return match ? unescapeXml(match[1]!) : '';
}

function allTags(block: string, tag: string): string[] {
  const matches = block.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, 'gi'));
  return [...matches].map((entry) => unescapeXml(entry[1]!)).filter(Boolean);
}

function applyPlaceholders(template: string, email: string): string {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf('@');
  const local = at > 0 ? trimmed.slice(0, at) : trimmed;
  const domain = at > 0 ? trimmed.slice(at + 1).toLowerCase() : '';
  return template
    .replaceAll('%EMAILADDRESS%', trimmed)
    .replaceAll('%EMAILLOCALPART%', local)
    .replaceAll('%EMAILDOMAIN%', domain);
}

function parseSecurity(socketType: string): MailSecurity | null {
  const upper = socketType.toUpperCase();
  if (upper === 'SSL') return 'ssl';
  if (upper === 'STARTTLS') return 'starttls';
  if (upper === 'PLAIN') return 'none';
  return null;
}

function parseServers(
  xml: string,
  tag: 'incomingServer' | 'outgoingServer',
  kind: 'imap' | 'smtp',
  email: string,
): ServerBlock[] {
  const pattern = new RegExp(`<${tag}\\b([^>]*)>([\\s\\S]*?)</${tag}>`, 'gi');
  const servers: ServerBlock[] = [];
  for (const match of xml.matchAll(pattern)) {
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';
    const typeMatch = /\btype\s*=\s*["']([^"']+)["']/i.exec(attrs);
    if (typeMatch?.[1]?.toLowerCase() !== kind) continue;
    const hostname = firstTag(body, 'hostname').toLowerCase();
    const port = Number(firstTag(body, 'port'));
    const security = parseSecurity(firstTag(body, 'socketType'));
    if (
      !HOSTNAME.test(hostname) ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      !security
    ) {
      continue;
    }
    const usernameTemplate = firstTag(body, 'username') || '%EMAILADDRESS%';
    const username = applyPlaceholders(usernameTemplate, email);
    const auths = allTags(body, 'authentication').map((entry) => entry.toLowerCase());
    servers.push({ hostname, port, security, username, auths });
  }
  return servers;
}

function pickBestServer(servers: ServerBlock[]): ServerBlock | undefined {
  const securityScore: Record<MailSecurity, number> = { ssl: 3, starttls: 2, none: 1 };
  const passwordCapable = (entry: ServerBlock) =>
    entry.auths.length === 0 || entry.auths.some((auth) => auth !== 'oauth2');
  return [...servers].sort((a, b) => {
    const authDiff = Number(passwordCapable(b)) - Number(passwordCapable(a));
    if (authDiff !== 0) return authDiff;
    return securityScore[b.security] - securityScore[a.security];
  })[0];
}

// Parses Thunderbird's clientConfig v1.1 XML into IMAP and SMTP server settings.
export function parseAutoconfigXml(
  xml: string,
  email: string,
  source: Extract<AutoconfigSource, 'ispdb' | 'domain'>,
): AutoconfigResult | null {
  // A server left in a comment is no server of the provider.
  const live = xml.replace(XML_COMMENT, '');
  const providerMatch = /<emailProvider\b[^>]*>([\s\S]*?)<\/emailProvider>/i.exec(live);
  const scope = providerMatch ? providerMatch[1]! : live;
  const imap = pickBestServer(parseServers(scope, 'incomingServer', 'imap', email));
  if (!imap) return null;
  const smtp = pickBestServer(parseServers(scope, 'outgoingServer', 'smtp', email));
  const domain = emailDomain(email);
  const displayName =
    firstTag(scope, 'displayName') || firstTag(scope, 'displayShortName') || undefined;
  return {
    found: true,
    source,
    displayName,
    noPassword:
      (imap.auths.length > 0 && imap.auths.every((auth) => auth === 'oauth2')) || undefined,
    username: imap.username || email.trim(),
    imapHost: imap.hostname,
    imapPort: imap.port,
    imapSecurity: imap.security,
    smtpHost: smtp?.hostname ?? (domain ? `smtp.${domain}` : ''),
    smtpPort: smtp?.port ?? 465,
    smtpSecurity: smtp?.security ?? 'ssl',
  };
}

// Reads an answer only up to its limit. A server can send far more than it announces, also
// packed small for the way.
async function readLimited(response: Response, maxBytes: number): Promise<string | null> {
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    return null;
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

// Fetches a settings file from a server the user does not know yet. A redirect is followed only
// to another https address, so it cannot lead to a plain http service on this computer or in
// the local network.
export async function defaultFetchText(
  url: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const signal = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  let next = url;
  try {
    for (let hop = 0; hop <= MAX_CONFIG_REDIRECTS; hop++) {
      if (!next.startsWith('https://')) return null;
      const response = await fetchImpl(next, {
        redirect: 'manual',
        signal,
        headers: { Accept: 'application/xml, text/xml' },
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        await response.body?.cancel();
        if (!location) return null;
        next = new URL(location, next).href;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        return null;
      }
      return await readLimited(response, MAX_CONFIG_BYTES);
    }
    return null;
  } catch {
    return null;
  }
}

async function firstValid<T>(tasks: Promise<T | null>[]): Promise<T | null> {
  const results = await Promise.all(tasks);
  return results.find((entry) => entry !== null) ?? null;
}

// Maps common mail host MX domains to their canonical ISPDB / preset domain.
function mxTargetDomain(exchange: string): string | null {
  const host = exchange.toLowerCase().replace(/\.$/, '');
  if (!HOSTNAME.test(host)) return null;
  if (
    host.endsWith('.google.com') ||
    host.endsWith('.googlemail.com') ||
    host === 'aspmx.l.google.com'
  ) {
    return 'gmail.com';
  }
  if (host.endsWith('.protection.outlook.com') || host.endsWith('.olc.protection.outlook.com')) {
    return 'outlook.com';
  }
  if (host.endsWith('.yahoodns.net')) return 'yahoo.com';
  if (host.endsWith('.icloud.com') || host.endsWith('.me.com')) return 'icloud.com';
  if (host.endsWith('.fastmail.com') || host.endsWith('.messagingengine.com'))
    return 'fastmail.com';
  if (host.endsWith('.zoho.com') || host.endsWith('.zoho.eu')) {
    return host.endsWith('.zoho.eu') ? 'zoho.eu' : 'zoho.com';
  }
  const parts = host.split('.');
  return parts.length >= 2 ? parts.slice(-2).join('.') : host;
}

function bestSrvTarget(records: SrvRecord[]): { host: string; port: number } | null {
  const usable = records
    .filter(
      (entry) => entry.name && entry.name !== '.' && HOSTNAME.test(entry.name) && entry.port > 0,
    )
    .sort((a, b) => a.priority - b.priority || b.weight - a.weight);
  const top = usable[0];
  return top ? { host: top.name.toLowerCase().replace(/\.$/, ''), port: top.port } : null;
}

async function discoverFromSrv(
  domain: string,
  email: string,
  srv: (name: string) => Promise<SrvRecord[]>,
): Promise<AutoconfigResult | null> {
  const safeSrv = async (name: string) => {
    try {
      return await srv(name);
    } catch {
      return [];
    }
  };
  const [imaps, imap, submissions, submission] = await Promise.all([
    safeSrv(`_imaps._tcp.${domain}`),
    safeSrv(`_imap._tcp.${domain}`),
    safeSrv(`_submissions._tcp.${domain}`),
    safeSrv(`_submission._tcp.${domain}`),
  ]);
  const imapsTarget = bestSrvTarget(imaps);
  const imapTarget = bestSrvTarget(imap);
  const smtpSslTarget = bestSrvTarget(submissions);
  const smtpStarttlsTarget = bestSrvTarget(submission);

  const chosenImap = imapsTarget
    ? {
        host: imapsTarget.host,
        port: imapsTarget.port || defaultImapPort('ssl'),
        security: 'ssl' as const,
      }
    : imapTarget
      ? {
          host: imapTarget.host,
          port: imapTarget.port || defaultImapPort('starttls'),
          security: 'starttls' as const,
        }
      : null;

  const chosenSmtp = smtpSslTarget
    ? {
        host: smtpSslTarget.host,
        port: smtpSslTarget.port || defaultSmtpPort('ssl'),
        security: 'ssl' as const,
      }
    : smtpStarttlsTarget
      ? {
          host: smtpStarttlsTarget.host,
          port: smtpStarttlsTarget.port || defaultSmtpPort('starttls'),
          security: 'starttls' as const,
        }
      : null;

  if (!chosenImap && !chosenSmtp) return null;
  const fallback = guessImapConfig(email);
  return {
    found: true,
    source: 'srv',
    username: email.trim(),
    imapHost: chosenImap?.host ?? fallback.imapHost,
    imapPort: chosenImap?.port ?? fallback.imapPort,
    imapSecurity: chosenImap?.security ?? fallback.imapSecurity,
    smtpHost: chosenSmtp?.host ?? fallback.smtpHost,
    smtpPort: chosenSmtp?.port ?? fallback.smtpPort,
    smtpSecurity: chosenSmtp?.security ?? fallback.smtpSecurity,
  };
}

// Looks up IMAP and SMTP settings like Thunderbird: domain autoconfig, Mozilla ISPDB,
// MX-based ISPDB/preset, DNS SRV (RFC 6186), built-in presets, then host guessing.
export async function discoverImapConfig(
  email: string,
  deps: DiscoveryDeps = {},
): Promise<AutoconfigResult> {
  const domain = emailDomain(email);
  if (!domain || !HOSTNAME.test(domain)) return guessImapConfig(email);
  // Nothing to look up: such a mailbox takes no password.
  if (isMicrosoftDomain(domain)) return guessImapConfig(email);

  const fetchText = deps.fetchText ?? defaultFetchText;
  const mxLookup = deps.resolveMx ?? resolveMx;
  const srvLookup = deps.resolveSrv ?? resolveSrv;
  const encodedEmail = encodeURIComponent(email.trim());

  const fetchXml = async (
    url: string,
    source: Extract<AutoconfigSource, 'ispdb' | 'domain'>,
  ): Promise<AutoconfigResult | null> => {
    const xml = await fetchText(url);
    return xml ? parseAutoconfigXml(xml, email, source) : null;
  };

  // 1. Domain autoconfig URLs (highest priority, owned by the mail domain itself).
  const domainResult = await firstValid([
    fetchXml(
      `https://autoconfig.${domain}/mail/config-v1.1.xml?emailaddress=${encodedEmail}`,
      'domain',
    ),
    fetchXml(
      `https://${domain}/.well-known/autoconfig/mail/config-v1.1.xml?emailaddress=${encodedEmail}`,
      'domain',
    ),
  ]);
  if (domainResult) return domainResult;

  // 2. Mozilla ISPDB for the email domain.
  const ispdbResult = await fetchXml(`https://autoconfig.thunderbird.net/v1.1/${domain}`, 'ispdb');
  if (ispdbResult) return ispdbResult;

  // 3. Built-in preset for well-known domains when offline or ISPDB is unreachable.
  if (presetForDomain(domain)) return guessImapConfig(email);

  // 4. MX record fallback (catches custom domains hosted on Google Workspace, M365, Fastmail, etc.).
  try {
    const mxRecords = (await mxLookup(domain)).sort((a, b) => a.priority - b.priority);
    for (const record of mxRecords) {
      const target = mxTargetDomain(record.exchange);
      if (!target || target === domain) continue;
      // A domain of a company or school whose mail is at Microsoft.
      if (isMicrosoftDomain(target)) return { ...guessImapConfig(email), noPassword: true };
      const mxPreset = presetForDomain(target);
      if (mxPreset) {
        return {
          found: true,
          source: 'preset',
          username: email.trim(),
          imapHost: mxPreset.imapHost,
          imapPort: mxPreset.imapPort,
          imapSecurity: mxPreset.imapSecurity,
          smtpHost: mxPreset.smtpHost,
          smtpPort: mxPreset.smtpPort,
          smtpSecurity: mxPreset.smtpSecurity,
        };
      }
      const mxIspdb = await fetchXml(`https://autoconfig.thunderbird.net/v1.1/${target}`, 'ispdb');
      if (mxIspdb) return mxIspdb;
      break;
    }
  } catch {
    // No MX record or DNS unreachable; fall through to SRV and heuristics.
  }

  // 5. DNS SRV records (RFC 6186).
  const srvResult = await discoverFromSrv(domain, email, srvLookup);
  if (srvResult) return srvResult;

  // 6. Heuristic fallback.
  return guessImapConfig(email);
}
