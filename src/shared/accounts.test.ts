import { describe, expect, it } from 'vitest';
import { defaultImapPort, defaultSmtpPort, guessImapConfig, guessWebAccountKind } from './accounts';

describe('guessWebAccountKind', () => {
  it.each([
    'ann@outlook.com',
    'ann@OUTLOOK.de',
    'ann@hotmail.co.uk',
    'ann@live.at',
    'ann@msn.com',
    ' ann@outlook.com ',
  ])('takes %j for a personal account', (email) =>
    expect(guessWebAccountKind(email)).toBe('personal'),
  );

  it.each([
    'ann@company.example',
    'ann@outlook.company.example',
    'ann@notoutlook.com',
    'ann@university.edu',
    'ann@proton.me',
    '',
  ])('takes %j for a work or school account', (email) =>
    expect(guessWebAccountKind(email)).toBe('work'),
  );
});

describe('IMAP defaults and presets', () => {
  it('returns standard ports by security mode', () => {
    expect(defaultImapPort('ssl')).toBe(993);
    expect(defaultImapPort('starttls')).toBe(143);
    expect(defaultImapPort('none')).toBe(143);
    expect(defaultSmtpPort('ssl')).toBe(465);
    expect(defaultSmtpPort('starttls')).toBe(587);
    expect(defaultSmtpPort('none')).toBe(587);
  });

  it('guesses presets for known providers and falls back for others', () => {
    expect(guessImapConfig('ann@web.de')).toMatchObject({
      found: true,
      source: 'preset',
      imapHost: 'imap.web.de',
      imapPort: 993,
      imapSecurity: 'ssl',
      smtpHost: 'smtp.web.de',
      smtpPort: 587,
      smtpSecurity: 'starttls',
    });
    // A mailbox at Microsoft takes no password, so it gets no preset.
    expect(guessImapConfig('ann@outlook.com')).toMatchObject({ found: false, noPassword: true });
    expect(guessImapConfig('ann@hotmail.co.uk').noPassword).toBe(true);
    expect(guessImapConfig('ann@custom.example').noPassword).toBeUndefined();
    expect(guessImapConfig('ann@custom.example')).toMatchObject({
      found: false,
      source: 'guess',
      imapHost: 'imap.custom.example',
      imapPort: 993,
      imapSecurity: 'ssl',
      smtpHost: 'smtp.custom.example',
      smtpPort: 465,
      smtpSecurity: 'ssl',
    });
  });
});
