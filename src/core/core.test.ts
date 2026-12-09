import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_SIGNATURE_HTML,
  MAX_SIGNATURE_NAME,
  type CoreEvent,
  type CoreEvents,
  type CoreRequests,
  type HostRequests,
  type HostServices,
  type TokenResult,
} from '@shared/api';
import { createEndpointPair } from '@shared/memory-endpoint';
import { createClient, createServer } from '@shared/rpc';
import { createCore, DEMO_ARRIVAL_MS } from './core';
import type { GraphMessage } from './graph/mapping';
import { FakeGraph } from './sync/fake-graph';

const DEMO = { largeFolderSize: 300, otherFolderSize: 40, batchSize: 100 };
const cores: ReturnType<typeof createCore>[] = [];
afterEach(() => cores.splice(0).forEach((core) => core.close()));

function start() {
  const core = createCore({ databasePath: ':memory:', demo: DEMO });
  cores.push(core);
  const [uiSide, coreSide] = createEndpointPair();
  core.connect(coreSide);
  const client = createClient<CoreRequests, CoreEvents>(uiSide);
  const events: CoreEvent[] = [];
  client.subscribe((event) => events.push(event));
  // The contract types are for the UI. Tests also send what the types forbid.
  const raw = client.request as (method: string, params: unknown) => Promise<unknown>;
  return { core, client, events, raw };
}

async function startSeeded() {
  const context = start();
  await context.core.seedDemoData();
  const folders = await context.client.request('folders.list', undefined);
  const inbox = folders.find((folder) => folder.role === 'inbox')!;
  return { ...context, folders, inbox };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

describe('core', () => {
  it('answers queries while the demo data is still arriving, and announces every batch', async () => {
    const { core, client, events } = start();
    const seeding = core.seedDemoData();

    const early = await client.request('folders.list', undefined);
    expect(early.length).toBeGreaterThan(0);
    const earlyTotal = early.reduce((sum, folder) => sum + folder.totalCount, 0);

    await seeding;
    await settle();
    const late = await client.request('folders.list', undefined);
    const lateTotal = late.reduce((sum, folder) => sum + folder.totalCount, 0);
    expect(lateTotal).toBeGreaterThan(earlyTotal);

    const batches = events.filter((event) => event.type === 'messages.changed');
    expect(batches).toHaveLength(Math.ceil(lateTotal / DEMO.batchSize));
    expect(events.some((event) => event.type === 'accounts.changed')).toBe(true);
  });

  it('does not create the demo data a second time', async () => {
    const { core, client } = await startSeeded();
    const before = await client.request('folders.list', undefined);
    await core.seedDemoData();
    expect(await client.request('folders.list', undefined)).toEqual(before);
  });

  it('serves a page of messages', async () => {
    const { client, inbox } = await startSeeded();
    const page = await client.request('messages.list', {
      folderId: inbox.id,
      filter: 'all',
      offset: 10,
      limit: 20,
    });
    expect(page.total).toBe(inbox.totalCount);
    expect(page.messages).toHaveLength(20);
  });

  it('filters and sorts a list, with groups that add up to it', async () => {
    const { client, inbox } = await startSeeded();
    const query = {
      folderId: inbox.id,
      filter: 'all',
      show: 'unread',
      sort: { field: 'from', descending: false },
    } as const;
    const groups = await client.request('messages.countByGroup', query);
    const page = await client.request('messages.list', { ...query, offset: 0, limit: 500 });
    expect(groups.length).toBeGreaterThan(1);
    expect(groups.reduce((sum, group) => sum + group.count, 0)).toBe(page.total);
    expect(page.total).toBe(inbox.unreadCount);
    expect(page.messages.every((message) => !message.isRead)).toBe(true);
  });

  it('groups a list into conversations and returns each one in full', async () => {
    const { client, inbox } = await startSeeded();
    const query = { folderId: inbox.id, filter: 'all', conversations: true } as const;
    const page = await client.request('messages.list', { ...query, offset: 0, limit: 500 });
    const [counted] = await client.request('messages.countByTime', { ...query, boundaries: [] });
    expect(page.total).toBe(counted);
    expect(page.total).toBeLessThan(inbox.totalCount);

    const long = page.messages.find((entry) => (entry.conversation?.size ?? 0) > 1)!;
    const messages = await client.request('conversations.get', {
      messageId: long.id,
      folderId: inbox.id,
    });
    expect(messages).toHaveLength(long.conversation!.size);
    expect(messages.every((message) => message.threadId === long.threadId)).toBe(true);
    expect(messages[0]!.receivedAt).toBeGreaterThanOrEqual(messages.at(-1)!.receivedAt);
  });

  it('tells what picked rows of conversations stand for', async () => {
    const { client, inbox } = await startSeeded();
    const query = { folderId: inbox.id, filter: 'all', conversations: true } as const;
    const page = await client.request('messages.list', { ...query, offset: 0, limit: 500 });
    const long = page.messages.find((entry) => (entry.conversation?.size ?? 0) > 1)!;
    const whole = await client.request('conversations.get', {
      messageId: long.id,
      folderId: inbox.id,
    });
    const inFolder = whole.filter((entry) => entry.folderId === inbox.id).map((entry) => entry.id);
    const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b);
    const of = (beyondFolder: boolean) =>
      client.request('messages.ofConversations', { ids: [long.id], beyondFolder }).then(sorted);
    expect(await of(false)).toEqual(sorted(inFolder));
    expect(await of(true)).toEqual(sorted(whole.map((entry) => entry.id)));
  });

  it('combines every inbox when asked for role inbox', async () => {
    const { client, folders } = await startSeeded();
    const inboxes = folders.filter((folder) => folder.role === 'inbox');
    expect(inboxes.length).toBeGreaterThan(1);
    const expectedTotal = inboxes.reduce((sum, folder) => sum + folder.totalCount, 0);
    const inboxIds = new Set(inboxes.map((folder) => folder.id));

    const page = await client.request('messages.list', {
      role: 'inbox',
      filter: 'all',
      offset: 0,
      limit: 500,
    });
    expect(page.total).toBe(expectedTotal);
    expect(page.messages.every((message) => inboxIds.has(message.folderId))).toBe(true);
    expect(new Set(page.messages.map((message) => message.accountId)).size).toBeGreaterThan(1);

    const [counted] = await client.request('messages.countByTime', {
      role: 'inbox',
      filter: 'all',
      boundaries: [],
    });
    expect(counted).toBe(expectedTotal);

    const groups = await client.request('messages.countByGroup', {
      role: 'inbox',
      filter: 'all',
      sort: { field: 'importance', descending: true },
    });
    expect(groups.reduce((sum, group) => sum + group.count, 0)).toBe(expectedTotal);
  });

  it('creates the body of a demo message when it is first opened and keeps it', async () => {
    const { client, inbox } = await startSeeded();
    const [summary] = (
      await client.request('messages.list', {
        folderId: inbox.id,
        filter: 'all',
        offset: 0,
        limit: 1,
      })
    ).messages;
    const first = await client.request('messages.get', { id: summary!.id });
    expect(first?.body?.content).toContain('<p>');
    expect(await client.request('messages.get', { id: summary!.id })).toEqual(first);
    expect(await client.request('messages.get', { id: 9_999_999 })).toBeNull();
  });

  it('opens the drafts of the demo in the editor and keeps them when nothing changed', async () => {
    const { client, folders, inbox } = await startSeeded();
    const drafts = folders.find(
      (folder) => folder.role === 'drafts' && folder.accountId === inbox.accountId,
    )!;
    const list = () =>
      client.request('messages.list', { folderId: drafts.id, filter: 'all', offset: 0, limit: 5 });
    const [first] = (await list()).messages;
    expect(first).toMatchObject({ isDraft: true });
    const draft = await client.request('drafts.open', { id: first!.id });
    expect(draft).toMatchObject({ id: first!.id, subject: first!.subject, quote: '' });
    expect(draft!.text).toContain('<p>');

    await client.request('drafts.close', { id: first!.id });
    expect((await list()).messages[0]).toEqual(first);
    expect(await client.request('drafts.open', { id: first!.id })).toEqual(draft);
    expect(await client.request('drafts.open', { id: inbox.id + 9_999_999 })).toBeNull();
  });

  it('sends a draft only with recipients that are addresses, and can take it back', async () => {
    const { client, inbox, folders } = await startSeeded();
    const [source] = (
      await client.request('messages.list', {
        folderId: inbox.id,
        filter: 'all',
        offset: 0,
        limit: 1,
      })
    ).messages;
    const id = (await client.request('drafts.create', { kind: 'reply', messageId: source!.id }))!;
    const draft = (await client.request('drafts.open', { id }))!;
    const content = { to: [], cc: [], bcc: [], subject: draft.subject, text: '<p>Thanks</p>' };
    expect(await client.request('drafts.send', { id, content })).toEqual({
      status: 'refused',
      reason: 'noRecipients',
    });
    // What the editor had is kept all the same.
    expect((await client.request('drafts.open', { id }))!.text).toBe('<p>Thanks</p>');
    const wrong = { ...content, cc: [{ name: '', address: 'not an address' }] };
    expect(await client.request('drafts.send', { id, content: wrong })).toEqual({
      status: 'refused',
      reason: 'invalidAddress',
    });

    const sent = folders.find(
      (folder) => folder.role === 'sent' && folder.accountId === inbox.accountId,
    )!;
    const right = { ...content, to: draft.to };
    // It waits 5 seconds, unless the user chose another time. Meanwhile it can be taken back.
    expect(await client.request('drafts.send', { id, content: right })).toEqual({
      status: 'sending',
      undoMs: 5000,
    });
    const isDraft = async () => (await client.request('messages.get', { id }))!.isDraft;
    expect(await isDraft()).toBe(false);
    expect(await client.request('drafts.unsend', { id })).toBe(true);
    expect(await isDraft()).toBe(true);
    expect((await client.request('drafts.open', { id }))!.text).toBe('<p>Thanks</p>');
    expect(await client.request('drafts.unsend', { id })).toBe(false);

    // Without the time to undo, the demo counts it as sent at once.
    await client.request('settings.set', { key: 'ui.undoSend', value: '0' });
    expect(await client.request('drafts.send', { id, content: right })).toEqual({
      status: 'sending',
      undoMs: 0,
    });
    expect(await client.request('drafts.open', { id })).toBeNull();
    const [first] = (
      await client.request('messages.list', {
        folderId: sent.id,
        filter: 'all',
        offset: 0,
        limit: 1,
      })
    ).messages;
    expect(first).toMatchObject({ id, isDraft: false, subject: draft.subject });
    expect(await client.request('drafts.send', { id, content: right })).toEqual({
      status: 'refused',
      reason: 'gone',
    });
    expect(await client.request('drafts.unsend', { id })).toBe(false);
  });

  it('sends a new mail from the account chosen as its sender, and from no other', async () => {
    const { client, folders, raw } = await startSeeded();
    const [first, second, third] = await client.request('accounts.list', undefined);
    const sentOf = (accountId: number) =>
      folders.find((folder) => folder.role === 'sent' && folder.accountId === accountId)!.id;
    const newest = async (folderId: number) =>
      (await client.request('messages.list', { folderId, filter: 'all', offset: 0, limit: 1 }))
        .messages[0];
    const anna = { name: 'Anna', address: 'anna@bluepeak.example' };
    const content = { to: [anna], cc: [], bcc: [], subject: 'Which sender', text: '<p>Hi</p>' };
    const create = async () =>
      (await client.request('drafts.create', { kind: 'new', accountId: first!.id }))!;
    const setAccount = (id: number, accountId: number) =>
      client.request('drafts.setAccount', { id, accountId, content });
    const send = (id: number) => client.request('drafts.send', { id, content });
    const sentBefore = await Promise.all(
      [first!, second!, third!].map((account) => newest(sentOf(account.id))),
    );
    await client.request('settings.set', { key: 'ui.undoSend', value: '0' });

    // Chosen, then sent: it goes from the chosen account. What is left of the draft of the
    // account before cannot be sent, whatever asks for it.
    const id = await create();
    const moved = (await setAccount(id, second!.id))!;
    expect(moved.id).not.toBe(id);
    expect(moved).toMatchObject({
      accountId: second!.id,
      from: { address: second!.email },
      to: [anna],
      subject: 'Which sender',
    });
    expect(await client.request('drafts.open', { id })).toBeNull();
    expect(await send(id)).toEqual({ status: 'refused', reason: 'gone' });
    expect(await send(moved.id)).toEqual({ status: 'sending', undoMs: 0 });
    expect(await newest(sentOf(second!.id))).toMatchObject({
      id: moved.id,
      accountId: second!.id,
      from: { address: second!.email },
      subject: 'Which sender',
    });
    expect(await newest(sentOf(first!.id))).toEqual(sentBefore[0]);
    expect(await newest(sentOf(third!.id))).toEqual(sentBefore[2]);

    // Chosen twice and back: the last choice counts.
    const back = (await setAccount((await setAccount(await create(), third!.id))!.id, first!.id))!;
    expect(back).toMatchObject({ accountId: first!.id, from: { address: first!.email } });
    expect(await send(back.id)).toEqual({ status: 'sending', undoMs: 0 });
    expect(await newest(sentOf(first!.id))).toMatchObject({
      id: back.id,
      from: { address: first!.email },
    });
    expect(await newest(sentOf(third!.id))).toEqual(sentBefore[2]);

    // A mail on its way out keeps its sender: the choice comes too late and says so. Taken
    // back, it can change its sender again.
    await client.request('settings.set', { key: 'ui.undoSend', value: '5' });
    const late = await create();
    expect(await send(late)).toEqual({ status: 'sending', undoMs: 5000 });
    expect(await setAccount(late, second!.id)).toBeNull();
    expect((await client.request('messages.get', { id: late }))!.accountId).toBe(first!.id);
    expect(await client.request('drafts.unsend', { id: late })).toBe(true);
    const after = (await setAccount(late, second!.id))!;
    expect(after).toMatchObject({ accountId: second!.id, from: { address: second!.email } });
    expect(await client.request('drafts.unsend', { id: late })).toBe(false);
    expect(await send(late)).toEqual({ status: 'refused', reason: 'gone' });

    // An answer stays with the mailbox of its message, and an account that does not exist
    // changes nothing.
    const source = (
      await client.request('messages.list', {
        folderId: folders.find((folder) => folder.role === 'inbox')!.id,
        filter: 'all',
        offset: 0,
        limit: 1,
      })
    ).messages[0]!;
    const reply = (await client.request('drafts.create', { kind: 'reply', messageId: source.id }))!;
    expect(await setAccount(reply, second!.id)).toBeNull();
    expect(await setAccount(after.id, 999)).toBeNull();
    expect((await client.request('drafts.open', { id: after.id }))!.accountId).toBe(second!.id);
    await expect(
      raw('drafts.setAccount', { id: after.id, accountId: 'x', content }),
    ).rejects.toThrow();
    await expect(
      raw('drafts.setAccount', { id: after.id, accountId: first!.id }),
    ).rejects.toThrow();
  });

  it('brings one new message to the first inbox of the demo when asked for news', async () => {
    const { client, events, inbox } = await startSeeded();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await client.request('sync.now', undefined);
      await client.request('sync.now', undefined);
      await vi.advanceTimersByTimeAsync(DEMO_ARRIVAL_MS - 1);
      expect(events.some((event) => event.type === 'mail.arrived')).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      vi.useRealTimers();
    }
    const arrived = events.flatMap((event) =>
      event.type === 'mail.arrived' ? event.payload.messages : [],
    );
    expect(arrived).toHaveLength(1);
    const [message] = arrived;
    expect(message).toMatchObject({
      accountId: inbox.accountId,
      folderId: inbox.id,
      isRead: false,
      isFocused: true,
    });
    const folders = await client.request('folders.list', undefined);
    expect(folders.find((entry) => entry.id === inbox.id)).toMatchObject({
      totalCount: inbox.totalCount + 1,
      unreadCount: inbox.unreadCount + 1,
    });
    const page = await client.request('messages.list', {
      folderId: inbox.id,
      filter: 'focused',
      offset: 0,
      limit: 1,
    });
    expect(page.messages[0]!.id).toBe(message!.id);
    // Its text is made up when it is opened, as with all mail of the demo.
    const opened = await client.request('messages.get', { id: message!.id });
    expect(opened?.body?.content).toContain('<p>');
  });

  it('sends in the demo once the time to undo set by the user is up, also after a restart', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'outlo-undo-'));
    const databasePath = join(directory, 'mail.db');
    try {
      const core = createCore({ databasePath, demo: DEMO });
      const [uiSide, coreSide] = createEndpointPair();
      core.connect(coreSide);
      const client = createClient<CoreRequests, CoreEvents>(uiSide);
      await core.seedDemoData();
      const folders = await client.request('folders.list', undefined);
      const inbox = folders.find((folder) => folder.role === 'inbox')!;
      const sent = folders.find(
        (folder) => folder.role === 'sent' && folder.accountId === inbox.accountId,
      )!;
      const content = {
        to: [{ name: '', address: 'a@b.example' }],
        cc: [],
        bcc: [],
        subject: 'Later',
        text: '<p>Hi</p>',
      };
      const write = async () =>
        (await client.request('drafts.create', { kind: 'new', accountId: inbox.accountId }))!;
      const send = (id: number) => client.request('drafts.send', { id, content });
      const isSent = async (id: number) =>
        (await client.request('messages.get', { id }))!.folderId === sent.id;

      // What is no time the user could have chosen counts as 5 seconds, more as 10.
      await client.request('settings.set', { key: 'ui.undoSend', value: 'soon' });
      const first = await write();
      expect(await send(first)).toEqual({ status: 'sending', undoMs: 5000 });
      expect(await client.request('drafts.unsend', { id: first })).toBe(true);
      await client.request('settings.set', { key: 'ui.undoSend', value: '99' });
      expect(await send(first)).toEqual({ status: 'sending', undoMs: 10_000 });
      expect(await client.request('drafts.unsend', { id: first })).toBe(true);

      await client.request('settings.set', { key: 'ui.undoSend', value: '10' });
      let waiting = 0;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        await send(first);
        await vi.advanceTimersByTimeAsync(6000);
        // Taken back and sent again, it waits the full time again.
        expect(await client.request('drafts.unsend', { id: first })).toBe(true);
        await send(first);
        await vi.advanceTimersByTimeAsync(9999);
        expect(await isSent(first)).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(await isSent(first)).toBe(true);
        expect(await client.request('drafts.unsend', { id: first })).toBe(false);

        // Taken back, it stays a draft.
        const second = await write();
        await send(second);
        expect(await client.request('drafts.unsend', { id: second })).toBe(true);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await isSent(second)).toBe(false);

        // One that waits when the app closes is sent at the next start.
        await send(second);
        waiting = second;
        core.close();
        await vi.advanceTimersByTimeAsync(10_000);
      } finally {
        vi.useRealTimers();
      }
      const again = createCore({ databasePath, demo: DEMO });
      cores.push(again);
      const [uiAgain, coreAgain] = createEndpointPair();
      again.connect(coreAgain);
      const after = createClient<CoreRequests, CoreEvents>(uiAgain);
      expect(await after.request('messages.get', { id: waiting })).toMatchObject({
        folderId: sent.id,
        isDraft: false,
      });
      expect(await after.request('drafts.unsend', { id: waiting })).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('attaches files to a draft within the limits, and tells the UI', async () => {
    const { client, raw, inbox, events } = await startSeeded();
    const id = (await client.request('drafts.create', {
      kind: 'new',
      accountId: inbox.accountId,
    }))!;
    events.length = 0;
    const content = new Uint8Array([1, 2]);
    const list = await client.request('drafts.attach', {
      id,
      files: [{ name: ' notes.txt ', contentType: '', content }],
    });
    expect(list).toEqual([
      {
        id: expect.any(Number),
        name: 'notes.txt',
        contentType: 'application/octet-stream',
        size: 2,
        state: 'ready',
        error: null,
      },
    ]);
    await settle();
    expect(events.map((event) => event.type)).toContain('messages.changed');
    expect(await client.request('drafts.attachments', { id })).toEqual(list);

    const many = Array.from({ length: 101 }, () => ({ name: 'x', contentType: '', content }));
    await expect(raw('drafts.attach', { id, files: many })).rejects.toThrow(/at most 100/);
    const text = [{ name: 'x', contentType: '', content: 'not bytes' }];
    await expect(raw('drafts.attach', { id, files: text })).rejects.toThrow(
      /files\[0\]\.content must be at most/,
    );
    const long = [{ name: 'x'.repeat(256), contentType: '', content }];
    await expect(raw('drafts.attach', { id, files: long })).rejects.toThrow(
      /files\[0\]\.name must be/,
    );

    const removed = { id, attachmentId: list![0]!.id };
    expect(await client.request('drafts.removeAttachment', removed)).toEqual([]);
    expect(await client.request('drafts.attachments', { id: id + 9_999_999 })).toBeNull();
    expect(await client.request('drafts.attach', { id: id + 9_999_999, files: [] })).toBeNull();
  });

  it('takes a picture for the text of a draft, with a content ID that needs no escaping', async () => {
    const { client, raw, inbox } = await startSeeded();
    const id = (await client.request('drafts.create', {
      kind: 'new',
      accountId: inbox.accountId,
    }))!;
    const file = { name: 'shot.png', contentType: 'image/png', content: new Uint8Array([1]) };
    expect(await client.request('drafts.addPicture', { id, contentId: 'pic-1', file })).toBe(true);
    expect(await client.request('drafts.addPicture', { id, contentId: 'pic-1', file })).toBe(false);
    await expect(raw('drafts.addPicture', { id, contentId: 'a"b', file })).rejects.toThrow(
      /contentId has signs/,
    );
    const document = { ...file, contentType: 'application/pdf' };
    await expect(
      raw('drafts.addPicture', { id, contentId: 'pic-2', file: document }),
    ).rejects.toThrow(/must be a picture/);
    const draft = (await client.request('drafts.open', { id }))!;
    const text = '<p><img src="cid:pic-1"></p>';
    await client.request('drafts.save', { id, content: { ...draft, text } });
    expect((await client.request('drafts.open', { id }))!.inlineImages).toEqual([
      { contentId: 'pic-1', dataUrl: 'data:image/png;base64,AQ==' },
    ]);
  });

  it('marks a message as read, updates the counter and tells the UI', async () => {
    const { client, inbox, events } = await startSeeded();
    const page = await client.request('messages.list', {
      folderId: inbox.id,
      filter: 'all',
      offset: 0,
      limit: 50,
    });
    const unread = page.messages.find((message) => !message.isRead)!;
    await settle();
    events.length = 0;

    await client.request('messages.setRead', { ids: [unread.id], isRead: true });
    await settle();

    const folders = await client.request('folders.list', undefined);
    expect(folders.find((folder) => folder.id === inbox.id)!.unreadCount).toBe(
      inbox.unreadCount - 1,
    );
    expect(events).toEqual([
      { type: 'messages.changed', payload: { folderIds: [inbox.id] } },
      { type: 'folders.changed', payload: undefined },
    ]);
  });

  it('stays silent when a command changes nothing', async () => {
    const { client, events } = await startSeeded();
    await settle();
    events.length = 0;
    await client.request('messages.setFlagged', { ids: [9_999_999], isFlagged: true });
    await settle();
    expect(events).toEqual([]);
  });

  it('finds messages through search', async () => {
    const { client } = await startSeeded();
    const found = await client.request('messages.search', { query: 'meeting', limit: 5 });
    expect(found.length).toBeGreaterThan(0);
    expect(found.length).toBeLessThanOrEqual(5);
  });

  it('keeps signatures, announces each change, and starts new mail with the chosen one', async () => {
    const { client, events, raw, inbox } = await startSeeded();
    const { accountId } = inbox;
    const id = (await client.request('signatures.save', {
      accountId,
      name: '  Work  ',
      html: '<p>Alex</p>',
    }))!;
    await client.request('signatures.setDefaults', { accountId, forNew: id, forReplies: null });
    expect(await client.request('signatures.list', undefined)).toEqual([
      { id, accountId, name: 'Work', html: '<p>Alex</p>', forNew: true, forReplies: false },
    ]);
    const draft = (await client.request('drafts.create', { kind: 'new', accountId }))!;
    expect((await client.request('drafts.open', { id: draft }))!.text).toContain('<p>Alex</p>');

    await client.request('signatures.delete', { id });
    expect(await client.request('signatures.list', undefined)).toEqual([]);
    expect(await client.request('signatures.save', { id, accountId, name: 'A', html: '' })).toBe(
      null,
    );
    await settle();
    expect(events.filter((event) => event.type === 'signatures.changed')).toHaveLength(3);

    const save = (params: Record<string, unknown>) =>
      raw('signatures.save', { accountId, name: 'A', html: '', ...params });
    await expect(save({ name: '   ' })).rejects.toThrow('name must not be empty');
    await expect(save({ name: 'x'.repeat(MAX_SIGNATURE_NAME + 1) })).rejects.toThrow('name');
    await expect(save({ html: 'x'.repeat(MAX_SIGNATURE_HTML + 1) })).rejects.toThrow('html');
    await expect(save({ id: 0 })).rejects.toThrow('id');
    await expect(save({ accountId: 'all' })).rejects.toThrow('accountId');
    await expect(raw('signatures.delete', { id: -1 })).rejects.toThrow('id');
    const defaults = (params: Record<string, unknown>) =>
      raw('signatures.setDefaults', { accountId, forNew: null, forReplies: null, ...params });
    await expect(defaults({ forNew: undefined })).rejects.toThrow('forNew');
    await expect(defaults({ forReplies: 'none' })).rejects.toThrow('forReplies');
    await expect(defaults({ accountId: null })).rejects.toThrow('accountId');
  });

  it('starts new mail in plain text when the user writes so, and switches a draft', async () => {
    const { client, events, raw, inbox } = await startSeeded();
    const { accountId } = inbox;
    await client.request('settings.set', { key: 'ui.composeFormat', value: 'text' });
    const id = (await client.request('drafts.create', { kind: 'new', accountId }))!;
    expect((await client.request('drafts.open', { id }))!.plainText).toBe(true);
    await client.request('settings.set', { key: 'ui.composeFormat', value: 'html' });
    const other = (await client.request('drafts.create', { kind: 'new', accountId }))!;
    expect((await client.request('drafts.open', { id: other }))!.plainText).toBe(false);

    await settle();
    events.length = 0;
    const content = { to: [], cc: [], bcc: [], subject: 'Hi', text: 'Line\n\nnext' };
    const switched = await client.request('drafts.setFormat', { id, plainText: false, content });
    expect(switched).toMatchObject({ plainText: false, text: '<p>Line</p><p></p><p>next</p>' });
    await settle();
    expect(events.some((event) => event.type === 'messages.changed')).toBe(true);
    expect(
      await client.request('drafts.setFormat', { id: 999_999, plainText: true, content }),
    ).toBe(null);
    await expect(raw('drafts.setFormat', { id, plainText: 'yes', content })).rejects.toThrow(
      'plainText',
    );
    await expect(raw('drafts.setFormat', { id, plainText: true })).rejects.toThrow('content');
  });

  it('creates a new draft prefilled from a mailto link and validates its fields', async () => {
    const { client, raw, inbox } = await startSeeded();
    const { accountId } = inbox;
    const id = (await client.request('drafts.create', {
      kind: 'new',
      accountId,
      mailto: {
        to: [{ name: '', address: 'anna@example.com' }],
        cc: [{ name: 'Ben', address: 'ben@example.com' }],
        bcc: [],
        subject: 'Meeting',
        body: 'See you soon',
      },
    }))!;
    expect(await client.request('drafts.open', { id })).toMatchObject({
      kind: 'new',
      to: [{ name: '', address: 'anna@example.com' }],
      cc: [{ name: 'Ben', address: 'ben@example.com' }],
      bcc: [],
      subject: 'Meeting',
      text: '<p>See you soon</p>',
    });
    await expect(
      raw('drafts.create', { kind: 'new', accountId, mailto: 'anna@example.com' }),
    ).rejects.toThrow('mailto');
  });

  it('lists the categories of the demo and sets them on messages, and tells the UI', async () => {
    const { client, events, raw, inbox } = await startSeeded();
    const categories = await client.request('categories.list', undefined);
    expect(categories.filter((entry) => entry.accountId === inbox.accountId)).toEqual([
      { accountId: inbox.accountId, name: 'Important', color: 'preset0' },
      { accountId: inbox.accountId, name: 'Follow up', color: 'preset1' },
      { accountId: inbox.accountId, name: 'Personal', color: 'preset4' },
      { accountId: inbox.accountId, name: 'Travel', color: 'preset5' },
      { accountId: inbox.accountId, name: 'Work', color: 'preset7' },
      { accountId: inbox.accountId, name: 'Family', color: 'preset8' },
    ]);
    const page = await client.request('messages.list', {
      folderId: inbox.id,
      filter: 'all',
      offset: 0,
      limit: 200,
    });
    // Some demo mail has categories of its own.
    expect(page.messages.some((entry) => entry.categories.length > 0)).toBe(true);

    const id = page.messages.find((entry) => entry.categories.length === 0)!.id;
    await settle();
    events.length = 0;
    await client.request('messages.setCategory', { ids: [id], name: 'travel', on: true });
    expect((await client.request('messages.get', { id }))!.categories).toEqual(['Travel']);
    await settle();
    expect(events).toContainEqual({ type: 'messages.changed', payload: { folderIds: [inbox.id] } });
    await client.request('messages.clearCategories', { ids: [id] });
    expect((await client.request('messages.get', { id }))!.categories).toEqual([]);

    await expect(raw('messages.setCategory', { ids: [id], name: ' ', on: true })).rejects.toThrow(
      'name',
    );
    await expect(
      raw('messages.setCategory', { ids: [id], name: 'x'.repeat(256), on: true }),
    ).rejects.toThrow('name');
    await expect(raw('messages.setCategory', { ids: [id], name: 'Work', on: 1 })).rejects.toThrow(
      'on',
    );
    await expect(raw('messages.clearCategories', { ids: 'all' })).rejects.toThrow('ids');
  });

  it('files the mail of a demo made before categories, once, at its next start', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'outlo-demo-'));
    try {
      const databasePath = join(dir, 'demo.db');
      const tags = async (client: ReturnType<typeof start>['client'], folderId: number) =>
        (
          await client.request('messages.list', { folderId, filter: 'all', offset: 0, limit: 300 })
        ).messages.map((entry) => entry.categories);
      const first = createCore({ databasePath, demo: DEMO });
      await first.seedDemoData();
      first.close();
      // As a demo of an older version: no categories on its mail, and not filed yet.
      const { DatabaseSync } = await import('node:sqlite');
      const old = new DatabaseSync(databasePath);
      const before = old
        .prepare("SELECT count(*) AS n FROM messages WHERE categories <> '[]'")
        .get();
      expect(Number(before!.n)).toBeGreaterThan(0);
      old.exec("UPDATE messages SET categories = '[]'");
      old.exec("DELETE FROM settings WHERE key = 'demo.categorized'");
      old.close();

      const again = createCore({ databasePath, demo: DEMO });
      cores.push(again);
      const [uiSide, coreSide] = createEndpointPair();
      again.connect(coreSide);
      const client = createClient<CoreRequests, CoreEvents>(uiSide);
      await again.seedDemoData();
      const inbox = (await client.request('folders.list', undefined)).find(
        (folder) => folder.role === 'inbox',
      )!;
      const filed = await tags(client, inbox.id);
      expect(filed.filter((names) => names.length > 0).length).toBeGreaterThan(10);
      // What the user changes afterwards stays: the demo is filed only once.
      const page = await client.request('messages.list', {
        folderId: inbox.id,
        filter: 'all',
        offset: 0,
        limit: 300,
      });
      const tagged = page.messages.find((entry) => entry.categories.length > 0)!;
      await client.request('messages.clearCategories', { ids: [tagged.id] });
      await again.seedDemoData();
      expect((await client.request('messages.get', { id: tagged.id }))!.categories).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('suggests people the account wrote with, by the start of their name', async () => {
    const { client, inbox } = await startSeeded();
    const [summary] = (
      await client.request('messages.list', {
        folderId: inbox.id,
        filter: 'all',
        offset: 0,
        limit: 1,
      })
    ).messages;
    const { accountId, from } = summary!;
    const first = from.name.split(' ')[0]!;
    const found = await client.request('people.suggest', {
      accountId,
      query: first.slice(0, 3),
      limit: 50,
    });
    expect(found.length).toBeGreaterThan(0);
    expect(found.length).toBeLessThanOrEqual(50);
    expect(found).toContainEqual({ name: from.name, address: from.address.toLowerCase() });
  });

  it('finds a message by a word of its text once the text is stored', async () => {
    const { client, inbox } = await startSeeded();
    const [summary] = (
      await client.request('messages.list', {
        folderId: inbox.id,
        filter: 'all',
        offset: 0,
        limit: 1,
      })
    ).messages;
    const { id, subject, preview, from } = summary!;
    const opened = await client.request('messages.get', { id });

    // A word of the text that the header does not contain, so only the text can match it.
    const header = `${subject} ${preview} ${from.name} ${from.address}`.toLowerCase();
    const word = opened!
      .body!.content.replace(/<[^>]*>/g, ' ')
      .split(/[^a-z]+/i)
      .find((entry) => entry.length > 4 && !header.includes(entry.toLowerCase()));
    expect(word).toBeDefined();
    const found = await client.request('messages.search', {
      query: `${word} ${from.name}`,
      limit: 500,
    });
    expect(found.map((message) => message.id)).toContain(id);
  });

  it('rejects requests with wrong or oversized parameters', async () => {
    const { raw, inbox } = await startSeeded();
    const list = (params: object) =>
      raw('messages.list', { folderId: inbox.id, filter: 'all', offset: 0, limit: 10, ...params });

    await expect(list({ limit: 100_000 })).rejects.toThrow('limit');
    await expect(list({ limit: 0 })).rejects.toThrow('limit');
    await expect(list({ offset: -1 })).rejects.toThrow('offset');
    await expect(list({ folderId: '1; DROP TABLE messages' })).rejects.toThrow('folderId');
    await expect(list({ role: 'inbox' })).rejects.toThrow('role');
    await expect(
      raw('messages.list', { role: 'sent', filter: 'all', offset: 0, limit: 10 }),
    ).rejects.toThrow('role');
    await expect(list({ filter: "all' OR 1=1" })).rejects.toThrow('filter');
    await expect(list({ show: 'everything' })).rejects.toThrow('show');
    await expect(list({ sort: 'date' })).rejects.toThrow('sort');
    await expect(list({ sort: { field: 'size', descending: true } })).rejects.toThrow('sort.field');
    await expect(list({ sort: { field: 'date', descending: 'yes' } })).rejects.toThrow(
      'sort.descending',
    );
    await expect(list({ keepId: -1 })).rejects.toThrow('keepId');
    await expect(list({ conversations: 'yes' })).rejects.toThrow('conversations');
    await expect(raw('conversations.get', { messageId: 1, folderId: 'x' })).rejects.toThrow(
      'folderId',
    );
    await expect(raw('messages.list', null)).rejects.toThrow('params');
    await expect(
      raw('messages.ofConversations', { ids: [1], beyondFolder: 'yes' }),
    ).rejects.toThrow('beyondFolder');
    await expect(
      raw('messages.ofConversations', { ids: Array(10_001).fill(1), beyondFolder: false }),
    ).rejects.toThrow('ids');
    await expect(raw('messages.get', { id: 1.5 })).rejects.toThrow('id');
    await expect(raw('messages.setRead', { ids: 'all', isRead: true })).rejects.toThrow('ids');
    await expect(raw('messages.setRead', { ids: [1], isRead: 'yes' })).rejects.toThrow('isRead');
    await expect(raw('messages.search', { query: 'x'.repeat(300), limit: 5 })).rejects.toThrow(
      'query',
    );
    const suggest = (params: object) =>
      raw('people.suggest', { accountId: 1, query: 'an', limit: 5, ...params });
    await expect(suggest({ accountId: 'all' })).rejects.toThrow('accountId');
    await expect(suggest({ query: 'x'.repeat(300) })).rejects.toThrow('query');
    await expect(suggest({ limit: 51 })).rejects.toThrow('limit');
    await expect(suggest({ limit: 0 })).rejects.toThrow('limit');
    await expect(raw('drafts.unsend', { id: 'last' })).rejects.toThrow('id');
    // The database is still intact afterwards.
    await expect(list({})).resolves.toMatchObject({ total: inbox.totalCount });
  });
});

describe('settings', () => {
  it('stores settings of the user interface and announces the change', async () => {
    const { client, events } = start();
    await client.request('settings.set', { key: 'ui.theme', value: 'dark' });
    await settle();
    expect(await client.request('settings.get', undefined)).toEqual({ 'ui.theme': 'dark' });
    expect(events).toContainEqual({ type: 'settings.changed', payload: undefined });
  });

  it('refuses keys outside of the user interface settings', async () => {
    const { client, raw } = start();
    await expect(raw('settings.set', { key: 'demo.seeded', value: '1' })).rejects.toThrow('ui.');
    await expect(raw('settings.set', { key: 'ui.x y', value: '1' })).rejects.toThrow('ui.');
    expect(await client.request('settings.get', undefined)).toEqual({});
  });
});

describe('accounts through the main process', () => {
  function startWithHost() {
    const context = start();
    const [hostSide, coreSide] = createEndpointPair();
    context.core.connectHost(coreSide);
    const host = createClient<HostRequests>(hostSide);
    return { ...context, host };
  }
  const account = {
    provider: 'graph',
    remoteId: 'home-1',
    email: 'a@b.example',
    displayName: 'A B',
  } as const;

  it('adds an account once and tells the UI', async () => {
    const { host, client, events } = startWithHost();
    const first = await host.request('accounts.add', account);
    const again = await host.request('accounts.add', { ...account, displayName: 'Changed' });
    await settle();
    expect(again).toEqual(first);
    expect(await client.request('accounts.list', undefined)).toEqual([
      { id: first.id, provider: 'graph', email: 'a@b.example', displayName: 'A B' },
    ]);
    expect(events).toContainEqual({ type: 'accounts.changed', payload: undefined });
  });

  it('puts a new account after the existing ones', async () => {
    const { host, client } = startWithHost();
    await host.request('accounts.add', account);
    await host.request('accounts.add', { ...account, remoteId: 'home-2', email: 'c@d.example' });
    const emails = (await client.request('accounts.list', undefined)).map((entry) => entry.email);
    expect(emails).toEqual(['a@b.example', 'c@d.example']);
  });

  it('removes an account and returns its ID at the provider', async () => {
    const { host, client } = startWithHost();
    const { id } = await host.request('accounts.add', account);
    expect(await host.request('accounts.remove', { id })).toEqual({
      provider: 'graph',
      remoteId: 'home-1',
    });
    expect(await client.request('accounts.list', undefined)).toEqual([]);
    expect(await host.request('accounts.remove', { id })).toEqual({
      provider: null,
      remoteId: null,
    });
  });

  it('keeps accounts in web mode out of the mail sync', async () => {
    const { host, client } = startWithHost();
    const web = {
      provider: 'web',
      remoteId: 'partition-1',
      email: 'me@company.example',
      displayName: 'me@company.example',
    } as const;
    const { id } = await host.request('accounts.add', web);
    await host.request('accounts.add', account);

    expect(await host.request('accounts.listRemote', { provider: 'web' })).toEqual([
      { id, remoteId: 'partition-1', email: 'me@company.example' },
    ]);
    expect(
      (await client.request('accounts.list', undefined)).map((entry) => entry.provider),
    ).toEqual(['web', 'graph']);
    expect(await host.request('accounts.remove', { id })).toEqual({
      provider: 'web',
      remoteId: 'partition-1',
    });
  });

  it('does not offer these methods to the UI', async () => {
    const { raw } = startWithHost();
    await expect(raw('accounts.add', account)).rejects.toThrow('Unknown method');
    await expect(raw('accounts.remove', { id: 1 })).rejects.toThrow('Unknown method');
  });
});

describe('mail sync', () => {
  async function startWithGraph(tokenStatus: TokenResult['status'] = 'ok') {
    const graph = new FakeGraph();
    const inbox = graph.addFolder('Inbox', { wellKnown: 'inbox' });
    graph.addMessage(inbox, { subject: 'From the server' });

    const core = createCore({ databasePath: ':memory:', fetch: graph.fetch });
    cores.push(core);
    const [uiSide, coreSide] = createEndpointPair();
    core.connect(coreSide);
    const client = createClient<CoreRequests, CoreEvents>(uiSide);
    const events: CoreEvent[] = [];
    client.subscribe((event) => events.push(event));

    const [hostSide, hostCoreSide] = createEndpointPair();
    core.connectHost(hostCoreSide);
    const host = createClient<HostRequests>(hostSide);

    const asked: HostServices['auth.getToken']['params'][] = [];
    const [serviceSide, serviceCoreSide] = createEndpointPair();
    createServer<HostServices, Record<string, never>>({
      'auth.getToken': (params) => {
        asked.push(params);
        return tokenStatus === 'ok'
          ? { status: 'ok', accessToken: 'secret-token', expiresAt: Date.now() + 3_600_000 }
          : ({ status: tokenStatus } as TokenResult);
      },
      'auth.getImapConfig': () => ({ status: 'signInNeeded' as const }),
    }).connect(serviceSide);
    core.connectServices(serviceCoreSide);

    const waitFor = async (state: string) => {
      for (let tries = 0; tries < 200; tries++) {
        const [status] = await client.request('sync.status', undefined);
        if (status?.state === state) return;
        await settle();
      }
      throw new Error(`The sync never reached the state ${state}`);
    };
    return { graph, inbox, client, host, events, asked, waitFor };
  }
  const account = {
    provider: 'graph',
    remoteId: 'home-1',
    email: 'a@b.example',
    displayName: 'A',
  } as const;

  it('keeps the text of as much mail offline as the user chose, and forgets the rest', async () => {
    const { graph, inbox, client, host, waitFor } = await startWithGraph();
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    const year = graph.addMessage(inbox, { subject: 'Half a year', receivedDateTime: ago(180) });
    const old = graph.addMessage(inbox, { subject: 'Three years', receivedDateTime: ago(1100) });
    graph.setBody(year, 'text', 'pomegranate');
    graph.setBody(old, 'text', 'quince');
    await host.request('accounts.add', account);
    await waitFor('idle');
    const found = async (word: string) =>
      (await client.request('messages.search', { query: word, limit: 5 })).map(
        (message) => message.subject,
      );
    // 30 days unless the user chose otherwise.
    expect(await found('pomegranate')).toEqual([]);

    await client.request('settings.set', { key: 'ui.offline', value: 'all' });
    for (let tries = 0; tries < 200 && (await found('quince')).length === 0; tries++)
      await settle();
    expect(await found('quince')).toEqual(['Three years']);
    expect(await found('pomegranate')).toEqual(['Half a year']);

    await client.request('settings.set', { key: 'ui.offline', value: 'year' });
    expect(await found('quince')).toEqual([]);
    expect(await found('pomegranate')).toEqual(['Half a year']);
    // Opened, the message brings its text again.
    const id = (await client.request('messages.search', { query: 'three', limit: 1 }))[0]!.id;
    expect((await client.request('messages.get', { id }))?.body).toBeNull();
    expect((await client.request('messages.loadBody', { id }))?.body?.content).toBe('quince');

    // A choice the core does not know counts as 30 days.
    await client.request('settings.set', { key: 'ui.offline', value: 'forever' });
    expect(await found('pomegranate')).toEqual([]);
    expect(await found('quince')).toEqual([]);
  });

  it('starts when an account is added and brings in folders and headers', async () => {
    const { client, host, events, asked, waitFor } = await startWithGraph();
    expect(await client.request('sync.status', undefined)).toEqual([]);

    const { id } = await host.request('accounts.add', account);
    await waitFor('idle');

    const folders = await client.request('folders.list', undefined);
    expect(folders).toMatchObject([
      { accountId: id, name: 'Inbox', role: 'inbox', unreadCount: 1 },
    ]);
    const page = await client.request('messages.list', {
      folderId: folders[0]!.id,
      filter: 'all',
      offset: 0,
      limit: 10,
    });
    expect(page.messages.map((message) => message.subject)).toEqual(['From the server']);

    // One token is enough for all requests, and it is asked for by the ID of the account.
    expect(asked).toEqual([{ remoteId: 'home-1', forceRefresh: false }]);
    const types = events.map((event) => event.type);
    expect(types).toContain('folders.changed');
    expect(types).toContain('messages.changed');
    expect(events.findLast((event) => event.type === 'sync.changed')?.payload).toEqual([
      { accountId: id, state: 'idle', message: null },
    ]);
    expect(JSON.stringify(events)).not.toContain('secret-token');
  });

  it('tells the UI about new mail, but not about the mail of the first sync', async () => {
    const { graph, inbox, client, host, events, waitFor } = await startWithGraph();
    await host.request('accounts.add', account);
    await waitFor('idle');
    expect(events.some((event) => event.type === 'mail.arrived')).toBe(false);

    graph.addMessage(inbox, { subject: 'Just now' });
    await client.request('sync.now', undefined);
    const arrived = () => events.find((event) => event.type === 'mail.arrived');
    for (let tries = 0; tries < 200 && !arrived(); tries++) await settle();
    expect(arrived()?.payload).toMatchObject({
      messages: [{ subject: 'Just now', isRead: false }],
    });
  });

  it('waits the time to undo before it sends, and tells the UI when the provider refuses', async () => {
    const { graph, client, host, events, waitFor } = await startWithGraph();
    graph.addFolder('Drafts', { wellKnown: 'drafts' });
    const { id: accountId } = await host.request('accounts.add', account);
    await waitFor('idle');
    const id = (await client.request('drafts.create', { kind: 'new', accountId }))!;
    const to = [{ name: '', address: 'b@c.example' }];
    const content = { to, cc: [], bcc: [], subject: 'Soon', text: '<p>Hi</p>' };
    expect(await client.request('drafts.send', { id, content })).toEqual({
      status: 'sending',
      undoMs: 5000,
    });
    for (let tries = 0; tries < 50; tries++) await settle();
    expect(graph.sent).toEqual([]);
    expect(await client.request('drafts.unsend', { id })).toBe(true);

    graph.intercept = (url, method) =>
      method === 'POST' && url.pathname.endsWith('/send')
        ? new Response(JSON.stringify({ error: { code: 'Test', message: 'No' } }), {
            status: 400,
          })
        : undefined;
    await client.request('settings.set', { key: 'ui.undoSend', value: '0' });
    await client.request('drafts.send', { id, content });
    const refused = () => events.some((event) => event.type === 'drafts.refused');
    for (let tries = 0; tries < 200 && !refused(); tries++) await settle();
    expect(events.filter((event) => event.type === 'drafts.refused')).toEqual([
      { type: 'drafts.refused', payload: { id } },
    ]);
    expect(graph.sent).toEqual([]);
  });

  it('does not send a draft with a file the provider refused', async () => {
    const { graph, client, host, waitFor } = await startWithGraph();
    graph.addFolder('Drafts', { wellKnown: 'drafts' });
    graph.intercept = (url, method) =>
      method === 'POST' && url.pathname.endsWith('/attachments')
        ? new Response(JSON.stringify({ error: { code: 'ErrorQuotaExceeded', message: 'Full' } }), {
            status: 400,
          })
        : undefined;
    const { id: accountId } = await host.request('accounts.add', account);
    await waitFor('idle');
    const id = (await client.request('drafts.create', { kind: 'new', accountId }))!;
    const content = new Uint8Array([1]);
    await client.request('drafts.attach', {
      id,
      files: [{ name: 'big.bin', contentType: '', content }],
    });
    for (let tries = 0; tries < 200; tries++) {
      const [file] = (await client.request('drafts.attachments', { id }))!;
      if (file?.state === 'refused') break;
      await settle();
    }
    expect(await client.request('drafts.attachments', { id })).toMatchObject([
      { name: 'big.bin', state: 'refused', error: 'Full' },
    ]);
    const to = [{ name: '', address: 'b@c.example' }];
    const draft = { to, cc: [], bcc: [], subject: 'Files', text: '<p>Here</p>' };
    expect(await client.request('drafts.send', { id, content: draft })).toEqual({
      status: 'refused',
      reason: 'attachmentRefused',
    });
    expect(graph.sent).toEqual([]);
  });

  it('opens a synced message without inventing a text for it', async () => {
    const { client, host, waitFor } = await startWithGraph();
    await host.request('accounts.add', account);
    await waitFor('idle');
    const [folder] = await client.request('folders.list', undefined);
    const page = await client.request('messages.list', {
      folderId: folder!.id,
      filter: 'all',
      offset: 0,
      limit: 1,
    });
    const message = await client.request('messages.get', { id: page.messages[0]!.id });
    expect(message).toMatchObject({ subject: 'From the server', body: null, attachments: [] });
  });

  it('reports an account whose sign-in no longer works', async () => {
    const context = await startWithGraph('signInNeeded');
    await context.host.request('accounts.add', account);
    await context.waitFor('signInNeeded');
    expect(await context.client.request('folders.list', undefined)).toEqual([]);
  });

  it('stops the sync of a removed account', async () => {
    const { graph, client, host, waitFor } = await startWithGraph();
    const { id } = await host.request('accounts.add', account);
    await waitFor('idle');
    await host.request('accounts.remove', { id });
    expect(await client.request('sync.status', undefined)).toEqual([]);
    expect(await client.request('folders.list', undefined)).toEqual([]);

    const before = graph.requests.length;
    await client.request('sync.now', undefined);
    await settle();
    expect(graph.requests).toHaveLength(before);
  });
});

describe('message texts and attachments', () => {
  const picture = new Uint8Array([137, 80, 78, 71, 9]);
  const account = {
    provider: 'graph',
    remoteId: 'home-1',
    email: 'a@b.example',
    displayName: 'A',
  } as const;

  async function startWithMail(html: string, fields: Partial<GraphMessage> = {}) {
    const graph = new FakeGraph();
    const inbox = graph.addFolder('Inbox', { wellKnown: 'inbox' });
    // Old enough that the text is not fetched ahead, so the test decides when it is.
    const remoteId = graph.addMessage(inbox, {
      subject: 'Old mail',
      receivedDateTime: '2020-01-01T00:00:00Z',
      ...fields,
    });
    graph.setBody(remoteId, 'html', html);

    const loaded: string[] = [];
    const core = createCore({
      databasePath: ':memory:',
      fetch: graph.fetch,
      loadImage: async (url) => {
        loaded.push(url);
        return { contentType: 'image/png', data: picture };
      },
    });
    cores.push(core);
    const [uiSide, coreSide] = createEndpointPair();
    core.connect(coreSide);
    const client = createClient<CoreRequests, CoreEvents>(uiSide);
    const [hostSide, hostCoreSide] = createEndpointPair();
    core.connectHost(hostCoreSide);
    const host = createClient<HostRequests>(hostSide);
    const [serviceSide, serviceCoreSide] = createEndpointPair();
    createServer<HostServices, Record<string, never>>({
      'auth.getToken': () => ({
        status: 'ok',
        accessToken: 't',
        expiresAt: Date.now() + 3_600_000,
      }),
      'auth.getImapConfig': () => ({ status: 'signInNeeded' as const }),
    }).connect(serviceSide);
    core.connectServices(serviceCoreSide);

    await host.request('accounts.add', account);
    for (let tries = 0; ; tries++) {
      const [status] = await client.request('sync.status', undefined);
      if (status?.state === 'idle') break;
      if (tries > 200) throw new Error('The sync did not finish');
      await settle();
    }
    const [folder] = await client.request('folders.list', undefined);
    const page = await client.request('messages.list', {
      folderId: folder!.id,
      filter: 'all',
      offset: 0,
      limit: 1,
    });
    return { graph, client, host, remoteId, id: page.messages[0]!.id, loaded };
  }

  it('loads the text when asked, and only once', async () => {
    const { graph, client, id, remoteId } = await startWithMail('<p>Hello</p>');
    expect((await client.request('messages.get', { id }))?.body).toBeNull();

    const [first, second] = await Promise.all([
      client.request('messages.loadBody', { id }),
      client.request('messages.loadBody', { id }),
    ]);
    expect(first?.body).toEqual({ contentType: 'html', content: '<p>Hello</p>' });
    expect(second?.body).toEqual(first?.body);
    await client.request('messages.loadBody', { id });
    expect(
      graph.requests.filter((request) => request === `GET /me/messages/${remoteId}`),
    ).toHaveLength(1);
    expect((await client.request('messages.get', { id }))?.body).not.toBeNull();
  });

  it('reports when the text cannot be loaded', async () => {
    const { graph, client, id } = await startWithMail('<p>Hello</p>');
    graph.offline = true;
    await expect(client.request('messages.loadBody', { id })).rejects.toThrow();
    expect(await client.request('messages.loadBody', { id: 9999 })).toBeNull();
  });

  it('fetches the text of a draft written elsewhere when it opens', async () => {
    const { graph, client, id } = await startWithMail('<p>Started elsewhere</p>', {
      isDraft: true,
    });
    graph.offline = true;
    await expect(client.request('drafts.open', { id })).rejects.toThrow();
    graph.offline = false;
    expect(await client.request('drafts.open', { id })).toMatchObject({
      text: '<p>Started elsewhere</p>',
      quote: '',
    });
  });

  it('fetches internet pictures only for addresses that occur in the message', async () => {
    const html =
      '<img src="https://news.example.com/a.png?x=1&amp;y=2"><img src="http://192.168.0.1/b.png">';
    const { client, id, loaded } = await startWithMail(html);
    expect(
      await client.request('images.fetch', {
        messageId: id,
        urls: ['https://news.example.com/a.png?x=1&y=2'],
      }),
    ).toEqual({});

    await client.request('messages.loadBody', { id });
    const result = await client.request('images.fetch', {
      messageId: id,
      urls: [
        'https://news.example.com/a.png?x=1&y=2',
        'https://other.example.com/not-in-the-mail.png',
        'http://192.168.0.1/b.png',
      ],
    });
    expect(Object.keys(result)).toEqual(['https://news.example.com/a.png?x=1&y=2']);
    expect(loaded).toEqual(['https://news.example.com/a.png?x=1&y=2']);
  });

  it('writes attachments to the file the main process names', async () => {
    const { graph, client, host, id, remoteId } = await startWithMail('<img src="cid:logo">');
    const large = new Uint8Array(300_000).map((_, index) => index % 251);
    graph.addAttachment(remoteId, {
      name: 'logo.png',
      contentType: 'image/png',
      content: picture,
      isInline: true,
      contentId: 'logo',
    });
    graph.addAttachment(remoteId, {
      name: 'data.bin',
      contentType: 'application/octet-stream',
      content: large,
    });
    const message = await client.request('messages.loadBody', { id });
    const [logo, data] = message!.attachments;

    expect(await host.request('attachments.info', { id: data!.id })).toEqual({
      name: 'data.bin',
      size: 300_000,
      contentType: 'application/octet-stream',
    });
    expect(await host.request('attachments.info', { id: 9999 })).toBeNull();

    const directory = mkdtempSync(join(tmpdir(), 'outlo-attachments-'));
    try {
      await host.request('attachments.download', {
        id: data!.id,
        path: join(directory, 'data.bin'),
      });
      await host.request('attachments.download', {
        id: logo!.id,
        path: join(directory, 'logo.png'),
      });
      expect(readFileSync(join(directory, 'data.bin')).equals(Buffer.from(large))).toBe(true);
      expect(readFileSync(join(directory, 'logo.png')).equals(Buffer.from(picture))).toBe(true);
      expect(statSync(join(directory, 'data.bin')).mode & 0o777).toBe(0o600);

      graph.offline = true;
      const failed = join(directory, 'failed.bin');
      await expect(
        host.request('attachments.download', { id: data!.id, path: failed }),
      ).rejects.toThrow();
      expect(existsSync(failed)).toBe(false);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not offer attachment files to the UI', async () => {
    const { client } = await startWithMail('<p>x</p>');
    const raw = client.request as (method: string, params: unknown) => Promise<unknown>;
    await expect(raw('attachments.download', { id: 1, path: '/tmp/x' })).rejects.toThrow(
      'Unknown method',
    );
  });
});
