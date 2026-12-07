import type { ListResponse, MessageStructureObject } from 'imapflow';
import { describe, expect, it } from 'vitest';
import {
  decodeImapRemoteId,
  encodeImapRemoteId,
  extractThreadId,
  hasAttachmentsInStructure,
  IMAP_CATEGORIES,
  categoriesOf,
  joinTexts,
  keepsKeywords,
  keywordOf,
  planBody,
  previewOf,
  toAttachments,
  toRemoteFolders,
  toRemoteMessage,
} from './mapping';

describe('IMAP remoteId encoding', () => {
  it('round-trips folder paths with colons and slashes', () => {
    const encoded = encodeImapRemoteId('[Gmail]/All:Mail', '42', 123);
    expect(decodeImapRemoteId(encoded)).toEqual({
      folderPath: '[Gmail]/All:Mail',
      uidValidity: '42',
      uid: 123,
    });
  });

  it('rejects malformed remote IDs', () => {
    expect(decodeImapRemoteId('bad')).toBeNull();
    expect(decodeImapRemoteId('INBOX:1:0')).toBeNull();
    expect(decodeImapRemoteId('INBOX::5')).toBeNull();
  });
});

describe('toRemoteFolders', () => {
  it('maps SPECIAL-USE roles, filters Noselect parents, and falls back to names', () => {
    const boxes = [
      { path: '[Gmail]', name: '[Gmail]', flags: new Set(['\\Noselect']), delimiter: '/' },
      {
        path: '[Gmail]/Sent Mail',
        name: 'Sent Mail',
        parentPath: '[Gmail]',
        specialUse: '\\Sent',
        flags: new Set(),
        status: { messages: 12, unseen: 0 },
      },
      { path: 'INBOX', name: 'INBOX', flags: new Set(), status: { messages: 50, unseen: 3 } },
      { path: 'Archive', name: 'Archive', flags: new Set(), status: { messages: 5, unseen: 0 } },
      { path: 'Work', name: 'Work', flags: new Set(), status: { messages: 8, unseen: 1 } },
      {
        path: 'Work/Projects',
        name: 'Projects',
        parentPath: 'Work',
        flags: new Set(),
        status: { messages: 2, unseen: 0 },
      },
    ] as unknown as ListResponse[];

    const folders = toRemoteFolders(boxes);
    expect(folders.map((f) => [f.remoteId, f.parentRemoteId, f.role])).toEqual([
      ['INBOX', null, 'inbox'],
      ['[Gmail]/Sent Mail', null, 'sent'],
      ['Archive', null, 'archive'],
      ['Work', null, null],
      ['Work/Projects', 'Work', null],
    ]);
    expect(folders[0]?.name).toBe('Inbox');
    expect(folders[0]?.totalCount).toBe(50);
    expect(folders[0]?.unreadCount).toBe(3);
  });
});

describe('toRemoteMessage and threading', () => {
  it('uses the root message ID from References for conversation threading', () => {
    const headers = Buffer.from(
      'References: <root@example.com> <mid@example.com>\r\nIn-Reply-To: <mid@example.com>\r\n',
    );
    expect(extractThreadId(headers, { messageId: '<leaf@example.com>' })).toBe('root@example.com');
  });

  it('detects non-inline attachments from bodyStructure', () => {
    const withAttachment: MessageStructureObject = {
      type: 'multipart/mixed',
      childNodes: [
        { type: 'text/plain' },
        {
          type: 'application/pdf',
          disposition: 'attachment',
          dispositionParameters: { filename: 'invoice.pdf' },
        },
      ],
    };
    const inlineOnly: MessageStructureObject = {
      type: 'multipart/related',
      childNodes: [
        { type: 'text/html' },
        { type: 'image/png', disposition: 'inline', id: '<img1@example>' },
      ],
    };
    expect(hasAttachmentsInStructure(withAttachment)).toBe(true);
    expect(hasAttachmentsInStructure(inlineOnly)).toBe(false);
  });

  it('maps flags, envelope addresses, and draft state', () => {
    const mapped = toRemoteMessage('INBOX', '99', 'inbox', {
      seq: 1,
      uid: 77,
      flags: new Set(['\\Seen', '\\Flagged']),
      internalDate: new Date('2026-01-02T10:00:00Z'),
      envelope: {
        subject: 'Hello',
        messageId: '<m1@example.com>',
        from: [{ name: 'Alex', address: 'alex@example.com' }],
        to: [{ name: 'Sam', address: 'sam@example.com' }],
      },
    });
    expect(mapped.remoteId).toBe('INBOX:99:77');
    expect(mapped.fields.isRead).toBe(true);
    expect(mapped.fields.isFlagged).toBe(true);
    expect(mapped.fields.isDraft).toBe(false);
    expect(mapped.fields.from).toEqual({ name: 'Alex', address: 'alex@example.com' });
  });
});

describe('categories as keywords', () => {
  it('uses the keywords of coloured labels where a colour has one', () => {
    expect(keywordOf('Red category')).toBe('$label1');
    expect(keywordOf(' orange Category ')).toBe('$label2');
    expect(keywordOf('Green category')).toBe('$label3');
    expect(keywordOf('Blue category')).toBe('$label4');
    expect(keywordOf('Purple category')).toBe('$label5');
  });

  it('writes other names as a keyword without spaces and special signs', () => {
    expect(keywordOf('Yellow category')).toBe('Yellow_category');
    expect(keywordOf('To do (soon)')).toBe('To_do_=28soon=29');
    expect(keywordOf('B\u00fcro')).toBe('B=C3=BCro');
    // Two names never share a keyword.
    expect(keywordOf('a_b')).not.toBe(keywordOf('a b'));
  });

  it('finds the categories of a message among its flags, in the order of the account', () => {
    const names = IMAP_CATEGORIES.map((entry) => entry.name);
    const flags = new Set(['\\Seen', '$LABEL1', 'yellow_category', '$label4', 'NonJunk']);
    expect(categoriesOf(flags, names)).toEqual([
      'Blue category',
      'Red category',
      'Yellow category',
    ]);
    expect(categoriesOf(new Set(['\\Seen']), names)).toEqual([]);
    expect(categoriesOf(undefined, names)).toEqual([]);
    expect(keepsKeywords({})).toBe(true);
    expect(keepsKeywords({ permanentFlags: new Set(['\\Seen', '\\*']) })).toBe(true);
    expect(keepsKeywords({ permanentFlags: new Set(['\\Seen']) })).toBe(false);
  });
});

describe('planBody', () => {
  const mixed: MessageStructureObject = {
    type: 'multipart/mixed',
    childNodes: [
      {
        part: '1',
        type: 'multipart/alternative',
        childNodes: [
          { part: '1.1', type: 'text/plain' },
          {
            part: '1.2',
            type: 'multipart/related',
            childNodes: [
              { part: '1.2.1', type: 'text/html' },
              { part: '1.2.2', type: 'image/png', id: '<logo@x.example>', encoding: 'base64' },
            ],
          },
        ],
      },
      {
        part: '2',
        type: 'application/pdf',
        encoding: 'base64',
        size: 7800,
        disposition: 'attachment',
        dispositionParameters: { filename: 'report.pdf' },
      },
      { part: '3', type: 'text/plain', parameters: { name: 'notes.txt' } },
      { part: '4', type: 'text/plain' },
      { part: '5', type: 'message/rfc822', envelope: { subject: 'Earlier' }, childNodes: [] },
    ],
  };

  it('takes the HTML form of a text, the texts after it, and lists the files', () => {
    const plan = planBody(mixed);
    expect(plan.texts).toEqual([
      { part: '1.2.1', html: true },
      { part: '4', html: false },
    ]);
    expect(plan.files.map((file) => [file.part, file.name, file.contentType, file.size])).toEqual([
      ['1.2.2', 'attachment', 'image/png', 0],
      ['2', 'report.pdf', 'application/pdf', 5700],
      ['3', 'notes.txt', 'text/plain', 0],
      ['5', 'Earlier.eml', 'message/rfc822', 0],
    ]);
    expect(plan.files[0]!.contentId).toBe('logo@x.example');
  });

  it('takes the plain form where there is no HTML, and numbers a lone part 1', () => {
    const alternative: MessageStructureObject = {
      type: 'multipart/alternative',
      childNodes: [
        { part: '1', type: 'text/plain' },
        { part: '2', type: 'text/calendar', parameters: { name: 'invite.ics' } },
      ],
    };
    expect(planBody(alternative).texts).toEqual([{ part: '1', html: false }]);
    expect(planBody(alternative).files.map((file) => file.name)).toEqual(['invite.ics']);
    expect(planBody({ type: 'text/html' }).texts).toEqual([{ part: '1', html: true }]);
  });

  it('joins texts, and counts a picture as part of the text only when the text shows it', () => {
    expect(joinTexts([{ html: false, content: 'One' }])).toEqual({
      contentType: 'text',
      content: 'One',
    });
    const body = joinTexts([
      {
        html: true,
        content: '<p><img src="cid:logo@x.example">See <a href="https://x.example/a">here</a></p>',
      },
      { html: false, content: 'Fish & chips' },
    ]);
    expect(body).toEqual({
      contentType: 'html',
      content:
        '<p><img src="cid:logo@x.example">See <a href="https://x.example/a">here</a></p>' +
        '<br><p>Fish &amp; chips</p>',
    });
    expect(previewOf(body)).toBe('See here Fish & chips');
    const files = toAttachments(planBody(mixed).files, body);
    expect(files.map((file) => [file.remoteId, file.isInline])).toEqual([
      ['1.2.2', true],
      ['2', false],
      ['3', false],
      ['5', false],
    ]);
    const unused = joinTexts([{ html: true, content: '<p>No picture</p>' }]);
    expect(toAttachments(planBody(mixed).files, unused)[0]!.isInline).toBe(false);
  });
});
