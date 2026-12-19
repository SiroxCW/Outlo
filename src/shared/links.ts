import { isValidAddress, parseAddresses } from './addresses';
import { MAX_DRAFT_TEXT, MAX_RECIPIENTS, type Address, type MailtoDraft } from './api';

const EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const MAX_SUBJECT_LENGTH = 2000;
const MAX_ADDRESS_LENGTH = 320;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f]/g;
// All of them but the tab and the line break, which a text may have.
// eslint-disable-next-line no-control-regex
const TEXT_CONTROL_CHARS = /[\x00-\x08\x0b-\x1f\x7f]/g;

// Only these may be handed to the system. Anything else (file:, javascript:, custom schemes) is dropped.
export function isSafeExternalUrl(url: string): boolean {
  try {
    return EXTERNAL_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

// Decodes percent-encoding without turning "+" into a space, as RFC 6068 keeps "+" literal.
function decodePercent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.replace(/(?:%[0-9a-f]{2})+/gi, (part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
  }
}

function appendRecipients(target: Address[], seen: Set<string>, raw: string): void {
  if (raw === '' || target.length >= MAX_RECIPIENTS) return;
  for (const entry of parseAddresses(decodePercent(raw))) {
    if (target.length >= MAX_RECIPIENTS) break;
    const address = entry.address.replace(CONTROL_CHARS, '').trim().slice(0, MAX_ADDRESS_LENGTH);
    if (!isValidAddress(address)) continue;
    const key = address.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const name = entry.name.replace(CONTROL_CHARS, '').trim().slice(0, MAX_ADDRESS_LENGTH);
    target.push({ name, address });
  }
}

// Parses a mailto: link (RFC 6068) into the fields of a new draft, or null for any other address.
export function parseMailtoUrl(url: string): MailtoDraft | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'mailto:') return null;

  const to: Address[] = [];
  const cc: Address[] = [];
  const bcc: Address[] = [];
  const seenTo = new Set<string>();
  const seenCc = new Set<string>();
  const seenBcc = new Set<string>();
  let subject = '';
  let body = '';

  appendRecipients(to, seenTo, parsed.pathname);

  if (parsed.search.length > 1) {
    for (const pair of parsed.search.slice(1).split('&')) {
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const key = decodePercent(pair.slice(0, eq)).trim().toLowerCase();
      const value = pair.slice(eq + 1);
      if (key === 'to') {
        appendRecipients(to, seenTo, value);
      } else if (key === 'cc') {
        appendRecipients(cc, seenCc, value);
      } else if (key === 'bcc') {
        appendRecipients(bcc, seenBcc, value);
      } else if (key === 'subject' && subject === '') {
        subject = decodePercent(value)
          .replace(/[\r\n]+/g, ' ')
          .replace(CONTROL_CHARS, '')
          .trim()
          .slice(0, MAX_SUBJECT_LENGTH);
      } else if (key === 'body' && body === '') {
        // The text goes into a mail. What no keyboard writes has no place in it.
        body = decodePercent(value)
          .replace(/\r\n?/g, '\n')
          .replace(TEXT_CONTROL_CHARS, '')
          .slice(0, MAX_DRAFT_TEXT);
      }
    }
  }

  return { to, cc, bcc, subject, body };
}

// The address the user typed for a link, made complete: a web address without "https://" gets
// it, an email address becomes a mail link. Null for anything that may not be a link.
export function toLinkUrl(input: string): string | null {
  const value = input.trim();
  if (value === '' || /\s/.test(value)) return null;
  const candidate =
    /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^mailto:/i.test(value)
      ? value
      : /^[^@/:]+@[^@/:]+\.[^@/:]+$/.test(value)
        ? `mailto:${value}`
        : `https://${value}`;
  return isSafeExternalUrl(candidate) ? candidate : null;
}
