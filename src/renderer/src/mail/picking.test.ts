import { describe, expect, it, vi } from 'vitest';
import type { Account, ConversationSummary, Folder, ListEntry } from '@shared/api';
import {
  canMoveInto,
  canMoveRows,
  categoriesOf,
  FLAG_REACH,
  idsOf,
  inParts,
  junkOf,
  marksOf,
  MAX_PICKED,
  READ_REACH,
  rowFlagged,
  rowKey,
  rowUnread,
  shared,
  standsForMore,
  toggled,
  type PickedRow,
} from './picking';

let nextId = 1;
function entry(fields: Partial<ListEntry> = {}): ListEntry {
  const id = nextId++;
  return {
    id,
    accountId: 1,
    folderId: 10,
    threadId: null,
    subject: `Subject ${id}`,
    preview: '',
    from: { name: 'Ada', address: 'ada@x.example' },
    to: [],
    receivedAt: id,
    isRead: true,
    isFlagged: false,
    isFocused: true,
    hasAttachments: false,
    importance: 'normal',
    isDraft: false,
    categories: [],
    ...fields,
  };
}
function conversation(fields: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    size: 3,
    unreadCount: 0,
    isFlagged: false,
    hasAttachments: false,
    categories: [],
    senders: [],
    hasDraft: false,
    ...fields,
  };
}
const row = (fields: Partial<ListEntry> = {}, child = false): PickedRow => ({
  entry: entry(fields),
  child,
});

function folder(id: number, accountId: number, role: Folder['role']): Folder {
  return {
    id,
    accountId,
    parentId: null,
    name: `Folder ${id}`,
    role,
    unreadCount: 0,
    totalCount: 0,
    isFavorite: false,
  };
}
const FOLDERS = [
  folder(10, 1, 'inbox'),
  folder(11, 1, 'deleted'),
  folder(12, 1, 'junk'),
  folder(13, 1, 'outbox'),
  folder(14, 1, null),
  folder(15, 1, 'drafts'),
  folder(16, 1, 'sent'),
  folder(20, 2, 'inbox'),
  folder(21, 2, 'junk'),
];

const ACCOUNTS: Account[] = [
  { id: 1, provider: 'demo', email: 'alex@x.example', displayName: 'Alex' },
  { id: 2, provider: 'demo', email: 'kim@x.example', displayName: 'Kim' },
];

describe('picked rows', () => {
  it('lets the row of a conversation speak for it, and a message below it for itself', () => {
    const thread = { threadId: 5, conversation: conversation({ unreadCount: 1, isFlagged: true }) };
    const head = row({ ...thread, isRead: true, isFlagged: false });
    const below = { ...head, child: true };
    expect([standsForMore(head), rowUnread(head), rowFlagged(head)]).toEqual([true, true, true]);
    expect([standsForMore(below), rowUnread(below), rowFlagged(below)]).toEqual([
      false,
      false,
      false,
    ]);
    expect(rowKey(head)).not.toBe(rowKey(below));
    // A conversation read in the folder is read, whatever else it holds.
    expect(rowUnread(row({ threadId: 5, isRead: false, conversation: conversation() }))).toBe(
      false,
    );
    // A conversation of one, or a list sorted by another field, has nothing more.
    expect(standsForMore(row({ threadId: 5, conversation: conversation({ size: 1 }) }))).toBe(
      false,
    );
    expect(standsForMore(row({ threadId: 5 }))).toBe(false);
    expect(standsForMore(row({ conversation: conversation() }))).toBe(false);
  });

  it('shows rows as read and flagged only when all of them are', () => {
    const read = row();
    const unread = row({ isRead: false });
    const flagged = row({ isFlagged: true });
    expect(marksOf([read, flagged])).toEqual({ isRead: true, isFlagged: false });
    expect(marksOf([read, unread])).toEqual({ isRead: false, isFlagged: false });
    expect(marksOf([flagged, row({ isFlagged: true })])).toEqual({ isRead: true, isFlagged: true });
  });

  it('ticks the categories all rows show, the conversation for its row', () => {
    const tagged = row({ categories: ['Work', 'Travel'] });
    const thread = row({
      threadId: 7,
      categories: [],
      conversation: conversation({ categories: ['travel', 'Family'] }),
    });
    expect(categoriesOf([tagged, thread])).toEqual({ all: ['Travel'], any: true });
    expect(categoriesOf([tagged])).toEqual({ all: ['Work', 'Travel'], any: true });
    // A message below its conversation stands for itself.
    expect(categoriesOf([{ ...thread, child: true }])).toEqual({ all: [], any: false });
    expect(categoriesOf([])).toEqual({ all: [], any: false });
  });

  it('reaches the conversations of the rows as far as the change needs', async () => {
    const head = row({ threadId: 5, conversation: conversation() });
    const single = row();
    const below = row({ threadId: 6, conversation: conversation() }, true);
    const expand = vi.fn(async (ids: number[], beyondFolder: boolean) =>
      ids.flatMap((id) => [id, id * 100 + (beyondFolder ? 2 : 1)]),
    );
    const rows = [head, single, below];
    const own = rows.map((entry) => entry.entry.id);
    expect(await idsOf(rows, 'own', expand)).toEqual(own);
    expect(expand).not.toHaveBeenCalled();
    expect(await idsOf(rows, 'folder', expand)).toEqual([...own, head.entry.id * 100 + 1]);
    expect(expand).toHaveBeenLastCalledWith([head.entry.id], false);
    expect(await idsOf(rows, 'conversation', expand)).toEqual([...own, head.entry.id * 100 + 2]);
    expect(expand).toHaveBeenLastCalledWith([head.entry.id], true);

    expect(READ_REACH).toEqual({ read: 'folder', unread: 'own' });
    expect(FLAG_REACH).toEqual({ flag: 'own', unflag: 'conversation' });
  });

  it('asks for many conversations in parts the core takes', async () => {
    const rows = Array.from({ length: MAX_PICKED + 1 }, () =>
      row({ threadId: 5, conversation: conversation() }),
    );
    const expand = vi.fn(async (ids: number[]) => ids);
    expect(await idsOf(rows, 'folder', expand)).toHaveLength(rows.length);
    expect(expand.mock.calls.map(([ids]) => ids.length)).toEqual([MAX_PICKED, 1]);
    expect(inParts([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(inParts([], 2)).toEqual([]);
  });

  it('adds a row with Ctrl, and takes it out again', () => {
    const first = row();
    const second = row();
    const picked = toggled([first], second);
    expect(picked).toEqual([first, second]);
    expect(toggled(picked, { ...first })).toEqual([second]);
    // The same message below its conversation is another row.
    expect(toggled(picked, { ...first, child: true })).toHaveLength(3);
  });

  it('finds what all rows share', () => {
    expect(shared([row(), row()], (entry) => entry.entry.accountId)).toBe(1);
    expect(shared([row(), row({ accountId: 2 })], (entry) => entry.entry.accountId)).toBe(
      undefined,
    );
    expect(shared([], (entry) => entry.entry.accountId)).toBe(undefined);
  });

  it('moves rows to a role only where each account has it and not all are there', () => {
    const inInbox = row();
    const binned = row({ folderId: 11 });
    const ofSecond = row({ accountId: 2, folderId: 20 });
    expect(canMoveRows([inInbox, binned], FOLDERS, 'deleted')).toBe(true);
    expect(canMoveRows([binned], FOLDERS, 'deleted')).toBe(false);
    // The second account has no Deleted Items.
    expect(canMoveRows([inInbox, ofSecond], FOLDERS, 'deleted')).toBe(false);
    expect(canMoveRows([], FOLDERS, 'deleted')).toBe(false);

    const spam = row({ folderId: 12 });
    expect(junkOf([inInbox, spam], FOLDERS)).toEqual({ notJunk: false });
    expect(junkOf([spam, row({ folderId: 12 })], FOLDERS)).toEqual({ notJunk: true });
    expect(junkOf([ofSecond, row({ accountId: 2, folderId: 21 })], FOLDERS)).toEqual({
      notJunk: false,
    });
    expect(junkOf([], FOLDERS)).toBe(false);
  });

  it('moves rows only into a folder of their own account that they are not all in', () => {
    const into = (rows: PickedRow[], folder: Folder) =>
      canMoveInto(rows, folder, FOLDERS, ACCOUNTS);
    const inInbox = row();
    const elsewhere = row({ folderId: 14 });
    const [inbox, , , outbox, other, , , secondInbox] = FOLDERS;
    expect(into([inInbox], other!)).toBe(true);
    expect(into([inInbox, elsewhere], other!)).toBe(true);
    expect(into([elsewhere], other!)).toBe(false);
    expect(into([inInbox], inbox!)).toBe(false);
    expect(into([inInbox], outbox!)).toBe(false);
    expect(into([inInbox], secondInbox!)).toBe(false);
    expect(into([inInbox, row({ accountId: 2, folderId: 20 })], other!)).toBe(false);
    expect(into([], other!)).toBe(false);
  });

  it('puts only drafts into Drafts and only mail the user sent into Sent Items', () => {
    const into = (rows: PickedRow[], folder: Folder) =>
      canMoveInto(rows, folder, FOLDERS, ACCOUNTS);
    const [drafts, sent] = [FOLDERS[5]!, FOLDERS[6]!];
    const own = { name: 'Alex', address: 'ALEX@x.example' };
    const received = row({ folderId: 11 });
    const mine = row({ folderId: 11, from: own });
    const draft = row({ folderId: 11, from: own, isDraft: true });
    // Waiting in the outbox, it no longer counts as a draft, but can go back to Drafts.
    const waiting = row({ folderId: 13, from: own });
    expect(into([draft, waiting], drafts)).toBe(true);
    expect(into([draft, mine], drafts)).toBe(false);
    expect(into([received], drafts)).toBe(false);
    expect(into([mine], sent)).toBe(true);
    expect(into([mine, received], sent)).toBe(false);
    expect(into([draft], sent)).toBe(false);
    expect(into([waiting], sent)).toBe(false);
  });
});
