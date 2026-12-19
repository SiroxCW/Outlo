import { ImapFlow } from 'imapflow';
import {
  DEFAULT_OFFLINE,
  type AccountSyncStatus,
  type FolderRole,
  type HostServices,
  type ImapSecrets,
  type OfflineChoice,
  type SyncState,
} from '@shared/api';
import { createLog } from '@shared/log';
import type { MailStore, StoredAttachment, SyncFolder } from '../mail/store';
import { offlineSince, type SyncEvents } from '../sync/account';
import { downloadAttachment, fetchBody } from './bodies';
import { nextDraftAt, sendDrafts, type DraftsContext } from './drafts';
import { SignInNeededError, isLostConnection, isRefusal, isSignInProblem } from './errors';
import { IMAP_CATEGORIES, toRemoteFolders } from './mapping';
import { compareAllNext, syncFolderPage } from './messages';
import { sendOperations } from './operations';

const log = createLog('imap-sync');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
// How often a folder is checked once all its headers are there. A check asks the server what
// it knows about the folder and fetches only what changed.
const INBOX_INTERVAL = 30 * SECOND;
const OTHER_INTERVAL = 5 * MINUTE;
const FOLDER_LIST_INTERVAL = 5 * MINUTE;
// How often every message of a folder is compared, on a server that cannot say what changed.
const COMPARE_INTERVAL = 5 * MINUTE;
// Messages whose text is fetched ahead, before the list of them is read again.
const PREFETCH_BATCH = 50;

// Which folder gets its headers first. Others follow in the order of the folder pane.
const PRIORITY: (FolderRole | null)[] = ['inbox', 'sent', 'drafts', 'archive', null];

export type ImapRequestHost = <Method extends keyof HostServices>(
  method: Method,
  params: HostServices[Method]['params'],
) => Promise<HostServices[Method]['result']>;

export interface ImapAccountSyncOptions {
  accountId: number;
  // The ID of the account's password in the main process.
  remoteId: string;
  requestHost: ImapRequestHost;
  store: MailStore;
  events: SyncEvents;
  offline?: () => OfflineChoice;
  now?: () => number;
}

function priority(folder: SyncFolder): number {
  const index = PRIORITY.indexOf(folder.role);
  return index === -1 ? PRIORITY.length : index;
}

function interval(folder: SyncFolder): number {
  return folder.role === 'inbox' || folder.role === 'sent' ? INBOX_INTERVAL : OTHER_INTERVAL;
}

// Keeps the mail of one account on a mail server (IMAP for the mailbox, SMTP for sending) in
// step with the store. It works like the sync of a Microsoft account, one step at a time.
//
// To do: the loop here (run, stepSafely, step, prefetchBody, the pause and the states) is a
// copy of the one in sync/account.ts. The two are to become one loop that knows a provider
// only by an interface: send the changes, send the drafts, list the folders, sync a page of a
// folder, fetch a text. Until then a fix to one loop has to go into the other as well.
export class ImapAccountSync {
  private state: SyncState = 'syncing';
  private message: string | null = null;
  private config: ImapSecrets | undefined;
  private client: ImapFlow | undefined;
  // The server takes one command after the other on its connection.
  private queue: Promise<unknown> = Promise.resolve();
  private foldersAt: number | undefined;
  private readonly checkedAt = new Map<number, number>();
  private readonly comparedAt = new Map<number, number>();
  // Folders the server reported a change of while they were open.
  private readonly changed = new Set<number>();
  // Folders the server refused, and when each is tried again. Without the wait a folder with
  // pages still to read would be asked again at once, without end.
  private readonly refused = new Map<number, { tries: number; retryAt: number }>();
  private readonly draftsSavedAt = new Map<number, number>();
  private bodyQueue: { id: number; remoteId: string }[] = [];
  private readonly bodiesSkipped = new Set<number>();
  private readonly bodiesLoading = new Map<number, Promise<void>>();
  private categoriesChecked = false;
  private failures = 0;
  private stopped = false;
  private woken = false;
  private wakeUp: (() => void) | undefined;
  private readonly now: () => number;

  constructor(private readonly options: ImapAccountSyncOptions) {
    this.now = options.now ?? Date.now;
  }

  status(): AccountSyncStatus {
    return { accountId: this.options.accountId, state: this.state, message: this.message };
  }

  // Runs until stop() is called.
  async run(): Promise<void> {
    while (!this.stopped) {
      this.woken = false;
      const wait = await this.stepSafely();
      if (wait > 0 && !this.stopped && !this.woken) await this.pause(wait);
    }
  }

  stop(): void {
    this.stopped = true;
    this.wakeUp?.();
    this.dropClient();
  }

  // The user chose to keep more or less mail on this computer.
  offlineChanged(): void {
    this.bodyQueue = [];
    this.wake();
  }

  // Checks everything now, instead of when it is due.
  syncNow(): void {
    this.foldersAt = undefined;
    this.checkedAt.clear();
    this.comparedAt.clear();
    this.refused.clear();
    this.woken = true;
    this.wakeUp?.();
  }

  // The user added the account again, maybe with another password, other servers or encryption.
  // Sending takes the new settings at once. The connection with the old ones closes once the
  // command on it is done, and the next one is opened with the new settings.
  settingsChanged(): void {
    this.config = undefined;
    this.queue = this.queue.then(() => {
      this.config = undefined;
      this.dropClient();
    });
    this.syncNow();
  }

  // Ends the pause between two steps, as there is something to send. A sync that waits for a
  // new password stays as it is.
  wake(): void {
    if (this.state === 'signInNeeded') return;
    this.woken = true;
    this.wakeUp?.();
  }

  // Fetches the text of one message right now, for example because the user opened it.
  loadBody(messageId: number, remoteId: string): Promise<void> {
    let loading = this.bodiesLoading.get(messageId);
    if (!loading) {
      const { store } = this.options;
      loading = this.withClient((client) => fetchBody(client, store, messageId, remoteId)).finally(
        () => this.bodiesLoading.delete(messageId),
      );
      this.bodiesLoading.set(messageId, loading);
    }
    return loading;
  }

  // Fetches an attachment from the server and writes it to a file.
  downloadAttachment(attachment: StoredAttachment, path: string): Promise<void> {
    return this.withClient((client) => downloadAttachment(client, attachment, path));
  }

  private dropClient(): void {
    const old = this.client;
    this.client = undefined;
    try {
      old?.close();
    } catch {
      // It was closed already.
    }
  }

  private async ensureConfig(): Promise<ImapSecrets> {
    if (this.config) return this.config;
    const { requestHost, remoteId } = this.options;
    const result = await requestHost('auth.getImapConfig', { remoteId });
    if (result.status === 'signInNeeded') throw new SignInNeededError('No password is stored');
    if (result.status !== 'ok') throw new Error(result.message);
    this.config = result.config;
    return result.config;
  }

  private async getClient(): Promise<ImapFlow> {
    if (this.stopped) throw new Error('The sync of this account was stopped');
    if (this.client?.usable) return this.client;
    this.dropClient();
    const config = await this.ensureConfig();
    const client = new ImapFlow({
      host: config.imapHost,
      port: config.imapPort,
      secure: config.imapSecurity === 'ssl',
      // Asked for, STARTTLS has to work: a server that leaves it out is not talked to.
      doSTARTTLS: config.imapSecurity === 'ssl' ? undefined : config.imapSecurity === 'starttls',
      auth: { user: config.username, pass: config.password },
      logger: false,
      // The server is not told which operating system this is, nor its version.
      clientInfo: { os: false },
      // Soon after the last command the server is asked to report what happens in the open
      // folder, so new mail shows within seconds.
      autoIdleDelay: 1500,
      connectionTimeout: 20 * SECOND,
      greetingTimeout: 10 * SECOND,
    });

    // While a folder is open, the server tells what changes in it, also in between the answers
    // to the commands of this sync. It says each thing once, so the folder is checked every
    // time, also after a change this sync made itself: such a check finds nothing and is cheap.
    const serverSaid = (event: { path: string }) => {
      const { store, accountId } = this.options;
      const folder = store
        .listSyncFolders(accountId)
        .find((entry) => entry.remoteId === event.path);
      if (!folder) return;
      this.changed.add(folder.id);
      this.checkedAt.delete(folder.id);
      this.wake();
    };
    client.on('exists', serverSaid);
    client.on('expunge', serverSaid);
    client.on('flags', serverSaid);
    client.on('error', () => {
      // The command that was running fails with the same error.
    });
    client.on('close', () => {
      if (this.client === client) this.client = undefined;
    });

    try {
      await client.connect();
    } catch (error) {
      try {
        client.close();
      } catch {
        // It never opened.
      }
      // A new password may be stored by the time of the next try.
      if (isSignInProblem(error)) this.config = undefined;
      throw error;
    }
    if (this.stopped) {
      client.close();
      throw new Error('The sync of this account was stopped');
    }
    this.client = client;
    return client;
  }

  // Runs a task on the connection, after the ones that came before it. A task must not start
  // another one and wait for it.
  private readonly withClient = <T>(task: (client: ImapFlow) => Promise<T>): Promise<T> => {
    const run = this.queue.then(async () => {
      const client = await this.getClient();
      try {
        return await task(client);
      } catch (error) {
        if (!client.usable) this.dropClient();
        if (isSignInProblem(error)) this.config = undefined;
        throw error;
      }
    });
    this.queue = run.catch(() => {});
    return run;
  };

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.wakeUp = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  private setState(state: SyncState, message: string | null = null, error?: unknown): void {
    if (state === this.state && message === this.message) return;
    const fields = { account: this.options.accountId, state, before: this.state };
    const working = (entry: SyncState) => entry === 'syncing' || entry === 'idle';
    if (!working(state)) log.warn('The sync stopped', fields, error);
    else if (!working(this.state)) log.info('The sync works again', fields);
    this.state = state;
    this.message = message;
    this.options.events.statusChanged();
  }

  // Does one step and returns how long to wait before the next one. Never throws.
  async stepSafely(): Promise<number> {
    try {
      const wait = await this.step();
      this.failures = 0;
      return wait;
    } catch (error) {
      if (this.stopped) return 0;
      this.failures++;
      const backoff = Math.min(15 * SECOND * 2 ** (this.failures - 1), 10 * MINUTE);
      if (isSignInProblem(error)) {
        this.setState('signInNeeded', null, error);
        return 60 * MINUTE;
      }
      if (isLostConnection(error)) {
        this.setState('offline', null, error);
        return Math.min(backoff, MINUTE);
      }
      this.setState('error', error instanceof Error ? error.message : String(error), error);
      return backoff;
    }
  }

  private async draftsContext(): Promise<DraftsContext> {
    const { accountId, store } = this.options;
    return {
      accountId,
      config: await this.ensureConfig(),
      store,
      withClient: this.withClient,
      savedAt: this.draftsSavedAt,
      checkSent: () => {
        const sent = store.listSyncFolders(accountId).find((entry) => entry.role === 'sent');
        if (sent) this.checkedAt.delete(sent.id);
      },
      recipientsRefused: (subject, addresses) =>
        this.options.events.recipientsRefused(subject, addresses),
    };
  }

  // One step is at most one round of changes, one round of drafts, the folder list or one
  // page of headers. Returns 0 when more work is waiting, otherwise the time until the next
  // check is due.
  private async step(): Promise<number> {
    const { accountId, store, events } = this.options;
    const now = this.now();

    // A mail server has no categories of its own. The account gets its list here, once.
    if (!this.categoriesChecked) {
      this.categoriesChecked = true;
      if (store.categoryNames(accountId).length === 0) {
        if (store.saveCategories(accountId, IMAP_CATEGORIES)) events.categoriesChanged();
        // Mail stored before the account had categories may have some at the server.
        for (const folder of store.listSyncFolders(accountId)) compareAllNext(store, folder);
      }
    }

    // Changes the user made go first, so the server has them before the next check.
    const sent = await sendOperations(this.withClient, store, accountId, now);
    if (sent) {
      for (const folderId of sent.checkFolderIds) this.checkedAt.delete(folderId);
      if (sent.changedFolderIds.length > 0) {
        events.messagesChanged(sent.changedFolderIds);
        events.foldersChanged();
      }
      return 0;
    }
    // Then the drafts, and the messages that wait to be sent.
    const drafts = await this.draftsContext();
    const saved = await sendDrafts(drafts, now);
    if (saved) {
      if (saved.changedFolderIds.length > 0) {
        events.messagesChanged(saved.changedFolderIds);
        events.foldersChanged();
      }
      if (saved.refusedIds.length > 0) events.sendRefused(saved.refusedIds);
      if (saved.error) throw saved.error;
      return 0;
    }

    if (this.foldersAt === undefined || now - this.foldersAt >= FOLDER_LIST_INTERVAL) {
      const mailboxes = await this.withClient((client) =>
        client.list({ statusQuery: { messages: true, unseen: true } }),
      );
      if (store.saveRemoteFolders(accountId, toRemoteFolders(mailboxes))) events.foldersChanged();
      this.foldersAt = now;
      return 0;
    }

    const folders = store.listSyncFolders(accountId).sort((a, b) => priority(a) - priority(b));
    // A folder that reached its end is checked again after its interval. One with waiting pages
    // comes after the checks that are due, so news always wins over old mail.
    const held = (entry: SyncFolder) => (this.refused.get(entry.id)?.retryAt ?? 0) > now;
    const due = folders.find((folder) => {
      const checked = this.checkedAt.get(folder.id);
      return (
        folder.syncPending === 0 &&
        !held(folder) &&
        (checked === undefined || now - checked >= interval(folder))
      );
    });
    const folder = due ?? folders.find((entry) => entry.syncPending !== 0 && !held(entry));

    if (!folder) {
      // All headers are there. Now the texts of recent mail, one message per step.
      if (await this.prefetchBody(now)) {
        this.setState('syncing');
        return 0;
      }
      this.setState('idle');
      // With the inbox open, the server says at once when mail arrives.
      const inbox = folders.find((entry) => entry.role === 'inbox');
      if (inbox) {
        await this.withClient(async (client) => {
          if (!client.mailbox || client.mailbox.path !== inbox.remoteId) {
            await client.mailboxOpen(inbox.remoteId);
          }
        });
      }
      const nextCheck = folders.map((entry) =>
        held(entry)
          ? this.refused.get(entry.id)!.retryAt
          : (this.checkedAt.get(entry.id) ?? now) + interval(entry),
      );
      const next = Math.min(
        this.foldersAt + FOLDER_LIST_INTERVAL,
        store.nextOperationAt(accountId) ?? Infinity,
        nextDraftAt(drafts, now),
        ...nextCheck,
      );
      return Math.max(next - now, SECOND);
    }

    if (folder.syncPending !== 0) this.setState('syncing');
    const changed = this.changed.delete(folder.id);
    const compareAll = now - (this.comparedAt.get(folder.id) ?? -Infinity) >= COMPARE_INTERVAL;
    let result;
    try {
      result = await this.withClient((client) =>
        syncFolderPage(client, store, accountId, folder, { changed, compareAll }),
      );
    } catch (error) {
      if (!isRefusal(error)) throw error;
      // The folder may be gone at the server: the next folder list removes it here too. If it
      // is still there, it is tried again after a wait that grows.
      const tries = (this.refused.get(folder.id)?.tries ?? 0) + 1;
      const wait = Math.min(15 * SECOND * 2 ** (tries - 1), 10 * MINUTE);
      log.info('A folder could not be read', { account: accountId, folderId: folder.id, tries });
      this.refused.set(folder.id, { tries, retryAt: now + wait });
      this.checkedAt.set(folder.id, now);
      this.foldersAt = undefined;
      return 0;
    }
    this.refused.delete(folder.id);
    if (result.compared) this.comparedAt.set(folder.id, now);
    if (!result.more) this.checkedAt.set(folder.id, now);
    if (result.changedFolderIds.length > 0) {
      events.messagesChanged(result.changedFolderIds);
      // The counts of the folder pane come with the folder list.
      if (!result.more) this.foldersAt = undefined;
    }
    if (result.arrived.length > 0) events.mailArrived(result.arrived);
    return 0;
  }

  // Fetches the text of the next recent message that has none. False when none is left.
  private async prefetchBody(now: number): Promise<boolean> {
    if (this.bodyQueue.length === 0) {
      this.bodyQueue = this.options.store
        .listMessagesWithoutBody(
          this.options.accountId,
          offlineSince(this.options.offline?.() ?? DEFAULT_OFFLINE, now),
          PREFETCH_BATCH + this.bodiesSkipped.size,
        )
        .filter((entry) => !this.bodiesSkipped.has(entry.id));
    }
    const next = this.bodyQueue.shift();
    if (!next) return false;
    try {
      await this.loadBody(next.id, next.remoteId);
    } catch (error) {
      if (isSignInProblem(error) || isLostConnection(error)) throw error;
      // One message without its text must not hold up the others.
      log.warn('The text of a message could not be fetched', { messageId: next.id }, error);
      this.bodiesSkipped.add(next.id);
    }
    return true;
  }
}
