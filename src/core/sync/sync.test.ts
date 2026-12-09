import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_PICTURE_SIZE, type Folder, type OfflineChoice } from '@shared/api';
import { LOG_LINE, setUpLog } from '@shared/log';
import { openDatabase } from '../db/database';
import { GraphClient } from '../graph/client';
import { MailStore } from '../mail/store';
import { AccountSync } from './account';
import { FakeGraph } from './fake-graph';

const MINUTE = 60_000;

let graph: FakeGraph;
let store: MailStore;
let db: ReturnType<typeof openDatabase>;
let accountId: number;
let now: number;
let events: string[];
let token: () => Promise<string>;
let inbox: string;
let sent: string;
let drafts: string;
let projects: string;

// from: another mailbox than the one of the tests, with a server of its own.
function createSync(
  offline?: () => OfflineChoice,
  from: { graph: FakeGraph; accountId: number } = { graph, accountId },
): AccountSync {
  const client = new GraphClient({
    fetch: from.graph.fetch,
    getToken: () => token(),
    sleep: async () => {},
  });
  return new AccountSync({
    accountId: from.accountId,
    client,
    store,
    now: () => now,
    offline,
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
async function settle(sync: AccountSync): Promise<number> {
  for (let steps = 1; steps < 500; steps++) {
    if ((await sync.stepSafely()) > 0) return steps;
  }
  throw new Error('The sync does not come to an end');
}

const folder = (name: string): Folder => store.listFolders().find((entry) => entry.name === name)!;
const subjects = (name: string) =>
  store.listMessages(folder(name).id, 'all', 0, 500).messages.map((message) => message.subject);

beforeEach(() => {
  graph = new FakeGraph();
  db = openDatabase(':memory:');
  store = new MailStore(db);
  accountId = store.addAccount('graph', 'home-1', 'me@remote.example', 'Me');
  now = Date.UTC(2026, 10, 27);
  events = [];
  token = async () => 'token';
  inbox = graph.addFolder('Posteingang', { wellKnown: 'inbox' });
  sent = graph.addFolder('Gesendete Elemente', { wellKnown: 'sentitems' });
  drafts = graph.addFolder('Entwürfe', { wellKnown: 'drafts' });
  projects = graph.addFolder('Projects');
});

describe('folders', () => {
  it('stores the folders with roles, tree and the order of the folder pane', async () => {
    const child = graph.addFolder('Website', { parent: projects });
    graph.addFolder('Alpha', { parent: child });
    graph.addFolder('archive of 2020');
    graph.addFolder('Secret', { hidden: true });
    await settle(createSync());

    const folders = store.listFolders();
    expect(folders.map((entry) => [entry.name, entry.role])).toEqual([
      ['Posteingang', 'inbox'],
      ['Entwürfe', 'drafts'],
      ['Gesendete Elemente', 'sent'],
      ['archive of 2020', null],
      ['Projects', null],
      ['Website', null],
      ['Alpha', null],
    ]);
    expect(folder('Website').parentId).toBe(folder('Projects').id);
    expect(folder('Alpha').parentId).toBe(folder('Website').id);
    expect(folder('Projects').parentId).toBeNull();
    expect(folders.filter((entry) => entry.isFavorite).map((entry) => entry.name)).toEqual([
      'Posteingang',
    ]);
  });

  it('asks for children when the folder list only holds the top level', async () => {
    graph.nestedFolderList = false;
    const child = graph.addFolder('Website', { parent: projects });
    graph.addFolder('Alpha', { parent: child });
    await settle(createSync());
    expect(folder('Alpha').parentId).toBe(folder('Website').id);
  });

  it('asks only once about a folder whose children are all hidden', async () => {
    graph.addFolder('Team Chat', { parent: projects, hidden: true });
    const sync = createSync();
    await settle(sync);
    now += 6 * MINUTE;
    await settle(sync);
    const asked = graph.requests.filter((request) => request.endsWith('/childFolders'));
    expect(asked).toHaveLength(1);
  });

  it('takes the counters from the server', async () => {
    graph.addMessage(inbox, { isRead: true });
    graph.addMessage(inbox);
    await settle(createSync());
    expect(folder('Posteingang')).toMatchObject({ totalCount: 2, unreadCount: 1 });
  });

  it('follows renames and removes folders that are gone, with their messages', async () => {
    graph.addMessage(projects, { subject: 'Plan' });
    const sync = createSync();
    await settle(sync);
    expect(subjects('Projects')).toEqual(['Plan']);

    graph.renameFolder(sent, 'Sent');
    graph.removeFolder(projects);
    now += 6 * MINUTE;
    await settle(sync);
    expect(store.listFolders().map((entry) => entry.name)).toEqual([
      'Posteingang',
      'Entwürfe',
      'Sent',
    ]);
    expect(store.search('Plan', 10)).toEqual([]);
  });
});

describe('message headers', () => {
  it('fetches a folder newest first, in pages, and announces every page', async () => {
    for (let index = 0; index < 120; index++) graph.addMessage(inbox, { subject: `Mail ${index}` });
    const sync = createSync();
    await sync.step();
    events = [];
    await sync.step();

    // The first page is small and holds the newest mail.
    expect(subjects('Posteingang')).toHaveLength(50);
    expect(subjects('Posteingang')[0]).toBe('Mail 119');
    expect(events).toEqual([`messages:${folder('Posteingang').id}`]);
    expect(sync.status().state).toBe('syncing');

    await settle(sync);
    expect(subjects('Posteingang')).toHaveLength(120);
    expect(sync.status().state).toBe('idle');
  });

  it('stores the header fields', async () => {
    graph.addMessage(inbox, {
      subject: 'Offer',
      bodyPreview: 'Dear customer',
      from: { emailAddress: { name: 'Ann', address: 'ann@x.example' } },
      receivedDateTime: '2026-11-20T10:00:00Z',
      isRead: true,
      flag: { flagStatus: 'flagged' },
      importance: 'high',
      hasAttachments: true,
      inferenceClassification: 'other',
    });
    await settle(createSync());
    const [message] = store.listMessages(folder('Posteingang').id, 'other', 0, 10).messages;
    expect(message).toMatchObject({
      subject: 'Offer',
      preview: 'Dear customer',
      from: { name: 'Ann', address: 'ann@x.example' },
      to: [{ name: 'Me', address: 'me@remote.example' }],
      receivedAt: Date.UTC(2026, 10, 20, 10),
      isRead: true,
      isFlagged: true,
      isFocused: false,
      hasAttachments: true,
      importance: 'high',
    });
    expect(store.search('offer ann', 10)).toHaveLength(1);
  });

  it('puts messages of one conversation into one thread', async () => {
    graph.addMessage(inbox, { conversationId: 'c1' });
    graph.addMessage(sent, { conversationId: 'c1' });
    graph.addMessage(inbox, { conversationId: 'c2' });
    await settle(createSync());
    const ids = new Set(
      ['Posteingang', 'Gesendete Elemente'].flatMap((name) =>
        store
          .listMessages(folder(name).id, 'all', 0, 10)
          .messages.map((message) => message.threadId),
      ),
    );
    expect(ids.size).toBe(2);
    expect(ids.has(null)).toBe(false);
  });

  it('continues after a restart where it stopped', async () => {
    for (let index = 0; index < 300; index++) graph.addMessage(inbox);
    const first = createSync();
    await first.step();
    await first.step();
    await first.step();
    expect(subjects('Posteingang')).toHaveLength(250);

    graph.requests.length = 0;
    await settle(createSync());
    expect(subjects('Posteingang')).toHaveLength(300);
    const inboxRequests = graph.requests.filter((request) => request.includes(`${inbox}/messages`));
    expect(inboxRequests).toHaveLength(1);
  });

  it('checks the inbox before it continues with old mail of other folders', async () => {
    for (let index = 0; index < 700; index++) graph.addMessage(projects);
    const sync = createSync();
    for (let step = 0; step < 6; step++) await sync.step();
    expect(subjects('Projects').length).toBeLessThan(700);

    graph.addMessage(inbox, { subject: 'News' });
    now += 31_000;
    await sync.step();
    expect(subjects('Posteingang')).toEqual(['News']);
  });

  it('checks the inbox and Sent Items every 30 seconds and other folders every 5 minutes', async () => {
    const sync = createSync();
    expect(await settle(sync)).toBeGreaterThan(1);
    graph.requests.length = 0;

    now += 29_000;
    expect(await sync.step()).toBe(1000);
    expect(graph.requests).toEqual([]);

    now += 2_000;
    await settle(sync);
    expect(graph.requests).toEqual([
      `GET /me/mailFolders/${inbox}/messages/delta`,
      `GET /me/mailFolders/${sent}/messages/delta`,
    ]);

    graph.requests.length = 0;
    now += 5 * MINUTE;
    await settle(sync);
    const checked = graph.requests.filter((request) => request.endsWith('/messages/delta'));
    expect(checked).toHaveLength(4);
  });
});

describe('changes after the first sync', () => {
  it('picks up new, changed and deleted messages and refreshes the counters', async () => {
    const keep = graph.addMessage(inbox, { subject: 'Keep' });
    const gone = graph.addMessage(inbox, { subject: 'Gone' });
    const sync = createSync();
    await settle(sync);
    expect(folder('Posteingang').unreadCount).toBe(2);

    graph.addMessage(inbox, { subject: 'New' });
    graph.updateMessage(inbox, keep, { isRead: true, flag: { flagStatus: 'flagged' } });
    graph.removeMessage(inbox, gone);
    now += 31_000;
    events = [];
    await settle(sync);

    expect(subjects('Posteingang').sort()).toEqual(['Keep', 'New']);
    const kept = store
      .listMessages(folder('Posteingang').id, 'all', 0, 10)
      .messages.find((message) => message.subject === 'Keep');
    expect(kept).toMatchObject({ isRead: true, isFlagged: true });
    expect(folder('Posteingang')).toMatchObject({ totalCount: 2, unreadCount: 1 });
    expect(events).toEqual([`messages:${folder('Posteingang').id}`, 'arrived:New', 'folders']);
  });

  it('announces new mail that comes in several pages, page by page', async () => {
    graph.addMessage(inbox, { subject: 'Old' });
    const sync = createSync();
    await settle(sync);
    // More than one page of changes holds, as after a long time offline.
    for (let index = 0; index < 205; index++) graph.addMessage(inbox, { subject: `New ${index}` });
    now += 31_000;
    events = [];
    await settle(sync);
    const announced = events
      .filter((event) => event.startsWith('arrived:'))
      .map((event) => event.slice('arrived:'.length).split(','));
    expect(announced.length).toBeGreaterThan(1);
    expect(announced.flat().sort()).toEqual(
      Array.from({ length: 205 }, (_, index) => `New ${index}`).sort(),
    );
  });

  it('announces new unread mail of the inbox, newest first, but not what the first read brings', async () => {
    // More than the first page holds, so the first read takes several pages.
    for (let index = 0; index < 60; index++) graph.addMessage(inbox, { subject: `Old ${index}` });
    const old = graph.addMessage(inbox, { subject: 'Unread again', isRead: true });
    graph.addMessage(projects, { subject: 'Old elsewhere' });
    const sync = createSync();
    await settle(sync);
    expect(events.filter((event) => event.startsWith('arrived'))).toEqual([]);

    graph.addMessage(inbox, { subject: 'First' });
    graph.addMessage(inbox, { subject: 'Read elsewhere', isRead: true });
    graph.addMessage(inbox, { subject: 'Second', inferenceClassification: 'other' });
    graph.addMessage(projects, { subject: 'Elsewhere' });
    graph.updateMessage(inbox, old, { isRead: false });
    now += 6 * MINUTE;
    events = [];
    await settle(sync);
    // Both kinds come, Focused and Other. The UI picks.
    expect(events.filter((event) => event.startsWith('arrived'))).toEqual(['arrived:Second,First']);
    expect(subjects('Projects')).toContain('Elsewhere');
  });

  it('keeps stored fields when a change only names what changed', async () => {
    const id = graph.addMessage(inbox, { subject: 'Full' });
    const sync = createSync();
    await settle(sync);
    graph.intercept = (url) =>
      url.searchParams.has('$deltatoken') && url.pathname.includes(inbox)
        ? new Response(
            JSON.stringify({ value: [{ id, isRead: true }], '@odata.deltaLink': url.href }),
          )
        : undefined;
    now += 31_000;
    await sync.step();
    const [message] = store.listMessages(folder('Posteingang').id, 'all', 0, 10).messages;
    expect(message).toMatchObject({ subject: 'Full', isRead: true, preview: `Preview of ${id}` });
  });

  it.each(['target folder first', 'source folder first'])(
    'keeps a moved message exactly once (%s)',
    async (order) => {
      const id = graph.addMessage(inbox, { subject: 'Moving' });
      const sync = createSync();
      await settle(sync);
      const localId = store.listMessages(folder('Posteingang').id, 'all', 0, 10).messages[0]!.id;

      graph.moveMessage(id, inbox, projects);
      // The inbox is due after 30 seconds, the other folder after 5 minutes.
      if (order === 'source folder first') {
        now += 31_000;
        await settle(sync);
        expect(subjects('Posteingang')).toEqual([]);
        expect(subjects('Projects')).toEqual([]);
      } else {
        store.setFolderSync(folder('Posteingang').id, null, 1);
        const projectsOnly = store
          .listSyncFolders(accountId)
          .find((entry) => entry.remoteId === projects)!;
        const client = new GraphClient({ fetch: graph.fetch, getToken: async () => 'token' });
        const { syncMessagePage } = await import('./messages');
        await syncMessagePage(client, store, accountId, projectsOnly);
        expect(subjects('Projects')).toEqual(['Moving']);
      }
      now += 6 * MINUTE;
      await settle(sync);

      expect(subjects('Posteingang')).toEqual([]);
      expect(subjects('Projects')).toEqual(['Moving']);
      if (order === 'target folder first') {
        // The same row moved, so an open message stays open.
        expect(store.listMessages(folder('Projects').id, 'all', 0, 10).messages[0]!.id).toBe(
          localId,
        );
      }

      graph.moveMessage(id, projects, inbox);
      now += 6 * MINUTE;
      await settle(sync);
      expect(subjects('Posteingang')).toEqual(['Moving']);
      expect(subjects('Projects')).toEqual([]);
    },
  );

  it('reads a folder again when the server forgot where the sync was', async () => {
    graph.addMessage(inbox, { subject: 'Stays' });
    const leaves = graph.addMessage(inbox, { subject: 'Leaves' });
    const sync = createSync();
    await settle(sync);

    graph.removeMessage(inbox, leaves);
    graph.addMessage(inbox, { subject: 'Arrives' });
    graph.expireSyncState();
    now += 31_000;
    await settle(sync);

    expect(subjects('Posteingang').sort()).toEqual(['Arrives', 'Stays']);
    expect(sync.status().state).toBe('idle');
    // Read from the start again, only what is really new is announced.
    expect(events.filter((event) => event.startsWith('arrived'))).toEqual(['arrived:Arrives']);
  });
});

describe('problems', () => {
  it('reports a missing connection and recovers', async () => {
    const sync = createSync();
    graph.offline = true;
    expect(await sync.stepSafely()).toBe(15_000);
    expect(await sync.stepSafely()).toBe(30_000);
    expect(sync.status().state).toBe('offline');

    graph.offline = false;
    graph.addMessage(inbox);
    await settle(sync);
    expect(sync.status().state).toBe('idle');
    expect(subjects('Posteingang')).toHaveLength(1);
  });

  it('reports when the sign-in no longer works', async () => {
    const { SignInNeededError } = await import('../graph/client');
    token = async () => {
      throw new SignInNeededError('expired');
    };
    const sync = createSync();
    await sync.stepSafely();
    expect(sync.status()).toEqual({ accountId, state: 'signInNeeded', message: null });
  });

  it('reports an account without a mailbox', async () => {
    graph.intercept = () =>
      new Response(
        JSON.stringify({ error: { code: 'MailboxNotEnabledForRESTAPI', message: 'No mailbox' } }),
        { status: 404 },
      );
    const sync = createSync();
    await sync.stepSafely();
    expect(sync.status().state).toBe('noMailbox');
  });

  it('reports other errors with their text and keeps what it has', async () => {
    graph.addMessage(inbox, { subject: 'Safe' });
    const sync = createSync();
    await settle(sync);
    graph.intercept = () =>
      new Response(JSON.stringify({ error: { code: 'Oops', message: 'Something broke' } }), {
        status: 500,
      });
    now += 6 * MINUTE;
    await sync.stepSafely();
    expect(sync.status()).toEqual({ accountId, state: 'error', message: 'Something broke' });
    expect(subjects('Posteingang')).toEqual(['Safe']);
  });
});

describe('changes made here', () => {
  const stored = (name: string) => store.listMessages(folder(name).id, 'all', 0, 500).messages;
  const localId = (remoteId: string) =>
    stored('Posteingang').find(
      (message) => store.getRemoteMessage(message.id)?.remoteId === remoteId,
    )!.id;
  const patches = () => graph.requests.filter((request) => request.startsWith('PATCH '));
  const refuse = (status: number, code = 'Test') => {
    graph.intercept = (_url, method) =>
      method !== 'GET'
        ? new Response(JSON.stringify({ error: { code, message: 'No' } }), { status })
        : undefined;
  };

  it('sends read and flag to the server, which then reports them back', async () => {
    const ids = Array.from({ length: 25 }, () => graph.addMessage(inbox));
    const sync = createSync();
    await settle(sync);
    const all = stored('Posteingang').map((message) => message.id);
    const newest = ids.at(-1)!;

    expect(store.setRead(all, true)).toEqual([folder('Posteingang').id]);
    store.setFlagged([localId(newest)], true);
    expect(folder('Posteingang').unreadCount).toBe(0);
    await settle(sync);

    expect(patches()).toHaveLength(26);
    expect(ids.every((id) => graph.find(id)!.isRead)).toBe(true);
    expect(graph.find(newest)!.flag).toEqual({ flagStatus: 'flagged' });
    expect(store.hasOperations(accountId)).toBe(false);

    now += 6 * MINUTE;
    await settle(sync);
    expect(stored('Posteingang').every((message) => message.isRead)).toBe(true);
    expect(folder('Posteingang').unreadCount).toBe(0);
  });

  it('sends a change right away instead of at the next check', async () => {
    const first = graph.addMessage(inbox);
    const second = graph.addMessage(inbox);
    const sync = createSync();
    const running = sync.run();
    await vi.waitFor(() => expect(sync.status().state).toBe('idle'));

    store.setRead([localId(first)], true);
    sync.wake();
    await vi.waitFor(() => expect(graph.find(first)!.isRead).toBe(true));

    // Also when the change comes while a step runs that ends in a wait, here after an error.
    graph.intercept = (url) => {
      if (!url.pathname.endsWith('/delta') || store.hasOperations(accountId)) return undefined;
      if (graph.find(second)!.isRead) return undefined;
      store.setRead([localId(second)], true);
      sync.wake();
      return new Response('{}', { status: 500 });
    };
    sync.syncNow();
    await vi.waitFor(() => expect(graph.find(second)!.isRead).toBe(true));
    sync.stop();
    await running;
  });

  it('keeps a change the server does not know yet, also in the counters', async () => {
    const id = graph.addMessage(inbox);
    graph.addMessage(inbox);
    const sync = createSync();
    await settle(sync);

    refuse(503);
    store.setRead([localId(id)], true);
    await sync.stepSafely();
    expect(store.hasOperations(accountId)).toBe(true);

    // The server reports the message again, still unread, and counts it so.
    graph.updateMessage(inbox, id, { subject: 'Changed' });
    now += 6 * MINUTE;
    await settle(sync);
    expect(store.getMessage(localId(id))).toMatchObject({ subject: 'Changed', isRead: true });
    expect(folder('Posteingang').unreadCount).toBe(1);

    graph.intercept = undefined;
    now += MINUTE;
    await settle(sync);
    expect(graph.find(id)!.isRead).toBe(true);
    expect(store.hasOperations(accountId)).toBe(false);
    expect(folder('Posteingang').unreadCount).toBe(1);
  });

  it('waits without a connection and sends after a restart, the last change of each kind', async () => {
    const id = graph.addMessage(inbox);
    await settle(createSync());
    const message = localId(id);

    graph.offline = true;
    store.setRead([message], true);
    store.setRead([message], false);
    store.setRead([message], true);
    store.setFlagged([message], true);
    const before = createSync();
    expect(await before.stepSafely()).toBeGreaterThan(0);
    expect(before.status().state).toBe('offline');
    expect(store.listDueOperations(accountId, now, 10)).toMatchObject([
      { kind: 'read', value: true, before: false },
      { kind: 'flag', value: true, before: false },
    ]);

    graph.offline = false;
    graph.requests.length = 0;
    await settle(createSync());
    expect(patches()).toHaveLength(2);
    expect(graph.find(id)).toMatchObject({ isRead: true, flag: { flagStatus: 'flagged' } });
    expect(store.getMessage(message)).toMatchObject({ isRead: true, isFlagged: true });
  });

  it('undoes a change the server refuses', async () => {
    const id = graph.addMessage(inbox);
    graph.addMessage(inbox);
    const sync = createSync();
    await settle(sync);

    refuse(403, 'ErrorAccessDenied');
    store.setRead([localId(id)], true);
    expect(folder('Posteingang').unreadCount).toBe(1);
    events = [];
    await sync.stepSafely();

    expect(store.getMessage(localId(id))!.isRead).toBe(false);
    expect(folder('Posteingang').unreadCount).toBe(2);
    expect(store.hasOperations(accountId)).toBe(false);
    expect(events).toEqual([`messages:${folder('Posteingang').id}`, 'folders']);
    expect(graph.find(id)!.isRead).toBe(false);
  });

  it('gives up a change after many tries that failed for a while', async () => {
    const id = graph.addMessage(inbox);
    const sync = createSync();
    await settle(sync);

    refuse(503);
    store.setFlagged([localId(id)], true);
    for (let round = 0; round < 10; round++) {
      now += 11 * MINUTE;
      await sync.stepSafely();
    }
    expect(store.hasOperations(accountId)).toBe(false);
    expect(store.getMessage(localId(id))!.isFlagged).toBe(false);
  });

  it('drops a change of a message that is gone at the server', async () => {
    const id = graph.addMessage(inbox);
    const sync = createSync();
    await settle(sync);

    graph.removeMessage(inbox, id);
    store.setRead([localId(id)], true);
    await sync.stepSafely();
    expect(store.hasOperations(accountId)).toBe(false);
    now += 31_000;
    await settle(sync);
    expect(stored('Posteingang')).toEqual([]);
  });

  it('sends a newer change that came in while the last one was on its way', async () => {
    const id = graph.addMessage(inbox);
    const sync = createSync();
    await settle(sync);
    const message = localId(id);

    // The user marks the message unread again while the server gets the first change.
    graph.intercept = (_url, method) => {
      if (method === 'PATCH' && patches().length === 1) store.setRead([message], false);
      return undefined;
    };
    store.setRead([message], true);
    await settle(sync);

    expect(patches()).toHaveLength(2);
    expect(graph.find(id)!.isRead).toBe(false);
    expect(store.getMessage(message)!.isRead).toBe(false);
    expect(store.hasOperations(accountId)).toBe(false);
  });
});

describe('categories', () => {
  const localId = (remoteId: string) =>
    store
      .listMessages(folder('Posteingang').id, 'all', 0, 500)
      .messages.find((message) => store.getRemoteMessage(message.id)?.remoteId === remoteId)!.id;

  it('takes the categories of the mailbox and of each message, and their changes', async () => {
    graph.categories = [
      { displayName: 'Blue category', color: 'preset7' },
      { displayName: 'Customers', color: 'preset24' },
      { displayName: 'customers', color: 'preset1' },
      { displayName: 'Odd', color: 'preset25' },
      { displayName: '' },
    ];
    const id = graph.addMessage(inbox, { categories: ['Customers', 'Old one', 'CUSTOMERS', 7] });
    const plain = graph.addMessage(inbox);
    const selected: string[] = [];
    graph.intercept = (url) => {
      const fields = url.searchParams.get('$select');
      if (url.pathname.endsWith('/messages/delta') && fields) selected.push(fields);
      return undefined;
    };
    const sync = createSync();
    await settle(sync);
    // The server only sends the categories of a message when asked for them.
    expect(selected.length).toBeGreaterThan(0);
    expect(selected.every((fields) => fields.split(',').includes('categories'))).toBe(true);

    expect(events).toContain('categories');
    expect(store.listCategories()).toEqual([
      { accountId, name: 'Blue category', color: 'preset7' },
      { accountId, name: 'Customers', color: 'preset24' },
      { accountId, name: 'Odd', color: 'none' },
    ]);
    expect(store.getMessage(localId(id))!.categories).toEqual(['Customers', 'Old one']);
    expect(store.getMessage(localId(plain))!.categories).toEqual([]);

    // Changed elsewhere: the list after its time, a message with the next check.
    graph.categories = [{ displayName: 'Customers', color: 'preset4' }];
    graph.updateMessage(inbox, plain, { categories: ['Customers'] });
    graph.updateMessage(inbox, id, { categories: [] });
    events = [];
    now += 6 * MINUTE;
    await settle(sync);
    expect(events).toContain('categories');
    expect(store.listCategories()).toEqual([{ accountId, name: 'Customers', color: 'preset4' }]);
    expect(store.getMessage(localId(plain))!.categories).toEqual(['Customers']);
    expect(store.getMessage(localId(id))!.categories).toEqual([]);

    // Unchanged: no event.
    events = [];
    now += 6 * MINUTE;
    await settle(sync);
    expect(events).not.toContain('categories');
  });

  it('goes on with the mail when the categories cannot be read', async () => {
    graph.addMessage(inbox);
    graph.intercept = (url) =>
      url.pathname.endsWith('/masterCategories')
        ? new Response(JSON.stringify({ error: { code: 'ErrorAccessDenied', message: 'No' } }), {
            status: 403,
          })
        : undefined;
    const sync = createSync();
    await settle(sync);
    expect(sync.status().state).toBe('idle');
    expect(subjects('Posteingang')).toHaveLength(1);
    expect(store.listCategories()).toEqual([]);
  });

  it('sends categories set here, keeps them while the server does not know them, and undoes a refusal', async () => {
    graph.categories = [
      { displayName: 'Customers', color: 'preset0' },
      { displayName: 'Travel', color: 'preset5' },
    ];
    const id = graph.addMessage(inbox, { categories: ['Customers'] });
    const sync = createSync();
    await settle(sync);
    const message = localId(id);

    graph.intercept = (_url, method) =>
      method === 'PATCH' ? new Response('{}', { status: 503 }) : undefined;
    expect(store.setCategory([message], 'travel', true)).toEqual([folder('Posteingang').id]);
    expect(store.getMessage(message)!.categories).toEqual(['Customers', 'Travel']);
    await sync.stepSafely();
    // The server reports the message as it has it. What was set here stays.
    graph.updateMessage(inbox, id, { subject: 'Changed' });
    now += 6 * MINUTE;
    await settle(sync);
    expect(store.getMessage(message)).toMatchObject({
      subject: 'Changed',
      categories: ['Customers', 'Travel'],
    });

    graph.intercept = undefined;
    now += MINUTE;
    await settle(sync);
    expect(graph.find(id)!.categories).toEqual(['Customers', 'Travel']);
    expect(store.hasOperations(accountId)).toBe(false);

    // Set and taken away again before it went: nothing to send.
    graph.requests.length = 0;
    store.setCategory([message], 'Customers', false);
    store.setCategory([message], 'Customers', true);
    expect(store.hasOperations(accountId)).toBe(false);
    expect(store.getMessage(message)!.categories).toEqual(['Travel', 'Customers']);

    graph.intercept = (_url, method) =>
      method === 'PATCH'
        ? new Response(JSON.stringify({ error: { code: 'ErrorAccessDenied', message: 'No' } }), {
            status: 403,
          })
        : undefined;
    store.clearCategories([message]);
    expect(store.getMessage(message)!.categories).toEqual([]);
    await sync.stepSafely();
    expect(store.getMessage(message)!.categories).toEqual(['Travel', 'Customers']);
    expect(store.hasOperations(accountId)).toBe(false);
  });
});

describe('moves made here', () => {
  const stored = (name: string) => store.listMessages(folder(name).id, 'all', 0, 500).messages;
  const idOf = (name: string, subject: string) =>
    stored(name).find((message) => message.subject === subject)!.id;
  const moves = () => graph.requests.filter((request) => request.endsWith('/move'));
  const counts = (name: string) => {
    const { totalCount, unreadCount } = folder(name);
    return [totalCount, unreadCount];
  };
  const refuseMoves = (status: number) => {
    graph.intercept = (_url, method) =>
      method === 'POST' && _url.pathname.endsWith('/move')
        ? new Response(JSON.stringify({ error: { code: 'Test', message: 'No' } }), { status })
        : undefined;
  };

  it('moves messages to another folder, and the server then reports them there', async () => {
    const ids = [
      graph.addMessage(inbox, { subject: 'One' }),
      graph.addMessage(inbox, { subject: 'Two', isRead: true }),
    ];
    graph.addMessage(inbox, { subject: 'Stays' });
    const sync = createSync();
    await settle(sync);

    const changed = store.moveMessages(
      [idOf('Posteingang', 'One'), idOf('Posteingang', 'Two')],
      folder('Projects').id,
    );
    expect(changed.sort()).toEqual([folder('Posteingang').id, folder('Projects').id].sort());
    expect(counts('Posteingang')).toEqual([1, 1]);
    expect(counts('Projects')).toEqual([2, 1]);
    await settle(sync);

    expect(moves()).toHaveLength(2);
    expect(ids.every((id) => graph.find(id) !== undefined)).toBe(true);
    now += 6 * MINUTE;
    await settle(sync);
    expect(subjects('Posteingang')).toEqual(['Stays']);
    expect(subjects('Projects').sort()).toEqual(['One', 'Two']);
    expect(counts('Projects')).toEqual([2, 1]);
    expect(store.hasOperations(accountId)).toBe(false);
  });

  it('keeps a moved message in its new folder while the server still has it in the old one', async () => {
    graph.addMessage(inbox, { subject: 'Moving' });
    graph.addMessage(inbox, { subject: 'Stays' });
    const sync = createSync();
    await settle(sync);

    refuseMoves(503);
    store.moveMessages([idOf('Posteingang', 'Moving')], folder('Projects').id);
    await sync.stepSafely();
    expect(store.hasOperations(accountId)).toBe(true);

    // Both folders are read from the start, and the folder list brings the server's counters.
    graph.expireSyncState();
    now += 6 * MINUTE;
    await settle(sync);
    expect(subjects('Posteingang')).toEqual(['Stays']);
    expect(subjects('Projects')).toEqual(['Moving']);
    expect(counts('Posteingang')).toEqual([1, 1]);
    expect(counts('Projects')).toEqual([1, 1]);

    graph.intercept = undefined;
    now += MINUTE;
    await settle(sync);
    now += 6 * MINUTE;
    await settle(sync);
    expect(moves().length).toBeGreaterThan(1);
    expect(subjects('Posteingang')).toEqual(['Stays']);
    expect(subjects('Projects')).toEqual(['Moving']);
    expect(store.hasOperations(accountId)).toBe(false);
  });

  it('moves a message back when the server refuses', async () => {
    graph.addMessage(inbox, { subject: 'Refused' });
    const sync = createSync();
    await settle(sync);

    refuseMoves(403);
    store.moveMessages([idOf('Posteingang', 'Refused')], folder('Projects').id);
    events = [];
    await sync.stepSafely();
    expect(subjects('Posteingang')).toEqual(['Refused']);
    expect(subjects('Projects')).toEqual([]);
    expect(counts('Posteingang')).toEqual([1, 1]);
    expect(counts('Projects')).toEqual([0, 0]);
    expect(events).toContain('folders');
  });

  it('sends nothing when a message is moved back before the first move was sent', async () => {
    graph.addMessage(inbox, { subject: 'Back' });
    const sync = createSync();
    await settle(sync);

    graph.offline = true;
    const message = idOf('Posteingang', 'Back');
    store.moveMessages([message], folder('Projects').id);
    store.moveMessages([message], folder('Posteingang').id);
    expect(store.hasOperations(accountId)).toBe(false);
    graph.offline = false;
    now += 6 * MINUTE;
    await settle(sync);
    expect(moves()).toEqual([]);
    expect(subjects('Posteingang')).toEqual(['Back']);
  });

  it('moves a message back and reads its folder again when the new folder is gone', async () => {
    const id = graph.addMessage(inbox, { subject: 'Lost' });
    const sync = createSync();
    await settle(sync);

    graph.removeFolder(projects);
    store.moveMessages([idOf('Posteingang', 'Lost')], folder('Projects').id);
    await sync.stepSafely();
    expect(subjects('Posteingang')).toEqual(['Lost']);
    expect(
      store.listSyncFolders(accountId).find((entry) => entry.remoteId === inbox)!.syncPending,
    ).toBe(1);
    await settle(sync);
    expect(subjects('Posteingang')).toEqual(['Lost']);
    expect(graph.find(id)).toBeDefined();
  });

  it('follows a message that gets a new ID when it moves', async () => {
    graph.newIdOnMove = true;
    graph.addMessage(inbox, { subject: 'Renamed' });
    const sync = createSync();
    await settle(sync);

    store.moveMessages([idOf('Posteingang', 'Renamed')], folder('Projects').id);
    await settle(sync);
    now += 6 * MINUTE;
    await settle(sync);
    expect(subjects('Projects')).toEqual(['Renamed']);
    expect(subjects('Posteingang')).toEqual([]);
  });

  it('deletes to Deleted Items and archives by role, within the account', async () => {
    graph.addFolder('Gelöschte Elemente', { wellKnown: 'deleteditems' });
    graph.addMessage(inbox, { subject: 'Old news' });
    graph.addMessage(inbox, { subject: 'Keep' });
    const sync = createSync();
    await settle(sync);

    const deleted = folder('Gelöschte Elemente').id;
    expect(store.moveToRole([idOf('Posteingang', 'Old news')], 'deleted')).toHaveLength(2);
    // Already there, and no archive folder in this mailbox: nothing happens.
    expect(store.moveToRole([idOf('Gelöschte Elemente', 'Old news')], 'deleted')).toEqual([]);
    expect(store.moveToRole([idOf('Posteingang', 'Keep')], 'archive')).toEqual([]);
    await settle(sync);
    now += 6 * MINUTE;
    await settle(sync);
    expect(subjects('Gelöschte Elemente')).toEqual(['Old news']);
    expect(subjects('Posteingang')).toEqual(['Keep']);
    expect(store.listMessages(deleted, 'all', 0, 10).total).toBe(1);
  });
});

describe('message texts', () => {
  const picture = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);

  it('fetches the texts of recent mail ahead, newest first, and then comes to rest', async () => {
    const recent = (days: number) => new Date(now - days * 86_400_000).toISOString();
    const old = graph.addMessage(inbox, { subject: 'Old', receivedDateTime: recent(45) });
    const first = graph.addMessage(inbox, { subject: 'Newest', receivedDateTime: recent(1) });
    graph.addMessage(inbox, { subject: 'Recent', receivedDateTime: recent(20) });
    graph.setBody(first, 'text', 'Plain words');
    const sync = createSync();
    await settle(sync);

    const stored = (subject: string) => {
      const id = store.search(subject, 1)[0]!.id;
      return store.getMessage(id)!.body;
    };
    expect(stored('Newest')).toEqual({ contentType: 'text', content: 'Plain words' });
    expect(stored('Recent')?.contentType).toBe('html');
    expect(stored('Old')).toBeNull();
    expect(sync.status().state).toBe('idle');

    const texts = graph.requests.filter((request) => request.startsWith('GET /me/messages/'));
    expect(texts[0]).toBe(`GET /me/messages/${first}`);
    expect(texts).not.toContain(`GET /me/messages/${old}`);
  });

  it('fetches the texts of the last year or of all mail when the user keeps more', async () => {
    const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
    graph.addMessage(inbox, { subject: 'Half a year', receivedDateTime: ago(180) });
    graph.addMessage(inbox, { subject: 'Two years', receivedDateTime: ago(730) });
    const stored = (subject: string) => store.getMessage(store.search(subject, 1)[0]!.id)!.body;
    let choice: OfflineChoice = 'year';
    const sync = createSync(() => choice);
    await settle(sync);
    expect(stored('Half a year')).not.toBeNull();
    expect(stored('Two years')).toBeNull();

    choice = 'all';
    sync.offlineChanged();
    await settle(sync);
    expect(stored('Two years')).not.toBeNull();
  });

  it('stops fetching old texts at once when the user keeps less', async () => {
    const ago = (days: number) => new Date(now - days * 86_400_000).toISOString();
    for (const days of [100, 200, 300]) {
      graph.addMessage(inbox, { subject: `Old ${days}`, receivedDateTime: ago(days) });
    }
    let choice: OfflineChoice = 'month';
    const sync = createSync(() => choice);
    await settle(sync);
    choice = 'all';
    // One step takes the waiting list for all mail and fetches its first text.
    await sync.stepSafely();
    const texts = () => graph.requests.filter((request) => request.startsWith('GET /me/messages/'));
    expect(texts()).toHaveLength(1);

    choice = 'month';
    sync.offlineChanged();
    await settle(sync);
    expect(texts()).toHaveLength(1);
  });

  it('stores attachments, and keeps the pictures that the text shows', async () => {
    const id = graph.addMessage(inbox, {
      subject: 'Pictures',
      receivedDateTime: new Date(now).toISOString(),
    });
    graph.setBody(id, 'html', '<p>Logo: <img src="cid:logo@x"> and <img src="cid:missing"></p>');
    graph.addAttachment(id, {
      name: 'logo.png',
      contentType: 'image/png',
      content: picture,
      isInline: true,
      contentId: '<logo@x>',
    });
    graph.addAttachment(id, {
      name: 'unused.png',
      contentType: 'image/png',
      content: picture,
      isInline: true,
      contentId: 'unused@x',
    });
    graph.addAttachment(id, {
      name: 'vector.svg',
      contentType: 'image/svg+xml',
      content: picture,
      isInline: true,
      contentId: 'missing',
    });
    graph.addAttachment(id, {
      name: 'report.pdf',
      contentType: 'application/pdf',
      content: picture,
    });
    graph.addAttachment(id, {
      name: 'cloud file',
      contentType: 'x',
      content: picture,
      type: 'referenceAttachment',
    });
    await settle(createSync());

    const message = store.getMessage(store.search('Pictures', 1)[0]!.id)!;
    expect(message.attachments.map((entry) => [entry.name, entry.contentId, entry.size])).toEqual([
      ['logo.png', 'logo@x', 7],
      ['unused.png', 'unused@x', 7],
      ['vector.svg', 'missing', 7],
      ['report.pdf', null, 7],
    ]);
    expect(message.inlineImages).toEqual([
      {
        contentId: 'logo@x',
        dataUrl: `data:image/png;base64,${Buffer.from(picture).toString('base64')}`,
      },
    ]);
    // Only the one picture that is shown was downloaded.
    expect(graph.requests.filter((request) => request.endsWith('/$value'))).toHaveLength(1);
  });

  it('shows pictures in the text as large as a draft may hold them, and lists larger ones', async () => {
    const id = graph.addMessage(inbox, {
      subject: 'Photos',
      receivedDateTime: new Date(now).toISOString(),
    });
    graph.setBody(id, 'html', '<p><img src="cid:photo"> <img src="cid:huge"></p>');
    // As the provider reports them: as large as a draft may hold, and one byte more.
    graph.attachmentSizeOverhead = MAX_PICTURE_SIZE - picture.length;
    for (const [contentId, content] of [
      ['photo', picture],
      ['huge', new Uint8Array([...picture, 4])],
    ] as const) {
      graph.addAttachment(id, {
        name: `${contentId}.png`,
        contentType: 'image/png',
        content,
        isInline: true,
        contentId,
      });
    }
    await settle(createSync());

    const message = store.getMessage(store.search('Photos', 1)[0]!.id)!;
    expect(message.inlineImages.map((image) => image.contentId)).toEqual(['photo']);
    expect(message.attachments.map((entry) => entry.name)).toEqual(['photo.png', 'huge.png']);
    expect(graph.requests.filter((request) => request.endsWith('/$value'))).toHaveLength(1);
  });

  it('does not ask for attachments when a message has none', async () => {
    const id = graph.addMessage(inbox, { receivedDateTime: new Date(now).toISOString() });
    await settle(createSync());
    expect(graph.requests).toContain(`GET /me/messages/${id}`);
    expect(graph.requests).not.toContain(`GET /me/messages/${id}/attachments`);
  });

  it('skips a text that cannot be fetched and goes on with the others', async () => {
    const broken = graph.addMessage(inbox, {
      subject: 'Broken',
      receivedDateTime: new Date(now).toISOString(),
    });
    graph.addMessage(inbox, {
      subject: 'Fine',
      receivedDateTime: new Date(now - 1000).toISOString(),
    });
    graph.intercept = (url) =>
      url.pathname.endsWith(`/messages/${broken}`)
        ? new Response(JSON.stringify({ error: { code: 'ErrorItemNotFound', message: 'Gone' } }), {
            status: 404,
          })
        : undefined;
    const sync = createSync();
    await settle(sync);
    expect(sync.status().state).toBe('idle');
    expect(store.getMessage(store.search('Fine', 1)[0]!.id)!.body).not.toBeNull();
    expect(
      graph.requests.filter((request) => request.endsWith(`/messages/${broken}`)),
    ).toHaveLength(1);
  });

  it('fetches the text again when the message changed', async () => {
    const id = graph.addMessage(inbox, {
      subject: 'Draft',
      bodyPreview: 'First',
      receivedDateTime: new Date(now).toISOString(),
    });
    graph.setBody(id, 'text', 'First version');
    const sync = createSync();
    await settle(sync);

    graph.updateMessage(inbox, id, { bodyPreview: 'Second' });
    graph.setBody(id, 'text', 'Second version');
    now += 31_000;
    await settle(sync);
    expect(store.getMessage(store.search('Draft', 1)[0]!.id)!.body?.content).toBe('Second version');
  });
});

describe('log', () => {
  it('tells what the sync did and what went wrong, without anything personal', async () => {
    const lines: string[] = [];
    setUpLog({
      process: 'core',
      level: 'debug',
      home: '/home/tester',
      write: (line) => lines.push(line),
    });
    try {
      // Real IDs of Microsoft are long. They point to a mailbox and must not appear either.
      const remoteId = (index: number) => `AAMkAGI2TG93AAAuAAAAAAAiQ8W967B7TKBjgx9rVEURAQ${index}`;
      const person = { name: 'Petra Lang', address: 'petra.lang@private.example' };
      const recent = new Date(now - 86_400_000).toISOString();
      const taxes = graph.addFolder('Tax papers 2026');
      const letter = graph.addMessage(taxes, {
        id: remoteId(1),
        subject: 'Salary talk',
        bodyPreview: 'Please keep this between us',
        from: { emailAddress: person },
        receivedDateTime: recent,
        hasAttachments: true,
      });
      graph.setBody(letter, 'text', 'Please keep this between us');
      graph.addAttachment(letter, {
        name: 'Medical letter.pdf',
        contentType: 'application/pdf',
        content: new Uint8Array([1]),
      });
      graph.addMessage(inbox, {
        id: remoteId(2),
        subject: 'Salary talk',
        from: { emailAddress: person },
      });
      token = async () => 'eyJhbGciOiJSUzI1NiJ9.c2VjcmV0LXRva2Vu.c2lnbmF0dXJl';

      // Once the server asks to wait. Later it refuses, naming the folder and the person.
      let requests = 0;
      graph.intercept = () =>
        ++requests === 3
          ? new Response('{}', { status: 429, headers: { 'Retry-After': '1' } })
          : undefined;
      const sync = createSync();
      await settle(sync);
      const [unread] = store.listMessages(folder('Posteingang').id, 'all', 0, 10).messages;
      store.setRead([unread!.id], true);
      graph.intercept = () =>
        new Response(
          JSON.stringify({
            error: {
              code: 'ErrorAccessDenied',
              message: `Access to 'Tax papers 2026' of ${person.address} (${person.name}) is denied`,
            },
          }),
          { status: 403 },
        );
      now += 6 * MINUTE;
      await sync.stepSafely();
      await sync.stepSafely();
      expect(sync.status().state).toBe('error');

      const text = lines.join('\n');
      expect(text).toContain('Microsoft Graph asked to wait');
      expect(text).toContain('Read a page of a folder');
      expect(text).toMatch(/A change was refused and undone here .*code=ErrorAccessDenied/);
      expect(text).toMatch(
        /The sync stopped account=\d+ state=error before=idle .*code=ErrorAccessDenied/,
      );
      for (const line of text.split('\n'))
        expect(line).toMatch(new RegExp(`${LOG_LINE.source}|^ {4}at `));
      const secrets = [
        'Petra',
        'petra.lang',
        'private.example',
        'Tax papers',
        'Salary',
        'Medical',
        'between us',
        'AAMkAGI2TG93',
        'c2VjcmV0',
        '/home/',
      ];
      for (const secret of secrets) expect(text).not.toContain(secret);
    } finally {
      setUpLog(undefined);
    }
  });
});

describe('drafts written here', () => {
  const anna = { name: 'Anna Berg', address: 'anna@remote.example' };
  const content = (text: string, subject = 'Plans') => ({
    to: [anna],
    cc: [],
    bcc: [{ name: '', address: 'boss@remote.example' }],
    subject,
    text,
  });
  const posts = () => graph.requests.filter((request) => request === 'POST /me/messages');
  const patches = () => graph.requests.filter((request) => request.startsWith('PATCH '));
  const remoteIdOf = (id: number) => store.getRemoteMessage(id)?.remoteId;
  const refuse = (status: number, test: (url: URL, method: string) => boolean) => {
    graph.intercept = (url, method) =>
      test(url, method)
        ? new Response(JSON.stringify({ error: { code: 'Test', message: 'No' } }), { status })
        : undefined;
  };

  beforeEach(() => {
    graph.addFolder('Gelöschte Elemente', { wellKnown: 'deleteditems' });
  });

  it('makes a draft in plain text at the provider as plain text', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId }, now, true)!;
    store.saveDraft(id, content('Hi Anna,\n\nsee <you>'));
    await settle(sync);
    expect(graph.body(remoteIdOf(id)!)).toEqual({
      contentType: 'text',
      content: 'Hi Anna,\n\nsee <you>',
    });
  });

  it('makes a draft at the provider once it has text, and saves later versions over it', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    await settle(sync);
    expect(posts()).toEqual([]);

    store.saveDraft(id, content('<p>Hi Anna</p>'));
    await settle(sync);
    expect(posts()).toHaveLength(1);
    const remoteId = remoteIdOf(id)!;
    expect(graph.find(remoteId)).toMatchObject({
      subject: 'Plans',
      toRecipients: [{ emailAddress: anna }],
    });
    expect(graph.bccOf(remoteId)).toEqual([{ emailAddress: { address: 'boss@remote.example' } }]);
    expect(graph.body(remoteId)!.content).toContain('<p style="margin: 0">Hi Anna</p>');

    store.saveDraft(id, content('<p>Hi Anna, see you</p>'));
    await settle(sync);
    expect(patches()).toEqual([`PATCH /me/messages/${remoteId}`]);
    expect(graph.body(remoteId)!.content).toContain('see you');

    // The check of the Drafts folder finds the same draft, not a second one.
    now += 6 * MINUTE;
    await settle(sync);
    const listed = store.listMessages(folder('Entwürfe').id, 'all', 0, 10).messages;
    expect(listed).toMatchObject([{ id, subject: 'Plans', isDraft: true }]);
    expect(store.hasDraftsToSend(accountId)).toBe(false);
  });

  it('keeps a draft while offline and makes it when the connection is back', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Written offline</p>'));
    graph.offline = true;
    await sync.stepSafely();
    expect(sync.status().state).toBe('offline');

    graph.offline = false;
    now += MINUTE;
    await settle(sync);
    expect(graph.body(remoteIdOf(id)!)!.content).toContain('Written offline');
  });

  it('answers in the conversation of the message, with what the user wrote meanwhile', async () => {
    const source = graph.addMessage(inbox, { subject: 'Plans', from: { emailAddress: anna } });
    const sync = createSync();
    await settle(sync);
    const [sourceMessage] = store.listMessages(folder('Posteingang').id, 'all', 0, 10).messages;
    const { id } = store.createDraft({ kind: 'reply', messageId: sourceMessage!.id })!;
    expect(store.getDraft(id)).toMatchObject({ subject: 'RE: Plans', to: [anna] });

    store.saveDraft(id, content('<p>First</p>', 'RE: Plans'));
    // While the provider makes the answer, the user writes on.
    graph.intercept = (url) => {
      if (url.pathname.endsWith('/createReply')) {
        graph.intercept = undefined;
        store.saveDraft(id, content('<p>Second</p>', 'RE: Plans'));
      }
      return undefined;
    };
    await settle(sync);
    const remoteId = remoteIdOf(id)!;
    expect(graph.requests).toContain(`POST /me/messages/${source}/createReply`);
    expect(posts()).toEqual([]);
    expect(graph.find(remoteId)!.conversationId).toBe(`conversation-${source}`);
    expect(graph.body(remoteId)!.content).toContain('Second');
    expect(graph.body(remoteId)!.content).toContain('<b>From:</b> Anna Berg');
    expect(store.hasDraftsToSend(accountId)).toBe(false);
  });

  it('makes an answer on its own when the message it answers is gone there', async () => {
    const source = graph.addMessage(inbox, { subject: 'Plans' });
    const sync = createSync();
    await settle(sync);
    const [sourceMessage] = store.listMessages(folder('Posteingang').id, 'all', 0, 10).messages;
    graph.removeMessage(inbox, source);
    const { id } = store.createDraft({ kind: 'replyAll', messageId: sourceMessage!.id })!;
    store.saveDraft(id, content('<p>Still here</p>', 'RE: Plans'));
    await settle(sync);
    expect(posts()).toHaveLength(1);
    expect(graph.body(remoteIdOf(id)!)!.content).toContain('Still here');
  });

  it('does not let the sync undo or remove a draft the provider does not have as it is here', async () => {
    const sync = createSync();
    await settle(sync);
    const first = store.createDraft({ kind: 'new', accountId })!.id;
    store.saveDraft(first, content('<p>Saved</p>', 'Saved'));
    await settle(sync);
    const remoteId = remoteIdOf(first)!;

    refuse(503, (_url, method) => method !== 'GET');
    const second = store.createDraft({ kind: 'new', accountId })!.id;
    store.saveDraft(second, content('<p>Waiting</p>', 'Waiting'));
    store.saveDraft(first, content('<p>Newer</p>', 'Newer'));
    // Open in the editor, nothing written yet.
    const empty = store.createDraft({ kind: 'new', accountId })!.id;
    // Meanwhile the server reports its older version, and its Drafts folder is read again.
    graph.updateMessage(drafts, remoteId, { subject: 'Older elsewhere' });
    graph.expireSyncState();
    now += 6 * MINUTE;
    await settle(sync);
    expect(subjects('Entwürfe').sort()).toEqual(['', 'Newer', 'Waiting']);
    expect(folder('Entwürfe').totalCount).toBe(3);
    store.closeDraft(empty);

    graph.intercept = undefined;
    now += 11 * MINUTE;
    await settle(sync);
    expect(graph.find(remoteId)!.subject).toBe('Newer');
    expect(graph.find(remoteIdOf(second)!)!.subject).toBe('Waiting');
    now += 6 * MINUTE;
    await settle(sync);
    expect(subjects('Entwürfe').sort()).toEqual(['Newer', 'Waiting']);
  });

  it('makes a draft again that was sent or deleted elsewhere while the user wrote here', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>One</p>'));
    await settle(sync);
    const before = remoteIdOf(id)!;

    graph.removeMessage(drafts, before);
    store.saveDraft(id, content('<p>Two</p>'));
    // The server reports it gone before the new version reaches it.
    refuse(503, (_url, method) => method === 'PATCH');
    now += 6 * MINUTE;
    await settle(sync);
    expect(subjects('Entwürfe')).toEqual(['Plans']);
    graph.intercept = undefined;
    now += MINUTE;
    await settle(sync);
    const after = remoteIdOf(id)!;
    expect(after).not.toBe(before);
    expect(graph.body(after)!.content).toContain('Two');
    now += 6 * MINUTE;
    await settle(sync);
    expect(subjects('Entwürfe')).toEqual(['Plans']);
  });

  it('throws drafts away: to Deleted Items there, for good when the provider never had them', async () => {
    const sync = createSync();
    await settle(sync);
    const kept = store.createDraft({ kind: 'new', accountId })!.id;
    store.saveDraft(kept, content('<p>Kept</p>', 'Kept'));
    await settle(sync);
    const remoteId = remoteIdOf(kept)!;

    graph.offline = true;
    const never = store.createDraft({ kind: 'new', accountId })!.id;
    store.saveDraft(never, content('<p>Never</p>', 'Never'));
    store.discardDraft(kept);
    store.discardDraft(never);
    expect(subjects('Entwürfe')).toEqual([]);
    expect(subjects('Gelöschte Elemente')).toEqual(['Kept']);
    // As in Outlook, it stays a draft there, and opens with what it had.
    expect(store.getMessage(kept)!.isDraft).toBe(true);
    expect(store.openDraft(kept)!.text).toContain('Kept');

    graph.offline = false;
    now += MINUTE;
    await settle(sync);
    expect(graph.requests).toContain(`POST /me/messages/${remoteId}/move`);
    expect(posts()).toHaveLength(1);
  });

  describe('going on in another account', () => {
    let other: number;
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

    beforeEach(() => {
      other = store.addAccount('imap', 'other-1', 'me@other.example', 'Me Other');
      const base = { accountId: other, parentId: null, isFavorite: false };
      store.insertFolder({ ...base, name: 'Drafts', role: 'drafts', sortOrder: 0 });
    });

    it('moves the draft the provider has to Deleted Items', async () => {
      const sync = createSync();
      await settle(sync);
      const { id } = store.createDraft({ kind: 'new', accountId })!;
      store.saveDraft(id, content('<p>Hello</p>'));
      store.addAttachments(id, [file]);
      await settle(sync);
      const remoteId = remoteIdOf(id)!;
      expect(store.getDraft(id)!.attachments.map((entry) => entry.state)).toEqual(['ready']);

      const moved = store.changeDraftAccount(id, other, content('<p>Hello</p>'))!.id;
      const fresh = { accountId: other, remoteId: null, saved: false, files: ['a.txt:uploading'] };
      expect(waits(moved)).toEqual(fresh);
      expect(subjects('Entwürfe')).toEqual([]);
      expect(subjects('Gelöschte Elemente')).toEqual(['Plans']);

      now += MINUTE;
      await settle(sync);
      expect(graph.requests).toContain(`POST /me/messages/${remoteId}/move`);
      expect(posts()).toHaveLength(1);
      // The sync of the account before leaves the new draft to its own provider.
      expect(waits(moved)).toEqual(fresh);
    });

    it('sends from the mailbox of the chosen account, and from no other', async () => {
      const work = new FakeGraph();
      work.address = 'me@work.example';
      for (const [name, wellKnown] of [
        ['Inbox', 'inbox'],
        ['Sent Items', 'sentitems'],
        ['Drafts', 'drafts'],
        ['Deleted Items', 'deleteditems'],
      ] as const) {
        work.addFolder(name, { wellKnown });
      }
      const workId = store.addAccount('graph', 'work-1', 'me@work.example', 'Me Work');
      const home = createSync();
      const office = createSync(undefined, { graph: work, accountId: workId });
      await settle(home);
      await settle(office);
      const both = async () => {
        await settle(home);
        await settle(office);
      };
      const sends = (server: FakeGraph) =>
        server.requests.filter((request) => /\/send(Mail)?$/.test(request)).length;

      // The first mailbox has the draft, with a file, when the user chooses the other one.
      const { id } = store.createDraft({ kind: 'new', accountId })!;
      store.saveDraft(id, content('<p>Hello</p>'));
      store.addAttachments(id, [file]);
      await both();
      const moved = store.changeDraftAccount(id, workId, content('<p>Hello</p>'))!.id;
      expect(store.getDraft(moved)!.from).toEqual({ name: 'Me Work', address: 'me@work.example' });
      expect(store.requestSend(id, now)).toBeNull();
      expect(store.requestSend(moved, now)).not.toBeNull();
      await both();
      now += MINUTE;
      await both();
      expect([sends(graph), graph.sent.length]).toEqual([0, 0]);
      expect([sends(work), work.sent.length]).toEqual([1, 1]);
      expect(store.getMessage(moved)).toMatchObject({
        accountId: workId,
        isDraft: false,
        from: { address: 'me@work.example' },
      });
      expect(subjects('Gelöschte Elemente')).toEqual(['Plans']);
      expect(subjects('Gesendete Elemente')).toEqual([]);

      // Chosen and sent in the same moment, before either mailbox heard of the draft.
      const { id: quick } = store.createDraft({ kind: 'new', accountId })!;
      store.saveDraft(quick, content('<p>Quick</p>', 'Quick'));
      const quickMoved = store.changeDraftAccount(quick, workId, content('<p>Quick</p>', 'Quick'))!;
      store.requestSend(quickMoved.id, now);
      await both();
      now += MINUTE;
      await both();
      expect([sends(graph), graph.sent.length]).toEqual([0, 0]);
      expect([sends(work), work.sent.length]).toEqual([2, 2]);

      // Back to the first mailbox: now that one sends, and the other does not again.
      const { id: third } = store.createDraft({ kind: 'new', accountId: workId })!;
      store.saveDraft(third, content('<p>Back</p>', 'Back'));
      await both();
      const back = store.changeDraftAccount(third, accountId, content('<p>Back</p>', 'Back'))!.id;
      store.requestSend(back, now);
      await both();
      now += MINUTE;
      await both();
      expect([sends(graph), graph.sent.length]).toEqual([1, 1]);
      expect([sends(work), work.sent.length]).toEqual([2, 2]);
    });

    it('moves a draft there that was being made at that moment', async () => {
      const sync = createSync();
      await settle(sync);
      const { id } = store.createDraft({ kind: 'new', accountId })!;
      store.saveDraft(id, content('<p>Hello</p>'));
      store.addAttachments(id, [file]);
      let moved = 0;
      graph.intercept = (url, method) => {
        if (method === 'POST' && url.pathname.endsWith('/me/messages')) {
          graph.intercept = undefined;
          moved = store.changeDraftAccount(id, other, content('<p>Hello</p>'))!.id;
        }
        return undefined;
      };
      await settle(sync);
      expect(graph.requests.filter((request) => request.endsWith('/move'))).toHaveLength(1);
      expect(graph.requests.filter((request) => request.includes('/attachments'))).toEqual([]);
      expect(waits(moved)).toEqual({
        accountId: other,
        remoteId: null,
        saved: false,
        files: ['a.txt:uploading'],
      });

      now += 6 * MINUTE;
      await settle(sync);
      expect(subjects('Entwürfe')).toEqual([]);
      expect(subjects('Gelöschte Elemente')).toEqual(['Plans']);
    });

    it('leaves a file alone that was going up at that moment', async () => {
      const sync = createSync();
      await settle(sync);
      const { id } = store.createDraft({ kind: 'new', accountId })!;
      store.saveDraft(id, content('<p>Hello</p>'));
      await settle(sync);
      store.addAttachments(id, [file]);
      let moved = 0;
      graph.intercept = (url, method) => {
        if (method === 'POST' && url.pathname.endsWith('/attachments')) {
          graph.intercept = undefined;
          moved = store.changeDraftAccount(id, other, content('<p>Hello</p>'))!.id;
        }
        return undefined;
      };
      await settle(sync);
      expect(moved).toBeGreaterThan(0);
      expect(waits(moved)).toEqual({
        accountId: other,
        remoteId: null,
        saved: false,
        files: ['a.txt:uploading'],
      });
      expect(subjects('Gelöschte Elemente')).toEqual(['Plans']);
    });
  });

  it('sends a draft thrown away while it was being made to Deleted Items there too', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Gone soon</p>'));
    graph.intercept = (url, method) => {
      if (method === 'POST' && url.pathname.endsWith('/me/messages')) {
        graph.intercept = undefined;
        store.discardDraft(id);
      }
      return undefined;
    };
    await settle(sync);
    expect(graph.requests.filter((request) => request.endsWith('/move'))).toHaveLength(1);

    now += 6 * MINUTE;
    await settle(sync);
    expect(subjects('Entwürfe')).toEqual([]);
    expect(subjects('Gelöschte Elemente')).toEqual(['Plans']);
  });

  it('moves a draft there that was moved here before the provider had it', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Filed</p>'));
    store.moveMessages([id], folder('Projects').id);
    await settle(sync);
    expect(graph.requests).toContain(`POST /me/messages/${remoteIdOf(id)}/move`);

    now += 6 * MINUTE;
    await settle(sync);
    expect(subjects('Projects')).toEqual(['Plans']);
    expect(subjects('Entwürfe')).toEqual([]);
  });

  it('tries a refused draft again later and keeps its text meanwhile', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Stubborn</p>'));
    refuse(400, (_url, method) => method === 'POST');
    await settle(sync);
    expect(store.nextDraftAt(accountId)).toBe(now + 15_000);
    now += 15_000;
    await settle(sync);
    expect(store.nextDraftAt(accountId)).toBe(now + 30_000);
    expect(store.getDraft(id)!.text).toBe('<p>Stubborn</p>');

    graph.intercept = undefined;
    now += 30_000;
    await settle(sync);
    expect(graph.body(remoteIdOf(id)!)!.content).toContain('Stubborn');
  });
});

describe('sending', () => {
  const anna = { name: 'Anna Berg', address: 'anna@remote.example' };
  const content = (text: string) => ({ to: [anna], cc: [], bcc: [], subject: 'Plans', text });
  const sends = () => graph.requests.filter((request) => request.endsWith('/send'));
  const remoteIdOf = (id: number) => store.getRemoteMessage(id)?.remoteId;
  const listed = (name: string) =>
    store.listMessages(folder(name).id, 'all', 0, 50).messages.map(({ id, isDraft }) => ({
      id,
      isDraft,
    }));
  const answer = (status: number, message = 'No') =>
    new Response(JSON.stringify({ error: { code: 'Test', message } }), { status });

  beforeEach(() => {
    graph.addFolder('Gelöschte Elemente', { wellKnown: 'deleteditems' });
    graph.addFolder('Postausgang', { wellKnown: 'outbox' });
  });

  it('saves the latest version, sends it once and finds it in Sent Items under the same ID', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>First</p>'));
    await settle(sync);
    const remoteId = remoteIdOf(id)!;

    store.saveDraft(id, content('<p>Last words</p>'));
    store.requestSend(id);
    // It waits in the Outbox, and is no draft to edit any more.
    expect(listed('Postausgang')).toEqual([{ id, isDraft: false }]);
    expect(listed('Entwürfe')).toEqual([]);
    events = [];
    await settle(sync);
    expect(graph.sent).toEqual([remoteId]);
    expect(graph.body(remoteId)!.content).toContain('Last words');
    expect(graph.find(remoteId)).toMatchObject({ isDraft: false });
    expect(listed('Gesendete Elemente')).toEqual([{ id, isDraft: false }]);
    expect(listed('Postausgang')).toEqual([]);
    expect(store.getDraft(id)).toBeNull();
    expect(events).toContain(
      `messages:${[folder('Postausgang').id, folder('Gesendete Elemente').id].join(',')}`,
    );

    // The next checks find the sent copy as the same message.
    now += 6 * MINUTE;
    await settle(sync);
    expect(listed('Gesendete Elemente')).toEqual([{ id, isDraft: false }]);
    expect(listed('Entwürfe')).toEqual([]);
    expect(store.hasDraftsToSend(accountId)).toBe(false);
  });

  it('sends a new message the provider did not have yet from Drafts, and moves nothing', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Quick</p>'));
    store.requestSend(id);
    const mark = graph.requests.length;
    await settle(sync);
    const remoteId = remoteIdOf(id)!;
    expect(graph.requests.slice(mark).filter((request) => !request.startsWith('GET'))).toEqual([
      'POST /me/messages',
      `POST /me/messages/${remoteId}/send`,
    ]);
    // Later checks of all folders leave it in Sent Items, there and here.
    now += 6 * MINUTE;
    await settle(sync);
    expect(graph.find(remoteId)).toMatchObject({ isDraft: false });
    expect(listed('Gesendete Elemente')).toEqual([{ id, isDraft: false }]);
    expect(listed('Postausgang')).toEqual([]);
  });

  it('keeps a message in the Outbox while offline, and sends a reply nobody wrote in', async () => {
    const source = graph.addMessage(inbox, { subject: 'Lunch?', from: { emailAddress: anna } });
    const sync = createSync();
    await settle(sync);
    const [sourceMessage] = store.listMessages(folder('Posteingang').id, 'all', 0, 10).messages;
    const { id } = store.createDraft({ kind: 'reply', messageId: sourceMessage!.id })!;
    store.requestSend(id);
    // Neither closing the editor nor a new start takes it for an untouched draft.
    store.closeDraft(id);
    store.removeUntouchedDrafts();

    graph.offline = true;
    await sync.stepSafely();
    expect(sync.status().state).toBe('offline');
    expect(listed('Postausgang')).toEqual([{ id, isDraft: false }]);

    graph.offline = false;
    const mark = graph.requests.length;
    await settle(sync);
    const remoteId = remoteIdOf(id)!;
    expect(graph.requests.slice(mark).filter((request) => !request.startsWith('GET'))).toEqual([
      `POST /me/messages/${source}/createReply`,
      `PATCH /me/messages/${remoteId}`,
      `POST /me/messages/${remoteId}/send`,
    ]);
    expect(graph.sent).toEqual([remoteId]);
    expect(graph.find(remoteId)).toMatchObject({ subject: 'RE: Lunch?' });
    expect(listed('Gesendete Elemente')).toEqual([{ id, isDraft: false }]);
  });

  it('does not send twice when the answer to a request to send was lost', async () => {
    const fetch = graph.fetch;
    let lose = true;
    // The provider sends it, but the answer never arrives.
    (graph as { fetch: typeof fetch }).fetch = async (address, init) => {
      const response = await fetch(address, init);
      if (lose && address.endsWith('/send')) {
        lose = false;
        throw new TypeError('fetch failed');
      }
      return response;
    };
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Once</p>'));
    store.requestSend(id);
    await sync.stepSafely();
    await sync.stepSafely();
    expect(sync.status().state).toBe('offline');
    expect(graph.sent).toHaveLength(1);

    await settle(sync);
    expect(graph.sent).toHaveLength(1);
    expect(sends()).toHaveLength(1);
    expect(listed('Gesendete Elemente')).toEqual([{ id, isDraft: false }]);
  });

  it('sends again after a time-out that did not send, and after server trouble', async () => {
    let failures = [504, 500];
    graph.intercept = (url, method) => {
      if (method !== 'POST' || !url.pathname.endsWith('/send') || failures.length === 0) return;
      const [status, ...rest] = failures;
      failures = rest;
      return answer(status!);
    };
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Persistent</p>'));
    store.requestSend(id);
    await settle(sync);
    // A POST is not repeated after a gateway time-out: it waits for its turn instead.
    expect(sends()).toHaveLength(1);
    expect(listed('Postausgang')).toEqual([{ id, isDraft: false }]);

    now += 15_000;
    await settle(sync);
    expect(sends()).toHaveLength(2);
    now += 30_000;
    await settle(sync);
    expect(graph.sent).toHaveLength(1);
    expect(listed('Gesendete Elemente')).toEqual([{ id, isDraft: false }]);
  });

  it('brings a refused message back to Drafts with the reason, and sends it once fixed', async () => {
    graph.intercept = (url, method) =>
      method === 'POST' && url.pathname.endsWith('/send')
        ? answer(400, 'The recipient is not valid')
        : undefined;
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Hello</p>'));
    store.requestSend(id);
    events = [];
    await settle(sync);
    expect(graph.sent).toEqual([]);
    expect(listed('Entwürfe')).toEqual([{ id, isDraft: true }]);
    expect(store.getDraft(id)!.sendError).toBe('The recipient is not valid');
    // The UI tells the user, whose editor may have closed long ago.
    expect(events).toContain(`refused:${id}`);
    expect(store.hasDraftsToSend(accountId)).toBe(false);

    graph.intercept = undefined;
    store.requestSend(id);
    expect(store.getDraft(id)!.sendError).toBeNull();
    await settle(sync);
    expect(graph.sent).toHaveLength(1);
    expect(listed('Gesendete Elemente')).toEqual([{ id, isDraft: false }]);
  });

  it('does not let a check of Drafts pull a message out of the Outbox while it waits', async () => {
    graph.intercept = (url, method) =>
      method === 'POST' && url.pathname.endsWith('/send') ? answer(500) : undefined;
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Waiting</p>'));
    store.requestSend(id);
    await settle(sync);
    now += 6 * MINUTE;
    await settle(sync);
    expect(graph.requests.some((request) => request.includes(`${drafts}/messages/delta`))).toBe(
      true,
    );
    expect(listed('Postausgang')).toEqual([{ id, isDraft: false }]);
    expect(listed('Entwürfe')).toEqual([]);

    // Nor a round from the start, which finds it in Drafts there and not in the Outbox.
    graph.expireSyncState();
    now += 6 * MINUTE;
    await settle(sync);
    expect(listed('Postausgang')).toEqual([{ id, isDraft: false }]);
    expect(listed('Entwürfe')).toEqual([]);
  });

  it('waits the time to undo before it sends, and sends nothing taken back meanwhile', async () => {
    const SECOND = 1000;
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Maybe</p>'));
    await settle(sync);
    const remoteId = remoteIdOf(id)!;

    store.saveDraft(id, content('<p>Not yet</p>'));
    store.requestSend(id, now, 10 * SECOND);
    await settle(sync);
    expect(graph.sent).toEqual([]);
    expect(graph.body(remoteId)!.content).not.toContain('Not yet');
    expect(listed('Postausgang')).toEqual([{ id, isDraft: false }]);
    // The sync wakes when the time is up.
    expect(await sync.stepSafely()).toBe(10 * SECOND);

    // Taken back, it is a draft where it was, and the provider gets it as a draft.
    expect(store.unsend(id)!.sort()).toEqual(
      [folder('Entwürfe').id, folder('Postausgang').id].sort(),
    );
    expect(listed('Entwürfe')).toEqual([{ id, isDraft: true }]);
    expect(listed('Postausgang')).toEqual([]);
    expect(store.getDraft(id)).toMatchObject({ sendError: null, text: '<p>Not yet</p>' });
    expect(store.unsend(id)).toBeNull();
    await settle(sync);
    now += 10 * SECOND;
    await settle(sync);
    expect(graph.sent).toEqual([]);
    expect(graph.body(remoteId)!.content).toContain('Not yet');

    // Sent again, it goes once its time is up.
    store.requestSend(id, now, 5 * SECOND);
    now += 4 * SECOND;
    await settle(sync);
    expect(graph.sent).toEqual([]);
    now += SECOND;
    await settle(sync);
    expect(graph.sent).toEqual([remoteId]);
    expect(store.unsend(id)).toBeNull();
    expect(listed('Gesendete Elemente')).toEqual([{ id, isDraft: false }]);
  });

  it('takes a message back while its last version goes up, but not once the request to send left', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>First</p>'));
    await settle(sync);
    const remoteId = remoteIdOf(id)!;
    const answers: (number[] | null)[] = [];
    let takeBackOn: string | undefined = 'PATCH';
    graph.intercept = (url, method) => {
      const sending = url.pathname.endsWith('/send');
      if (method === takeBackOn && (method === 'PATCH' || sending)) {
        takeBackOn = undefined;
        answers.push(store.unsend(id));
      }
      return undefined;
    };

    store.saveDraft(id, content('<p>Second</p>'));
    store.requestSend(id);
    await settle(sync);
    expect(answers).toHaveLength(1);
    expect(answers[0]).not.toBeNull();
    expect(graph.sent).toEqual([]);
    expect(graph.body(remoteId)!.content).toContain('Second');
    expect(listed('Entwürfe')).toEqual([{ id, isDraft: true }]);

    takeBackOn = 'POST';
    store.requestSend(id);
    await settle(sync);
    expect(answers).toHaveLength(2);
    expect(answers[1]).toBeNull();
    expect(graph.sent).toEqual([remoteId]);
    expect(listed('Gesendete Elemente')).toEqual([{ id, isDraft: false }]);
  });

  it('stops sending a message taken out of the Outbox', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Never mind</p>'));
    await settle(sync);
    const remoteId = remoteIdOf(id)!;
    graph.offline = true;
    store.requestSend(id);
    store.moveToRole([id], 'deleted');
    graph.offline = false;
    await settle(sync);
    expect(graph.sent).toEqual([]);
    expect(graph.find(remoteId)).toMatchObject({ isDraft: true });
    expect(listed('Gelöschte Elemente')).toEqual([{ id, isDraft: true }]);
  });

  it('makes a draft again that is gone there when it is sent, and sends that', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Again</p>'));
    await settle(sync);
    const first = remoteIdOf(id)!;
    graph.removeMessage(drafts, first);
    store.requestSend(id);
    await settle(sync);
    const second = remoteIdOf(id)!;
    expect(second).not.toBe(first);
    expect(graph.sent).toEqual([second]);
    expect(graph.body(second)!.content).toContain('Again');
  });
});

describe('drafts written elsewhere', () => {
  const anna = { emailAddress: { name: 'Anna Berg', address: 'anna@remote.example' } };
  const boss = { emailAddress: { name: '', address: 'boss@remote.example' } };
  const reply =
    '<html><head><style>.q { color: gray }</style></head><body>' +
    '<div class="elementToProof">Started on the phone</div><div id="appendonsend"></div>' +
    '<hr style="display:inline-block;width:98%" tabindex="-1">' +
    '<div id="divRplyFwdMsg" dir="ltr"><b>From:</b> Anna</div><div class="q">Earlier</div>' +
    '</body></html>';
  const listed = (name: string) =>
    store
      .listMessages(folder(name).id, 'all', 0, 50)
      .messages.map(({ id, subject, isDraft }) => ({ id, subject, isDraft }));
  const idOf = (subject: string) =>
    listed('Entwürfe').find((entry) => entry.subject === subject)!.id;
  let remoteId: string;

  beforeEach(() => {
    graph.addFolder('Postausgang', { wellKnown: 'outbox' });
    // As Graph has it, a draft has no sender yet.
    remoteId = graph.addMessage(drafts, {
      subject: 'RE: Plans',
      from: null,
      toRecipients: [anna],
      bccRecipients: [boss],
      isRead: true,
      isDraft: true,
    });
    graph.setBody(remoteId, 'html', reply);
    graph.addMessage(drafts, { subject: 'Moved here', isDraft: false });
  });

  it('shows them as drafts and opens them with the text apart from the quote', async () => {
    const sync = createSync();
    await settle(sync);
    const id = idOf('RE: Plans');
    expect(listed('Entwürfe')).toContainEqual({ id, subject: 'RE: Plans', isDraft: true });
    // A message moved into Drafts is no draft.
    expect(store.openDraft(idOf('Moved here'))).toBeNull();

    await sync.loadBody(id, remoteId);
    expect(store.openDraft(id)).toMatchObject({
      kind: 'new',
      from: { name: 'Me', address: 'me@remote.example' },
      to: [{ name: 'Anna Berg', address: 'anna@remote.example' }],
      bcc: [{ name: '', address: 'boss@remote.example' }],
      subject: 'RE: Plans',
      text: '<div class="elementToProof">Started on the phone</div>',
      quote:
        '<style>.q { color: gray }</style><div id="appendonsend"></div>' +
        '<hr style="display:inline-block;width:98%" tabindex="-1">' +
        '<div id="divRplyFwdMsg" dir="ltr"><b>From:</b> Anna</div><div class="q">Earlier</div>',
    });

    // Closed without a change, it opens next time with what was changed elsewhere meanwhile.
    store.closeDraft(id);
    expect(store.getDraft(id)).toBeNull();
    expect(listed('Entwürfe')).toContainEqual({ id, subject: 'RE: Plans', isDraft: true });
    graph.setBody(remoteId, 'html', reply.replace('Started', 'Changed'));
    graph.updateMessage(drafts, remoteId, { bodyPreview: 'Changed on the phone' });
    now += 16 * MINUTE;
    await settle(sync);
    await sync.loadBody(id, remoteId);
    expect(store.openDraft(id)!.text).toContain('Changed on the phone');
  });

  it('saves a change with Bcc and quote kept, and sends it', async () => {
    const sync = createSync();
    await settle(sync);
    const id = idOf('RE: Plans');
    await sync.loadBody(id, remoteId);
    const draft = store.openDraft(id)!;
    store.saveDraft(id, { ...draft, text: '<p>Finished here</p>' });
    store.closeDraft(id);
    await settle(sync);

    // Nothing is made anew.
    const made = graph.requests.filter(
      (request) => request === 'POST /me/messages' || request.includes('/create'),
    );
    expect(made).toEqual([]);
    expect(graph.bccOf(remoteId)).toEqual([{ emailAddress: { address: 'boss@remote.example' } }]);
    const body = graph.body(remoteId)!.content;
    expect(body).toContain('Finished here');
    expect(body).not.toContain('Started on the phone');
    expect(body).toContain(
      '<div id="divRplyFwdMsg" dir="ltr"><b>From:</b> Anna</div><div class="q">Earlier</div>',
    );
    // What the user wrote here stays after the editor closed.
    expect(store.openDraft(id)!.text).toBe('<p>Finished here</p>');

    store.requestSend(id);
    await settle(sync);
    expect(graph.sent).toEqual([remoteId]);
    expect(listed('Gesendete Elemente')).toEqual([{ id, subject: 'RE: Plans', isDraft: false }]);
  });

  it('sends one nobody changed here as it is', async () => {
    const sync = createSync();
    await settle(sync);
    const id = idOf('RE: Plans');
    await sync.loadBody(id, remoteId);
    store.openDraft(id);
    store.requestSend(id);
    await settle(sync);
    const changes = graph.requests.filter(
      (request) => !request.startsWith('GET') && request !== 'POST /$batch',
    );
    expect(changes).toEqual([`POST /me/messages/${remoteId}/send`]);
    expect(graph.body(remoteId)!.content).toBe(reply);
  });

  it('takes one sent elsewhere for a draft no more', async () => {
    const sync = createSync();
    await settle(sync);
    const id = idOf('RE: Plans');
    await sync.loadBody(id, remoteId);
    store.openDraft(id);
    graph.moveMessage(remoteId, drafts, sent);
    graph.updateMessage(sent, remoteId, { isDraft: false });
    now += 16 * MINUTE;
    await settle(sync);

    expect(listed('Gesendete Elemente')).toEqual([{ id, subject: 'RE: Plans', isDraft: false }]);
    expect(store.getDraft(id)).toBeNull();
    expect(store.openDraft(id)).toBeNull();
  });
});

describe('attachments', () => {
  const anna = { name: 'Anna Berg', address: 'anna@remote.example' };
  const content = (text: string) => ({ to: [anna], cc: [], bcc: [], subject: 'Files', text });
  const remoteIdOf = (id: number) => store.getRemoteMessage(id)?.remoteId;
  const bytes = (size: number, seed = 1) => {
    const result = new Uint8Array(size);
    for (let index = 0; index < size; index++) result[index] = (index * 31 + seed) % 251;
    return result;
  };
  const file = (name: string, size: number, seed = 1) => ({
    name,
    contentType: 'application/octet-stream',
    content: bytes(size, seed),
  });
  const there = (remoteId: string) =>
    graph
      .attachmentsOf(remoteId)
      .map((entry) => ({ name: entry.name, size: entry.content.length }));
  const states = (id: number) =>
    store.draftAttachments(id).map(({ name, state }) => ({ name, state }));
  const count = (part: string) => graph.requests.filter((request) => request.includes(part)).length;
  const MB = 1024 * 1024;

  beforeEach(() => {
    graph.addFolder('Gelöschte Elemente', { wellKnown: 'deleteditems' });
    graph.addFolder('Postausgang', { wellKnown: 'outbox' });
  });

  it('uploads small files whole and large ones in parts, then sends them along', async () => {
    graph.attachmentSizeOverhead = 64;
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>See the files</p>'));
    store.addAttachments(id, [file('notes.txt', 1000), file('video.bin', 9 * MB, 7)]);
    expect(states(id)).toEqual([
      { name: 'notes.txt', state: 'uploading' },
      { name: 'video.bin', state: 'uploading' },
    ]);
    expect(store.getMessage(id)!.hasAttachments).toBe(true);
    await settle(sync);

    const remoteId = remoteIdOf(id)!;
    expect(there(remoteId)).toEqual([
      { name: 'notes.txt', size: 1000 },
      { name: 'video.bin', size: 9 * MB },
    ]);
    expect(Buffer.from(graph.attachmentsOf(remoteId)[1]!.content).equals(bytes(9 * MB, 7))).toBe(
      true,
    );
    expect(count('/createUploadSession')).toBe(1);
    expect(count('PUT https://upload.fake.example')).toBe(3);
    expect(states(id)).toEqual([
      { name: 'notes.txt', state: 'ready' },
      { name: 'video.bin', state: 'ready' },
    ]);

    // Each file knows its ID at the provider, also the one that went up in parts.
    expect(
      store.draftAttachments(id).map((entry) => store.getAttachment(entry.id)!.remoteId),
    ).toEqual(graph.attachmentsOf(remoteId).map((entry) => entry.id));

    store.requestSend(id);
    await settle(sync);
    expect(graph.sent).toEqual([remoteId]);
    // From now on the files come from the provider, like those of other mail.
    const [notes] = store.getMessage(id)!.attachments;
    expect(store.getAttachment(notes!.id)).toMatchObject({
      content: null,
      remoteId: expect.any(String),
    });
  });

  it('removes a file there, and one that never went up only here', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Files</p>'));
    store.addAttachments(id, [file('keep.txt', 10), file('drop.txt', 20)]);
    await settle(sync);
    const remoteId = remoteIdOf(id)!;
    const [, drop] = store.draftAttachments(id);
    store.removeAttachment(id, drop!.id);
    expect(states(id)).toEqual([{ name: 'keep.txt', state: 'ready' }]);
    await settle(sync);
    expect(there(remoteId)).toEqual([{ name: 'keep.txt', size: 10 }]);

    graph.offline = true;
    const [never] = store.addAttachments(id, [file('never.txt', 5)])!.attachments.slice(-1);
    store.removeAttachment(id, never!.id);
    graph.offline = false;
    const before = graph.requests.length;
    now += MINUTE;
    await settle(sync);
    expect(
      graph.requests.slice(before).filter((request) => request.includes('attachments')),
    ).toEqual([]);
    expect(there(remoteId)).toEqual([{ name: 'keep.txt', size: 10 }]);
  });

  it('shows the files of a forwarded message at once, and takes the copies the provider makes', async () => {
    graph.attachmentSizeOverhead = 64;
    const source = graph.addMessage(inbox, { subject: 'Report', hasAttachments: true });
    graph.addAttachment(source, {
      name: 'report.pdf',
      contentType: 'application/pdf',
      content: bytes(50),
    });
    graph.addAttachment(source, {
      name: 'old.pdf',
      contentType: 'application/pdf',
      content: bytes(60),
    });
    const sync = createSync();
    await settle(sync);
    const sourceId = store.listMessages(folder('Posteingang').id, 'all', 0, 5).messages[0]!.id;
    await sync.loadBody(sourceId, source);

    const { id } = store.createDraft({ kind: 'forward', messageId: sourceId })!;
    expect(states(id)).toEqual([
      { name: 'report.pdf', state: 'ready' },
      { name: 'old.pdf', state: 'ready' },
    ]);
    // Before the provider made the forward, the file opens from the forwarded message.
    const [report, old] = store.draftAttachments(id);
    expect(store.getAttachment(report!.id)).toMatchObject({
      remoteId: graph.attachmentsOf(source)[0]!.id,
    });
    store.removeAttachment(id, old!.id);
    store.saveDraft(id, content('<p>For you</p>'));
    await settle(sync);

    const remoteId = remoteIdOf(id)!;
    expect(there(remoteId)).toEqual([{ name: 'report.pdf', size: 50 }]);
    expect(states(id)).toEqual([{ name: 'report.pdf', state: 'ready' }]);
    expect(store.getAttachment(report!.id)).toMatchObject({
      remoteId: graph.attachmentsOf(remoteId)[0]!.id,
      messageRemoteId: remoteId,
    });
  });

  it('goes on with a large upload after an error, and starts again when its place is gone', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Big</p>'));
    store.addAttachments(id, [file('big.bin', 10 * MB, 3)]);
    let puts = 0;
    graph.intercept = (url, method) => {
      if (method !== 'PUT') return undefined;
      puts++;
      // The second part meets server trouble, the third finds its place gone.
      if (puts === 2) return new Response('{}', { status: 500 });
      if (puts === 4) return new Response('{}', { status: 404 });
      return undefined;
    };
    for (let round = 0; round < 6; round++) {
      await settle(sync);
      now += 10 * MINUTE;
    }
    const remoteId = remoteIdOf(id)!;
    expect(there(remoteId)).toEqual([{ name: 'big.bin', size: 10 * MB }]);
    expect(Buffer.from(graph.attachmentsOf(remoteId)[0]!.content).equals(bytes(10 * MB, 3))).toBe(
      true,
    );
    expect(count('/createUploadSession')).toBe(2);
    expect(states(id)).toEqual([{ name: 'big.bin', state: 'ready' }]);
  });

  it('keeps a file the provider refuses in the draft with the reason, and does not send it so', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Program</p>'));
    store.addAttachments(id, [file('tool.exe', 100)]);
    graph.intercept = (url, method) =>
      method === 'POST' && url.pathname.endsWith('/attachments')
        ? new Response(
            JSON.stringify({ error: { code: 'ErrorAttachmentBlocked', message: 'Blocked type' } }),
            { status: 400 },
          )
        : undefined;
    store.requestSend(id);
    events = [];
    await settle(sync);

    expect(graph.sent).toEqual([]);
    expect(events).toContain(`refused:${id}`);
    expect(store.draftAttachments(id)).toMatchObject([
      { name: 'tool.exe', state: 'refused', error: 'Blocked type' },
    ]);
    expect(store.getDraft(id)!.sendError).toBe('tool.exe: Blocked type');
    expect(store.getMessage(id)!.folderId).toBe(folder('Entwürfe').id);

    // Without it, the message goes.
    graph.intercept = undefined;
    store.removeAttachment(id, store.draftAttachments(id)[0]!.id);
    store.requestSend(id);
    await settle(sync);
    expect(graph.sent).toEqual([remoteIdOf(id)]);
  });

  it('keeps the files that wait for the provider when the text of the draft is fetched again', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Two files</p>'));
    store.addAttachments(id, [file('first.txt', 10)]);
    await settle(sync);
    const remoteId = remoteIdOf(id)!;

    graph.offline = true;
    store.addAttachments(id, [file('second.txt', 20)]);
    store.removeAttachment(id, store.draftAttachments(id)[0]!.id);
    graph.offline = false;
    // The text arrives with the list as the provider has it: only the first file.
    await sync.loadBody(id, remoteId);
    expect(states(id)).toEqual([{ name: 'second.txt', state: 'uploading' }]);
    now += MINUTE;
    await settle(sync);
    expect(there(remoteId)).toEqual([{ name: 'second.txt', size: 20 }]);
  });

  it('throws a draft away with the files the provider has, and forgets those still waiting', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Bye</p>'));
    store.addAttachments(id, [file('there.txt', 10)]);
    await settle(sync);
    const remoteId = remoteIdOf(id)!;

    graph.offline = true;
    store.addAttachments(id, [file('waiting.txt', 20)]);
    store.removeAttachment(id, store.draftAttachments(id)[0]!.id);
    store.discardDraft(id);
    expect(store.getMessage(id)!.attachments.map((entry) => entry.name)).toEqual(['there.txt']);
    expect(store.getMessage(id)!.hasAttachments).toBe(true);
    graph.offline = false;
    now += MINUTE;
    await settle(sync);
    expect(there(remoteId)).toEqual([{ name: 'there.txt', size: 10 }]);
    expect(graph.sent).toEqual([]);
  });

  it('shows a file once when the text of the draft arrives while it goes up', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Race</p>'));
    await settle(sync);
    const remoteId = remoteIdOf(id)!;
    graph.offline = true;
    const [waiting] = store.addAttachments(id, [file('race.txt', 10)])!.attachments;
    // The provider has the file already, and the text comes with it, before the answer.
    const arrived = graph.addAttachment(remoteId, {
      name: 'race.txt',
      contentType: 'application/octet-stream',
      content: bytes(10),
    });
    store.saveBody(id, { contentType: 'html', content: '<p>Race</p>' }, [
      { remoteId: arrived, name: 'race.txt', contentType: 'text/plain', size: 10, isInline: false },
    ]);
    store.attachmentUploaded(waiting!.id, arrived);
    expect(states(id)).toEqual([{ name: 'race.txt', state: 'ready' }]);
    // Fetched again later, it stays one.
    store.saveBody(id, { contentType: 'html', content: '<p>Race</p>' }, [
      { remoteId: arrived, name: 'race.txt', contentType: 'text/plain', size: 10, isInline: false },
    ]);
    expect(states(id)).toEqual([{ name: 'race.txt', state: 'ready' }]);
  });

  describe('pictures in the text', () => {
    const picture = (size: number, seed = 1) => ({
      name: 'shot.png',
      contentType: 'image/png',
      content: bytes(size, seed),
    });
    const text = (...ids: string[]) =>
      content(`<p>Look${ids.map((id) => ` <img src="cid:${id}">`).join('')}</p>`);
    const pictures = (remoteId: string) =>
      graph.attachmentsOf(remoteId).map((entry) => ({
        contentId: entry.contentId,
        isInline: entry.isInline,
        size: entry.content.length,
      }));
    const shown = (id: number) => store.getDraft(id)!.inlineImages.map((image) => image.contentId);

    it('keeps the pictures the quote of a forward shows', async () => {
      const source = graph.addMessage(inbox, { subject: 'Logo', hasAttachments: true });
      graph.setBody(source, 'html', '<p>Our logo <img src="cid:logo"></p>');
      graph.addAttachment(source, {
        name: 'logo.png',
        contentType: 'image/png',
        content: bytes(40),
        isInline: true,
        contentId: 'logo',
      });
      graph.addAttachment(source, {
        name: 'plan.pdf',
        contentType: 'application/pdf',
        content: bytes(50),
      });
      const sync = createSync();
      await settle(sync);
      const sourceId = store.listMessages(folder('Posteingang').id, 'all', 0, 5).messages[0]!.id;
      await sync.loadBody(sourceId, source);
      const { id } = store.createDraft({ kind: 'forward', messageId: sourceId })!;
      expect(store.getDraft(id)!.quote).toContain('cid:logo');
      store.saveDraft(id, content('<p>See below</p>'));
      await settle(sync);
      store.saveDraft(id, content('<p>See below, changed</p>'));
      now += MINUTE;
      await settle(sync);
      const names = graph.attachmentsOf(remoteIdOf(id)!).map((entry) => entry.name);
      expect(names).toEqual(['logo.png', 'plan.pdf']);
    });

    it('knows its own picture among the copies the provider made for an answer', async () => {
      // Pasted pictures are often all called image.png, the quoted ones too.
      const source = graph.addMessage(inbox, { subject: 'Screens' });
      graph.setBody(source, 'html', '<p>Mine <img src="cid:theirs"></p>');
      graph.addAttachment(source, {
        ...picture(3 * MB, 9),
        name: 'image.png',
        isInline: true,
        contentId: 'theirs',
      });
      const sync = createSync();
      await settle(sync);
      const sourceId = store.listMessages(folder('Posteingang').id, 'all', 0, 5).messages[0]!.id;
      await sync.loadBody(sourceId, source);
      const { id } = store.createDraft({ kind: 'reply', messageId: sourceId })!;
      store.addPicture(id, 'mine', { ...picture(3 * MB, 4), name: 'image.png' });
      store.saveDraft(id, content('<p>Here is mine <img src="cid:mine"></p>'));
      await settle(sync);
      const there = graph.attachmentsOf(remoteIdOf(id)!);
      expect(there.map((entry) => entry.contentId)).toEqual(['theirs', 'mine']);
      const [mine] = store
        .getMessage(id)!
        .attachments.filter((entry) => entry.contentId === 'mine');
      expect(store.getAttachment(mine!.id)!.remoteId).toBe(there[1]!.id);
    });

    it('does not remove a picture that came back before the provider heard of it', async () => {
      const sync = createSync();
      await settle(sync);
      const { id } = store.createDraft({ kind: 'new', accountId })!;
      store.addPicture(id, 'pic', picture(100));
      store.saveDraft(id, text('pic'));
      await settle(sync);
      graph.offline = true;
      store.saveDraft(id, text());
      store.saveDraft(id, text('pic'));
      graph.offline = false;
      const before = graph.requests.length;
      now += MINUTE;
      await settle(sync);
      expect(
        graph.requests.slice(before).filter((request) => request.includes('attachments')),
      ).toEqual([]);
      expect(pictures(remoteIdOf(id)!)).toEqual([{ contentId: 'pic', isInline: true, size: 100 }]);
    });

    it('puts a picture up with its content ID, removes it when it leaves the text, and again on undo', async () => {
      const sync = createSync();
      await settle(sync);
      const { id } = store.createDraft({ kind: 'new', accountId })!;
      store.saveDraft(id, text());
      await settle(sync);
      const remoteId = remoteIdOf(id)!;

      expect(store.addPicture(id, 'pic-1', picture(500))).toEqual([folder('Entwürfe').id]);
      store.saveDraft(id, text('pic-1'));
      await settle(sync);
      expect(pictures(remoteId)).toEqual([{ contentId: 'pic-1', isInline: true, size: 500 }]);
      expect(store.getDraft(id)!.attachments).toEqual([]);
      expect(store.getMessage(id)!.hasAttachments).toBe(false);
      expect(shown(id)).toEqual(['pic-1']);

      store.saveDraft(id, text());
      now += MINUTE;
      await settle(sync);
      expect(pictures(remoteId)).toEqual([]);
      expect(shown(id)).toEqual([]);

      store.saveDraft(id, text('pic-1'));
      now += MINUTE;
      await settle(sync);
      expect(pictures(remoteId)).toEqual([{ contentId: 'pic-1', isInline: true, size: 500 }]);
      expect(shown(id)).toEqual(['pic-1']);

      // One that left the text before it went up never goes.
      graph.offline = true;
      store.addPicture(id, 'pic-2', picture(300));
      store.saveDraft(id, text('pic-1', 'pic-2'));
      store.saveDraft(id, text('pic-1'));
      graph.offline = false;
      now += MINUTE;
      store.requestSend(id);
      await settle(sync);
      expect(graph.sent).toEqual([remoteId]);
      expect(pictures(remoteId)).toEqual([{ contentId: 'pic-1', isInline: true, size: 500 }]);
      // The sent message shows its picture from here.
      expect(store.getMessage(id)!.inlineImages.map((image) => image.contentId)).toEqual(['pic-1']);
      expect(store.getMessage(id)!.attachments.map((entry) => entry.contentId)).toEqual(['pic-1']);
    });

    it('puts a large picture up in parts, known by its content ID', async () => {
      graph.attachmentSizeOverhead = 64;
      const sync = createSync();
      await settle(sync);
      const { id } = store.createDraft({ kind: 'new', accountId })!;
      store.addPicture(id, 'big', { ...picture(4 * MB, 5), name: 'same.png' });
      store.addAttachments(id, [
        { name: 'same.png', contentType: 'image/png', content: bytes(4 * MB, 6) },
      ]);
      store.saveDraft(id, text('big'));
      await settle(sync);
      const remoteId = remoteIdOf(id)!;
      expect(pictures(remoteId)).toEqual([
        { contentId: 'big', isInline: true, size: 4 * MB },
        { contentId: undefined, isInline: false, size: 4 * MB },
      ]);
      const ids = store
        .getMessage(id)!
        .attachments.map((entry) => store.getAttachment(entry.id)!.remoteId);
      expect(ids).toEqual(graph.attachmentsOf(remoteId).map((entry) => entry.id));
    });

    it('brings the pictures again when the draft is made again, but not one that left the text', async () => {
      const sync = createSync();
      await settle(sync);
      const { id } = store.createDraft({ kind: 'new', accountId })!;
      store.addPicture(id, 'kept', picture(100));
      store.addPicture(id, 'gone', picture(200));
      store.saveDraft(id, text('kept', 'gone'));
      await settle(sync);
      store.saveDraft(id, text('kept'));
      now += MINUTE;
      await settle(sync);
      graph.removeMessage(drafts, remoteIdOf(id)!);

      store.saveDraft(id, content('<p>Look <img src="cid:kept"> and more</p>'));
      now += MINUTE;
      await settle(sync);
      expect(pictures(remoteIdOf(id)!)).toEqual([{ contentId: 'kept', isInline: true, size: 100 }]);
      // Undo still finds the other.
      store.saveDraft(id, text('kept', 'gone'));
      now += MINUTE;
      await settle(sync);
      expect(pictures(remoteIdOf(id)!).map((entry) => entry.contentId)).toEqual(['kept', 'gone']);
    });

    it('keeps a message sent while the provider still reports it as the draft it was', async () => {
      const sync = createSync();
      await settle(sync);
      const { id } = store.createDraft({ kind: 'new', accountId })!;
      store.addPicture(id, 'pic', picture(100));
      store.saveDraft(id, text('pic'));
      store.requestSend(id);
      await settle(sync);
      const remoteId = remoteIdOf(id)!;
      expect(graph.sent).toEqual([remoteId]);

      // A large message takes a while to go out. Meanwhile the provider still has it in Drafts,
      // as a draft, and then reports it in Sent Items with only some of its fields.
      const report = (folderId: string, entry: object) => (url: URL) =>
        url.searchParams.has('$deltatoken') && url.pathname.includes(folderId)
          ? new Response(JSON.stringify({ value: [entry], '@odata.deltaLink': url.href }))
          : undefined;
      const fromDrafts = report(drafts, {
        id: remoteId,
        subject: 'Plans',
        bodyPreview: 'Look, being sent',
        isDraft: true,
      });
      const fromSent = report(sent, { id: remoteId, isRead: true });
      graph.intercept = (url) => fromDrafts(url) ?? fromSent(url);
      now += 6 * MINUTE;
      await settle(sync);

      const placed = (name: string) =>
        store.listMessages(folder(name).id, 'all', 0, 10).messages.map((message) => ({
          id: message.id,
          isDraft: message.isDraft,
        }));
      expect(placed('Gesendete Elemente')).toEqual([{ id, isDraft: false }]);
      expect(placed('Entwürfe')).toEqual([]);
      expect(store.openDraft(id)).toBeNull();
      // The text and its picture stay as sent.
      expect(store.getMessage(id)!.inlineImages.map((image) => image.contentId)).toEqual(['pic']);

      // Also when Sent Items is read from the start while the provider still says so.
      const sentItems = folder('Gesendete Elemente').id;
      const round = store.startFolderRound(sentItems);
      store.saveRemoteMessages(
        accountId,
        sentItems,
        round,
        [{ remoteId, fields: { isDraft: true } }],
        [],
      );
      store.finishFolderRound(sentItems, round);
      expect(placed('Gesendete Elemente')).toEqual([{ id, isDraft: false }]);
    });

    it('throws a draft away without the pictures that never went up', async () => {
      const sync = createSync();
      await settle(sync);
      const { id } = store.createDraft({ kind: 'new', accountId })!;
      store.addPicture(id, 'up', picture(100));
      store.saveDraft(id, text('up'));
      await settle(sync);
      graph.offline = true;
      store.addPicture(id, 'waiting', picture(100));
      store.addPicture(id, 'left', picture(100));
      store.saveDraft(id, text('up', 'left'));
      store.saveDraft(id, text('up', 'waiting'));
      store.discardDraft(id);
      expect(store.getMessage(id)!.attachments.map((entry) => entry.contentId)).toEqual(['up']);
      // Nothing of the others stays behind, also not for undo.
      const rows = db.prepare('SELECT content_id FROM attachments WHERE message_id = ?').all(id);
      expect(rows).toEqual([{ content_id: 'up' }]);
    });
  });

  it('brings the files again when the draft is made again at the provider', async () => {
    const sync = createSync();
    await settle(sync);
    const { id } = store.createDraft({ kind: 'new', accountId })!;
    store.saveDraft(id, content('<p>Again</p>'));
    store.addAttachments(id, [file('again.txt', 30)]);
    await settle(sync);
    const before = remoteIdOf(id)!;
    graph.removeMessage(drafts, before);

    store.saveDraft(id, content('<p>Again, changed</p>'));
    now += MINUTE;
    await settle(sync);
    const after = remoteIdOf(id)!;
    expect(after).not.toBe(before);
    expect(there(after)).toEqual([{ name: 'again.txt', size: 30 }]);
  });
});
