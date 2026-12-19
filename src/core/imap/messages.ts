import type { FetchMessageObject, ImapFlow } from 'imapflow';
import type { RemoteMessage } from '../graph/mapping';
import { parseCategories, type MailStore, type SyncFolder } from '../mail/store';
import type { PageResult } from '../sync/messages';
import { commandFailed } from './errors';
import { categoriesOf, encodeImapRemoteId, keepsKeywords, toRemoteMessage } from './mapping';

// The first page of a folder is small, so its newest mail shows quickly.
const FIRST_PAGE_SIZE = 50;
const PAGE_SIZE = 200;

// Where the sync of a folder is, stored with the folder.
interface Cursor {
  // The server gives a folder a new number when its message IDs are no longer valid.
  uidValidity: string;
  // Messages whose headers are still to fetch, newest first.
  pendingUids?: number[];
  // What the server said about the folder when it was last compared with what is stored: the
  // ID its next message gets, how many messages it holds and, where the server counts the
  // changes of a folder, the number of the last one.
  uidNext?: number;
  exists?: number;
  modseq?: string;
}

export interface ImapPageResult extends PageResult {
  // Every message of the folder was compared, not only what the server said had changed.
  compared: boolean;
}

export interface PageOptions {
  // The server said that something in the folder changed while it was open.
  changed: boolean;
  // A server that does not count changes cannot say whether a message was read or flagged
  // elsewhere. Then all messages are compared from time to time: now.
  compareAll: boolean;
}

function parseCursor(syncLink: string | null): Cursor | null {
  if (!syncLink) return null;
  try {
    const parsed = JSON.parse(syncLink) as Partial<Cursor>;
    if (typeof parsed.uidValidity !== 'string') return null;
    return {
      uidValidity: parsed.uidValidity,
      pendingUids: Array.isArray(parsed.pendingUids)
        ? parsed.pendingUids.filter((uid) => typeof uid === 'number')
        : undefined,
      uidNext: typeof parsed.uidNext === 'number' ? parsed.uidNext : undefined,
      exists: typeof parsed.exists === 'number' ? parsed.exists : undefined,
      modseq: typeof parsed.modseq === 'string' ? parsed.modseq : undefined,
    };
  } catch {
    // Not a cursor of this version. The folder is read from the start.
    return null;
  }
}

// Makes the next check of a folder compare all its messages, not only what the server says
// has changed: something is to be read from the server that was not read before.
export function compareAllNext(store: MailStore, folder: SyncFolder): void {
  const cursor = parseCursor(folder.syncLink);
  if (!cursor || cursor.uidNext === undefined) return;
  const { uidValidity, pendingUids } = cursor;
  store.setFolderSync(folder.id, JSON.stringify({ uidValidity, pendingUids }), folder.syncPending);
}

// The same names, whatever their order and case.
function sameNames(one: string[], other: string[]): boolean {
  if (one.length !== other.length) return false;
  const names = new Set(one.map((name) => name.toLowerCase()));
  return other.every((name) => names.has(name.toLowerCase()));
}

async function fetchHeaders(
  client: ImapFlow,
  folder: SyncFolder,
  uidValidity: string,
  uids: number[],
  categories: string[],
): Promise<RemoteMessage[]> {
  if (uids.length === 0) return [];
  const messages = await client.fetchAll(
    uids,
    {
      uid: true,
      flags: true,
      envelope: true,
      bodyStructure: true,
      internalDate: true,
      headers: ['references', 'in-reply-to'],
      threadId: true,
    },
    { uid: true },
  );
  return messages.map((entry) =>
    toRemoteMessage(folder.remoteId, uidValidity, folder.role, entry, categories),
  );
}

// The IDs of all messages of the open folder. A search without an answer is no empty folder:
// taken as one, it would remove every message stored for the folder.
async function allUids(client: ImapFlow): Promise<number[]> {
  const uids = await client.search({ all: true }, { uid: true });
  if (!Array.isArray(uids)) throw commandFailed(client, 'list the messages');
  return uids;
}

const NOTHING: ImapPageResult = { changedFolderIds: [], more: false, arrived: [], compared: false };

// Fetches and stores the next page of a folder's headers, newest first, or brings the folder up
// to date once all are there. Where it continues is stored with the folder, so the sync resumes
// after a restart or a lost connection.
export async function syncFolderPage(
  client: ImapFlow,
  store: MailStore,
  accountId: number,
  folder: SyncFolder,
  options: PageOptions,
): Promise<ImapPageResult> {
  // A folder that is open already is not opened again. Then the server is asked for its news,
  // which also shows whether the connection still works.
  const open = client.mailbox && client.mailbox.path === folder.remoteId;
  const lock = await client.getMailboxLock(folder.remoteId);
  try {
    if (open) await client.noop();
    const mailbox = client.mailbox;
    if (!mailbox) return NOTHING;
    const uidValidity = String(mailbox.uidValidity);
    const cursor = parseCursor(folder.syncLink);
    const save = (next: Cursor, pending: number) =>
      store.setFolderSync(folder.id, JSON.stringify(next), pending);
    // The server keeps the categories of a message as keywords among its flags. In a folder
    // that keeps no keywords, the categories set on this computer are left as they are.
    const categories = keepsKeywords(mailbox) ? store.categoryNames(accountId) : undefined;
    const headers = (uids: number[]) =>
      fetchHeaders(client, folder, uidValidity, uids, categories ?? []);

    // A read from the start: the first one, or the server gave the folder new message IDs.
    if (!cursor || cursor.uidValidity !== uidValidity || folder.syncPending === 1) {
      let round = folder.syncRound;
      let pendingUids = cursor?.uidValidity === uidValidity ? cursor.pendingUids : undefined;
      let size = PAGE_SIZE;
      if (!pendingUids) {
        round = store.startFolderRound(folder.id);
        size = FIRST_PAGE_SIZE;
        const all = mailbox.exists > 0 ? await allUids(client) : [];
        pendingUids = [...all].sort((a, b) => b - a);
      }
      const rest = pendingUids.slice(size);
      const fetched = await headers(pendingUids.slice(0, size));
      const saved = store.saveRemoteMessages(accountId, folder.id, round, fetched, []);
      const changed = new Set(saved.changedFolderIds);
      // What a read from the start brings in is not new mail.
      if (rest.length > 0) {
        save({ uidValidity, pendingUids: rest }, 1);
        return { changedFolderIds: [...changed], more: true, arrived: [], compared: false };
      }
      if (store.finishFolderRound(folder.id, round) > 0) changed.add(folder.id);
      // Mail may have come or gone while the pages were read, so all is compared once, right
      // after this.
      save({ uidValidity }, 0);
      return { changedFolderIds: [...changed], more: true, arrived: [], compared: false };
    }

    const newMail = (insertedIds: number[]) =>
      folder.role === 'inbox' ? store.newMail(insertedIds) : [];

    // More new headers than one page holds: the rest of them.
    if (folder.syncPending === 2 && cursor.pendingUids && cursor.pendingUids.length > 0) {
      const rest = cursor.pendingUids.slice(PAGE_SIZE);
      const batch = cursor.pendingUids.slice(0, PAGE_SIZE);
      const fetched = await headers(batch);
      const saved = store.saveRemoteMessages(accountId, folder.id, folder.syncRound, fetched, []);
      save({ ...cursor, pendingUids: rest.length > 0 ? rest : undefined }, rest.length > 0 ? 2 : 0);
      return {
        changedFolderIds: saved.changedFolderIds,
        more: rest.length > 0,
        arrived: newMail(saved.insertedIds),
        compared: false,
      };
    }

    const now = {
      uidNext: mailbox.uidNext,
      exists: mailbox.exists,
      modseq: mailbox.noModseq ? undefined : mailbox.highestModseq?.toString(),
    };
    const before =
      cursor.uidNext !== undefined && cursor.exists !== undefined
        ? { uidNext: cursor.uidNext, exists: cursor.exists }
        : null;
    // The server counts the changes of the folder, so it can be asked for them alone.
    const since = before && now.modseq !== undefined ? cursor.modseq : undefined;
    const same = before && before.uidNext === now.uidNext && before.exists === now.exists;
    if (same && !options.changed) {
      if (since !== undefined ? since === now.modseq : !options.compareAll) return NOTHING;
    }

    const compareAll = !before || (since === undefined && (options.compareAll || options.changed));
    let entries: FetchMessageObject[] = [];
    const flags = { uid: true, flags: true };
    if (now.exists > 0) {
      if (compareAll) {
        entries = await client.fetchAll('1:*', flags, { uid: true });
      } else if (since !== undefined) {
        entries = await client.fetchAll('1:*', flags, { uid: true, changedSince: BigInt(since) });
      } else if (before && (before.uidNext !== now.uidNext || before.exists !== now.exists)) {
        // The last message always answers a range that ends with "*", new or not.
        const found = await client.fetchAll(`${before.uidNext}:*`, flags, { uid: true });
        entries = found.filter((entry) => entry.uid >= before.uidNext);
      }
    }

    // The messages stored for this folder as the server has it. One moved here whose move the
    // server does not have yet still has the ID of the folder it came from, and is left alone.
    const prefix = encodeImapRemoteId(folder.remoteId, uidValidity, 0).slice(0, -1);
    let stored:
      Map<string, { isRead: boolean; isFlagged: boolean; categories: string }> | undefined;
    const known = () =>
      (stored ??= new Map(
        store
          .listFolderMessageStates(folder.id)
          .filter((entry) => entry.remoteId.startsWith(prefix))
          .map((entry) => [entry.remoteId, entry]),
      ));

    const newUids: number[] = [];
    const updates: RemoteMessage[] = [];
    let added = 0;
    let uidNext = now.uidNext;
    let modseq = now.modseq === undefined ? undefined : BigInt(now.modseq);
    for (const entry of entries) {
      // The server does not always say so when the next ID moved on.
      if (entry.uid >= uidNext) uidNext = entry.uid + 1;
      if (modseq !== undefined && entry.modseq !== undefined && entry.modseq > modseq) {
        modseq = entry.modseq;
      }
      if (before && entry.uid >= before.uidNext) added++;
      // A message with an ID the server had not given out yet is new, without looking it up.
      if (before && !compareAll && entry.uid >= before.uidNext) {
        newUids.push(entry.uid);
        continue;
      }
      const remoteId = encodeImapRemoteId(folder.remoteId, uidValidity, entry.uid);
      const local = known().get(remoteId);
      const isRead = entry.flags?.has('\\Seen') ?? false;
      const isFlagged = entry.flags?.has('\\Flagged') ?? false;
      if (!local) {
        newUids.push(entry.uid);
        continue;
      }
      const labels = categories && categoriesOf(entry.flags, categories);
      const relabelled =
        labels !== undefined &&
        (labels.length > 0 || local.categories !== '[]') &&
        !sameNames(labels, parseCategories(local.categories));
      if (local.isRead !== isRead || local.isFlagged !== isFlagged || relabelled) {
        const fields = relabelled
          ? { isRead, isFlagged, categories: labels }
          : { isRead, isFlagged };
        updates.push({ remoteId, fields });
      }
    }

    // What is gone at the server. After comparing all it is what the server did not list.
    // Otherwise the count tells whether anything is gone, and only then the IDs are fetched.
    let removedIds: string[] = [];
    let onServer: Set<string> | undefined;
    if (compareAll) {
      onServer = new Set(
        entries.map((entry) => encodeImapRemoteId(folder.remoteId, uidValidity, entry.uid)),
      );
    } else if (before && now.exists !== before.exists + added) {
      const uids = now.exists > 0 ? await allUids(client) : [];
      onServer = new Set(uids.map((uid) => encodeImapRemoteId(folder.remoteId, uidValidity, uid)));
    }
    if (onServer) {
      const there = onServer;
      removedIds = [...known().keys()].filter((remoteId) => !there.has(remoteId));
    }

    newUids.sort((a, b) => b - a);
    const rest = newUids.slice(PAGE_SIZE);
    const fetched = await headers(newUids.slice(0, PAGE_SIZE));
    const saved = store.saveRemoteMessages(
      accountId,
      folder.id,
      folder.syncRound,
      [...fetched, ...updates],
      removedIds,
    );
    save(
      {
        uidValidity,
        pendingUids: rest.length > 0 ? rest : undefined,
        uidNext,
        exists: now.exists,
        modseq: modseq?.toString(),
      },
      rest.length > 0 ? 2 : 0,
    );
    return {
      changedFolderIds: saved.changedFolderIds,
      more: rest.length > 0,
      arrived: newMail(saved.insertedIds),
      compared: compareAll,
    };
  } finally {
    lock.release();
  }
}
