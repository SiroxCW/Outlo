import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ImapSecrets } from '@shared/api';
import { openDatabase } from '../db/database';
import { MailStore } from '../mail/store';
import { FakeImap, useFakeImap, type FakePart } from './fake-imap';
import { ImapAccountSync } from './sync';

vi.mock('imapflow', async () => {
  const fake = await import('./fake-imap');
  return { ImapFlow: fake.FakeImapFlow, AuthenticationFailure: fake.AuthenticationFailure };
});

const SECOND = 1000;
const MINUTE = 60 * SECOND;

interface Mail {
  recipients: string[];
  data: string;
}

// A server for outgoing mail on this computer. It keeps what it gets.
class FakeSmtp {
  readonly mails: Mail[] = [];
  // What it does with a message: take it, refuse it for good, ask to try later, or lose the
  // connection once the message arrived, without an answer.
  mode: 'take' | 'refuse' | 'later' | 'drop' = 'take';
  // Recipients it does not know. It takes a message for the others.
  unknown: string[] = [];
  onMail: ((mail: Mail) => void) | undefined;
  port = 0;
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();

  private talk(socket: Socket): void {
    let buffer = '';
    let inData = false;
    let mail: Mail = { recipients: [], data: '' };
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    socket.write('220 fake ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1');
      for (;;) {
        if (inData) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end === -1) return;
          mail.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          inData = false;
          if (this.mode === 'refuse') socket.write('554 5.7.1 Message refused\r\n');
          else if (this.mode === 'later') socket.write('451 4.3.0 Try again later\r\n');
          else {
            this.mails.push(mail);
            this.onMail?.(mail);
            if (this.mode === 'drop') return socket.destroy();
            socket.write('250 2.0.0 Taken\r\n');
          }
          mail = { recipients: [], data: '' };
          continue;
        }
        const eol = buffer.indexOf('\r\n');
        if (eol === -1) return;
        const line = buffer.slice(0, eol);
        buffer = buffer.slice(eol + 2);
        const verb = line.slice(0, 4).toUpperCase();
        if (verb === 'EHLO') socket.write('250-fake\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (verb === 'AUTH') socket.write('235 2.7.0 Welcome\r\n');
        else if (verb === 'DATA') {
          inData = true;
          socket.write('354 Go ahead\r\n');
        } else if (verb === 'QUIT') socket.end('221 Bye\r\n');
        else if (verb === 'RCPT') {
          const recipient = /<([^>]*)>/.exec(line)?.[1] ?? line;
          if (this.unknown.includes(recipient)) socket.write('550 5.1.1 No such user here\r\n');
          else {
            mail.recipients.push(recipient);
            socket.write('250 2.1.5 Fine\r\n');
          }
        } else socket.write('250 2.1.0 Fine\r\n');
      }
    });
  }

  start(): Promise<void> {
    this.server = createServer((socket) => this.talk(socket));
    return new Promise((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => {
        this.port = (this.server!.address() as { port: number }).port;
        resolve();
      });
    });
  }

  stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    const { server } = this;
    this.server = undefined;
    return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()));
  }
}

let imap: FakeImap;
let smtp: FakeSmtp;
let store: MailStore;
let accountId: number;
let now: number;
let events: string[];
let password: string | null;
let folderForFiles: string;

function createSync(config: Partial<ImapSecrets> = {}): ImapAccountSync {
  return new ImapAccountSync({
    accountId,
    remoteId: 'me@imap.example',
    requestHost: (async () =>
      password === null
        ? { status: 'signInNeeded' }
        : {
            status: 'ok',
            config: {
              email: 'me@imap.example',
              displayName: 'Me Myself',
              username: 'me',
              password,
              imapHost: 'imap.x.example',
              imapPort: 993,
              imapSecurity: 'ssl',
              smtpHost: '127.0.0.1',
              smtpPort: smtp.port,
              smtpSecurity: 'none',
              ...config,
            },
          }) as never,
    store,
    now: () => now,
    events: {
      foldersChanged: () => events.push('folders'),
      categoriesChanged: () => events.push('categories'),
      messagesChanged: (ids) => events.push(`messages:${ids.join(',')}`),
      statusChanged: () => events.push('status'),
      sendRefused: (ids) => events.push(`refused:${ids.join(',')}`),
      recipientsRefused: (subject, addresses) =>
        events.push(`incomplete:${subject}:${addresses.join(',')}`),
      mailArrived: (messages) => events.push(`arrived:${messages.map((m) => m.subject).join(',')}`),
    },
  });
}

// Steps until nothing is left to do, as the loop of the app would.
async function settle(sync: ImapAccountSync, limit = 200): Promise<number> {
  for (let steps = 1; steps <= limit; steps++) {
    if ((await sync.stepSafely()) > 0) return steps;
  }
  throw new Error('The sync does not come to an end');
}

const folder = (role: string) => store.listFolders().find((entry) => entry.role === role)!;
const listed = (role: string) => store.listMessages(folder(role).id, 'all', 0, 500).messages;
const subjects = (role: string) => listed(role).map((message) => message.subject);
const headersOf = (data: string | Buffer) => {
  const text = data.toString('latin1');
  return text.slice(0, text.indexOf('\r\n\r\n')).replace(/\r\n[ \t]+/g, ' ');
};
// What a command fails with when the server refuses it.
const refusal = (text: string) => Object.assign(new Error(text), { responseStatus: 'NO' });
const ann = { name: 'Ann', address: 'ann@x.example' };
const bob = { name: 'Bob', address: 'bob@x.example' };

// A draft with a text and one recipient, as the editor stores it.
function writeDraft(content: Partial<Parameters<MailStore['saveDraft']>[1]> = {}): number {
  const draft = store.createDraft({ kind: 'new', accountId }, now)!;
  store.saveDraft(
    draft.id,
    { to: [ann], cc: [], bcc: [], subject: 'Greetings', text: '<p>Hi Ann</p>', ...content },
    now,
  );
  return draft.id;
}

const PDF = Buffer.alloc(5000, 7);
const withFile: FakePart = {
  type: 'multipart/mixed',
  children: [
    { type: 'text/plain', content: 'See the file.' },
    { type: 'application/pdf', content: PDF, disposition: 'attachment', filename: 'report.pdf' },
  ],
};

beforeEach(async () => {
  imap = new FakeImap();
  useFakeImap(imap);
  smtp = new FakeSmtp();
  await smtp.start();
  store = new MailStore(openDatabase(':memory:'));
  accountId = store.addAccount('imap', 'me@imap.example', 'me@imap.example', 'Me Myself');
  now = Date.UTC(2026, 10, 27, 12);
  events = [];
  password = 'secret';
  folderForFiles = mkdtempSync(join(tmpdir(), 'outlo-imap-'));
});

afterEach(async () => {
  await smtp.stop();
  rmSync(folderForFiles, { recursive: true, force: true });
});

describe('folders and headers', () => {
  it('stores the folders with their roles and the headers of their messages', async () => {
    imap.addMailbox('Projects');
    imap.add('INBOX', { subject: 'First', flags: ['\\Seen'] });
    imap.add('INBOX', { subject: 'Second', flags: ['\\Flagged'] });
    imap.add('Projects', { subject: 'Plan' });
    await settle(createSync());

    expect(store.listFolders().map((entry) => entry.role ?? entry.name)).toEqual([
      'inbox',
      'drafts',
      'sent',
      'deleted',
      'Projects',
    ]);
    expect(listed('inbox').map((entry) => [entry.subject, entry.isRead, entry.isFlagged])).toEqual([
      ['Second', false, true],
      ['First', true, false],
    ]);
    expect(store.listMessages(store.listFolders()[4]!.id, 'all', 0, 10).messages).toHaveLength(1);
    // The first read of a folder announces nothing.
    expect(events.filter((entry) => entry.startsWith('arrived'))).toEqual([]);
  });

  it('reads a large folder in pages and resumes where it was', async () => {
    for (let index = 1; index <= 320; index++) imap.add('INBOX', { subject: `Mail ${index}` });
    const sync = createSync();
    // The folder list, then the first page: the newest fifty.
    await sync.stepSafely();
    await sync.stepSafely();
    expect(subjects('inbox')).toHaveLength(50);
    expect(subjects('inbox')[0]).toBe('Mail 320');
    // Another sync, as after a restart, goes on with the rest.
    await settle(createSync(), 1000);
    expect(subjects('inbox')).toHaveLength(320);
  });

  it('asks the server only for what changed', async () => {
    for (let index = 1; index <= 3; index++) imap.add('INBOX', { subject: `Mail ${index}` });
    const sync = createSync();
    await settle(sync);
    imap.commands.length = 0;

    now += 31 * SECOND;
    await settle(sync);
    expect(imap.count('fetch')).toBe(0);
    expect(imap.count('search')).toBe(0);

    imap.add('INBOX', { subject: 'New' });
    imap.setFlags('INBOX', 1, ['\\Seen', '\\Flagged']);
    imap.remove('INBOX', 2);
    now += 31 * SECOND;
    await settle(sync);
    expect(listed('inbox').map((entry) => [entry.subject, entry.isRead, entry.isFlagged])).toEqual([
      ['New', false, false],
      ['Mail 3', false, false],
      ['Mail 1', true, true],
    ]);
    expect(events).toContain('arrived:New');
    // The changes alone, never the flags of every message.
    expect(imap.commands.filter((entry) => entry.startsWith('fetch INBOX flags'))).toEqual([
      'fetch INBOX flags 1:* changed',
    ]);
  });

  it('notices what the server reports about the open inbox at once', async () => {
    imap.add('INBOX', { subject: 'Old' });
    const sync = createSync();
    await settle(sync);
    imap.add('INBOX', { subject: 'Pushed' });
    imap.push('INBOX', 'exists');
    // No time has passed: the check is due because the server spoke.
    await settle(sync);
    expect(subjects('inbox')).toEqual(['Pushed', 'Old']);
  });

  it('works with a server that does not count changes', async () => {
    imap.countsChanges = false;
    for (let index = 1; index <= 3; index++) imap.add('INBOX', { subject: `Mail ${index}` });
    const sync = createSync();
    await settle(sync);
    imap.commands.length = 0;

    // New and gone mail shows in the count of the folder.
    imap.add('INBOX', { subject: 'New' });
    imap.remove('INBOX', 2);
    imap.setFlags('INBOX', 1, ['\\Seen']);
    now += 31 * SECOND;
    await settle(sync);
    expect(subjects('inbox')).toEqual(['New', 'Mail 3', 'Mail 1']);
    expect(imap.count('fetch INBOX flags 1:*')).toBe(0);
    // That a message was read elsewhere shows when all are compared, every few minutes.
    expect(listed('inbox')[2]!.isRead).toBe(false);
    now += 5 * MINUTE;
    await settle(sync);
    expect(listed('inbox')[2]!.isRead).toBe(true);
    expect(imap.count('fetch INBOX flags 1:*')).toBe(1);
  });

  it('reads a folder again when the server gave it new message IDs', async () => {
    imap.add('INBOX', { subject: 'Kept' });
    const sync = createSync();
    await settle(sync);
    imap.box('INBOX').uidValidity = 999n;
    now += 31 * SECOND;
    await settle(sync);
    expect(subjects('inbox')).toEqual(['Kept']);
    expect(events.filter((entry) => entry.startsWith('arrived'))).toEqual([]);
  });

  it('goes on when a folder is gone at the server', async () => {
    imap.addMailbox('Projects');
    imap.add('Projects', { subject: 'Plan' });
    imap.add('INBOX', { subject: 'Hello' });
    const sync = createSync();
    await settle(sync);
    imap.mailboxes.delete('Projects');
    now += 6 * MINUTE;
    imap.add('INBOX', { subject: 'Later' });
    await settle(sync);
    expect(sync.status().state).toBe('idle');
    expect(store.listFolders().map((entry) => entry.name)).not.toContain('Projects');
    expect(subjects('inbox')).toEqual(['Later', 'Hello']);
  });

  it('waits for a new password when the server refuses the sign-in', async () => {
    imap.password = 'changed';
    const sync = createSync();
    expect(await sync.stepSafely()).toBe(60 * MINUTE);
    expect(sync.status().state).toBe('signInNeeded');
    // The account was added again with the new password.
    password = 'changed';
    imap.add('INBOX', { subject: 'Hello' });
    sync.syncNow();
    await settle(sync);
    expect(sync.status().state).toBe('idle');
    expect(subjects('inbox')).toEqual(['Hello']);
  });

  it('takes the new settings of an account that was added again', async () => {
    const settings: Partial<ImapSecrets> = { imapSecurity: 'starttls' };
    const sync = createSync(settings);
    await settle(sync);
    const old = imap.connections.at(-1)!;
    expect(old.options).toMatchObject({ doSTARTTLS: true, secure: false });

    // The user was warned of the connection without encryption and added the account with SSL.
    settings.imapSecurity = 'ssl';
    sync.settingsChanged();
    imap.add('INBOX', { subject: 'Hello' });
    await settle(sync);
    const now = imap.connections.at(-1)!;
    expect(now).not.toBe(old);
    expect(old.usable).toBe(false);
    expect(now.options).toMatchObject({ secure: true });
    expect(subjects('inbox')).toEqual(['Hello']);
  });
});

describe('texts and files', () => {
  const picture = Buffer.from('not really a picture');
  const body: FakePart = {
    type: 'multipart/mixed',
    children: [
      {
        type: 'multipart/alternative',
        children: [
          { type: 'text/plain', content: 'Look at this' },
          {
            type: 'multipart/related',
            children: [
              { type: 'text/html', content: '<p>Look <img src="cid:pic@x.example"></p>' },
              {
                type: 'image/png',
                content: picture,
                id: '<pic@x.example>',
                disposition: 'inline',
                filename: 'pic.png',
              },
            ],
          },
        ],
      },
      { type: 'application/pdf', content: PDF, disposition: 'attachment', filename: 'report.pdf' },
    ],
  };

  it('fetches the text and its pictures, but not the attached files', async () => {
    imap.add('INBOX', { subject: 'Report', body });
    await settle(createSync());
    const message = store.getMessage(listed('inbox')[0]!.id)!;

    expect(message.body).toEqual({
      contentType: 'html',
      content: '<p>Look <img src="cid:pic@x.example"></p>',
    });
    expect(message.preview).toBe('Look');
    expect(message.hasAttachments).toBe(true);
    expect(message.inlineImages).toEqual([
      {
        contentId: 'pic@x.example',
        dataUrl: `data:image/png;base64,${picture.toString('base64')}`,
      },
    ]);
    expect(message.attachments.map((file) => [file.name, file.isInline])).toEqual([
      ['pic.png', true],
      ['report.pdf', false],
    ]);
    // The size of a file is estimated from the size it has on its way.
    expect(Math.abs(message.attachments[1]!.size - PDF.length)).toBeLessThan(10);
    // The HTML and the picture it shows. Not the plain form of the text, not the file.
    expect(imap.commands.filter((entry) => entry.startsWith('download'))).toEqual([
      'download INBOX 1.2.1',
      'download INBOX 1.2.2',
    ]);
  });

  it('fetches a file only when it is opened, and only the file', async () => {
    imap.add('INBOX', { subject: 'Report', body });
    const sync = createSync();
    await settle(sync);
    const message = store.getMessage(listed('inbox')[0]!.id)!;
    const file = store.getAttachment(message.attachments[1]!.id)!;
    imap.commands.length = 0;

    const path = join(folderForFiles, 'report.pdf');
    await sync.downloadAttachment(file, path);
    expect(readFileSync(path).equals(PDF)).toBe(true);
    expect(imap.commands.filter((entry) => entry.startsWith('download'))).toEqual([
      'download INBOX 2',
    ]);

    // A message stored by an earlier version numbers its files in another way.
    const other = join(folderForFiles, 'again.pdf');
    await sync.downloadAttachment({ ...file, remoteId: '0' }, other);
    expect(readFileSync(other).equals(PDF)).toBe(true);
  });

  it('says so when the message of a file is gone', async () => {
    const uid = imap.add('INBOX', { subject: 'Report', body });
    const sync = createSync();
    await settle(sync);
    const message = store.getMessage(listed('inbox')[0]!.id)!;
    const file = store.getAttachment(message.attachments[1]!.id)!;
    imap.remove('INBOX', uid);
    await expect(sync.downloadAttachment(file, join(folderForFiles, 'gone.pdf'))).rejects.toThrow(
      'no longer on the server',
    );
  });
});

describe('a server that refuses', () => {
  it('waits before it asks a folder again that the server refused', async () => {
    imap.addMailbox('Projects');
    imap.add('Projects', { subject: 'Plan' });
    imap.fail = (command) => (command === 'select Projects' ? refusal('No access') : undefined);
    const sync = createSync();
    // Without the wait this would not come to an end: the folder still has pages to read.
    await settle(sync);
    expect(imap.count('select Projects')).toBe(1);
    expect(sync.status().state).toBe('idle');

    now += 16 * SECOND;
    await settle(sync);
    expect(imap.count('select Projects')).toBe(2);
    // The second wait is twice as long.
    now += 16 * SECOND;
    await settle(sync);
    expect(imap.count('select Projects')).toBe(2);

    imap.fail = undefined;
    now += 16 * SECOND;
    await settle(sync);
    const projects = store.listFolders().find((entry) => entry.name === 'Projects')!;
    expect(store.listMessages(projects.id, 'all', 0, 10).messages.map((m) => m.subject)).toEqual([
      'Plan',
    ]);
  });

  it('keeps the mail of a folder when the server does not say which messages it has', async () => {
    imap.add('INBOX', { subject: 'One' });
    const gone = imap.add('INBOX', { subject: 'Two' });
    const sync = createSync();
    await settle(sync);
    imap.remove('INBOX', gone);
    imap.fail = (command) => (command === 'search INBOX all' ? refusal('Busy') : undefined);
    now += 31 * SECOND;
    await settle(sync);
    // No answer is not an empty folder.
    expect(subjects('inbox')).toEqual(['Two', 'One']);

    imap.fail = undefined;
    now += 31 * SECOND;
    await settle(sync);
    expect(subjects('inbox')).toEqual(['One']);
  });
});

describe('changes', () => {
  it('marks, flags and moves messages at the server', async () => {
    imap.addMailbox('Projects');
    imap.add('INBOX', { subject: 'One' });
    imap.add('INBOX', { subject: 'Two' });
    const sync = createSync();
    await settle(sync);
    const [two, one] = listed('inbox');
    const projects = store.listFolders().find((entry) => entry.name === 'Projects')!;

    store.setRead([one!.id], true, now);
    store.setFlagged([one!.id], true, now);
    store.moveMessages([two!.id], projects.id, now);
    await settle(sync);
    expect([...imap.messages('INBOX')[0]!.flags].sort()).toEqual(['\\Flagged', '\\Seen']);
    expect(imap.messages('INBOX').map((entry) => entry.subject)).toEqual(['One']);
    expect(imap.messages('Projects').map((entry) => entry.subject)).toEqual(['Two']);

    // The next checks find everything as it is here: nothing twice, nothing lost.
    now += 6 * MINUTE;
    await settle(sync);
    expect(subjects('inbox')).toEqual(['One']);
    expect(store.listMessages(projects.id, 'all', 0, 10).messages.map((m) => m.id)).toEqual([
      two!.id,
    ]);
  });

  it('finds a moved message again on a server that does not tell its new ID', async () => {
    imap.tellsIds = false;
    imap.addMailbox('Projects');
    imap.add('INBOX', { subject: 'One' });
    const sync = createSync();
    await settle(sync);
    const projects = store.listFolders().find((entry) => entry.name === 'Projects')!;
    store.moveMessages([listed('inbox')[0]!.id], projects.id, now);
    await settle(sync);
    now += 6 * MINUTE;
    await settle(sync);
    expect(subjects('inbox')).toEqual([]);
    expect(store.listMessages(projects.id, 'all', 0, 10).messages.map((m) => m.subject)).toEqual([
      'One',
    ]);
  });

  it('undoes a change the server refuses', async () => {
    imap.add('INBOX', { subject: 'One' });
    const sync = createSync();
    await settle(sync);
    imap.fail = (command) => (command.startsWith('flags') ? refusal('Read-only') : undefined);
    store.setRead([listed('inbox')[0]!.id], true, now);
    await settle(sync);
    expect(listed('inbox')[0]!.isRead).toBe(false);
    expect(sync.status().state).toBe('idle');
  });

  it('undoes a move the server refuses', async () => {
    imap.addMailbox('Projects');
    imap.add('INBOX', { subject: 'One' });
    const sync = createSync();
    await settle(sync);
    const projects = store.listFolders().find((entry) => entry.name === 'Projects')!;
    // The folder is gone at the server before the move reaches it.
    imap.mailboxes.delete('Projects');
    store.moveMessages([listed('inbox')[0]!.id], projects.id, now);
    await settle(sync);
    expect(subjects('inbox')).toEqual(['One']);
    expect(imap.messages('INBOX').map((entry) => entry.subject)).toEqual(['One']);
    expect(sync.status().state).toBe('idle');
  });

  it('keeps a change for later when the connection breaks while it is sent', async () => {
    imap.addMailbox('Projects');
    imap.add('INBOX', { subject: 'One' });
    imap.add('INBOX', { subject: 'Two' });
    const sync = createSync();
    await settle(sync);
    const [two, one] = listed('inbox');
    const projects = store.listFolders().find((entry) => entry.name === 'Projects')!;
    // The library answers such a command with false and throws nothing.
    imap.fail = (command) =>
      command.startsWith('flags') || command.startsWith('move')
        ? new Error('Connection lost')
        : undefined;
    store.setRead([one!.id], true, now);
    store.moveMessages([two!.id], projects.id, now);
    await settle(sync);
    expect(sync.status().state).toBe('offline');
    expect(imap.messages('INBOX').map((entry) => entry.flags.has('\\Seen'))).toEqual([
      false,
      false,
    ]);

    imap.fail = undefined;
    now += MINUTE;
    await settle(sync);
    expect(sync.status().state).toBe('idle');
    expect(
      imap.messages('INBOX').map((entry) => [entry.subject, entry.flags.has('\\Seen')]),
    ).toEqual([['One', true]]);
    expect(imap.messages('Projects').map((entry) => entry.subject)).toEqual(['Two']);
    expect(listed('inbox').map((entry) => [entry.subject, entry.isRead])).toEqual([['One', true]]);
  });
});

describe('categories', () => {
  const namesOf = (role: string) => listed(role).map((entry) => entry.categories);
  const own = () => store.listCategories().filter((entry) => entry.accountId === accountId);

  it('gives the account the six colours and keeps them at the server as keywords', async () => {
    imap.add('INBOX', { subject: 'Plain' });
    imap.add('INBOX', { subject: 'Labelled', flags: ['$label3', '\\Seen', 'SomethingElse'] });
    const sync = createSync();
    await settle(sync);
    expect(own().map((entry) => [entry.name, entry.color])).toEqual([
      ['Blue category', 'preset7'],
      ['Green category', 'preset4'],
      ['Orange category', 'preset1'],
      ['Purple category', 'preset8'],
      ['Red category', 'preset0'],
      ['Yellow category', 'preset3'],
    ]);
    expect(events).toContain('categories');
    // A label another mail program set shows as the category of its colour.
    expect(namesOf('inbox')).toEqual([['Green category'], []]);

    const [labelled, plain] = listed('inbox');
    store.setCategory([plain!.id], 'Red category', true, now);
    store.setCategory([plain!.id], 'Yellow category', true, now);
    store.setCategory([labelled!.id], 'Green category', false, now);
    await settle(sync);
    expect([...imap.messages('INBOX')[0]!.flags].sort()).toEqual(['$label1', 'Yellow_category']);
    // Flags that are no categories stay as they are.
    expect([...imap.messages('INBOX')[1]!.flags].sort()).toEqual(['SomethingElse', '\\Seen']);

    // Nothing comes back changed from the next check.
    now += 31 * SECOND;
    await settle(sync);
    expect(namesOf('inbox')).toEqual([[], ['Red category', 'Yellow category']]);
  });

  it('reads the categories of mail that was stored before the account had any', async () => {
    imap.add('INBOX', { subject: 'Old', flags: ['$label1'] });
    await settle(createSync());
    // As a version without categories left it.
    store.saveCategories(accountId, []);
    store.writeCategories([{ id: listed('inbox')[0]!.id, names: [] }]);
    now += 31 * SECOND;
    await settle(createSync());
    expect(own()).toHaveLength(6);
    expect(namesOf('inbox')).toEqual([['Red category']]);
  });

  it('follows the categories set and cleared elsewhere', async () => {
    imap.add('INBOX', { subject: 'One', flags: ['$label1'] });
    imap.add('INBOX', { subject: 'Two' });
    const sync = createSync();
    await settle(sync);
    expect(namesOf('inbox')).toEqual([[], ['Red category']]);
    imap.setFlags('INBOX', 1, ['\\Seen']);
    imap.setFlags('INBOX', 2, ['$LABEL4', '$label5']);
    now += 31 * SECOND;
    await settle(sync);
    expect(namesOf('inbox')).toEqual([['Blue category', 'Purple category'], []]);
    expect(listed('inbox')[1]!.isRead).toBe(true);
  });

  it('keeps the categories on this computer where a folder keeps no keywords', async () => {
    imap.keepsKeywords = false;
    imap.add('INBOX', { subject: 'One' });
    const sync = createSync();
    await settle(sync);
    store.setCategory([listed('inbox')[0]!.id], 'Red category', true, now);
    await settle(sync);
    expect(imap.count('flags')).toBe(0);
    imap.setFlags('INBOX', 1, ['\\Seen']);
    now += 31 * SECOND;
    await settle(sync);
    expect(listed('inbox')[0]!.isRead).toBe(true);
    expect(namesOf('inbox')).toEqual([['Red category']]);
  });

  it('keeps the categories of a draft when it is written again, and when it is sent', async () => {
    const sync = createSync();
    await settle(sync);
    const id = writeDraft();
    await settle(sync);
    store.setCategory([id], 'Orange category', true, now);
    await settle(sync);
    expect([...imap.messages('Drafts')[0]!.flags]).toContain('$label2');
    store.saveDraft(
      id,
      { to: [ann], cc: [], bcc: [], subject: 'Greetings', text: '<p>More</p>' },
      now,
    );
    now += 31 * SECOND;
    await settle(sync);
    expect(imap.messages('Drafts')).toHaveLength(1);
    expect([...imap.messages('Drafts')[0]!.flags]).toContain('$label2');
    now += 6 * MINUTE;
    await settle(sync);
    expect(namesOf('drafts')).toEqual([['Orange category']]);

    store.requestSend(id, now);
    await settle(sync);
    expect([...imap.messages('Sent')[0]!.flags].sort()).toEqual(['$label2', '\\Seen']);
    now += 31 * SECOND;
    await settle(sync);
    expect(namesOf('sent')).toEqual([['Orange category']]);
  });
});

describe('drafts', () => {
  it('moves the copy at the server to the trash when a draft goes on in another account', async () => {
    const other = store.addAccount('graph', 'other-1', 'me@other.example', 'Me Other');
    const base = { accountId: other, parentId: null, isFavorite: false };
    store.insertFolder({ ...base, name: 'Drafts', role: 'drafts', sortOrder: 0 });
    const content = { to: [ann], cc: [], bcc: [], subject: 'Greetings', text: '<p>Hi Ann</p>' };
    const file = { name: 'a.txt', contentType: 'text/plain', content: new Uint8Array([1, 2, 3]) };
    const waits = (id: number) => {
      const draft = store.getDraftToSend(id)!;
      return {
        accountId: draft.accountId,
        remoteId: draft.remoteId,
        saved: draft.savedVersion >= draft.version,
        files: store.getDraft(id)!.attachments.map((entry) => `${entry.name}:${entry.state}`),
      };
    };
    const fresh = { accountId: other, remoteId: null, saved: false, files: ['a.txt:uploading'] };
    const sync = createSync();
    await settle(sync);

    // The server has it.
    const first = writeDraft();
    store.addAttachments(first, [file]);
    await settle(sync);
    expect(imap.messages('Drafts')).toHaveLength(1);
    const moved = store.changeDraftAccount(first, other, content, now)!.id;
    expect(waits(moved)).toEqual(fresh);
    await settle(sync);
    expect(imap.messages('Drafts')).toHaveLength(0);
    expect(imap.messages('Trash')).toHaveLength(1);
    expect(waits(moved)).toEqual(fresh);

    // The server is taking it at that moment.
    now += MINUTE;
    const second = writeDraft();
    store.addAttachments(second, [file]);
    let later = 0;
    imap.fail = (command) => {
      if (command === 'append Drafts' && later === 0) {
        later = store.changeDraftAccount(second, other, content, now)!.id;
      }
      return undefined;
    };
    await settle(sync);
    imap.fail = undefined;
    expect(later).toBeGreaterThan(0);
    now += 6 * MINUTE;
    await settle(sync);
    expect(imap.messages('Drafts')).toHaveLength(0);
    expect(imap.messages('Trash')).toHaveLength(2);
    expect(subjects('drafts')).toEqual([]);
    expect(waits(later)).toEqual(fresh);
  });

  it('keeps one copy of a draft at the server, with its files, and comes to rest', async () => {
    const sync = createSync();
    await settle(sync);
    const id = writeDraft();
    store.addAttachments(id, [
      { name: 'notes.txt', contentType: 'text/plain', content: new Uint8Array(Buffer.from('abc')) },
    ]);
    expect(store.draftAttachments(id)[0]!.state).toBe('uploading');

    await settle(sync);
    expect(imap.count('append Drafts')).toBe(1);
    expect(imap.messages('Drafts')).toHaveLength(1);
    expect(imap.messages('Drafts')[0]!.raw!.toString()).toContain('notes.txt');
    expect([...imap.messages('Drafts')[0]!.flags]).toContain('\\Draft');
    expect(store.draftAttachments(id)[0]!.state).toBe('ready');
    expect(subjects('drafts')).toEqual(['Greetings']);

    // What the user writes on goes there after a pause, and takes the place of the copy.
    store.saveDraft(
      id,
      { to: [ann], cc: [], bcc: [], subject: 'Greetings', text: '<p>More</p>' },
      now,
    );
    await settle(sync);
    expect(imap.count('append Drafts')).toBe(1);
    now += 31 * SECOND;
    await settle(sync);
    expect(imap.count('append Drafts')).toBe(2);
    expect(imap.messages('Drafts')).toHaveLength(1);
    expect(imap.messages('Drafts')[0]!.raw!.toString()).toContain('More');
    expect(imap.messages('Drafts')[0]!.raw!.toString()).toContain('notes.txt');

    // The checks of the folder leave the one draft alone.
    now += 6 * MINUTE;
    await settle(sync);
    expect(subjects('drafts')).toEqual(['Greetings']);
    expect(store.draftExists(id)).toBe(true);
  });

  it('removes a file from the copy at the server when it leaves the draft', async () => {
    const sync = createSync();
    await settle(sync);
    const id = writeDraft();
    store.addAttachments(id, [
      { name: 'notes.txt', contentType: 'text/plain', content: new Uint8Array(Buffer.from('abc')) },
    ]);
    await settle(sync);
    store.removeAttachment(id, store.draftAttachments(id)[0]!.id);
    now += 31 * SECOND;
    await settle(sync);
    expect(imap.messages('Drafts')).toHaveLength(1);
    expect(imap.messages('Drafts')[0]!.raw!.toString()).not.toContain('notes.txt');
  });

  it('works with a server that does not tell the ID of a stored draft', async () => {
    imap.tellsIds = false;
    const sync = createSync();
    await settle(sync);
    const id = writeDraft();
    await settle(sync);
    store.saveDraft(
      id,
      { to: [ann], cc: [], bcc: [], subject: 'Greetings', text: '<p>More</p>' },
      now,
    );
    now += 31 * SECOND;
    await settle(sync);
    now += 6 * MINUTE;
    await settle(sync);
    expect(imap.messages('Drafts')).toHaveLength(1);
    expect(subjects('drafts')).toEqual(['Greetings']);
  });
});

describe('sending', () => {
  it('sends a message, files it under Sent and removes its draft', async () => {
    const sync = createSync();
    await settle(sync);
    const id = writeDraft({ cc: [bob], bcc: [{ name: 'Hidden', address: 'hidden@x.example' }] });
    await settle(sync);
    expect(imap.messages('Drafts')).toHaveLength(1);

    store.requestSend(id, now);
    await settle(sync);
    expect(smtp.mails).toHaveLength(1);
    const mail = smtp.mails[0]!;
    expect(mail.recipients).toEqual(['ann@x.example', 'bob@x.example', 'hidden@x.example']);
    const headers = headersOf(mail.data);
    expect(headers).toContain('From: Me Myself <me@imap.example>');
    expect(headers).toContain('To: Ann <ann@x.example>');
    expect(headers).toContain('Subject: Greetings');
    // The message has the text in both forms.
    expect(mail.data).toContain('Content-Type: text/plain');
    expect(mail.data).toContain('Content-Type: text/html');

    expect(imap.messages('Drafts')).toHaveLength(0);
    expect(imap.messages('Sent')).toHaveLength(1);
    expect([...imap.messages('Sent')[0]!.flags]).toEqual(['\\Seen']);
    expect(subjects('drafts')).toEqual([]);
    expect(subjects('sent')).toEqual(['Greetings']);
    expect(store.draftExists(id)).toBe(false);

    // The copy the server has is the message here, not a second one.
    now += 31 * SECOND;
    await settle(sync);
    expect(listed('sent').map((entry) => entry.id)).toEqual([id]);
  });

  it('never tells the recipients who is in Bcc', async () => {
    const sync = createSync();
    await settle(sync);
    const hidden = { name: 'Hidden Person With A Rather Long Name', address: 'hidden@x.example' };
    const id = writeDraft({ bcc: [hidden, { name: 'Other', address: 'other@x.example' }] });
    store.requestSend(id, now);
    await settle(sync);

    expect(smtp.mails[0]!.recipients).toContain('hidden@x.example');
    expect(smtp.mails[0]!.data).not.toMatch(/bcc/i);
    expect(smtp.mails[0]!.data).not.toContain('hidden@x.example');
    expect(smtp.mails[0]!.data).not.toContain('Rather Long Name');
    // The sender still sees them in the copy under Sent.
    expect(headersOf(imap.messages('Sent')[0]!.raw!)).toMatch(/^Bcc: .*hidden@x\.example/m);
  });

  it('makes an answer part of the conversation it answers', async () => {
    imap.add('INBOX', {
      subject: 'Question',
      messageId: '<q2@x.example>',
      references: '<q0@x.example> <q1@x.example>',
      inReplyTo: '<q1@x.example>',
    });
    const sync = createSync();
    await settle(sync);
    const source = listed('inbox')[0]!;
    const draft = store.createDraft({ kind: 'reply', messageId: source.id }, now)!;
    const opened = store.openDraft(draft.id)!;
    store.saveDraft(draft.id, { ...opened, text: 'Answer' }, now);
    store.requestSend(draft.id, now);
    await settle(sync);

    const headers = headersOf(smtp.mails[0]!.data);
    expect(headers).toContain('Subject: RE: Question');
    expect(headers).toContain('In-Reply-To: <q2@x.example>');
    expect(headers).toContain('References: <q0@x.example> <q1@x.example> <q2@x.example>');
    // Here the answer is in the conversation as well, before and after the next check.
    now += 31 * SECOND;
    await settle(sync);
    expect(listed('sent')).toHaveLength(1);
    expect(listed('sent')[0]!.threadId).toBe(source.threadId);
  });

  it('forwards a message with its files', async () => {
    imap.add('INBOX', { subject: 'Report', body: withFile });
    const sync = createSync();
    await settle(sync);
    const draft = store.createDraft({ kind: 'forward', messageId: listed('inbox')[0]!.id }, now)!;
    expect(store.draftAttachments(draft.id).map((file) => file.name)).toEqual(['report.pdf']);
    const opened = store.openDraft(draft.id)!;
    store.saveDraft(draft.id, { ...opened, to: [bob], text: 'For you' }, now);

    // As a draft it comes to rest, with the file in its copy at the server.
    await settle(sync);
    expect(imap.count('append Drafts')).toBe(1);
    expect(imap.messages('Drafts')[0]!.raw!.toString()).toContain('report.pdf');

    store.requestSend(draft.id, now);
    await settle(sync);
    expect(smtp.mails).toHaveLength(1);
    expect(smtp.mails[0]!.data).toContain('filename=report.pdf');
    expect(smtp.mails[0]!.data).toContain(PDF.toString('base64').slice(0, 60));
    // The file was fetched from the forwarded message once.
    expect(imap.count('download INBOX 2')).toBe(1);
    // The sent message opens its file without the server.
    const sent = store.getMessage(listed('sent')[0]!.id)!;
    const file = store.getAttachment(sent.attachments[0]!.id)!;
    expect(Buffer.from(file.content!).equals(PDF)).toBe(true);
  });

  it('does not send a forward without a file that is gone', async () => {
    const uid = imap.add('INBOX', { subject: 'Report', body: withFile });
    const sync = createSync();
    await settle(sync);
    const draft = store.createDraft({ kind: 'forward', messageId: listed('inbox')[0]!.id }, now)!;
    const opened = store.openDraft(draft.id)!;
    store.saveDraft(draft.id, { ...opened, to: [bob], text: 'For you' }, now);
    imap.remove('INBOX', uid);
    store.requestSend(draft.id, now);
    await settle(sync);

    expect(smtp.mails).toHaveLength(0);
    expect(events).toContain(`refused:${draft.id}`);
    expect(store.getDraft(draft.id)!.sendError).toContain('report.pdf');
  });

  it('sends the pictures of the text and of the message it quotes', async () => {
    imap.add('INBOX', {
      subject: 'Picture',
      body: {
        type: 'multipart/related',
        children: [
          { type: 'text/html', content: '<p><img src="cid:theirs@x.example"></p>' },
          { type: 'image/png', content: Buffer.from('theirs'), id: '<theirs@x.example>' },
        ],
      },
    });
    const sync = createSync();
    await settle(sync);
    const draft = store.createDraft({ kind: 'reply', messageId: listed('inbox')[0]!.id }, now)!;
    store.addPicture(draft.id, 'mine@outlo', {
      name: 'mine.png',
      contentType: 'image/png',
      content: new Uint8Array(Buffer.from('mine')),
    });
    const opened = store.openDraft(draft.id)!;
    store.saveDraft(draft.id, { ...opened, text: '<p><img src="cid:mine@outlo"></p>' }, now);
    store.requestSend(draft.id, now);
    await settle(sync);

    const { data } = smtp.mails[0]!;
    expect(data).toContain('Content-ID: <mine@outlo>');
    expect(data).toContain('Content-ID: <theirs@x.example>');
    expect(data).toContain(Buffer.from('mine').toString('base64'));
    expect(data).toContain(Buffer.from('theirs').toString('base64'));
  });

  it('shows a message only once where the server files the sent copy itself', async () => {
    // Google stores what its server sends under Sent.
    smtp.onMail = (mail) => {
      const messageId = /^Message-ID: (.*)$/m.exec(headersOf(mail.data))![1]!;
      imap.add('Sent', { subject: 'Greetings', messageId, flags: ['\\Seen'] });
    };
    const sync = createSync({ imapHost: 'imap.gmail.com' });
    await settle(sync);
    const id = writeDraft();
    store.requestSend(id, now);
    await settle(sync);
    expect(imap.count('append Sent')).toBe(0);
    expect(listed('sent').map((entry) => entry.id)).toEqual([id]);
    now += 31 * SECOND;
    await settle(sync);
    expect(subjects('sent')).toEqual(['Greetings']);
    expect(imap.messages('Sent')).toHaveLength(1);
  });

  it('lets the sync bring the copy when the server files it later', async () => {
    const sync = createSync({ imapHost: 'imap.gmail.com' });
    await settle(sync);
    const id = writeDraft();
    store.requestSend(id, now);
    await settle(sync);
    expect(subjects('sent')).toEqual([]);
    imap.add('Sent', { subject: 'Greetings', flags: ['\\Seen'] });
    now += 31 * SECOND;
    await settle(sync);
    expect(subjects('sent')).toEqual(['Greetings']);
  });

  it('hands a message back with the reason when the server refuses it', async () => {
    smtp.mode = 'refuse';
    const sync = createSync();
    await settle(sync);
    const id = writeDraft();
    store.requestSend(id, now);
    await settle(sync);
    expect(events).toContain(`refused:${id}`);
    expect(store.getDraft(id)!.sendError).toContain('Message refused');
    expect(subjects('drafts')).toEqual(['Greetings']);
    expect(imap.messages('Sent')).toHaveLength(0);
  });

  it('says so when the server takes a message but not for all recipients', async () => {
    smtp.unknown = ['bob@x.example'];
    const sync = createSync();
    await settle(sync);
    const id = writeDraft({ cc: [bob], bcc: [{ name: 'Carl', address: 'carl@x.example' }] });
    store.requestSend(id, now);
    await settle(sync);
    // The message went to the others and is a sent message.
    expect(smtp.mails).toHaveLength(1);
    expect(smtp.mails[0]!.recipients).toEqual(['ann@x.example', 'carl@x.example']);
    expect(subjects('sent')).toEqual(['Greetings']);
    expect(events).toContain('incomplete:Greetings:bob@x.example');
    expect(events.filter((entry) => entry.startsWith('refused'))).toEqual([]);
  });

  it('hands a message back when the server knows none of its recipients', async () => {
    smtp.unknown = ['ann@x.example'];
    const sync = createSync();
    await settle(sync);
    const id = writeDraft();
    store.requestSend(id, now);
    await settle(sync);
    expect(smtp.mails).toHaveLength(0);
    expect(events).toContain(`refused:${id}`);
    expect(store.getDraft(id)!.sendError).toContain('No such user here');
    expect(events.filter((entry) => entry.startsWith('incomplete'))).toEqual([]);
  });

  it('tries again later when the server asks for it, or cannot be reached', async () => {
    smtp.mode = 'later';
    const sync = createSync();
    await settle(sync);
    imap.add('INBOX', { subject: 'Meanwhile' });
    const id = writeDraft();
    store.requestSend(id, now);
    now += 31 * SECOND;
    await settle(sync);
    // The message waits, and the mailbox is kept up to date all the same.
    expect(store.draftExists(id)).toBe(true);
    expect(sync.status().state).toBe('idle');
    expect(subjects('inbox')).toEqual(['Meanwhile']);

    await smtp.stop();
    now += 16 * SECOND;
    await settle(sync);
    expect(sync.status().state).toBe('idle');

    smtp.mode = 'take';
    await smtp.start();
    // The same sync asks for the settings again only after a restart: a new one here.
    const next = createSync();
    now += MINUTE;
    await settle(next);
    expect(smtp.mails).toHaveLength(1);
    expect(subjects('sent')).toEqual(['Greetings']);
  });

  it('does not send a message again when it is not known whether it went', async () => {
    smtp.mode = 'drop';
    const sync = createSync();
    await settle(sync);
    const id = writeDraft();
    store.requestSend(id, now);
    await settle(sync);
    expect(smtp.mails).toHaveLength(1);
    expect(store.draftExists(id)).toBe(true);

    smtp.mode = 'take';
    now += 16 * SECOND;
    await settle(sync);
    expect(smtp.mails).toHaveLength(1);
    expect(events).toContain(`refused:${id}`);
    expect(store.getDraft(id)!.sendError).toContain('not known whether it was sent');
  });

  it('does not send a message again while the server cannot say whether it has a copy', async () => {
    smtp.mode = 'drop';
    smtp.onMail = (mail) => {
      const messageId = /^Message-ID: (.*)$/m.exec(headersOf(mail.data))![1]!;
      imap.add('Sent', { subject: 'Greetings', messageId, flags: ['\\Seen'] });
    };
    const sync = createSync({ imapHost: 'imap.gmail.com' });
    await settle(sync);
    const id = writeDraft();
    store.requestSend(id, now);
    await settle(sync);
    expect(smtp.mails).toHaveLength(1);

    // The search for the copy fails. That does not mean there is none.
    smtp.mode = 'take';
    imap.fail = (command) => (command === 'search Sent message-id' ? refusal('Busy') : undefined);
    now += 16 * SECOND;
    await settle(sync);
    expect(smtp.mails).toHaveLength(1);
    expect(store.draftExists(id)).toBe(true);

    imap.fail = undefined;
    now += MINUTE;
    await settle(sync);
    expect(smtp.mails).toHaveLength(1);
    expect(store.draftExists(id)).toBe(false);
  });

  it('finds out from the sent copy whether a message went, where the server files one', async () => {
    smtp.mode = 'drop';
    const sync = createSync({ imapHost: 'imap.gmail.com' });
    await settle(sync);
    const lost = writeDraft({ subject: 'Lost' });
    store.requestSend(lost, now);
    await settle(sync);
    // It did not go: the server has no copy. So it is sent again.
    smtp.mode = 'take';
    now += 16 * SECOND;
    await settle(sync);
    expect(smtp.mails.map((mail) => /^Subject: (.*)$/m.exec(mail.data)![1])).toEqual([
      'Lost',
      'Lost',
    ]);

    // It did go: the server has the copy. So it is not sent again.
    smtp.mode = 'drop';
    smtp.onMail = (mail) => {
      const messageId = /^Message-ID: (.*)$/m.exec(headersOf(mail.data))![1]!;
      imap.add('Sent', { subject: 'Went', messageId, flags: ['\\Seen'] });
    };
    const went = writeDraft({ subject: 'Went' });
    store.requestSend(went, now);
    await settle(sync);
    smtp.mode = 'take';
    now += 16 * SECOND;
    await settle(sync);
    expect(smtp.mails).toHaveLength(3);
    expect(store.draftExists(went)).toBe(false);
    now += 31 * SECOND;
    await settle(sync);
    expect(subjects('sent')).toContain('Went');
    expect(subjects('sent').filter((subject) => subject === 'Went')).toHaveLength(1);
  });
});
