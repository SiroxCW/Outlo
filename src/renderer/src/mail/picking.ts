import {
  MAX_IDS_PER_COMMAND,
  type Account,
  type Folder,
  type FolderRole,
  type ListEntry,
} from '@shared/api';

// A row of the message list. In a list grouped into conversations, the row of a conversation
// stands for its messages in the folder, as in Outlook. Child: a message picked below its open
// conversation, where it stands for itself only.
export interface PickedRow {
  entry: ListEntry;
  child: boolean;
}

// What an action is for: the selection, which is the picked rows or else the open message, or
// rows of their own, like the one whose button was clicked.
export type Target = 'selection' | readonly PickedRow[];

// The most rows Shift and Ctrl+A pick at once.
export const MAX_PICKED = MAX_IDS_PER_COMMAND;

// Rows dragged from the list carry this type, so a drop can tell them from files.
export const MESSAGES_DRAG_TYPE = 'application/x-outlo-messages';

export const rowKey = (row: PickedRow) => `${row.child ? 'c' : 'r'}${row.entry.id}`;

const summary = (row: PickedRow) => (row.child ? undefined : row.entry.conversation);

// Whether the row stands for more messages than its own.
export const standsForMore = (row: PickedRow) =>
  row.entry.threadId !== null && (summary(row)?.size ?? 1) > 1;

export const rowUnread = (row: PickedRow) => {
  const conversation = summary(row);
  return conversation ? conversation.unreadCount > 0 : !row.entry.isRead;
};

export const rowFlagged = (row: PickedRow) => summary(row)?.isFlagged ?? row.entry.isFlagged;

export const rowCategories = (row: PickedRow) => summary(row)?.categories ?? row.entry.categories;

// The categories every row shows, and whether any row shows one. Names count whatever their case.
export function categoriesOf(rows: readonly PickedRow[]): { all: string[]; any: boolean } {
  const [first, ...others] = rows.map(rowCategories);
  const all = (first ?? []).filter((name) =>
    others.every((list) => list.some((entry) => entry.toLowerCase() === name.toLowerCase())),
  );
  return { all, any: rows.some((row) => rowCategories(row).length > 0) };
}

// What the ribbon shows for picked rows: read when all are, flagged when all are. A click then
// changes all of them the other way.
export function marksOf(rows: readonly PickedRow[]): { isRead: boolean; isFlagged: boolean } {
  return {
    isRead: rows.every((row) => !rowUnread(row)),
    isFlagged: rows.every(rowFlagged),
  };
}

// How far a change reaches: the messages of the rows only, their conversations in the folder,
// or the conversations as far as the rows count them. Marking read takes everything the row
// counts as unread, which is in the folder. Marking unread and flagging take the newest message,
// as in Outlook. Clearing the flag takes every flag the row shows, also one in Sent Items.
export type Reach = 'own' | 'folder' | 'conversation';

export const READ_REACH: Record<'read' | 'unread', Reach> = { read: 'folder', unread: 'own' };
export const FLAG_REACH: Record<'flag' | 'unflag', Reach> = { flag: 'own', unflag: 'conversation' };
// A category goes to the messages of the conversation in the folder, and goes away from every
// message the row shows it for.
export const CATEGORY_REACH: Record<'add' | 'remove', Reach> = {
  add: 'folder',
  remove: 'conversation',
};

// Splits a long list of IDs into the parts one command takes.
export function inParts<T>(items: readonly T[], size = MAX_IDS_PER_COMMAND): T[][] {
  const parts: T[][] = [];
  for (let start = 0; start < items.length; start += size)
    parts.push(items.slice(start, start + size));
  return parts;
}

// The messages a change of the rows is for. Expand asks the core for the conversations.
export async function idsOf(
  rows: readonly PickedRow[],
  reach: Reach,
  expand: (ids: number[], beyondFolder: boolean) => Promise<number[]>,
): Promise<number[]> {
  const own = rows.map((row) => row.entry.id);
  const more = reach === 'own' ? [] : rows.filter(standsForMore).map((row) => row.entry.id);
  if (more.length === 0) return own;
  const found = await Promise.all(
    inParts(more).map((part) => expand(part, reach === 'conversation')),
  );
  return [...new Set([...own, ...found.flat()])];
}

// Ctrl+click: adds the row, or takes it out when it is picked.
export function toggled(rows: readonly PickedRow[], row: PickedRow): PickedRow[] {
  const key = rowKey(row);
  const without = rows.filter((entry) => rowKey(entry) !== key);
  return without.length < rows.length ? without : [...rows, row];
}

// The value all rows share, like their account, or undefined when they differ.
export function shared<Value>(
  rows: readonly PickedRow[],
  value: (row: PickedRow) => Value,
): Value | undefined {
  if (rows.length === 0) return undefined;
  const first = value(rows[0]!);
  return rows.every((row) => value(row) === first) ? first : undefined;
}

// Whether the rows can go to the folder with this role, like Deleted Items: each account has
// one, and not all rows are in there already.
export function canMoveRows(
  rows: readonly PickedRow[],
  folders: readonly Folder[],
  role: FolderRole,
): boolean {
  if (rows.length === 0) return false;
  const roles = new Map(folders.map((folder) => [folder.id, folder.role]));
  const accounts = new Set(
    folders.filter((folder) => folder.role === role).map((folder) => folder.accountId),
  );
  return (
    rows.every((row) => accounts.has(row.entry.accountId)) &&
    rows.some((row) => roles.get(row.entry.folderId) !== role)
  );
}

// Junk for rows outside Junk, Not junk when all are in there.
export function junkOf(
  rows: readonly PickedRow[],
  folders: readonly Folder[],
): { notJunk: boolean } | false {
  const roles = new Map(folders.map((folder) => [folder.id, folder.role]));
  const inJunk = rows.length > 0 && rows.every((row) => roles.get(row.entry.folderId) === 'junk');
  if (inJunk) return canMoveRows(rows, folders, 'inbox') && { notJunk: true };
  return canMoveRows(rows, folders, 'junk') && { notJunk: false };
}

// The folders rows can be moved to, in the order of the folder pane, with their depth.
export function moveTargets(folders: readonly Folder[], accepts: (folder: Folder) => boolean) {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const depth = (folder: Folder) => {
    let level = 0;
    for (let parent = folder.parentId; parent !== null && level < 20; level++) {
      parent = byId.get(parent)?.parentId ?? null;
    }
    return level;
  };
  return folders.filter(accepts).map((folder) => ({ folder, depth: depth(folder) }));
}

// Whether rows can be moved into a folder by hand: one of their account that they are not all
// in. The outbox holds what is being sent. Drafts takes only drafts, also one taken out of the
// outbox again. Sent Items takes only mail the user sent, as when it comes back from Deleted
// Items. The core checks each message again, as a conversation row may hold mail of others.
export function canMoveInto(
  rows: readonly PickedRow[],
  folder: Folder,
  folders: readonly Folder[],
  accounts: readonly Account[],
): boolean {
  if (rows.length === 0 || folder.role === 'outbox') return false;
  if (!rows.every((row) => row.entry.accountId === folder.accountId)) return false;
  if (rows.every((row) => row.entry.folderId === folder.id)) return false;
  const outbox = folders.find(
    (entry) => entry.accountId === folder.accountId && entry.role === 'outbox',
  )?.id;
  if (folder.role === 'drafts') {
    return rows.every((row) => row.entry.isDraft || row.entry.folderId === outbox);
  }
  if (folder.role === 'sent') {
    const own = accounts.find((account) => account.id === folder.accountId)?.email.toLowerCase();
    return rows.every(
      (row) =>
        !row.entry.isDraft &&
        row.entry.folderId !== outbox &&
        row.entry.from.address.toLowerCase() === own,
    );
  }
  return true;
}
