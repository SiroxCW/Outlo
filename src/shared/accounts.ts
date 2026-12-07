import type { AutoconfigResult, MailSecurity, WebAccountKind } from './api';

// The domains Microsoft hands out for personal mailboxes, in all their country variants.
const PERSONAL = /@(outlook|hotmail|live|msn|windowslive)\.[a-z]{2,3}(\.[a-z]{2})?$/i;

// A first guess from the address, for the choice in the add-account dialog. A personal Microsoft
// account can have any address, so the user can always choose differently.
export function guessWebAccountKind(email: string): WebAccountKind {
  return PERSONAL.test(email.trim()) ? 'personal' : 'work';
}

// Microsoft no longer lets a mail program sign in to its mailboxes with a password, so they
// cannot be used as a mail server here. They have the sign-in of Microsoft instead.
export function isMicrosoftDomain(domain: string): boolean {
  return PERSONAL.test(`@${domain}`);
}

export function defaultImapPort(security: MailSecurity): number {
  return security === 'ssl' ? 993 : 143;
}

export function defaultSmtpPort(security: MailSecurity): number {
  return security === 'ssl' ? 465 : 587;
}

export function emailDomain(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0 || at === trimmed.length - 1) return '';
  return trimmed.slice(at + 1).toLowerCase();
}

interface ProviderPreset {
  imapHost: string;
  imapPort: number;
  imapSecurity: MailSecurity;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: MailSecurity;
  localPartUsername?: boolean;
}

const GMAIL: ProviderPreset = {
  imapHost: 'imap.gmail.com',
  imapPort: 993,
  imapSecurity: 'ssl',
  smtpHost: 'smtp.gmail.com',
  smtpPort: 465,
  smtpSecurity: 'ssl',
};

const YAHOO: ProviderPreset = {
  imapHost: 'imap.mail.yahoo.com',
  imapPort: 993,
  imapSecurity: 'ssl',
  smtpHost: 'smtp.mail.yahoo.com',
  smtpPort: 465,
  smtpSecurity: 'ssl',
};

const ICLOUD: ProviderPreset = {
  imapHost: 'imap.mail.me.com',
  imapPort: 993,
  imapSecurity: 'ssl',
  smtpHost: 'smtp.mail.me.com',
  smtpPort: 587,
  smtpSecurity: 'starttls',
};

const PRESETS: Record<string, ProviderPreset> = {
  'gmail.com': GMAIL,
  'googlemail.com': GMAIL,
  'yahoo.com': YAHOO,
  'ymail.com': YAHOO,
  'icloud.com': ICLOUD,
  'me.com': ICLOUD,
  'mac.com': ICLOUD,
  'gmx.net': {
    imapHost: 'imap.gmx.net',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'mail.gmx.net',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  },
  'gmx.de': {
    imapHost: 'imap.gmx.net',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'mail.gmx.net',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  },
  'gmx.at': {
    imapHost: 'imap.gmx.net',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'mail.gmx.net',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  },
  'gmx.ch': {
    imapHost: 'imap.gmx.net',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'mail.gmx.net',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  },
  'web.de': {
    imapHost: 'imap.web.de',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'smtp.web.de',
    smtpPort: 587,
    smtpSecurity: 'starttls',
  },
  't-online.de': {
    imapHost: 'secureimap.t-online.de',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'securesmtp.t-online.de',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  },
  'fastmail.com': {
    imapHost: 'imap.fastmail.com',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'smtp.fastmail.com',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  },
  'mailbox.org': {
    imapHost: 'imap.mailbox.org',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'smtp.mailbox.org',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  },
  'posteo.de': {
    imapHost: 'posteo.de',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'posteo.de',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  },
  'zoho.com': {
    imapHost: 'imap.zoho.com',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'smtp.zoho.com',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  },
  'zoho.eu': {
    imapHost: 'imap.zoho.eu',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'smtp.zoho.eu',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  },
  'aol.com': {
    imapHost: 'imap.aol.com',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'smtp.aol.com',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  },
  'yandex.com': {
    imapHost: 'imap.yandex.com',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'smtp.yandex.com',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  },
  'yandex.ru': {
    imapHost: 'imap.yandex.ru',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'smtp.yandex.ru',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  },
  'mail.ru': {
    imapHost: 'imap.mail.ru',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: 'smtp.mail.ru',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  },
};

export function presetForDomain(domain: string): ProviderPreset | undefined {
  return PRESETS[domain.toLowerCase()];
}

export function guessImapConfig(email: string): AutoconfigResult {
  const trimmed = email.trim();
  const domain = emailDomain(trimmed);
  const preset = domain ? presetForDomain(domain) : undefined;
  const localPart = trimmed.slice(0, Math.max(trimmed.lastIndexOf('@'), 0));
  if (preset) {
    return {
      found: true,
      source: 'preset',
      username: preset.localPartUsername ? localPart : trimmed,
      imapHost: preset.imapHost,
      imapPort: preset.imapPort,
      imapSecurity: preset.imapSecurity,
      smtpHost: preset.smtpHost,
      smtpPort: preset.smtpPort,
      smtpSecurity: preset.smtpSecurity,
    };
  }
  return {
    found: false,
    source: 'guess',
    noPassword: isMicrosoftDomain(domain) || undefined,
    username: trimmed,
    imapHost: domain ? `imap.${domain}` : '',
    imapPort: 993,
    imapSecurity: 'ssl',
    smtpHost: domain ? `smtp.${domain}` : '',
    smtpPort: 465,
    smtpSecurity: 'ssl',
  };
}
