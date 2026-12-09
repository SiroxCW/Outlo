import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_SIGNATURES,
  type ListOptions,
  type MessageFilter,
  type MessageSort,
} from '@shared/api';
import { openDatabase } from '../db/database';
import { GROUP_KEYS, MailStore, SIGNATURE_GAP, type NewMessage } from './store';
import { indexStoredTexts, TEXT_INDEX_VERSION } from './text-index';

let db: DatabaseSync;
let store: MailStore;
let accountId: number;
let inbox: number;
let archive: number;

function message(overrides: Partial<NewMessage> = {}): NewMessage {
  return {
    accountId,
    folderId: inbox,
    threadId: null,
    subject: 'Quarterly report',
    preview: 'The numbers look better than last month.',
    from: { name: 'Anna Berg', address: 'anna.berg@bluepeak.example' },
    to: [{ name: 'Alex Morgan', address: 'alex@mailbox.example' }],
    cc: [],
    receivedAt: 1_000,
    isRead: false,
    isFlagged: false,
    isFocused: true,
    hasAttachments: false,
    importance: 'normal',
    ...overrides,
  };
}

function add(overrides: Partial<NewMessage> = {}): number {
  const id = store.insertMessage(message(overrides));
  store.recountFolders([overrides.folderId ?? inbox]);
  return id;
}

const folder = (id: number) => store.listFolders().find((entry) => entry.id === id)!;

beforeEach(() => {
  db = openDatabase(':memory:');
  store = new MailStore(db);
  accountId = store.insertAccount('demo', 'alex@mailbox.example', 'Alex Morgan', 0);
  const base = { accountId, parentId: null, isFavorite: false };
  inbox = store.insertFolder({ ...base, name: 'Inbox', role: 'inbox', sortOrder: 0 });
  archive = store.insertFolder({ ...base, name: 'Archive', role: 'archive', sortOrder: 1 });
});

describe('accounts and folders', () => {
  it('lists what was inserted, in sort order', () => {
    expect(store.listAccounts()).toEqual([
      {
        id: accountId,
        provider: 'demo',
        email: 'alex@mailbox.example',
        displayName: 'Alex Morgan',
      },
    ]);
    expect(store.listFolders().map((entry) => [entry.name, entry.role])).toEqual([
      ['Inbox', 'inbox'],
      ['Archive', 'archive'],
    ]);
  });

  it('removes folders and messages together with their account', () => {
    add();
    store.deleteAllAccounts();
    expect(store.listFolders()).toEqual([]);
    expect(store.search('quarterly', 10)).toEqual([]);
  });
});

describe('listMessages', () => {
  it('returns the newest messages first and the total', () => {
    const old = add({ receivedAt: 100 });
    const recent = add({ receivedAt: 300 });
    const middle = add({ receivedAt: 200 });
    const page = store.listMessages(inbox, 'all', 0, 10);
    expect(page.total).toBe(3);
    expect(page.messages.map((entry) => entry.id)).toEqual([recent, middle, old]);
  });

  it('cuts a window out of the list', () => {
    for (let index = 0; index < 10; index++) add({ receivedAt: index, subject: `m${index}` });
    const page = store.listMessages(inbox, 'all', 3, 4);
    expect(page.total).toBe(10);
    expect(page.offset).toBe(3);
    expect(page.messages.map((entry) => entry.subject)).toEqual(['m6', 'm5', 'm4', 'm3']);
  });

  it('keeps a stable order for messages with the same time', () => {
    const first = add({ receivedAt: 500 });
    const second = add({ receivedAt: 500 });
    expect(store.listMessages(inbox, 'all', 0, 10).messages.map((entry) => entry.id)).toEqual([
      second,
      first,
    ]);
  });

  it('separates Focused and Other, each with its own total', () => {
    add({ isFocused: true });
    add({ isFocused: false });
    add({ isFocused: false });
    expect(store.listMessages(inbox, 'focused', 0, 10).total).toBe(1);
    expect(store.listMessages(inbox, 'other', 0, 10).total).toBe(2);
    expect(store.listMessages(inbox, 'all', 0, 10).total).toBe(3);
  });

  it('only shows messages of the folder that was asked for', () => {
    add({ folderId: archive });
    expect(store.listMessages(inbox, 'all', 0, 10).messages).toEqual([]);
    expect(store.listMessages(archive, 'all', 0, 10).total).toBe(1);
  });

  it('maps all fields of a message', () => {
    const id = add({
      isFlagged: true,
      hasAttachments: true,
      importance: 'high',
      isRead: true,
      categories: ['Customers', 'Travel'],
    });
    expect(store.listMessages(inbox, 'all', 0, 1).messages[0]).toEqual({
      id,
      accountId,
      folderId: inbox,
      threadId: null,
      subject: 'Quarterly report',
      preview: 'The numbers look better than last month.',
      from: { name: 'Anna Berg', address: 'anna.berg@bluepeak.example' },
      to: [{ name: 'Alex Morgan', address: 'alex@mailbox.example' }],
      receivedAt: 1_000,
      isRead: true,
      isFlagged: true,
      isFocused: true,
      hasAttachments: true,
      importance: 'high',
      isDraft: false,
      categories: ['Customers', 'Travel'],
    });
  });
});

describe('getMessage', () => {
  it('returns null for a message that does not exist', () => {
    expect(store.getMessage(12345)).toBeNull();
  });

  it('has no body until one was saved', () => {
    const id = add({ cc: [{ name: 'Ben Dorn', address: 'ben@quillon.example' }] });
    const loaded = store.getMessage(id)!;
    expect(loaded.body).toBeNull();
    expect(loaded.attachments).toEqual([]);
    expect(loaded.cc).toEqual([{ name: 'Ben Dorn', address: 'ben@quillon.example' }]);
  });

  it('returns the saved body and attachments, and replaces them on a second save', () => {
    const id = add();
    const file = { name: 'a.pdf', contentType: 'application/pdf', size: 10, isInline: false };
    store.saveBody(id, { contentType: 'html', content: '<p>one</p>' }, [file, file]);
    store.saveBody(id, { contentType: 'text', content: 'two' }, [file]);
    const loaded = store.getMessage(id)!;
    expect(loaded.body).toEqual({ contentType: 'text', content: 'two' });
    expect(loaded.attachments).toHaveLength(1);
    expect(loaded.attachments[0]).toMatchObject(file);
  });
});

describe('setRead', () => {
  it('marks messages and keeps the unread counter of the folder right', () => {
    const a = add();
    const b = add();
    add();
    expect(folder(inbox).unreadCount).toBe(3);

    expect(store.setRead([a, b], true)).toEqual([inbox]);
    expect(folder(inbox).unreadCount).toBe(1);
    expect(store.getMessage(a)!.isRead).toBe(true);

    store.setRead([a], false);
    expect(folder(inbox).unreadCount).toBe(2);
  });

  it('does not count a message twice and reports nothing when nothing changed', () => {
    const a = add();
    store.setRead([a, a], true);
    expect(folder(inbox).unreadCount).toBe(0);
    expect(store.setRead([a], true)).toEqual([]);
    expect(folder(inbox).unreadCount).toBe(0);
  });

  it('handles messages from several folders and ignores unknown ones', () => {
    const a = add();
    const b = add({ folderId: archive });
    expect(store.setRead([a, b, 999], true).sort()).toEqual([inbox, archive].sort());
    expect(folder(inbox).unreadCount).toBe(0);
    expect(folder(archive).unreadCount).toBe(0);
  });

  it('queues nothing for mail without a provider', () => {
    const a = add();
    store.setRead([a], true);
    store.setFlagged([a], true);
    expect(store.hasOperations(accountId)).toBe(false);
  });
});

describe('moving', () => {
  it('moves messages within their account and keeps the counters right', () => {
    const a = add();
    const b = add({ isRead: true });
    expect(store.moveMessages([a, b], archive).sort()).toEqual([inbox, archive].sort());
    expect(folder(inbox)).toMatchObject({ totalCount: 0, unreadCount: 0 });
    expect(folder(archive)).toMatchObject({ totalCount: 2, unreadCount: 1 });
    expect(store.getMessage(a)!.folderId).toBe(archive);
    expect(store.hasOperations(accountId)).toBe(false);

    expect(store.moveToRole([a], 'inbox')).toEqual([archive, inbox]);
    expect(store.moveToRole([a], 'inbox')).toEqual([]);
    expect(store.moveToRole([a], 'junk')).toEqual([]);
  });

  it('does not move a message into the folder of another account', () => {
    const a = add();
    const other = store.insertAccount('demo', 'kim@mailbox.example', 'Kim', 1);
    const elsewhere = store.insertFolder({
      accountId: other,
      parentId: null,
      name: 'Inbox',
      role: 'inbox',
      sortOrder: 0,
      isFavorite: false,
    });
    expect(store.moveMessages([a], elsewhere)).toEqual([]);
    expect(store.getMessage(a)!.folderId).toBe(inbox);
  });

  it('puts only drafts into Drafts and only mail the user sent into Sent Items', () => {
    const base = { accountId, parentId: null, isFavorite: false, sortOrder: 2 };
    const drafts = store.insertFolder({ ...base, name: 'Drafts', role: 'drafts' });
    const sent = store.insertFolder({ ...base, name: 'Sent Items', role: 'sent' });
    const deleted = store.insertFolder({ ...base, name: 'Deleted Items', role: 'deleted' });
    const own = { name: 'Alex Morgan', address: 'ALEX@mailbox.example' };
    const received = add();
    const mine = add({ folderId: deleted, from: own });
    const draft = add({ folderId: deleted, from: own, isDraft: true });
    const where = (id: number) => store.getMessage(id)!.folderId;

    expect(store.moveMessages([received, mine], drafts)).toEqual([]);
    expect(store.moveMessages([received, mine, draft], drafts)).toEqual([deleted, drafts]);
    expect([where(received), where(mine), where(draft)]).toEqual([inbox, deleted, drafts]);
    expect(store.moveMessages([received, draft], sent)).toEqual([]);
    expect(store.moveMessages([received, mine], sent)).toEqual([deleted, sent]);
    expect([where(received), where(mine)]).toEqual([inbox, sent]);
    // Other folders take anything.
    expect(store.moveMessages([mine, draft], archive)).toEqual([sent, archive, drafts]);
  });
});

describe('setFlagged', () => {
  it('sets and clears the flag and reports the folder', () => {
    const a = add();
    expect(store.setFlagged([a], true)).toEqual([inbox]);
    expect(store.getMessage(a)!.isFlagged).toBe(true);
    expect(store.setFlagged([a], true)).toEqual([]);
    store.setFlagged([a], false);
    expect(store.getMessage(a)!.isFlagged).toBe(false);
  });
});

describe('categories', () => {
  const categoriesOf = (id: number) => store.getMessage(id)!.categories;
  const due = () =>
    store
      .listDueOperations(accountId, Infinity, 10)
      .map(({ kind, remoteId, value, before }) => ({ kind, remoteId, value, before }));

  beforeEach(() => {
    store.saveCategories(accountId, [
      { name: 'Customers', color: 'preset0' },
      { name: 'Travel', color: 'preset5' },
    ]);
  });

  it('keeps the categories of each account in the provider order and tells when they change', () => {
    const other = store.insertAccount('demo', 'b@x.example', 'B', 1);
    expect(store.saveCategories(other, [{ name: 'Zoo', color: 'none' }])).toBe(true);
    expect(store.listCategories()).toEqual([
      { accountId, name: 'Customers', color: 'preset0' },
      { accountId, name: 'Travel', color: 'preset5' },
      { accountId: other, name: 'Zoo', color: 'none' },
    ]);
    const same = [
      { name: 'Customers', color: 'preset0' as const },
      { name: 'Travel', color: 'preset5' as const },
    ];
    expect(store.saveCategories(accountId, same)).toBe(false);
    expect(store.saveCategories(accountId, [same[0]!, { ...same[1]!, color: 'preset6' }])).toBe(
      true,
    );
    expect(store.saveCategories(accountId, [same[1]!, same[0]!])).toBe(true);
    expect(store.saveCategories(accountId, [same[1]!])).toBe(true);
    expect(store.listCategories().map((entry) => entry.name)).toEqual(['Travel', 'Zoo']);
    // An account that goes takes its categories along.
    store.removeAccount(other);
    expect(store.listCategories().map((entry) => entry.name)).toEqual(['Travel']);
  });

  it('sets a category of the account in its spelling, takes one away and clears all', () => {
    const a = add();
    const b = add({ folderId: archive, categories: ['Customers'] });
    expect(store.setCategory([a, b], 'customers', true)).toEqual([inbox]);
    expect(categoriesOf(a)).toEqual(['Customers']);
    expect(store.setCategory([a], 'TRAVEL', true)).toEqual([inbox]);
    expect(categoriesOf(a)).toEqual(['Customers', 'Travel']);
    // Not a category of the account.
    expect(store.setCategory([a], 'Unknown', true)).toEqual([]);
    expect(store.setCategory([a, b], 'customers', false)).toEqual([inbox, archive]);
    expect(categoriesOf(a)).toEqual(['Travel']);
    expect(categoriesOf(b)).toEqual([]);
    // One the account does not have any more can still be taken away.
    const c = add({ categories: ['Gone', 'Travel'] });
    expect(store.clearCategories([a, b, c])).toEqual([inbox]);
    expect([categoriesOf(a), categoriesOf(c)]).toEqual([[], []]);
    // Mail of the demo has no provider to tell.
    expect(due()).toEqual([]);
  });

  it('queues changes of mail of a provider and puts back what it had when one is refused', () => {
    const a = add({ categories: ['Travel'] });
    db.prepare('UPDATE messages SET remote_id = ? WHERE id = ?').run('remote-a', a);
    store.setCategory([a], 'Customers', true);
    store.setCategory([a], 'Travel', false);
    expect(due()).toEqual([
      {
        kind: 'categories',
        remoteId: 'remote-a',
        value: '["Customers"]',
        before: '["Travel"]',
      },
    ]);
    const [operation] = store.listDueOperations(accountId, Infinity, 10);
    expect(store.undoOperation(operation!)).toEqual([inbox]);
    expect(categoriesOf(a)).toEqual(['Travel']);
    expect(due()).toEqual([]);
  });
});

describe('search', () => {
  it('finds messages by subject, sender name, address and preview', () => {
    const report = add({ subject: 'Quarterly report' });
    const dinner = add({
      subject: 'Dinner on Saturday?',
      from: { name: 'Mira Falk', address: 'mira@quillon.example' },
      preview: 'Shall we try the new place?',
    });
    const ids = (query: string) => store.search(query, 10).map((entry) => entry.id);
    expect(ids('quarterly')).toEqual([report]);
    expect(ids('mira')).toEqual([dinner]);
    expect(ids('quillon.example')).toEqual([dinner]);
    expect(ids('new place')).toEqual([dinner]);
  });

  it('matches the beginning of words and needs every word', () => {
    const id = add({ subject: 'Budget review for next year' });
    expect(store.search('budg rev', 10).map((entry) => entry.id)).toEqual([id]);
    expect(store.search('budget holiday', 10)).toEqual([]);
  });

  it('ignores accents and case', () => {
    const id = add({ subject: 'Café in Zürich' });
    expect(store.search('CAFE zurich', 10).map((entry) => entry.id)).toEqual([id]);
  });

  it('returns the newest matches first and respects the limit', () => {
    for (let index = 0; index < 5; index++) add({ receivedAt: index, subject: `Invoice ${index}` });
    const found = store.search('invoice', 3);
    expect(found.map((entry) => entry.subject)).toEqual(['Invoice 4', 'Invoice 3', 'Invoice 2']);
  });

  it('survives input full of search syntax', () => {
    add();
    expect(() => store.search('"*" OR NEAR( subject: -- ^', 10)).not.toThrow();
    expect(store.search('""', 10)).toEqual([]);
  });
});

describe('search in the text of messages', () => {
  const ids = (query: string) => store.search(query, 10).map((entry) => entry.id);
  const html = (content: string) => ({ contentType: 'html', content }) as const;

  it('finds a message by a word that only its text contains, once the text is stored', () => {
    const id = add();
    expect(ids('pineapple')).toEqual([]);
    store.saveBody(
      id,
      html('<p>Bring a <b>pine</b>apple, please.</p><style>.hidden{}</style>'),
      [],
    );
    expect(ids('pineapple')).toEqual([id]);
    expect(ids('hidden')).toEqual([]);
  });

  it('lets each word match another part of the message', () => {
    const id = add({ from: { name: 'Mira Falk', address: 'mira@quillon.example' } });
    add({ subject: 'Invoice' });
    store.saveBody(id, html('<p>The invoice is attached.</p>'), []);
    expect(ids('mira invoice')).toEqual([id]);
    expect(ids('mira holiday')).toEqual([]);
  });

  it('lists a message once, also when it matches in the header and in the text', () => {
    const id = add({ subject: 'Invoice' });
    store.saveBody(id, html('<p>Invoice attached</p>'), []);
    expect(ids('invoice')).toEqual([id]);
  });

  it('forgets the old words when the text is replaced or deleted', () => {
    const id = add();
    store.saveBody(id, html('<p>pineapple</p>'), []);
    store.saveBody(id, { contentType: 'text', content: 'mango' }, []);
    expect(ids('pineapple')).toEqual([]);
    expect(ids('mango')).toEqual([id]);

    db.prepare('DELETE FROM message_bodies WHERE message_id = ?').run(id);
    expect(ids('mango')).toEqual([]);
  });

  it('forgets the words together with the message', () => {
    const id = add();
    store.saveBody(id, html('<p>pineapple</p>'), []);
    store.deleteAllAccounts();
    const other = store.insertAccount('demo', 'b@x.example', 'B', 0);
    const folderId = store.insertFolder({
      accountId: other,
      parentId: null,
      isFavorite: false,
      name: 'Inbox',
      role: 'inbox',
      sortOrder: 0,
    });
    // The new message may get the ID of the deleted one. It must not inherit its words.
    const fresh = store.insertMessage(message({ accountId: other, folderId }));
    expect(fresh).toBe(id);
    expect(ids('pineapple')).toEqual([]);
  });
});

describe('texts kept offline', () => {
  const DAY = 86_400_000;
  const ids = (query: string) => store.search(query, 10).map((entry) => entry.id);
  const picture = new Uint8Array([137, 80, 78, 71]);
  let graphAccount: number;
  let graphInbox: number;

  beforeEach(() => {
    graphAccount = store.insertAccount('graph', 'me@remote.example', 'Me', 1);
    const base = { accountId: graphAccount, parentId: null, isFavorite: false };
    graphInbox = store.insertFolder({ ...base, name: 'Inbox', role: 'inbox', sortOrder: 0 });
    store.insertFolder({ ...base, name: 'Drafts', role: 'drafts', sortOrder: 1 });
  });

  // A message of the provider with its text, a picture inside it and a file.
  function fetched(word: string, daysAgo: number, overrides: Partial<NewMessage> = {}): number {
    const id = add({
      accountId: graphAccount,
      folderId: graphInbox,
      receivedAt: 1_000 * DAY - daysAgo * DAY,
      ...overrides,
    });
    db.prepare('UPDATE messages SET remote_id = ? WHERE id = ?').run(`remote-${id}`, id);
    store.saveBody(id, { contentType: 'html', content: `<p>${word}</p><img src="cid:logo">` }, [
      {
        remoteId: `logo-${id}`,
        name: 'logo.png',
        contentType: 'image/png',
        size: 4,
        isInline: true,
        contentId: 'logo',
        content: picture,
      },
      {
        remoteId: `file-${id}`,
        name: 'a.pdf',
        contentType: 'application/pdf',
        size: 9,
        isInline: false,
      },
    ]);
    return id;
  }
  const kept = (id: number) => ({
    text: store.getBodyContent(id) !== null,
    attachments: (
      db.prepare('SELECT count(*) AS n FROM attachments WHERE message_id = ?').get(id) as {
        n: number;
      }
    ).n,
  });

  it('forgets the texts of older mail with their attachments and words, as if never fetched', () => {
    const old = fetched('quince', 400);
    const recent = fetched('pomegranate', 10);
    expect(store.dropTextsBefore(1_000 * DAY - 30 * DAY)).toBe(1);

    expect(kept(old)).toEqual({ text: false, attachments: 0 });
    expect(ids('quince')).toEqual([]);
    expect(store.listMessagesWithoutBody(graphAccount, 0, 10).map((entry) => entry.id)).toEqual([
      old,
    ]);
    expect(kept(recent)).toEqual({ text: true, attachments: 2 });
    expect(ids('pomegranate')).toEqual([recent]);
    // The header stays, and with it what search finds there.
    expect(store.getMessage(old)).toMatchObject({ subject: 'Quarterly report', body: null });
    expect(store.dropTextsBefore(1_000 * DAY - 30 * DAY)).toBe(0);
  });

  it('keeps drafts, the messages they answer, and mail without a provider', () => {
    const answered = fetched('quince', 400);
    const reply = store.createDraft({ kind: 'reply', messageId: answered }, 1_000)!.id;
    // A draft from the server, which the user has not opened here.
    const serverDraft = fetched('outline', 400, { isDraft: true });
    const demo = add({ receivedAt: 1_000 });
    db.prepare('UPDATE messages SET remote_id = ? WHERE id = ?').run('invented-1', demo);
    store.saveBody(demo, { contentType: 'text', content: 'invented' }, []);
    const local = add({ accountId: graphAccount, folderId: graphInbox, receivedAt: 1_000 });
    store.saveBody(local, { contentType: 'text', content: 'not sent yet' }, []);

    expect(store.dropTextsBefore(1_000 * DAY)).toBe(0);
    expect(kept(answered).text).toBe(true);
    expect(store.getMessage(reply)?.body).not.toBeNull();
    expect(kept(serverDraft)).toEqual({ text: true, attachments: 2 });
    expect(kept(demo).text).toBe(true);
    expect(kept(local).text).toBe(true);
  });

  it('gives the room back to the disk', () => {
    for (let n = 0; n < 50; n++) fetched(`word${n} ${'x'.repeat(20_000)}`, 400);
    const pages = () =>
      (db.prepare('PRAGMA page_count').get() as { page_count: number }).page_count;
    const before = pages();
    store.dropTextsBefore(1_000 * DAY);
    store.compact();
    expect(pages()).toBeLessThan(before / 2);
    expect(ids('word7')).toEqual([]);
  });
});

describe('indexStoredTexts', () => {
  const ids = (query: string) => store.search(query, 10).map((entry) => entry.id);

  it('indexes texts stored before, in batches, and only once per version', async () => {
    const stored = Array.from({ length: 250 }, () => add());
    for (const id of stored) {
      db.prepare("INSERT INTO message_bodies VALUES (?, 'text', 'kiwi')").run(id);
    }
    expect(ids('kiwi')).toEqual([]);

    await indexStoredTexts(store, () => false);
    expect(store.search('kiwi', 500)).toHaveLength(250);
    expect(store.getSetting('search.textVersion')).toBe(TEXT_INDEX_VERSION);

    // Done is done: a text that is somehow missing from the index stays missing.
    store.clearTextIndex();
    await indexStoredTexts(store, () => false);
    expect(ids('kiwi')).toEqual([]);
  });

  it('starts from nothing for a new version, without doubling what is there', async () => {
    const id = add();
    store.saveBody(id, { contentType: 'text', content: 'kiwi' }, []);
    store.setSetting('search.textVersion', '0');
    await indexStoredTexts(store, () => false);
    expect(ids('kiwi')).toEqual([id]);
    const rows = db.prepare("SELECT rowid FROM message_text_fts WHERE text MATCH 'kiwi'").all();
    expect(rows).toHaveLength(1);
  });

  it('stops when the core closes', async () => {
    add();
    db.prepare("INSERT INTO message_bodies VALUES (1, 'text', 'kiwi')").run();
    await indexStoredTexts(store, () => true);
    expect(store.getSetting('search.textVersion')).toBeNull();
  });
});

describe('settings', () => {
  it('stores, overwrites and reads values', () => {
    expect(store.getSetting('theme')).toBeNull();
    store.setSetting('theme', 'dark');
    store.setSetting('theme', 'light');
    expect(store.getSetting('theme')).toBe('light');
  });
});

describe('countByTime', () => {
  it('counts the messages of each time span', () => {
    for (const receivedAt of [950, 900, 600, 550, 500, 100]) add({ receivedAt });
    expect(store.countByTime(inbox, 'all', [900, 500, 200])).toEqual([2, 3, 0, 1]);
  });

  it('respects the filter and returns one total without boundaries', () => {
    add({ receivedAt: 10, isFocused: false });
    add({ receivedAt: 20 });
    expect(store.countByTime(inbox, 'other', [15])).toEqual([0, 1]);
    expect(store.countByTime(inbox, 'all', [])).toEqual([2]);
  });
});

describe('filters', () => {
  const ids = (options: ListOptions, filter: MessageFilter = 'all') =>
    store.listMessages(inbox, filter, 0, 50, options).messages.map((entry) => entry.id);
  const toSam = [{ name: 'Sam', address: 'sam@x.example' }];

  it('leaves in only what the filter asks for, and counts the same', () => {
    const unread = add({ to: toSam });
    const flagged = add({ isRead: true, isFlagged: true, to: toSam });
    const withFiles = add({ isRead: true, hasAttachments: true, to: toSam });
    // "To me" is the To line, whatever the case of the address. A copy does not count.
    const toMe = add({ isRead: true, to: [{ name: 'Alex', address: 'ALEX@Mailbox.example' }] });
    add({ isRead: true, to: toSam, cc: [{ name: 'Alex', address: 'alex@mailbox.example' }] });

    expect(ids({ show: 'unread' })).toEqual([unread]);
    expect(ids({ show: 'flagged' })).toEqual([flagged]);
    expect(ids({ show: 'hasFiles' })).toEqual([withFiles]);
    expect(ids({ show: 'toMe' })).toEqual([toMe]);
    expect(ids({ show: 'all' })).toHaveLength(5);
    expect(store.listMessages(inbox, 'all', 0, 50, { show: 'unread' }).total).toBe(1);
    expect(store.countByTime(inbox, 'all', [], { show: 'flagged' })).toEqual([1]);
  });

  it('works together with Focused and Other', () => {
    add({ isFocused: false });
    const otherRead = add({ isFocused: false, isRead: true, isFlagged: true });
    add({ isFocused: true, isFlagged: true });
    expect(ids({ show: 'flagged' }, 'other')).toEqual([otherRead]);
  });

  it('keeps the open message, but only in its own folder', () => {
    const open = add({ isRead: true, receivedAt: 200 });
    const unread = add({ receivedAt: 100 });
    const elsewhere = add({ folderId: archive, isRead: true });
    expect(ids({ show: 'unread', keepId: open })).toEqual([open, unread]);
    expect(store.countByTime(inbox, 'all', [150], { show: 'unread', keepId: open })).toEqual([
      1, 1,
    ]);
    expect(ids({ show: 'unread', keepId: elsewhere })).toEqual([unread]);
    // Without a filter there is nothing to keep, and the message is not listed twice.
    expect(ids({ keepId: open })).toEqual([open, unread]);
  });
});

describe('sorting', () => {
  const list = (sort: MessageSort) => store.listMessages(inbox, 'all', 0, 50, { sort }).messages;

  it('sorts by date both ways', () => {
    const old = add({ receivedAt: 100 });
    const recent = add({ receivedAt: 300 });
    const sort = { field: 'date', descending: false } as const;
    expect(list(sort).map((entry) => entry.id)).toEqual([old, recent]);
    expect(store.countByGroup(inbox, 'all', { sort })).toEqual([]);
  });

  it('groups by sender without regard to case, newest first inside a group', () => {
    add({ from: { name: 'bert', address: 'b@x.example' }, receivedAt: 100 });
    add({ from: { name: 'Anna', address: 'a@x.example' }, receivedAt: 100 });
    add({ from: { name: '', address: 'carl@x.example' }, receivedAt: 100 });
    add({ from: { name: 'anna', address: 'a2@x.example' }, receivedAt: 300 });
    const sort = { field: 'from', descending: false } as const;

    const groups = store.countByGroup(inbox, 'all', { sort });
    expect(groups.map((group) => [group.value.toLowerCase(), group.count])).toEqual([
      ['anna', 2],
      ['bert', 1],
      ['carl@x.example', 1],
    ]);
    expect(list(sort).map((entry) => entry.from.address)).toEqual([
      'a2@x.example',
      'a@x.example',
      'b@x.example',
      'carl@x.example',
    ]);
    const reversed = { field: 'from', descending: true } as const;
    expect(store.countByGroup(inbox, 'all', { sort: reversed })[0]?.value).toBe('carl@x.example');
    expect(list(reversed)[0]?.from.address).toBe('carl@x.example');
  });

  it('groups by subject, importance and flag in the order of the list', () => {
    add({ subject: 'Budget', importance: 'low' });
    add({ subject: 'agenda', importance: 'high', isFlagged: true });
    add({ subject: 'Agenda', importance: 'normal' });

    expect(
      store.countByGroup(inbox, 'all', { sort: { field: 'subject', descending: false } }),
    ).toMatchObject([{ count: 2 }, { value: 'Budget', count: 1 }]);
    const importance = { field: 'importance', descending: true } as const;
    expect(store.countByGroup(inbox, 'all', { sort: importance })).toEqual([
      { value: 'high', count: 1 },
      { value: 'normal', count: 1 },
      { value: 'low', count: 1 },
    ]);
    expect(list(importance).map((entry) => entry.importance)).toEqual(['high', 'normal', 'low']);
    expect(store.countByGroup(inbox, 'all', { sort: { field: 'flag', descending: true } })).toEqual(
      [
        { value: 'flagged', count: 1 },
        { value: 'unflagged', count: 2 },
      ],
    );
  });

  it('reads lists sorted by sender or subject from an index', () => {
    for (const [field, index] of [
      ['from', 'messages_by_folder_sender'],
      ['subject', 'messages_by_folder_subject'],
    ] as const) {
      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT m.id FROM messages m WHERE m.folder_id = ?
           ORDER BY ${GROUP_KEYS[field]} ASC, m.received_at DESC, m.id DESC LIMIT 100 OFFSET 5000`,
        )
        .all(inbox);
      expect(plan.map((row) => row.detail).join(' ')).toContain(index);
    }
  });

  it('counts the groups of a filtered list only', () => {
    add({ subject: 'Read', isRead: true });
    add({ subject: 'Unread' });
    const options = { show: 'unread', sort: { field: 'subject', descending: false } } as const;
    expect(store.countByGroup(inbox, 'all', options)).toEqual([{ value: 'Unread', count: 1 }]);
  });
});

describe('conversations', () => {
  const grouped = { conversations: true } as const;
  const list = (options: ListOptions = grouped, filter: MessageFilter = 'all') =>
    store.listMessages(inbox, filter, 0, 50, options);
  const ids = (options?: ListOptions, filter?: MessageFilter) =>
    list(options, filter).messages.map((entry) => entry.id);
  let sent: number;
  let deleted: number;
  let junk: number;

  beforeEach(() => {
    const base = { accountId, parentId: null, isFavorite: false, sortOrder: 2 };
    sent = store.insertFolder({ ...base, name: 'Sent Items', role: 'sent' });
    deleted = store.insertFolder({ ...base, name: 'Deleted Items', role: 'deleted' });
    junk = store.insertFolder({ ...base, name: 'Junk Email', role: 'junk' });
  });

  it('shows each conversation once, as its newest message in the folder', () => {
    const thread = store.insertThread(accountId);
    const first = add({ threadId: thread, receivedAt: 100 });
    const answer = add({ threadId: thread, receivedAt: 300 });
    const alone = add({ threadId: null, receivedAt: 200 });
    const other = add({ threadId: store.insertThread(accountId), receivedAt: 50 });
    // A newer message of the conversation in another folder does not take the place.
    add({ threadId: thread, folderId: sent, receivedAt: 400 });

    expect(ids()).toEqual([answer, alone, other]);
    expect(list().total).toBe(3);
    expect(store.countByTime(inbox, 'all', [250], grouped)).toEqual([1, 2]);
    expect(ids({})).toEqual([answer, alone, first, other]);
    // Only a list sorted by date is grouped, as in Outlook.
    const bySender = { ...grouped, sort: { field: 'from', descending: false } } as const;
    expect(list(bySender).messages).toHaveLength(4);
    expect(list(bySender).messages[0]?.conversation).toBeUndefined();
  });

  it('picks the newest message that passes the tab and the filter', () => {
    const thread = store.insertThread(accountId);
    const unread = add({ threadId: thread, receivedAt: 100 });
    const read = add({ threadId: thread, receivedAt: 200, isRead: true });
    const other = add({ threadId: thread, receivedAt: 300, isFocused: false, isRead: true });
    expect(ids({ ...grouped, show: 'unread' })).toEqual([unread]);
    expect(ids(grouped, 'focused')).toEqual([read]);
    expect(ids(grouped, 'other')).toEqual([other]);
    // The open message keeps its conversation in the list after it was read.
    store.setRead([unread], true);
    expect(ids({ ...grouped, show: 'unread' })).toEqual([]);
    expect(ids({ ...grouped, show: 'unread', keepId: unread })).toEqual([unread]);
    expect(list({ ...grouped, show: 'unread', keepId: unread }).total).toBe(1);
    expect(list({ ...grouped, show: 'flagged' }).total).toBe(0);
  });

  it('sums up the conversation for the row', () => {
    const thread = store.insertThread(accountId);
    const anna = { name: 'Anna Berg', address: 'anna@x.example' };
    add({
      threadId: thread,
      receivedAt: 100,
      from: anna,
      isRead: true,
      hasAttachments: true,
      categories: ['Blue'],
    });
    add({
      threadId: thread,
      receivedAt: 200,
      from: { name: 'Ben', address: 'ben@x.example' },
      categories: ['Travel'],
    });
    add({
      threadId: thread,
      receivedAt: 300,
      from: { ...anna, address: 'ANNA@x.example' },
      categories: ['travel', 'Red'],
    });
    add({
      threadId: thread,
      folderId: sent,
      receivedAt: 250,
      isRead: false,
      isFlagged: true,
      categories: ['Green'],
    });
    // Deleted Items and Junk stay out of the conversation in the inbox.
    add({ threadId: thread, folderId: deleted, receivedAt: 500, isRead: false, categories: ['X'] });
    add({ threadId: thread, folderId: junk, receivedAt: 600, hasAttachments: true });

    expect(list().messages[0]?.conversation).toEqual({
      size: 4,
      unreadCount: 2,
      isFlagged: true,
      hasAttachments: true,
      // Those of the newest messages first, each once whatever its case.
      categories: ['travel', 'Red', 'Green', 'Blue'],
      // Newest first, each address once whatever its case.
      senders: [
        { name: 'Anna Berg', address: 'ANNA@x.example' },
        { name: 'Anna Berg', address: 'anna.berg@bluepeak.example' },
        { name: 'Ben', address: 'ben@x.example' },
      ],
      hasDraft: false,
    });
    // In Deleted Items the deleted message is part of it.
    const inDeleted = store.listMessages(deleted, 'all', 0, 10, grouped).messages[0];
    expect(inDeleted?.conversation?.size).toBe(5);
  });

  it('describes a message without a conversation by itself', () => {
    add({ threadId: null, isRead: false, isFlagged: true, categories: ['Red'] });
    expect(list().messages[0]?.conversation).toEqual({
      size: 1,
      unreadCount: 1,
      isFlagged: true,
      hasAttachments: false,
      categories: ['Red'],
      senders: [{ name: 'Anna Berg', address: 'anna.berg@bluepeak.example' }],
      hasDraft: false,
    });
  });

  it('returns the whole conversation, newest first', () => {
    const thread = store.insertThread(accountId);
    const first = add({ threadId: thread, receivedAt: 100 });
    const reply = add({ threadId: thread, folderId: sent, receivedAt: 200 });
    const binned = add({ threadId: thread, folderId: deleted, receivedAt: 300 });
    const alone = add({ threadId: null });
    const ofConversation = (id: number, folderId = inbox) =>
      store.getConversation(id, folderId).map((entry) => entry.id);

    expect(ofConversation(first)).toEqual([reply, first]);
    expect(ofConversation(binned, deleted)).toEqual([binned, reply, first]);
    expect(ofConversation(alone)).toEqual([alone]);
    expect(ofConversation(9_999)).toEqual([]);
  });

  it('finds what picked rows stand for: their conversations in the folder, or as the row counts', () => {
    const thread = store.insertThread(accountId);
    const first = add({ threadId: thread, receivedAt: 100 });
    const answer = add({ threadId: thread, receivedAt: 300 });
    const reply = add({ threadId: thread, folderId: sent, receivedAt: 200 });
    const binned = add({ threadId: thread, folderId: deleted, receivedAt: 400 });
    const spam = add({ threadId: thread, folderId: junk, receivedAt: 500 });
    const other = store.insertThread(accountId);
    const second = add({ threadId: other });
    const secondAnswer = add({ threadId: other });
    const alone = add({ threadId: null });
    add({ threadId: store.insertThread(accountId) });
    const of = (ids: number[], beyondFolder = false) =>
      store.conversationsOf(ids, beyondFolder).sort((a, b) => a - b);

    expect(of([answer])).toEqual([first, answer]);
    expect(of([answer], true)).toEqual([first, answer, reply]);
    // From Deleted Items the conversation is the one shown there.
    expect(of([binned])).toEqual([binned]);
    expect(of([binned], true)).toEqual([first, answer, reply, binned]);
    expect(of([spam], true)).toEqual([first, answer, reply, spam]);
    expect(of([answer, second, alone, 9_999])).toEqual([
      first,
      answer,
      second,
      secondAnswer,
      alone,
    ]);
    expect(of([])).toEqual([]);
  });

  it('finds the newer message of a conversation through an index', () => {
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT m.id FROM messages m WHERE m.folder_id = ? AND NOT EXISTS (
           SELECT 1 FROM messages n WHERE n.folder_id = m.folder_id AND n.thread_id = m.thread_id
             AND (n.received_at > m.received_at OR (n.received_at = m.received_at AND n.id > m.id)))
         ORDER BY m.received_at DESC LIMIT 100`,
      )
      .all(inbox);
    expect(plan.map((row) => row.detail).join(' ')).toContain('messages_by_folder_thread');
  });
});

describe('all inboxes', () => {
  let secondAccount: number;
  let secondInbox: number;
  let secondSent: number;
  let secondDeleted: number;

  beforeEach(() => {
    secondAccount = store.insertAccount('demo', 'alex@work.example', 'Alex Work', 1);
    const base = { accountId: secondAccount, parentId: null, isFavorite: false };
    secondInbox = store.insertFolder({ ...base, name: 'Inbox', role: 'inbox', sortOrder: 0 });
    secondSent = store.insertFolder({ ...base, name: 'Sent Items', role: 'sent', sortOrder: 1 });
    secondDeleted = store.insertFolder({
      ...base,
      name: 'Deleted Items',
      role: 'deleted',
      sortOrder: 2,
    });
  });

  it('combines messages from every inbox in time order and leaves other folders out', () => {
    const first = add({ receivedAt: 100 });
    const middle = add({ accountId: secondAccount, folderId: secondInbox, receivedAt: 200 });
    const newest = add({ receivedAt: 300 });
    add({ folderId: archive, receivedAt: 400 });
    add({ accountId: secondAccount, folderId: secondSent, receivedAt: 500 });

    const page = store.listMessages('inbox', 'all', 0, 10);
    expect(page.total).toBe(3);
    expect(page.messages.map((entry) => entry.id)).toEqual([newest, middle, first]);
    expect(store.countByTime('inbox', 'all', [250, 150])).toEqual([1, 1, 1]);
  });

  it('applies Focused, Other, filters, keepId and grouping across accounts', () => {
    const focusedFirst = add({
      receivedAt: 100,
      isFocused: true,
      from: { name: 'Anna', address: 'anna@x.example' },
      to: [{ name: 'Alex', address: 'alex@mailbox.example' }],
    });
    const otherSecond = add({
      accountId: secondAccount,
      folderId: secondInbox,
      receivedAt: 200,
      isFocused: false,
      isRead: true,
      from: { name: 'Ben', address: 'ben@x.example' },
      to: [{ name: 'Alex Work', address: 'alex@work.example' }],
    });
    const focusedSecond = add({
      accountId: secondAccount,
      folderId: secondInbox,
      receivedAt: 300,
      isFocused: true,
      isRead: true,
      from: { name: 'anna', address: 'anna2@x.example' },
      to: [{ name: 'Someone', address: 'other@x.example' }],
    });
    const inArchive = add({ folderId: archive, isRead: true, receivedAt: 400 });

    expect(store.listMessages('inbox', 'focused', 0, 10).messages.map((entry) => entry.id)).toEqual(
      [focusedSecond, focusedFirst],
    );
    expect(store.listMessages('inbox', 'other', 0, 10).messages.map((entry) => entry.id)).toEqual([
      otherSecond,
    ]);
    // "To me" checks each message against the address of its own account.
    expect(
      store.listMessages('inbox', 'all', 0, 10, { show: 'toMe' }).messages.map((entry) => entry.id),
    ).toEqual([otherSecond, focusedFirst]);
    expect(
      store
        .listMessages('inbox', 'all', 0, 10, { show: 'unread', keepId: focusedSecond })
        .messages.map((entry) => entry.id),
    ).toEqual([focusedSecond, focusedFirst]);
    expect(
      store
        .listMessages('inbox', 'all', 0, 10, { show: 'unread', keepId: inArchive })
        .messages.map((entry) => entry.id),
    ).toEqual([focusedFirst]);

    const bySender = { sort: { field: 'from', descending: false } } as const;
    expect(
      store
        .countByGroup('inbox', 'all', bySender)
        .map((group) => [group.value.toLowerCase(), group.count]),
    ).toEqual([
      ['anna', 2],
      ['ben', 1],
    ]);
    expect(
      store.listMessages('inbox', 'all', 0, 10, bySender).messages.map((entry) => entry.id),
    ).toEqual([focusedSecond, focusedFirst, otherSecond]);
  });

  it('groups conversations across accounts and counts unread messages in inboxes only', () => {
    const thread1 = store.insertThread(accountId);
    const thread2 = store.insertThread(secondAccount);
    add({ threadId: thread1, receivedAt: 100, isRead: false });
    const head1 = add({ threadId: thread1, receivedAt: 300, isRead: true });
    const head2 = add({
      accountId: secondAccount,
      folderId: secondInbox,
      threadId: thread2,
      receivedAt: 200,
      isRead: true,
    });
    add({
      accountId: secondAccount,
      folderId: secondSent,
      threadId: thread2,
      receivedAt: 400,
      isRead: false,
      isFlagged: true,
    });
    add({
      accountId: secondAccount,
      folderId: secondDeleted,
      threadId: thread2,
      receivedAt: 500,
      isRead: false,
    });

    const page = store.listMessages('inbox', 'all', 0, 10, { conversations: true });
    expect(page.total).toBe(2);
    expect(page.messages.map((entry) => entry.id)).toEqual([head1, head2]);
    expect(page.messages[0]?.conversation).toMatchObject({ size: 2, unreadCount: 1 });
    expect(page.messages[1]?.conversation).toMatchObject({
      size: 2,
      unreadCount: 0,
      isFlagged: true,
    });
    expect(store.countByTime('inbox', 'all', [250], { conversations: true })).toEqual([1, 1]);
  });

  it('returns an empty list when no inbox exists', () => {
    store.deleteAllAccounts();
    expect(store.listMessages('inbox', 'all', 0, 10)).toEqual({
      total: 0,
      offset: 0,
      messages: [],
    });
    expect(store.countByTime('inbox', 'all', [100])).toEqual([0, 0]);
    expect(
      store.countByGroup('inbox', 'all', { sort: { field: 'from', descending: false } }),
    ).toEqual([]);
  });
});

describe('signatures', () => {
  it('adds, changes and removes signatures, by account and name', () => {
    const other = store.insertAccount('demo', 'sam@mailbox.example', 'Sam Reed', 1);
    const work = store.saveSignature({ accountId, name: 'Work', html: '<p>W</p>' }, 7)!;
    const home = store.saveSignature({ accountId, name: 'home', html: '<p>H</p>' }, 8)!;
    const sam = store.saveSignature({ accountId: other, name: 'Sam', html: '<p>S</p>' })!;
    const entry = (id: number, name: string, html: string, owner = accountId) => ({
      id,
      accountId: owner,
      name,
      html,
      forNew: false,
      forReplies: false,
    });
    // By name, whether written large or small.
    expect(store.listSignatures()).toEqual([
      entry(home, 'home', '<p>H</p>'),
      entry(work, 'Work', '<p>W</p>'),
      entry(sam, 'Sam', '<p>S</p>', other),
    ]);

    expect(store.saveSignature({ id: work, accountId, name: 'Office', html: '<p>W2</p>' })).toBe(
      work,
    );
    // A signature is changed only through its own account.
    expect(store.saveSignature({ id: sam, accountId, name: 'Taken', html: '' })).toBeNull();
    expect(store.saveSignature({ id: 999, accountId, name: 'Gone', html: '' })).toBeNull();
    store.deleteSignature(home);
    expect(store.listSignatures()).toEqual([
      entry(work, 'Office', '<p>W2</p>'),
      entry(sam, 'Sam', '<p>S</p>', other),
    ]);

    store.removeAccount(other);
    expect(store.listSignatures().map((signature) => signature.id)).toEqual([work]);
  });

  it('keeps one signature for new mail and one for replies per account', () => {
    const other = store.insertAccount('demo', 'sam@mailbox.example', 'Sam Reed', 1);
    const first = store.saveSignature({ accountId, name: 'A', html: '' })!;
    const second = store.saveSignature({ accountId, name: 'B', html: '' })!;
    const sam = store.saveSignature({ accountId: other, name: 'C', html: '' })!;
    store.setSignatureDefaults(other, sam, sam);
    const defaults = () =>
      store.listSignatures().map(({ id, forNew, forReplies }) => ({ id, forNew, forReplies }));

    store.setSignatureDefaults(accountId, first, first);
    store.setSignatureDefaults(accountId, second, first);
    expect(defaults()).toEqual([
      { id: first, forNew: false, forReplies: true },
      { id: second, forNew: true, forReplies: false },
      { id: sam, forNew: true, forReplies: true },
    ]);
    // Another account's signature counts as none.
    store.setSignatureDefaults(accountId, null, sam);
    expect(defaults()).toEqual([
      { id: first, forNew: false, forReplies: false },
      { id: second, forNew: false, forReplies: false },
      { id: sam, forNew: true, forReplies: true },
    ]);
  });

  it('refuses signatures for accounts in web mode, gone ones, and beyond the most', () => {
    const web = store.insertAccount('web', 'sam@mailbox.example', 'Sam Reed', 1);
    expect(store.saveSignature({ accountId: web, name: 'A', html: '' })).toBeNull();
    expect(store.saveSignature({ accountId: 999, name: 'A', html: '' })).toBeNull();
    for (let index = 0; index < MAX_SIGNATURES; index++) {
      expect(store.saveSignature({ accountId, name: `S${index}`, html: '' })).not.toBeNull();
    }
    expect(store.saveSignature({ accountId, name: 'One more', html: '' })).toBeNull();
    expect(store.listSignatures()).toHaveLength(MAX_SIGNATURES);
  });
});

describe('drafts', () => {
  let drafts: number;
  const anna = { name: 'Anna Berg', address: 'anna.berg@bluepeak.example' };
  const ben = { name: 'Ben Ott', address: 'ben@bluepeak.example' };
  const cara = { name: '', address: 'cara@bluepeak.example' };
  const me = { name: 'Alex Morgan', address: 'alex@mailbox.example' };
  const content = (text: string) => ({ to: [anna], cc: [], bcc: [], subject: 'Plans', text });

  beforeEach(() => {
    const base = { accountId, parentId: null, isFavorite: false };
    drafts = store.insertFolder({ ...base, name: 'Drafts', role: 'drafts', sortOrder: 2 });
  });

  it('starts a new draft in the Drafts folder, empty and read', () => {
    const created = store.createDraft({ kind: 'new', accountId }, 5_000)!;
    expect(created.folderIds).toEqual([drafts]);
    expect(store.getDraft(created.id)).toEqual({
      id: created.id,
      accountId,
      kind: 'new',
      from: me,
      to: [],
      cc: [],
      bcc: [],
      subject: '',
      text: '',
      quote: '',
      plainText: false,
      sourceId: null,
      sendError: null,
      attachments: [],
      inlineImages: [],
    });
    const [listed] = store.listMessages(drafts, 'all', 0, 10).messages;
    expect(listed).toMatchObject({
      id: created.id,
      isDraft: true,
      isRead: true,
      receivedAt: 5_000,
    });
    expect(folder(drafts).totalCount).toBe(1);
  });

  it('prefills a new draft from a mailto link in HTML or plain text, with signature', () => {
    const sig = store.saveSignature({ accountId, name: 'Sig', html: '<p>Alex</p>' })!;
    store.setSignatureDefaults(accountId, sig, null);
    const mailto = {
      to: [anna],
      cc: [ben],
      bcc: [cara],
      subject: 'Hello',
      body: 'Line 1\n<tag>',
    };

    const htmlId = store.createDraft({ kind: 'new', accountId, mailto }, 5_000)!.id;
    expect(store.getDraft(htmlId)).toMatchObject({
      kind: 'new',
      to: [anna],
      cc: [ben],
      bcc: [cara],
      subject: 'Hello',
      text: '<p>Line 1</p><p>&lt;tag&gt;</p><p></p><p>Alex</p>',
      plainText: false,
    });
    expect(store.getDraftToSend(htmlId)).toMatchObject({ bcc: [cara] });

    const plainId = store.createDraft({ kind: 'new', accountId, mailto }, 5_000, true)!.id;
    expect(store.getDraft(plainId)).toMatchObject({
      kind: 'new',
      to: [anna],
      cc: [ben],
      bcc: [cara],
      subject: 'Hello',
      text: 'Line 1\n<tag>\n\nAlex',
      plainText: true,
    });

    // An untouched mailto draft is still removed when closed without edits.
    expect(store.closeDraft(htmlId)).toEqual([drafts]);
    expect(store.getDraft(htmlId)).toBeNull();
  });

  it('answers all in the conversation of the message and quotes it, without the user', () => {
    const threadId = store.insertThread(accountId);
    const source = add({ threadId, from: anna, to: [me, ben], cc: [cara, me] });
    store.saveBody(
      source,
      {
        contentType: 'html',
        content:
          '<html><head><style>.x{color:red}</style></head><body><p class="x">Numbers &amp; more</p></body></html>',
      },
      [],
    );
    const created = store.createDraft({ kind: 'replyAll', messageId: source })!;
    // The list of the inbox shows that the conversation has a draft now.
    expect(created.folderIds.sort()).toEqual([inbox, drafts].sort());
    const { id } = created;
    const draft = store.getDraft(id)!;
    expect(draft).toMatchObject({
      kind: 'replyAll',
      to: [anna, ben],
      cc: [cara],
      subject: 'RE: Quarterly report',
      sourceId: source,
    });
    expect(draft.quote).toContain('<b>From:</b> Anna Berg &lt;anna.berg@bluepeak.example&gt;');
    expect(draft.quote).toContain(
      '<style>.x{color:red}</style><p class="x">Numbers &amp; more</p>',
    );
    expect(store.getConversation(source, inbox).map((entry) => entry.id)).toEqual([id, source]);
    const [row] = store.listMessages(inbox, 'all', 0, 10, { conversations: true }).messages;
    expect(row).toMatchObject({
      id: source,
      conversation: { size: 2, hasDraft: true, senders: [anna] },
    });
    expect(store.closeDraft(id).sort()).toEqual([inbox, drafts].sort());
  });

  it('starts with the signature the account chose for new mail or for replies', () => {
    const plain = store.saveSignature({ accountId, name: 'Plain', html: '<p>Alex</p>' })!;
    const long = store.saveSignature({ accountId, name: 'Long', html: '<p>Alex Morgan</p>' })!;
    store.setSignatureDefaults(accountId, plain, long);
    const source = add({ from: anna });

    const fresh = store.createDraft({ kind: 'new', accountId })!.id;
    expect(store.getDraft(fresh)!.text).toBe(`${SIGNATURE_GAP}<p>Alex</p>`);
    expect(store.getMessage(fresh)).toMatchObject({ preview: 'Alex' });
    expect(store.getMessage(fresh)!.body!.content).toContain('<p style="margin: 0">Alex</p>');
    for (const kind of ['reply', 'replyAll', 'forward'] as const) {
      const { id } = store.createDraft({ kind, messageId: source })!;
      expect(store.getDraft(id)!.text).toBe(`${SIGNATURE_GAP}<p>Alex Morgan</p>`);
      store.closeDraft(id);
    }
    // Nobody wrote in it, so it goes all the same.
    expect(store.closeDraft(fresh)).toEqual([drafts]);
    expect(store.getDraft(fresh)).toBeNull();

    store.setSignatureDefaults(accountId, null, plain);
    expect(store.getDraft(store.createDraft({ kind: 'new', accountId })!.id)!.text).toBe('');
    const reply = store.createDraft({ kind: 'reply', messageId: source })!.id;
    expect(store.getDraft(reply)!.text).toBe(`${SIGNATURE_GAP}<p>Alex</p>`);
  });

  it('writes in plain text when the user does, and answers plain text mail in plain text', () => {
    const signature = store.saveSignature({ accountId, name: 'S', html: '<p><b>Alex</b> M</p>' })!;
    store.setSignatureDefaults(accountId, signature, signature);
    const fresh = store.createDraft({ kind: 'new', accountId }, 5_000, true)!.id;
    expect(store.getDraft(fresh)).toMatchObject({ plainText: true, text: '\n\nAlex M', quote: '' });
    expect(store.getMessage(fresh)).toMatchObject({
      preview: 'Alex M',
      body: { contentType: 'text', content: '\n\nAlex M' },
    });

    const source = add({ from: anna, subject: 'Lunch' });
    store.saveBody(source, { contentType: 'text', content: 'Pizza?\nOr pasta?' }, []);
    const reply = store.createDraft({ kind: 'reply', messageId: source })!.id;
    const draft = store.getDraft(reply)!;
    expect(draft.plainText).toBe(true);
    expect(draft.quote).toMatch(
      /^_{32}\nFrom: Anna Berg <anna\.berg@bluepeak\.example>\nSent: .+\nTo: .+\nSubject: Lunch\n\nPizza\?\nOr pasta\?$/,
    );
    store.saveDraft(reply, { ...content('Pizza! <yes>'), to: draft.to, subject: draft.subject });
    expect(store.getDraftToSend(reply)!.body).toEqual({
      contentType: 'text',
      content: `Pizza! <yes>\n\n${draft.quote}`,
    });
    expect(store.getMessage(reply)!.preview).toMatch(/^Pizza! <yes> _{32} From: Anna Berg/);

    // An answer to HTML mail is written as the user writes new mail.
    const html = add({ from: anna });
    store.saveBody(html, { contentType: 'html', content: '<p>Hi</p>' }, []);
    expect(store.getDraft(store.createDraft({ kind: 'reply', messageId: html })!.id)).toMatchObject(
      { plainText: false, text: `${SIGNATURE_GAP}<p><b>Alex</b> M</p>` },
    );
  });

  it('switches a draft to plain text and back, without its formatting and pictures', () => {
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    const picture = { name: 'shot.png', contentType: 'image/png', content: new Uint8Array([1]) };
    store.addPicture(id, 'pic-1', picture);
    const html = '<p><b>Hi</b> Anna,</p><p></p><ul><li>one</li></ul><p><img src="cid:pic-1"></p>';
    store.saveDraft(id, content(html));
    expect(store.getDraft(id)!.inlineImages).toHaveLength(1);
    const version = () =>
      (db.prepare('SELECT version FROM drafts WHERE message_id = ?').get(id) as { version: number })
        .version;
    const before = version();

    expect(store.setDraftFormat(id, true, content(html))).toEqual([drafts]);
    expect(store.getDraft(id)).toMatchObject({
      plainText: true,
      text: 'Hi Anna,\n\n- one',
      inlineImages: [],
    });
    expect(store.getMessage(id)!.body).toEqual({
      contentType: 'text',
      content: 'Hi Anna,\n\n- one',
    });
    expect(version()).toBe(before + 1);
    // Already plain text: only what the editor had is stored.
    expect(store.setDraftFormat(id, true, content('Hi Anna,\n\n- one'))).toEqual([]);
    expect(store.setDraftFormat(id, true, content('Hi Anna,'))).toEqual([drafts]);
    expect(store.getDraft(id)!.text).toBe('Hi Anna,');

    expect(store.setDraftFormat(id, false, content('Hi  <Anna>'))).toEqual([drafts]);
    expect(store.getDraft(id)).toMatchObject({
      plainText: false,
      text: '<p>Hi &nbsp;&lt;Anna&gt;</p>',
    });
    expect(store.getMessage(id)!.body!.contentType).toBe('html');
  });

  it('does not count a switch as writing in a draft nobody wrote in', () => {
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    const untouched = { to: [], cc: [], bcc: [], subject: '', text: '' };
    expect(store.setDraftFormat(id, true, untouched)).toEqual([drafts]);
    expect(store.getDraft(id)!.plainText).toBe(true);
    expect(store.closeDraft(id)).toEqual([drafts]);
    expect(store.getDraft(id)).toBeNull();
  });

  it('keeps a draft written elsewhere in plain text as plain text', () => {
    const id = add({ folderId: drafts, isDraft: true, isRead: true });
    const quote = `${'_'.repeat(32)}\nFrom: Anna\n\nOld`;
    store.saveBody(id, { contentType: 'text', content: `Hi\r\n\r\n${quote}` }, []);
    expect(store.openDraft(id)).toMatchObject({ plainText: true, text: 'Hi', quote });
    store.saveDraft(id, content('Hi again'));
    expect(store.getDraftToSend(id)!.body).toEqual({
      contentType: 'text',
      content: `Hi again\n\n${quote}`,
    });
  });

  it('stores a new version only when something changed', () => {
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    expect(store.saveDraft(id, content('<p>Zebra crossing &amp; more</p>'), 9_000)).toEqual([
      drafts,
    ]);
    expect(store.saveDraft(id, content('<p>Zebra crossing &amp; more</p>'))).toEqual([]);
    expect(store.getDraftToSend(id)).toMatchObject({ version: 1, subject: 'Plans', to: [anna] });

    const message = store.getMessage(id)!;
    expect(message).toMatchObject({ subject: 'Plans', preview: 'Zebra crossing & more' });
    expect(message.receivedAt).toBe(9_000);
    expect(message.body!.content).toContain('<p style="margin: 0">Zebra crossing &amp; more</p>');
    expect(store.search('zebra', 10).map((entry) => entry.id)).toEqual([id]);
  });

  it('removes a draft nobody wrote in when its editor closes, also after a restart', () => {
    const untouched = store.createDraft({ kind: 'new', accountId })!.id;
    const written = store.createDraft({ kind: 'new', accountId })!.id;
    const left = store.createDraft({ kind: 'new', accountId })!.id;
    store.saveDraft(written, content('<p>Hello</p>'));
    expect(store.closeDraft(untouched)).toEqual([drafts]);
    expect(store.closeDraft(written)).toEqual([]);
    expect(store.removeUntouchedDrafts()).toEqual([drafts]);
    expect(store.getDraft(left)).toBeNull();
    expect(store.getDraft(written)).not.toBeNull();
    expect(folder(drafts).totalCount).toBe(1);
  });

  it('throws away a draft the provider never had for good', () => {
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Hello</p>'));
    expect(store.discardDraft(id)).toEqual([drafts]);
    expect(store.getMessage(id)).toBeNull();
    expect(folder(drafts).totalCount).toBe(0);
  });

  describe('another sender', () => {
    let work: number;
    let workDrafts: number;
    const workMe = { name: 'Alex Work', address: 'alex@work.example' };
    const listed = (folderId: number) =>
      store.listMessages(folderId, 'all', 0, 10).messages.map((entry) => entry.id);

    beforeEach(() => {
      work = store.insertAccount('demo', 'alex@work.example', 'Alex Work', 1);
      const base = { accountId: work, parentId: null, isFavorite: false };
      workDrafts = store.insertFolder({ ...base, name: 'Drafts', role: 'drafts', sortOrder: 0 });
    });

    it('goes on in the Drafts folder of the other account with all it has', () => {
      const { id } = store.createDraft({ kind: 'new', accountId }, 5_000, true)!;
      store.saveDraft(id, { ...content('Hello Anna'), bcc: [ben] }, 5_100);
      const changed = store.changeDraftAccount(
        id,
        work,
        { ...content('Hello Anna, more'), cc: [cara], bcc: [ben] },
        6_000,
      )!;
      expect(changed.id).not.toBe(id);
      expect(changed.folderIds.sort()).toEqual([drafts, workDrafts].sort());
      expect(store.getDraft(changed.id)).toMatchObject({
        accountId: work,
        kind: 'new',
        from: workMe,
        to: [anna],
        cc: [cara],
        bcc: [ben],
        subject: 'Plans',
        text: 'Hello Anna, more',
        plainText: true,
      });
      // The one of the account before is gone: no provider ever had it.
      expect(store.getDraft(id)).toBeNull();
      expect(store.getMessage(id)).toBeNull();
      expect(listed(drafts)).toEqual([]);
      expect(listed(workDrafts)).toEqual([changed.id]);
      expect([folder(drafts).totalCount, folder(workDrafts).totalCount]).toEqual([0, 1]);
      // It was written in, so it stays when its editor closes.
      expect(store.closeDraft(changed.id)).toEqual([]);
      expect(store.getDraft(changed.id)).not.toBeNull();
    });

    it('takes the signature of the other account while nobody wrote in the text', () => {
      const home = store.saveSignature({ accountId, name: 'Home', html: '<p>Alex</p>' })!;
      const office = store.saveSignature({ accountId: work, name: 'W', html: '<p>A. Work</p>' })!;
      store.setSignatureDefaults(accountId, home, null);
      store.setSignatureDefaults(work, office, null);
      const empty = { to: [], cc: [], bcc: [], subject: '' };

      const fresh = store.createDraft({ kind: 'new', accountId })!.id;
      const start = store.getDraft(fresh)!.text;
      const moved = store.changeDraftAccount(fresh, work, { ...empty, text: start })!.id;
      expect(store.getDraft(moved)!.text).toBe(`${SIGNATURE_GAP}<p>A. Work</p>`);
      // Nobody wrote in it, so it still goes when its editor closes.
      expect(store.closeDraft(moved)).toEqual([workDrafts]);
      expect(store.getDraft(moved)).toBeNull();

      // Recipients alone do not make the text one that somebody wrote.
      const addressed = store.createDraft({ kind: 'new', accountId })!.id;
      const kept = store.changeDraftAccount(addressed, work, { ...content(start), bcc: [] })!.id;
      expect(store.getDraft(kept)).toMatchObject({
        to: [anna],
        subject: 'Plans',
        text: `${SIGNATURE_GAP}<p>A. Work</p>`,
      });
      expect(store.closeDraft(kept)).toEqual([]);

      // A text somebody wrote keeps what was written, and ends with the signature of the
      // account that sends it now.
      const move = (text: string, from = accountId, to = work, plain = false) => {
        const written = store.createDraft({ kind: 'new', accountId: from }, 5_000, plain)!.id;
        return store.getDraft(store.changeDraftAccount(written, to, content(text))!.id)!.text;
      };
      expect(move(`<p>Hello</p><p></p><p>Alex</p>`)).toBe('<p>Hello</p><p></p><p>A. Work</p>');
      expect(move('<p>Alex</p>')).toBe('<p>A. Work</p>');
      // A signature the user changed, or wrote below, is text like any other and stays.
      expect(move('<p>Hello</p><p>Alex!</p>')).toBe('<p>Hello</p><p>Alex!</p>');
      expect(move('<p>Alex</p><p>PS: call me</p>')).toBe('<p>Alex</p><p>PS: call me</p>');
      // In plain text the same.
      expect(move('Hello\n\nAlex', accountId, work, true)).toBe('Hello\n\nA. Work');
      // To an account that signs with nothing, the signature of the other one goes.
      const third = store.insertAccount('demo', 'alex@club.example', 'Alex Club', 2);
      const base = { accountId: third, parentId: null, isFavorite: false };
      store.insertFolder({ ...base, name: 'Drafts', role: 'drafts', sortOrder: 0 });
      expect(move('<p>Hello</p><p></p><p>Alex</p>', accountId, third)).toBe('<p>Hello</p><p></p>');
      // From an account that signs with nothing, the text stays as it was written.
      expect(move('<p>Hello</p>', third, work)).toBe('<p>Hello</p>');

      // Back to an account without a signature for new mail: an empty text stays empty.
      store.setSignatureDefaults(accountId, null, null);
      const back = store.createDraft({ kind: 'new', accountId: work })!.id;
      const home2 = store.changeDraftAccount(back, accountId, {
        ...empty,
        text: store.getDraft(back)!.text,
      })!.id;
      expect(store.getDraft(home2)!.text).toBe('');
      const blank = store.createDraft({ kind: 'new', accountId })!.id;
      const work2 = store.changeDraftAccount(blank, work, { ...empty, text: '<p></p>' })!.id;
      expect(store.getDraft(work2)!.text).toBe(`${SIGNATURE_GAP}<p>A. Work</p>`);
    });

    it('takes its files and the pictures of its text along', () => {
      const { id } = store.createDraft({ kind: 'new', accountId })!;
      const bytes = (name: string, content: number[]) => ({
        name,
        contentType: name.endsWith('.png') ? 'image/png' : 'text/plain',
        content: new Uint8Array(content),
      });
      const [first, second] = store.addAttachments(id, [
        bytes('a.txt', [1, 2, 3]),
        bytes('b.txt', [4]),
      ])!.attachments;
      store.removeAttachment(id, second!.id);
      store.addPicture(id, 'shown@outlo', bytes('shown.png', [9, 9]));
      store.addPicture(id, 'left@outlo', bytes('left.png', [8]));
      const text = '<p>Look <img src="cid:shown@outlo"></p>';
      store.saveDraft(id, content(text));

      const moved = store.changeDraftAccount(id, work, content(text))!.id;
      const draft = store.getDraft(moved)!;
      expect(draft.attachments.map((entry) => [entry.name, entry.size, entry.state])).toEqual([
        ['a.txt', 3, 'ready'],
      ]);
      expect(draft.attachments[0]!.id).not.toBe(first!.id);
      expect(store.getAttachment(draft.attachments[0]!.id)!.content).toEqual(
        new Uint8Array([1, 2, 3]),
      );
      expect(draft.inlineImages.map((image) => image.contentId)).toEqual(['shown@outlo']);
      expect(store.getMessage(moved)!.hasAttachments).toBe(true);
      expect(store.getAttachment(first!.id)).toBeNull();
    });

    it('leaves nothing to send at the account before', () => {
      const due = (account: number) =>
        store.listDueDrafts(account, 99_000, 10).map((entry) => entry.messageId);
      // Accounts with a provider, as only their drafts wait for one.
      const home = store.insertAccount('graph', 'alex@home.example', 'Alex Home', 2);
      const office = store.insertAccount('imap', 'alex@office.example', 'Alex Office', 3);
      const remote = (owner: number, roles: ('drafts' | 'deleted')[]) => {
        store.saveRemoteFolders(
          owner,
          roles.map((role, sortOrder) => ({
            remoteId: `${owner}-${role}`,
            parentRemoteId: null,
            name: role,
            role,
            sortOrder,
            totalCount: 0,
            unreadCount: 0,
          })),
        );
        const find = (role: string) =>
          store.listFolders().find((entry) => entry.accountId === owner && entry.role === role)?.id;
        return { drafts: find('drafts')!, deleted: find('deleted') };
      };
      const atHome = remote(home, ['drafts', 'deleted']);
      const atOffice = remote(office, ['drafts']);

      // The provider never had it.
      const first = store.createDraft({ kind: 'new', accountId: home })!.id;
      store.saveDraft(first, content('<p>One</p>'), 5_000);
      expect(due(home)).toEqual([first]);
      const one = store.changeDraftAccount(first, office, content('<p>One</p>'), 6_000)!.id;
      expect([due(home), due(office)]).toEqual([[], [one]]);
      expect(store.requestSend(first, 7_000)).toBeNull();
      expect(store.getDraftToSend(first)).toBeNull();
      expect(store.requestSend(one, 7_000)).not.toBeNull();
      expect([due(home), due(office)]).toEqual([[], [one]]);
      expect(store.getDraftToSend(one)).toMatchObject({ accountId: office, sending: true });
      expect([store.waitingToSend('graph'), store.waitingToSend('imap')]).toEqual([[], [one]]);

      // The provider has it: there it is a message in Deleted Items, which nothing sends.
      const second = store.createDraft({ kind: 'new', accountId: home })!.id;
      store.saveDraft(second, content('<p>Two</p>'), 8_000);
      expect(store.draftCreated(home, second, 'remote-2')).toBe(true);
      store.draftSaved(second, 1);
      const two = store.changeDraftAccount(second, office, content('<p>Two</p>'), 9_000)!.id;
      expect(store.getMessage(second)).toMatchObject({ accountId: home, folderId: atHome.deleted });
      expect(store.getDraft(second)).toBeNull();
      expect(store.requestSend(second, 9_500)).toBeNull();
      expect(due(home)).toEqual([]);
      const officeMe = { name: 'Alex Office', address: 'alex@office.example' };
      expect(store.getDraft(two)).toMatchObject({ accountId: office, from: officeMe });
      expect(store.getMessage(two)).toMatchObject({ accountId: office, from: officeMe });
      expect(due(office)).toContain(two);

      // A provider without a folder for deleted mail keeps its copy among its drafts. It is the
      // old mail of the old account there, and still nothing that is sent.
      const third = store.createDraft({ kind: 'new', accountId: office })!.id;
      store.saveDraft(third, content('<p>Three</p>'), 10_000);
      expect(store.draftCreated(office, third, 'remote-3')).toBe(true);
      store.draftSaved(third, 1);
      const three = store.changeDraftAccount(third, home, content('<p>Three</p>'), 11_000)!.id;
      expect(store.getMessage(third)).toMatchObject({
        accountId: office,
        folderId: atOffice.drafts,
      });
      expect(store.getDraft(third)).toBeNull();
      expect(store.requestSend(third, 11_500)).toBeNull();
      expect(store.getDraft(three)).toMatchObject({
        accountId: home,
        from: { name: 'Alex Home', address: 'alex@home.example' },
      });
      expect(due(home)).toEqual([three]);
      expect(due(office)).not.toContain(third);
    });

    it('keeps the draft where it is when it cannot go on elsewhere', () => {
      const source = add({ from: anna });
      const reply = store.createDraft({ kind: 'reply', messageId: source })!.id;
      expect(store.changeDraftAccount(reply, work, content('<p>Hi</p>'))).toBeNull();
      expect(store.getDraft(reply)!.accountId).toBe(accountId);

      const { id } = store.createDraft({ kind: 'new', accountId })!;
      store.saveDraft(id, content('<p>Hello</p>'));
      // The same account: nothing to do.
      expect(store.changeDraftAccount(id, accountId, content('<p>Hello</p>'))).toEqual({
        id,
        folderIds: [],
      });
      // An account without a Drafts folder, and one that does not exist.
      const bare = store.insertAccount('demo', 'bare@mailbox.example', 'Bare', 2);
      expect(store.changeDraftAccount(id, bare, content('<p>Hello</p>'))).toBeNull();
      expect(store.changeDraftAccount(id, 999, content('<p>Hello</p>'))).toBeNull();
      expect(store.changeDraftAccount(999, work, content('<p>Hello</p>'))).toBeNull();
      // A draft on its way out.
      store.requestSend(id, 9_000);
      expect(store.changeDraftAccount(id, work, content('<p>Hello</p>'))).toBeNull();
      expect(store.getDraft(id)!.accountId).toBe(accountId);
      expect(listed(workDrafts)).toEqual([]);
      expect(folder(workDrafts).totalCount).toBe(0);
    });

    it('keeps a draft written elsewhere whose file only the provider has', () => {
      const elsewhere = add({ folderId: drafts, isDraft: true, subject: 'From the phone' });
      store.saveBody(elsewhere, { contentType: 'html', content: '<p>Typed there</p>' }, [
        { name: 'scan.pdf', contentType: 'application/pdf', size: 10, isInline: false },
      ]);
      const draft = store.openDraft(elsewhere)!;
      expect(store.changeDraftAccount(elsewhere, work, { ...draft })).toBeNull();
      expect(store.getDraft(elsewhere)!.accountId).toBe(accountId);
      expect(listed(workDrafts)).toEqual([]);

      // Without the file it goes on like any other.
      const plain = add({ folderId: drafts, isDraft: true, subject: 'From the phone' });
      store.saveBody(plain, { contentType: 'html', content: '<p>Typed there</p>' }, []);
      const opened = store.openDraft(plain)!;
      const moved = store.changeDraftAccount(plain, work, { ...opened })!.id;
      expect(store.getDraft(moved)).toMatchObject({ accountId: work, subject: 'From the phone' });
      expect(store.getDraft(moved)!.text).toContain('Typed there');
    });
  });

  describe('attachments', () => {
    const file = (name: string, bytes: number[]) => ({
      name,
      contentType: 'text/plain',
      content: new Uint8Array(bytes),
    });

    it('keeps the files of a demo draft as they are, and a draft with only a file', () => {
      const { id } = store.createDraft({ kind: 'new', accountId })!;
      const added = store.addAttachments(id, [file('a.txt', [1, 2, 3])])!;
      expect(added.folderIds).toEqual([drafts]);
      expect(added.attachments).toEqual([
        {
          id: expect.any(Number),
          name: 'a.txt',
          contentType: 'text/plain',
          size: 3,
          state: 'ready',
          error: null,
        },
      ]);
      const [attachment] = added.attachments;
      expect(store.getMessage(id)!.hasAttachments).toBe(true);
      expect(store.getAttachment(attachment!.id)!.content).toEqual(new Uint8Array([1, 2, 3]));
      expect(store.readAttachmentPart(attachment!.id, 1, 5)).toEqual(new Uint8Array([2, 3]));
      // The demo has no provider to bring them to.
      expect(store.nextAttachmentChange(id)).toBeNull();
      expect(store.closeDraft(id)).toEqual([]);
      expect(store.getDraft(id)).not.toBeNull();

      expect(store.removeAttachment(id, attachment!.id)!.attachments).toEqual([]);
      expect(store.getMessage(id)!.hasAttachments).toBe(false);
      expect(store.getAttachment(attachment!.id)).toBeNull();
    });

    it('takes no files for a draft on its way out, or for a message that is no draft', () => {
      const { id } = store.createDraft({ kind: 'new', accountId })!;
      store.saveDraft(id, content('<p>Bye</p>'));
      store.requestSend(id);
      expect(store.addAttachments(id, [file('late.txt', [1])])).toBeNull();
      expect(store.addAttachments(add(), [file('mail.txt', [1])])).toBeNull();
      expect(store.removeAttachment(add(), 1)).toBeNull();
    });

    it('forwards the files of a message, and sends what the user kept of them', () => {
      store.insertFolder({
        accountId,
        parentId: null,
        isFavorite: false,
        name: 'Sent',
        role: 'sent',
        sortOrder: 3,
      });
      const source = add({ hasAttachments: true });
      store.saveBody(source, { contentType: 'html', content: '<p>Files</p>' }, [
        { name: 'plan.pdf', contentType: 'application/pdf', size: 40, isInline: false },
        { name: 'old.pdf', contentType: 'application/pdf', size: 50, isInline: false },
        {
          name: 'logo.png',
          contentType: 'image/png',
          size: 3,
          isInline: true,
          contentId: 'logo',
          content: new Uint8Array([7, 8, 9]),
        },
      ]);
      const { id } = store.createDraft({ kind: 'forward', messageId: source })!;
      // A picture of the text belongs to the quote, not to the files of the forward.
      const [plan, old] = store.getDraft(id)!.attachments;
      expect([plan!.name, old!.name]).toEqual(['plan.pdf', 'old.pdf']);
      expect(store.getMessage(id)!.hasAttachments).toBe(true);
      store.removeAttachment(id, old!.id);
      store.addAttachments(id, [file('mine.txt', [4, 5])]);
      expect(store.getDraft(id)!.attachments.map((entry) => entry.name)).toEqual([
        'plan.pdf',
        'mine.txt',
      ]);
      store.saveDraft(id, content('<p>For you</p>'));
      store.requestSend(id);
      store.draftSent(id);
      expect(store.getMessage(id)!.attachments.map((entry) => entry.name)).toEqual([
        'plan.pdf',
        'mine.txt',
      ]);
    });

    it('keeps the pictures of a demo draft with its text, also one undo brings back', () => {
      store.insertFolder({
        accountId,
        parentId: null,
        isFavorite: false,
        name: 'Sent',
        role: 'sent',
        sortOrder: 3,
      });
      const { id } = store.createDraft({ kind: 'new', accountId })!;
      const picture = {
        name: 'shot.png',
        contentType: 'image/png',
        content: new Uint8Array([1, 2]),
      };
      expect(store.addPicture(id, 'pic-1', picture)).toEqual([drafts]);
      // The demo has no provider to bring it to.
      expect(store.nextAttachmentChange(id)).toBeNull();
      // The same ID twice would show the wrong picture.
      expect(store.addPicture(id, 'pic-1', picture)).toBeNull();
      expect(store.addPicture(add(), 'pic-2', picture)).toBeNull();
      const shown = [{ contentId: 'pic-1', dataUrl: 'data:image/png;base64,AQI=' }];
      store.saveDraft(id, content('<p>See <img src="cid:pic-1"></p>'));
      expect(store.getDraft(id)).toMatchObject({ attachments: [], inlineImages: shown });
      expect(store.getMessage(id)!.hasAttachments).toBe(false);

      store.saveDraft(id, content('<p>See</p>'));
      expect(store.getDraft(id)!.inlineImages).toEqual([]);
      store.saveDraft(id, content("<p>See <img alt='' src='cid:pic-1'></p>"));
      expect(store.getDraft(id)!.inlineImages).toEqual(shown);

      // A picture is not a file of the draft: it leaves with the text, not by Remove.
      const [row] = store.getMessage(id)!.attachments;
      store.removeAttachment(id, row!.id);
      expect(store.getDraft(id)!.inlineImages).toEqual(shown);

      store.addPicture(id, 'pic-3', picture);
      store.saveDraft(id, content('<p>See <img src="cid:pic-1"> and more</p>'));
      store.requestSend(id);
      store.draftSent(id);
      expect(store.getMessage(id)!.attachments.map((entry) => entry.contentId)).toEqual(['pic-1']);
      expect(store.getMessage(id)!.inlineImages).toEqual(shown);
    });

    it('closes a forward nobody wrote in without leaving its files behind', () => {
      const source = add({ hasAttachments: true });
      store.saveBody(source, { contentType: 'html', content: '<p>Files</p>' }, [
        { name: 'plan.pdf', contentType: 'application/pdf', size: 40, isInline: false },
      ]);
      const { id } = store.createDraft({ kind: 'forward', messageId: source })!;
      store.closeDraft(id);
      expect(store.getMessage(id)).toBeNull();
      expect(db.prepare('SELECT count(*) AS n FROM attachments').get()).toEqual({ n: 1 });
    });
  });

  it('starts no draft without a Drafts folder or a message to answer', () => {
    expect(store.createDraft({ kind: 'reply', messageId: 12345 })).toBeNull();
    db.exec(`DELETE FROM folders WHERE id = ${drafts}`);
    expect(store.createDraft({ kind: 'new', accountId })).toBeNull();
  });
});

describe('people to suggest', () => {
  const MONTH = 30 * 24 * 60 * 60 * 1000;
  const NOW = 100 * MONTH;
  const me = { name: 'Alex Morgan', address: 'Alex@Mailbox.example' };
  const person = (name: string, address: string) => ({ name, address });
  const suggest = (query: string) =>
    store.suggestPeople(accountId, query, 10, NOW).map((entry) => entry.address);
  const from = (name: string, address: string, receivedAt = NOW) =>
    add({ from: person(name, address), receivedAt });
  const to = (people: { name: string; address: string }[], receivedAt = NOW) =>
    add({ from: me, to: people, receivedAt });
  let sent: number;

  beforeEach(() => {
    const base = { accountId, parentId: null, isFavorite: false };
    sent = store.insertFolder({ ...base, name: 'Sent Items', role: 'sent', sortOrder: 2 });
  });

  it('learns whom the user writes to and who writes, and puts those written to first', () => {
    for (let index = 0; index < 5; index++) from('Anna Berg', 'anna.berg@bluepeak.example');
    add({
      from: me,
      to: [person('Ben Ott', 'ben@bluepeak.example')],
      cc: [person('Bea Ott', 'bea@bluepeak.example')],
    });
    // Also from another address of the user, in Sent Items. The others on received mail do not
    // count.
    add({
      folderId: sent,
      from: person('Alex', 'alias@mailbox.example'),
      to: [person('', 'bo@x.example')],
    });
    add({ from: person('Cleo', 'cleo@x.example'), to: [me, person('Bert', 'bert@x.example')] });
    // What is no address does not count.
    from('', '');
    to([person('Team', 'Team')]);
    const noAddress = db.prepare("SELECT count(*) AS n FROM people WHERE instr(address, '@') = 0");
    expect(noAddress.get()).toEqual({ n: 0 });
    expect(suggest('b')).toEqual([
      'ben@bluepeak.example',
      'bea@bluepeak.example',
      'bo@x.example',
      'anna.berg@bluepeak.example',
    ]);
  });

  it('finds people by the start of any word of their name or address, in any case and without accents', () => {
    from('Jürgen Öztürk', 'j.oeztuerk@firma.example');
    for (const query of ['jur', 'ÖZT', 'oezt', 'firma', 'jürgen öz', 'J. Oez']) {
      expect(suggest(query), query).toEqual(['j.oeztuerk@firma.example']);
    }
    for (const query of ['urgen', 'jürgen anna', ' ; ', ''])
      expect(suggest(query), query).toEqual([]);
  });

  it('counts a draft once it is sent, with Cc and Bcc', () => {
    const base = { accountId, parentId: null, isFavorite: false };
    store.insertFolder({ ...base, name: 'Drafts', role: 'drafts', sortOrder: 3 });
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, {
      to: [person('Carla Diaz', 'carla@x.example')],
      cc: [person('Cem', 'cem@x.example')],
      bcc: [person('chef@x.example', 'chef@x.example')],
      subject: 'Plans',
      text: '<p>Hi</p>',
    });
    // A draft does not count yet, nor one written elsewhere, which comes with its recipients.
    add({ from: me, to: [person('Cora', 'cora@x.example')], isDraft: true });
    expect(suggest('c')).toEqual([]);
    store.requestSend(id);
    store.draftSent(id);
    expect(store.suggestPeople(accountId, 'c', 10, NOW)).toEqual([
      { name: 'Carla Diaz', address: 'carla@x.example' },
      { name: 'Cem', address: 'cem@x.example' },
      { name: '', address: 'chef@x.example' },
    ]);
  });

  it('leaves out senders one cannot answer, unless the user wrote to them', () => {
    from('Shop', 'noreply@shop.example');
    from('Bank', 'No-Reply@bank.example');
    from('News', 'do_not_reply@news.example');
    from('Server', 'MAILER-DAEMON@server.example');
    from('Nora', 'nora@x.example');
    for (const query of ['shop', 'bank', 'news', 'server'])
      expect(suggest(query), query).toEqual([]);
    expect(suggest('nora')).toEqual(['nora@x.example']);
    to([person('Shop', 'noreply@shop.example')]);
    expect(suggest('shop')).toEqual(['noreply@shop.example']);
  });

  it('keeps the latest name given, for the address in any case', () => {
    from('Bertha Berg', 'Anna.Berg@bluepeak.example', NOW - 2 * MONTH);
    from('', 'anna.berg@bluepeak.example', NOW);
    from('Anna Maria Berg', ' anna.berg@BLUEPEAK.example ', NOW - MONTH);
    from('Old Name', 'anna.berg@bluepeak.example', NOW - 1.5 * MONTH);
    expect(store.suggestPeople(accountId, 'anna', 10, NOW)).toEqual([
      { name: 'Anna Maria Berg', address: 'anna.berg@bluepeak.example' },
    ]);
    // The search follows the name.
    expect(suggest('maria')).toEqual(['anna.berg@bluepeak.example']);
    expect(suggest('bertha')).toEqual([]);
    expect(suggest('old')).toEqual([]);
  });

  it('takes no address for a name, and no quotes around one', () => {
    to([person('Paula Kern', 'p.k@x.example')], NOW - MONTH);
    // Exchange gives the address as the name of a recipient without one.
    to([person('p.k@x.example', 'p.k@x.example')], NOW);
    from("'P.K@x.example'", 'p.k@x.example', NOW);
    from('"Ben Ott"', 'ben@x.example');
    to([person("'Lea Roth'", 'lea@x.example')]);
    expect(store.suggestPeople(accountId, 'roth', 10, NOW)).toEqual([
      { name: 'Lea Roth', address: 'lea@x.example' },
    ]);
    expect(store.suggestPeople(accountId, 'kern', 10, NOW)).toEqual([
      { name: 'Paula Kern', address: 'p.k@x.example' },
    ]);
    expect(store.suggestPeople(accountId, 'ben', 10, NOW)).toEqual([
      { name: 'Ben Ott', address: 'ben@x.example' },
    ]);
  });

  it('puts a match in the name or before the "@" before one in the domain alone', () => {
    for (let index = 0; index < 5; index++)
      to([person('Nils Ortega', 'nils.ortega@northgate.example')]);
    from('Nora Fischer', 'nora.fischer@postfach.example');
    from('', 'nolan@x.example');
    expect(suggest('no')).toEqual([
      'nora.fischer@postfach.example',
      'nolan@x.example',
      'nils.ortega@northgate.example',
    ]);
    expect(suggest('nils north')).toEqual(['nils.ortega@northgate.example']);
  });

  it('puts those written to often and lately first', () => {
    for (let index = 0; index < 10; index++)
      to([person('Paul', 'paul@x.example')], NOW - 10 * MONTH);
    to([person('Petra', 'petra@x.example')], NOW);
    to([person('Pia', 'pia@x.example')], NOW - 3 * MONTH);
    from('Pablo', 'pablo@x.example', NOW);
    expect(suggest('p')).toEqual([
      'petra@x.example',
      'paul@x.example',
      'pia@x.example',
      'pablo@x.example',
    ]);
    expect(store.suggestPeople(accountId, 'p', 2, NOW)).toHaveLength(2);
  });

  it('keeps the people of each account apart, and lets them go with it', () => {
    const other = store.insertAccount('demo', 'kim@other.example', 'Kim', 1);
    const otherInbox = store.insertFolder({
      accountId: other,
      parentId: null,
      isFavorite: false,
      name: 'Inbox',
      role: 'inbox',
      sortOrder: 0,
    });
    add({ accountId: other, folderId: otherInbox, from: person('Olga', 'olga@x.example') });
    from('Otto', 'otto@x.example');
    expect(suggest('o')).toEqual(['otto@x.example']);
    expect(store.suggestPeople(other, 'o', 10, NOW).map((entry) => entry.address)).toEqual([
      'olga@x.example',
    ]);
    store.deleteAllAccounts();
    expect(db.prepare('SELECT count(*) AS n FROM people').get()).toEqual({ n: 0 });
    expect(
      db.prepare("SELECT count(*) AS n FROM people_fts WHERE people_fts MATCH 'o*'").get(),
    ).toEqual({ n: 0 });
  });
});

describe('listSettings', () => {
  it('returns only the settings below a prefix', () => {
    store.setSetting('ui.theme', 'dark');
    store.setSetting('ui.listWidth', '400');
    store.setSetting('demo.seeded', '1');
    expect(store.listSettings('ui.')).toEqual({ 'ui.theme': 'dark', 'ui.listWidth': '400' });
  });
});

describe('new mail', () => {
  it('picks the unread messages of an inbox, newest first', () => {
    const older = add({ subject: 'Older', receivedAt: 100 });
    const newer = add({ subject: 'Newer', receivedAt: 200, isFocused: false });
    const read = add({ subject: 'Read', isRead: true });
    const draft = add({ subject: 'Draft', isDraft: true });
    const archived = add({ subject: 'Archived', folderId: archive });
    add({ subject: 'Not asked for' });
    const picked = store.newMail([older, read, draft, archived, newer]);
    expect(picked.map((entry) => [entry.subject, entry.isFocused])).toEqual([
      ['Newer', false],
      ['Older', true],
    ]);
    expect(picked[0]).toMatchObject({ id: newer, from: { name: 'Anna Berg' } });
    expect(store.newMail([])).toEqual([]);
  });

  it('tells which messages of a page were not here before', () => {
    const round = store.startFolderRound(inbox);
    const remote = (remoteId: string) => ({ remoteId, fields: { subject: remoteId } });
    const first = store.saveRemoteMessages(accountId, inbox, round, [remote('a')], []);
    expect(first.insertedIds).toHaveLength(1);
    const second = store.saveRemoteMessages(
      accountId,
      inbox,
      round,
      [remote('a'), remote('b')],
      [],
    );
    expect(second.changedFolderIds).toEqual([inbox]);
    expect(second.insertedIds).toHaveLength(1);
    expect(second.insertedIds[0]).not.toBe(first.insertedIds[0]);
    expect(store.getMessage(second.insertedIds[0]!)?.subject).toBe('b');
  });
});

describe('waiting to send', () => {
  it('lists the messages that wait to be sent, by the provider of their account', () => {
    const other = store.insertAccount('graph', 'b@x.example', 'B', 1);
    const base = { parentId: null, isFavorite: false, name: 'Drafts', role: 'drafts' as const };
    store.insertFolder({ ...base, accountId, sortOrder: 2 });
    store.insertFolder({ ...base, accountId: other, sortOrder: 0 });
    const [mine, theirs, unsent] = [accountId, other, accountId].map(
      (owner) => store.createDraft({ kind: 'new', accountId: owner })!.id,
    );
    const to = [{ name: '', address: 'c@x.example' }];
    for (const id of [mine!, theirs!, unsent!]) {
      store.saveDraft(id, { to, cc: [], bcc: [], subject: 'Hi', text: '<p>Hi</p>' });
    }
    store.requestSend(mine!);
    store.requestSend(theirs!);
    expect(store.waitingToSend('demo')).toEqual([mine]);
    expect(store.waitingToSend('graph')).toEqual([theirs]);
    store.unsend(mine!);
    expect(store.waitingToSend('demo')).toEqual([]);
  });
});
