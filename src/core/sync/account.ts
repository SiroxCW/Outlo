import {
  DEFAULT_OFFLINE,
  type AccountSyncStatus,
  type FolderRole,
  type MessageSummary,
  type OfflineChoice,
  type SyncState,
} from '@shared/api';
import { createLog } from '@shared/log';
import { GraphError, OfflineError, SignInNeededError, type GraphClient } from '../graph/client';
import type { MailStore, SyncFolder } from '../mail/store';
import { fetchBody } from './bodies';
import { fetchCategories } from './categories';
import { sendDrafts } from './drafts';
import { fetchFolders, fetchRoles, toRemoteFolders } from './folders';
import { syncMessagePage } from './messages';
import { sendOperations } from './operations';

const log = createLog('sync');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const OFTEN_INTERVAL = 30 * SECOND;
const OTHER_INTERVAL = 5 * MINUTE;
const FOLDER_LIST_INTERVAL = 5 * MINUTE;
const ROLES_INTERVAL = 60 * MINUTE;
const CATEGORIES_INTERVAL = 5 * MINUTE;
const DAY = 24 * 60 * MINUTE;
const PREFETCH_BATCH = 50;
const OFFLINE_DAYS = { month: 30, year: 365 };

// The texts of mail since this time are fetched ahead, so it can be read and searched without a
// connection. 0 for all mail.
export function offlineSince(choice: OfflineChoice, now: number): number {
  return choice === 'all' ? 0 : now - OFFLINE_DAYS[choice] * DAY;
}

// Standard folders are fetched before the folders the user made, the inbox before all others.
const PRIORITY: (FolderRole | null)[] = ['inbox', 'sent', 'drafts', 'archive', null];

export interface SyncEvents {
  foldersChanged(): void;
  categoriesChanged(): void;
  messagesChanged(folderIds: number[]): void;
  statusChanged(): void;
  // The provider refused to send these messages.
  sendRefused(messageIds: number[]): void;
  // A message went out, but the server refused it for some of its recipients.
  recipientsRefused(subject: string, addresses: string[]): void;
  // New unread mail in an inbox, newest first.
  mailArrived(messages: MessageSummary[]): void;
}

export interface AccountSyncOptions {
  accountId: number;
  client: GraphClient;
  store: MailStore;
  events: SyncEvents;
  now?: () => number;
  // How much text the user keeps on this computer. A month when not given.
  offline?: () => OfflineChoice;
}

function priority(folder: SyncFolder): number {
  const index = PRIORITY.indexOf(folder.role);
  return index === -1 ? PRIORITY.length : index;
}

// The inbox and Sent Items are checked often: both get the new messages of a conversation.
function interval(folder: SyncFolder): number {
  return folder.role === 'inbox' || folder.role === 'sent' ? OFTEN_INTERVAL : OTHER_INTERVAL;
}

// Keeps one account up to date. It works in small steps, one request each, so news in the
// inbox does not have to wait until a large folder has been fetched completely.
export class AccountSync {
  private readonly now: () => number;
  private state: SyncState = 'syncing';
  private message: string | null = null;
  private roles: Map<string, FolderRole> | undefined;
  private rolesAt = 0;
  private foldersAt: number | undefined;
  private categoriesAt: number | undefined;
  private readonly hiddenChildren = new Map<string, number>();
  private readonly checkedAt = new Map<number, number>();
  private bodyQueue: { id: number; remoteId: string }[] = [];
  // Texts that could not be fetched. They are not tried again before the next start.
  private readonly bodiesSkipped = new Set<number>();
  private readonly bodiesLoading = new Map<number, Promise<void>>();
  private failures = 0;
  private stopped = false;
  // Set when there is new work while a step runs, so the next step does not wait.
  private woken = false;
  private wakeUp: (() => void) | undefined;

  constructor(private readonly options: AccountSyncOptions) {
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
  }

  // Fetches the text of one message right now, for example because the user opened it.
  loadBody(messageId: number, remoteId: string): Promise<void> {
    let loading = this.bodiesLoading.get(messageId);
    if (!loading) {
      const { client, store } = this.options;
      loading = fetchBody(client, store, messageId, remoteId).finally(() =>
        this.bodiesLoading.delete(messageId),
      );
      this.bodiesLoading.set(messageId, loading);
    }
    return loading;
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
      // One message that cannot be fetched must not hold up the others.
      if (!(error instanceof GraphError)) throw error;
      log.warn('Skipped a text that could not be fetched', { messageId: next.id }, error);
      this.bodiesSkipped.add(next.id);
    }
    return true;
  }

  // The user keeps more or less text now. The waiting list was made for the old choice.
  offlineChanged(): void {
    this.bodyQueue = [];
    this.wake();
  }

  // Checks everything for news now, also after an error.
  syncNow(): void {
    this.foldersAt = undefined;
    this.categoriesAt = undefined;
    this.checkedAt.clear();
    this.woken = true;
    this.wakeUp?.();
  }

  // Sends the changes the user made now instead of at the next check. Not while the sign-in is
  // needed: that waits for the user.
  wake(): void {
    if (this.state === 'signInNeeded' || this.state === 'noMailbox') return;
    this.woken = true;
    this.wakeUp?.();
  }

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
    else log.debug('Sync state', fields);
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
      this.failures++;
      const backoff = Math.min(15 * SECOND * 2 ** (this.failures - 1), 10 * MINUTE);
      if (error instanceof SignInNeededError) {
        this.setState('signInNeeded', null, error);
        return 60 * MINUTE;
      }
      if (
        error instanceof GraphError &&
        /MailboxNot(Enabled|Supported)ForRESTAPI/.test(error.code)
      ) {
        this.setState('noMailbox', null, error);
        return 60 * MINUTE;
      }
      if (error instanceof OfflineError) {
        this.setState('offline', null, error);
        return Math.min(backoff, MINUTE);
      }
      this.setState('error', error instanceof Error ? error.message : String(error), error);
      return backoff;
    }
  }

  private async fetchCategories(): Promise<void> {
    const { accountId, client, store, events } = this.options;
    try {
      if (store.saveCategories(accountId, await fetchCategories(client))) {
        events.categoriesChanged();
      }
    } catch (error) {
      // Mail works without them. A refusal, as without the permission, waits for the next try.
      if (!(error instanceof GraphError) || error.status < 400 || error.status >= 500) throw error;
      log.warn('The categories could not be fetched', { account: accountId }, error);
    }
  }

  // One step is at most one round of requests for the folder list or one page of headers.
  // Returns 0 when more work is waiting, otherwise the time until the next check is due.
  async step(): Promise<number> {
    const { accountId, client, store, events } = this.options;
    const now = this.now();

    // Changes the user made go first, so the provider has them before the next check.
    const sent = await sendOperations(client, store, accountId, now);
    if (sent) {
      if (sent.changedFolderIds.length > 0) {
        events.messagesChanged(sent.changedFolderIds);
        events.foldersChanged();
      }
      if (sent.error) throw sent.error;
      return 0;
    }
    // Then the drafts, one version after the other while the user writes.
    const saved = await sendDrafts(client, store, accountId, now);
    if (saved) {
      if (saved.changedFolderIds.length > 0) {
        events.messagesChanged(saved.changedFolderIds);
        events.foldersChanged();
      }
      if (saved.refusedIds?.length) events.sendRefused(saved.refusedIds);
      if (saved.error) throw saved.error;
      return 0;
    }

    if (this.foldersAt === undefined || now - this.foldersAt >= FOLDER_LIST_INTERVAL) {
      if (!this.roles || now - this.rolesAt >= ROLES_INTERVAL) {
        this.roles = await fetchRoles(client);
        this.rolesAt = now;
      }
      const folders = toRemoteFolders(await fetchFolders(client, this.hiddenChildren), this.roles);
      const changed = store.saveRemoteFolders(accountId, folders);
      if (changed) events.foldersChanged();
      log.debug('Fetched the folder list', {
        account: accountId,
        folders: folders.length,
        changed,
      });
      this.foldersAt = now;
      // The categories come with the folder list, but not every time it comes.
      if (this.categoriesAt === undefined || now - this.categoriesAt >= CATEGORIES_INTERVAL) {
        this.categoriesAt = now;
        await this.fetchCategories();
      }
      return 0;
    }

    const folders = store.listSyncFolders(accountId).sort((a, b) => priority(a) - priority(b));
    // A folder that reached its end is checked again after its interval. One with waiting pages
    // comes after the checks that are due, so news always wins over old mail.
    const due = folders.find((folder) => {
      const checked = this.checkedAt.get(folder.id);
      return (
        folder.syncPending === 0 && (checked === undefined || now - checked >= interval(folder))
      );
    });
    const folder = due ?? folders.find((entry) => entry.syncPending !== 0);

    if (!folder) {
      // All headers are there. Now the texts of recent mail, one message per step.
      if (await this.prefetchBody(now)) {
        this.setState('syncing');
        return 0;
      }
      this.setState('idle');
      const nextCheck = folders.map(
        (entry) => (this.checkedAt.get(entry.id) ?? now) + interval(entry),
      );
      const next = Math.min(
        this.foldersAt + FOLDER_LIST_INTERVAL,
        store.nextOperationAt(accountId) ?? Infinity,
        store.nextDraftAt(accountId) ?? Infinity,
        ...nextCheck,
      );
      return Math.max(next - now, SECOND);
    }

    if (folder.syncPending !== 0) this.setState('syncing');
    const fromStart = folder.syncLink === null || folder.syncPending === 1;
    // Folders are named by their role, never by the name the user gave them.
    const fields = { account: accountId, folderId: folder.id, role: folder.role ?? 'custom' };
    const started = performance.now();
    let result;
    try {
      result = await syncMessagePage(client, store, accountId, folder);
    } catch (error) {
      // The folder is gone at the provider. The next folder list removes it here too.
      if (error instanceof GraphError && error.status === 404) {
        log.info('A folder is gone at the provider', fields);
        this.checkedAt.set(folder.id, now);
        this.foldersAt = undefined;
        return 0;
      }
      throw error;
    }
    const report = result.changedFolderIds.length > 0 ? log.info : log.debug;
    report(fromStart ? 'Read a page of a folder' : 'Checked a folder for news', {
      ...fields,
      changed: result.changedFolderIds.length > 0,
      more: result.more,
      ms: Math.round(performance.now() - started),
    });
    if (!result.more) this.checkedAt.set(folder.id, now);
    if (result.changedFolderIds.length > 0) {
      events.messagesChanged(result.changedFolderIds);
      // The counters of the folders come from the provider. After news they are fetched again.
      // A first read of a folder does not need that: its counters are fresh.
      if (!result.more && !fromStart) this.foldersAt = undefined;
    }
    if (result.arrived.length > 0) events.mailArrived(result.arrived);
    return 0;
  }
}
