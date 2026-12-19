import type { ImapFlow } from 'imapflow';
import { createLog } from '@shared/log';
import { parseCategories, type MailStore, type Operation } from '../mail/store';
import { commandFailed, isLostConnection, isRefusal, isSignInProblem } from './errors';
import { decodeImapRemoteId, encodeImapRemoteId, keepsKeywords, keywordOf } from './mapping';

const log = createLog('imap-changes');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
// Changes sent in one step.
const ROUND_SIZE = 20;
// After this many failed tries a change is given up and undone here.
const MAX_ATTEMPTS = 10;

export interface OperationsResult {
  // Folders whose content changed here, because a change was undone or a message is fetched
  // again.
  changedFolderIds: number[];
  // Folders to check right away.
  checkFolderIds: number[];
}

// Makes one change at the server. Returns the folder a moved message has to be fetched from
// again.
async function apply(
  client: ImapFlow,
  store: MailStore,
  accountId: number,
  operation: Operation,
): Promise<number | undefined> {
  const decoded = operation.remoteId ? decodeImapRemoteId(operation.remoteId) : null;
  if (!decoded) return undefined;
  const uid = String(decoded.uid);
  const { kind, value } = operation;
  let movedTo: string | undefined;
  let moved = false;
  const lock = await client.getMailboxLock(decoded.folderPath);
  try {
    // A change of flags the server did not make must not count as made.
    const flagged = (done: boolean) => {
      if (!done) throw commandFailed(client, 'change the message');
    };
    if (kind === 'read' || kind === 'flag') {
      const flag = kind === 'read' ? '\\Seen' : '\\Flagged';
      if (value === true) flagged(await client.messageFlagsAdd(uid, [flag], { uid: true }));
      else flagged(await client.messageFlagsRemove(uid, [flag], { uid: true }));
    } else if (kind === 'categories') {
      // The keywords of the categories the message has are set, those of all others cleared.
      // A folder that keeps no keywords leaves the categories a matter of this computer.
      if (client.mailbox && keepsKeywords(client.mailbox)) {
        const wanted = new Set(parseCategories(value).map((name) => name.toLowerCase()));
        const all = store.categoryNames(accountId);
        const clear = all.filter((name) => !wanted.has(name.toLowerCase())).map(keywordOf);
        const set = all.filter((name) => wanted.has(name.toLowerCase())).map(keywordOf);
        if (clear.length > 0) flagged(await client.messageFlagsRemove(uid, clear, { uid: true }));
        if (set.length > 0) flagged(await client.messageFlagsAdd(uid, set, { uid: true }));
      }
    } else if (kind === 'move' && typeof value === 'string') {
      const answer = await client.messageMove(uid, value, { uid: true });
      if (!answer) throw commandFailed(client, 'move the message');
      moved = true;
      const newUid = answer.uidMap?.get(decoded.uid);
      // The message has a new ID in its new folder.
      if (newUid && answer.uidValidity !== undefined) {
        movedTo = encodeImapRemoteId(value, String(answer.uidValidity), newUid);
      }
    }
  } finally {
    lock.release();
  }
  if (movedTo) {
    if (movedTo !== operation.remoteId) {
      store.replaceRemoteId(accountId, operation.remoteId!, movedTo);
    }
    return undefined;
  }
  if (!moved) return undefined;
  // The server did not tell the new ID. The message here still has the old one, under which it
  // would stay next to the one the next check brings. So it goes, and the check brings it.
  const target = store.listSyncFolders(accountId).find((entry) => entry.remoteId === value);
  if (!target) return undefined;
  store.saveRemoteMessages(accountId, target.id, target.syncRound, [], [operation.remoteId!]);
  return target.id;
}

// Sends the changes that are due, up to one round. Returns null when none is due. A lost
// connection or a sign-in problem is thrown: the changes that were not sent stay due.
export async function sendOperations(
  withClient: <T>(task: (client: ImapFlow) => Promise<T>) => Promise<T>,
  store: MailStore,
  accountId: number,
  now: number,
): Promise<OperationsResult | null> {
  const due = store.listDueOperations(accountId, now, ROUND_SIZE);
  if (due.length === 0) return null;
  const changed = new Set<number>();
  const check = new Set<number>();
  store.markSending(due, true);
  try {
    for (const operation of due) {
      try {
        const again = await withClient((client) => apply(client, store, accountId, operation));
        store.finishOperation(operation);
        if (again !== undefined) {
          changed.add(again);
          check.add(again);
        }
      } catch (error) {
        if (isSignInProblem(error) || isLostConnection(error)) throw error;
        const fields = { account: accountId, kind: operation.kind };
        if (isRefusal(error) || operation.attempts + 1 >= MAX_ATTEMPTS) {
          log.warn('The server refused a change. It is undone', fields, error);
          for (const folderId of store.undoOperation(operation)) changed.add(folderId);
        } else {
          const wait = Math.min(15 * SECOND * 2 ** operation.attempts, 10 * MINUTE);
          log.warn('A change waits for another try', { ...fields, waitMs: wait }, error);
          store.delayOperation(operation, now + wait);
        }
      }
    }
  } finally {
    store.markSending(due, false);
  }
  return { changedFolderIds: [...changed], checkFolderIds: [...check] };
}
