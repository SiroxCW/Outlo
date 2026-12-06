import type { ListResponse, MessageStructureObject } from 'imapflow';
import { describe, expect, it } from 'vitest';
import {
  decodeImapRemoteId,
  encodeImapRemoteId,
  extractThreadId,
  hasAttachmentsInStructure,
  parseImapBody,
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

describe('parseImapBody', () => {
  it('parses MIME HTML, preview, and attachments', async () => {
    const raw = Buffer.from(
      [
        'From: Alex <alex@example.com>',
        'To: Sam <sam@example.com>',
        'Subject: Test',
        'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary="b1"',
        '',
        '--b1',
        'Content-Type: text/html; charset=utf-8',
        '',
        '<p>Hello <b>world</b></p>',
        '--b1',
        'Content-Type: text/plain; name="note.txt"',
        'Content-Disposition: attachment; filename="note.txt"',
        '',
        'file content',
        '--b1--',
      ].join('\r\n'),
    );
    const parsed = await parseImapBody(raw);
    expect(parsed.body).toEqual({ contentType: 'html', content: '<p>Hello <b>world</b></p>' });
    expect(parsed.preview).toBe('Hello world');
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]).toMatchObject({
      remoteId: '0',
      name: 'note.txt',
      contentType: 'text/plain',
      isInline: false,
    });
  });
});
