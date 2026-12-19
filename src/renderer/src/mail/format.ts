import type { Address } from '@shared/api';

const LOCALE = 'en-US';
const time = new Intl.DateTimeFormat(LOCALE, { hour: 'numeric', minute: '2-digit' });
const weekdayAndDate = new Intl.DateTimeFormat(LOCALE, {
  weekday: 'short',
  month: 'numeric',
  day: 'numeric',
});
const date = new Intl.DateTimeFormat(LOCALE, { year: 'numeric', month: 'numeric', day: 'numeric' });
const full = new Intl.DateTimeFormat(LOCALE, {
  weekday: 'short',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});

const DAY = 24 * 60 * 60 * 1000;
// ASCII control characters and the Unicode marks that turn the direction of text around. A
// sender can put them into a name or an address to make it read like another one.
// eslint-disable-next-line no-control-regex
const UNSAFE_DISPLAY_CHARS = /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g;

// A name or address of mail as it may be shown.
export function cleanDisplay(value: string): string {
  return value.replace(UNSAFE_DISPLAY_CHARS, '');
}

// Short form for the message list: the time for today, the day for the last week, else the date.
export function formatListTime(timestamp: number, now: Date): string {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (timestamp >= today) return time.format(timestamp);
  if (timestamp >= today - 6 * DAY) return weekdayAndDate.format(timestamp).replace(',', '');
  return date.format(timestamp);
}

export function formatFullDate(timestamp: number): string {
  return full.format(timestamp).replaceAll(',', '');
}

// Formats a person by name, or by address when there is no name. For addresses in showEmailFor,
// includes the email next to the name ("Name (email)").
export function formatAddress(address: Address, showEmailFor?: ReadonlySet<string>): string {
  const name = address.name.trim();
  const email = address.address.trim();
  if (!name) return email;
  if (
    showEmailFor?.has(email.toLowerCase()) &&
    email !== '' &&
    name.toLowerCase() !== email.toLowerCase()
  ) {
    return `${name} (${email})`;
  }
  return name;
}

// A recipient of a mail that is being written: always with the address, as that is where the
// mail goes. A name alone could pass for another address, as in a mail link that names
// "support@bank.example" for another address.
export function formatRecipient(address: Address): string {
  const name = address.name.trim();
  const email = address.address.trim();
  if (!name || name.toLowerCase() === email.toLowerCase()) return email;
  return email ? `${name} <${email}>` : name;
}

export function formatAddresses(addresses: Address[], showEmailFor?: ReadonlySet<string>): string {
  return addresses.map((address) => formatAddress(address, showEmailFor)).join('; ');
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// Answers and forwards carry the subject of the first message behind a prefix, in the language
// of the sender's mail program. The topic of a conversation is the subject without them.
const REPLY_PREFIX = /^\s*(?:re|fw|fwd|aw|wg|sv|vs|tr|rv|r)\s*(?:\[\d+\])?\s*:\s*/i;

export function conversationTopic(subject: string): string {
  let topic = subject;
  for (
    let next = topic.replace(REPLY_PREFIX, '');
    next !== topic;
    next = topic.replace(REPLY_PREFIX, '')
  ) {
    topic = next;
  }
  return topic.trim();
}
