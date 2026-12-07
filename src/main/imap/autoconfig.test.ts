import { describe, expect, it } from 'vitest';
import { discoverImapConfig, parseAutoconfigXml } from './autoconfig';

const SAMPLE_ISPDB_XML = `<?xml version="1.0" encoding="UTF-8"?>
<clientConfig version="1.1">
  <emailProvider id="example.org">
    <displayName>Example Mail</displayName>
    <incomingServer type="imap">
      <hostname>mail.example.org</hostname>
      <port>143</port>
      <socketType>STARTTLS</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </incomingServer>
    <incomingServer type="imap">
      <hostname>imap.example.org</hostname>
      <port>993</port>
      <socketType>SSL</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILLOCALPART%</username>
    </incomingServer>
    <outgoingServer type="smtp">
      <hostname>smtp.example.org</hostname>
      <port>587</port>
      <socketType>STARTTLS</socketType>
      <authentication>password-cleartext</authentication>
      <username>%EMAILADDRESS%</username>
    </outgoingServer>
  </emailProvider>
</clientConfig>`;

describe('parseAutoconfigXml', () => {
  it('parses SSL and STARTTLS servers, prefers SSL, and replaces placeholders', () => {
    const parsed = parseAutoconfigXml(SAMPLE_ISPDB_XML, 'alex@example.org', 'ispdb');
    expect(parsed).toEqual({
      found: true,
      source: 'ispdb',
      displayName: 'Example Mail',
      username: 'alex',
      imapHost: 'imap.example.org',
      imapPort: 993,
      imapSecurity: 'ssl',
      smtpHost: 'smtp.example.org',
      smtpPort: 587,
      smtpSecurity: 'starttls',
    });
  });

  it('returns null when no valid IMAP server exists in the XML', () => {
    const parsed = parseAutoconfigXml(
      '<clientConfig></clientConfig>',
      'alex@example.org',
      'domain',
    );
    expect(parsed).toBeNull();
  });
});

describe('discoverImapConfig', () => {
  it('prefers domain autoconfig over Mozilla ISPDB', async () => {
    const result = await discoverImapConfig('alex@company.example', {
      fetchText: async (url) => {
        if (url.startsWith('https://autoconfig.company.example/')) return SAMPLE_ISPDB_XML;
        return null;
      },
      resolveMx: async () => [],
      resolveSrv: async () => [],
    });
    expect(result.found).toBe(true);
    expect(result.source).toBe('domain');
    expect(result.imapHost).toBe('imap.example.org');
    expect(result.imapPort).toBe(993);
  });

  it('uses Mozilla ISPDB when domain autoconfig is missing', async () => {
    const result = await discoverImapConfig('alex@mailbox.example', {
      fetchText: async (url) => {
        if (url === 'https://autoconfig.thunderbird.net/v1.1/mailbox.example') {
          return SAMPLE_ISPDB_XML;
        }
        return null;
      },
      resolveMx: async () => [],
      resolveSrv: async () => [],
    });
    expect(result.found).toBe(true);
    expect(result.source).toBe('ispdb');
    expect(result.smtpHost).toBe('smtp.example.org');
    expect(result.smtpPort).toBe(587);
    expect(result.smtpSecurity).toBe('starttls');
  });

  it('detects Google Workspace from MX records for custom domains', async () => {
    const result = await discoverImapConfig('alex@startup.example', {
      fetchText: async () => null,
      resolveMx: async () => [{ exchange: 'aspmx.l.google.com', priority: 1 }],
      resolveSrv: async () => [],
    });
    expect(result).toEqual({
      found: true,
      source: 'preset',
      username: 'alex@startup.example',
      imapHost: 'imap.gmail.com',
      imapPort: 993,
      imapSecurity: 'ssl',
      smtpHost: 'smtp.gmail.com',
      smtpPort: 465,
      smtpSecurity: 'ssl',
    });
  });

  it('says so when the provider takes no password', async () => {
    // A mailbox at Microsoft: nothing is looked up at all.
    let lookups = 0;
    const counted = {
      fetchText: async () => {
        lookups++;
        return null;
      },
      resolveMx: async () => {
        lookups++;
        return [];
      },
      resolveSrv: async () => [],
    };
    const personal = await discoverImapConfig('alex@outlook.com', counted);
    expect(personal).toMatchObject({ found: false, noPassword: true });
    expect(lookups).toBe(0);

    // The domain of a company whose mail is at Microsoft.
    const company = await discoverImapConfig('alex@company.example', {
      fetchText: async () => null,
      resolveMx: async () => [
        { exchange: 'company-example.mail.protection.outlook.com', priority: 0 },
      ],
      resolveSrv: async () => [],
    });
    expect(company).toMatchObject({ found: false, noPassword: true });

    // A provider whose settings name no way to sign in but OAuth.
    const oauthOnly = SAMPLE_ISPDB_XML.replaceAll('password-cleartext', 'OAuth2');
    expect(parseAutoconfigXml(oauthOnly, 'alex@example.org', 'ispdb')?.noPassword).toBe(true);
    expect(
      parseAutoconfigXml(SAMPLE_ISPDB_XML, 'alex@example.org', 'ispdb')?.noPassword,
    ).toBeUndefined();
  });

  it('uses DNS SRV records (RFC 6186) when ISPDB and MX have no match', async () => {
    const result = await discoverImapConfig('alex@selfhosted.example', {
      fetchText: async () => null,
      resolveMx: async () => [{ exchange: 'mx.selfhosted.example', priority: 10 }],
      resolveSrv: async (name) => {
        if (name === '_imaps._tcp.selfhosted.example') {
          return [{ name: 'mail.selfhosted.example', port: 1993, priority: 0, weight: 1 }];
        }
        if (name === '_submission._tcp.selfhosted.example') {
          return [{ name: 'smtp.selfhosted.example', port: 587, priority: 0, weight: 1 }];
        }
        return [];
      },
    });
    expect(result).toEqual({
      found: true,
      source: 'srv',
      username: 'alex@selfhosted.example',
      imapHost: 'mail.selfhosted.example',
      imapPort: 1993,
      imapSecurity: 'ssl',
      smtpHost: 'smtp.selfhosted.example',
      smtpPort: 587,
      smtpSecurity: 'starttls',
    });
  });

  it('falls back to built-in presets or guesses when offline', async () => {
    const gmail = await discoverImapConfig('alex@gmail.com', {
      fetchText: async () => null,
      resolveMx: async () => [],
      resolveSrv: async () => [],
    });
    expect(gmail.found).toBe(true);
    expect(gmail.imapHost).toBe('imap.gmail.com');
    expect(gmail.imapPort).toBe(993);

    const unknown = await discoverImapConfig('alex@unknown.example', {
      fetchText: async () => null,
      resolveMx: async () => [],
      resolveSrv: async () => [],
    });
    expect(unknown).toEqual({
      found: false,
      source: 'guess',
      username: 'alex@unknown.example',
      imapHost: 'imap.unknown.example',
      imapPort: 993,
      imapSecurity: 'ssl',
      smtpHost: 'smtp.unknown.example',
      smtpPort: 465,
      smtpSecurity: 'ssl',
    });
  });
});
