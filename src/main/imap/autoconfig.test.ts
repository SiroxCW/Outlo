import { describe, expect, it } from 'vitest';
import { defaultFetchText, discoverImapConfig, parseAutoconfigXml } from './autoconfig';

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

  it('leaves out servers in comments', () => {
    const xml = `<clientConfig version="1.1">
  <!-- <emailProvider id="old.example"><displayName>Old</displayName></emailProvider> -->
  <emailProvider id="example.org">
    <displayName>Example Mail</displayName>
    <!--
    <incomingServer type="imap">
      <hostname>old.example.org</hostname>
      <port>143</port>
      <socketType>plain</socketType>
      <authentication>password-cleartext</authentication>
    </incomingServer>
    -->
    <incomingServer type="imap">
      <hostname>imap.example.org</hostname>
      <port>993</port>
      <socketType>SSL</socketType>
      <authentication>OAuth2</authentication>
    </incomingServer>
    <outgoingServer type="smtp">
      <hostname>smtp.example.org</hostname>
      <port>465</port>
      <socketType>SSL</socketType>
    </outgoingServer>
    <!-- <outgoingServer type="smtp"><hostname>old.example.org</hostname>
  </emailProvider>
</clientConfig>`;
    const parsed = parseAutoconfigXml(xml, 'alex@example.org', 'domain');
    expect(parsed).toMatchObject({
      displayName: 'Example Mail',
      imapHost: 'imap.example.org',
      imapSecurity: 'ssl',
      smtpHost: 'smtp.example.org',
    });
  });

  // The file comes from a server the user does not know yet, at its full size of 256 KB.
  it.each([
    ['server tags that never end', '<incomingServer '],
    ['servers that are never closed', '<incomingServer type="imap">'],
  ])('reads a file of %s in one pass', (_name, piece) => {
    const xml = piece.repeat(Math.floor((256 * 1024) / piece.length));
    const start = performance.now();
    expect(parseAutoconfigXml(xml, 'alex@example.org', 'domain')).toBeNull();
    expect(performance.now() - start).toBeLessThan(500);
  });
});

describe('defaultFetchText', () => {
  const xmlResponse = (body: BodyInit | null, init?: ResponseInit) =>
    new Response(body, { headers: { 'content-type': 'application/xml' }, ...init });

  it('follows a redirect to another https address', async () => {
    const asked: string[] = [];
    const text = await defaultFetchText('https://autoconfig.example.org/config.xml', (async (
      url: string,
    ) => {
      asked.push(url);
      return asked.length === 1
        ? new Response(null, { status: 301, headers: { location: '/v2/config.xml' } })
        : xmlResponse('<clientConfig/>');
    }) as typeof fetch);
    expect(text).toBe('<clientConfig/>');
    expect(asked).toEqual([
      'https://autoconfig.example.org/config.xml',
      'https://autoconfig.example.org/v2/config.xml',
    ]);
  });

  it('never asks a plain http address a redirect leads to', async () => {
    const asked: string[] = [];
    const text = await defaultFetchText('https://autoconfig.example.org/config.xml', (async (
      url: string,
    ) => {
      asked.push(url);
      return new Response(null, {
        status: 302,
        headers: { location: 'http://127.0.0.1:8080/admin' },
      });
    }) as typeof fetch);
    expect(text).toBeNull();
    expect(asked).toEqual(['https://autoconfig.example.org/config.xml']);
  });

  it('gives up after a few redirects', async () => {
    let count = 0;
    const text = await defaultFetchText('https://autoconfig.example.org/0', (async () => {
      count += 1;
      return new Response(null, {
        status: 302,
        headers: { location: `https://autoconfig.example.org/${count}` },
      });
    }) as typeof fetch);
    expect(text).toBeNull();
    expect(count).toBe(4);
  });

  it('stops reading an answer that grows past the limit', async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(64 * 1024).fill(0x20));
      },
    });
    const text = await defaultFetchText('https://autoconfig.example.org/config.xml', (async () =>
      xmlResponse(endless)) as typeof fetch);
    expect(text).toBeNull();
    expect(pulled).toBeLessThan(10);
  });

  it('refuses an answer that announces more than the limit', async () => {
    const text = await defaultFetchText('https://autoconfig.example.org/config.xml', (async () =>
      xmlResponse('<clientConfig/>', {
        headers: { 'content-length': String(10 * 1024 * 1024) },
      })) as typeof fetch);
    expect(text).toBeNull();
  });

  it('refuses an answer that is no success', async () => {
    const text = await defaultFetchText('https://autoconfig.example.org/config.xml', (async () =>
      xmlResponse('not found', { status: 404 })) as typeof fetch);
    expect(text).toBeNull();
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
