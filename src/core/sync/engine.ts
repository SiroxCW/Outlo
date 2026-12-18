import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';
import type { AccountSyncStatus, HostServices, OfflineChoice } from '@shared/api';
import { GraphClient, OfflineError, SignInNeededError, type Fetch } from '../graph/client';
import { ImapAccountSync } from '../imap/sync';
import type { MailStore, StoredAttachment } from '../mail/store';
import { AccountSync, type SyncEvents } from './account';

// A token is renewed this long before it expires, so no request starts with one about to end.
const TOKEN_MARGIN = 5 * 60 * 1000;

export type RequestHost = <Method extends keyof HostServices>(
  method: Method,
  params: HostServices[Method]['params'],
) => Promise<HostServices[Method]['result']>;

export interface SyncEngineOptions {
  store: MailStore;
  fetch: Fetch;
  requestHost: RequestHost;
  events: SyncEvents;
  offline?: () => OfflineChoice;
}

// Asks the main process for access tokens and keeps the current one in memory only.
function createTokenSource(requestHost: RequestHost, remoteId: string) {
  let current: { accessToken: string; expiresAt: number } | undefined;
  return async (force: boolean): Promise<string> => {
    if (!force && current && current.expiresAt - TOKEN_MARGIN > Date.now()) {
      return current.accessToken;
    }
    const result = await requestHost('auth.getToken', { remoteId, forceRefresh: force });
    if (result.status === 'ok') {
      current = result;
      return result.accessToken;
    }
    current = undefined;
    if (result.status === 'signInNeeded') throw new SignInNeededError('Sign-in needed');
    if (result.status === 'offline') throw new OfflineError('No connection to the sign-in service');
    throw new Error(result.message);
  };
}

type AnyAccountSync = AccountSync | ImapAccountSync;

// Runs one sync per native account (Microsoft Graph or IMAP/SMTP).
export class SyncEngine {
  private readonly accounts = new Map<number, AnyAccountSync>();
  private readonly clients = new Map<number, GraphClient>();

  constructor(private readonly options: SyncEngineOptions) {}

  // Call after accounts were added or removed. An account that is added again syncs right away.
  refresh(): void {
    const { store, fetch, requestHost, events, offline } = this.options;
    const graphAccounts = store.listRemoteAccounts('graph');
    const imapAccounts = store.listRemoteAccounts('imap');
    const wantedIds = new Set([
      ...graphAccounts.map((entry) => entry.id),
      ...imapAccounts.map((entry) => entry.id),
    ]);

    for (const [accountId, sync] of this.accounts) {
      if (wantedIds.has(accountId)) {
        sync.syncNow();
        continue;
      }
      sync.stop();
      this.accounts.delete(accountId);
      this.clients.delete(accountId);
    }

    for (const { id, remoteId } of graphAccounts) {
      if (this.accounts.has(id)) continue;
      const client = new GraphClient({ fetch, getToken: createTokenSource(requestHost, remoteId) });
      const sync = new AccountSync({ accountId: id, client, store, events, offline });
      this.accounts.set(id, sync);
      this.clients.set(id, client);
      void sync.run();
    }

    for (const { id, remoteId } of imapAccounts) {
      if (this.accounts.has(id)) continue;
      const sync = new ImapAccountSync({
        accountId: id,
        remoteId,
        requestHost,
        store,
        events,
        offline,
      });
      this.accounts.set(id, sync);
      void sync.run();
    }

    events.statusChanged();
  }

  offlineChanged(): void {
    for (const sync of this.accounts.values()) sync.offlineChanged();
  }

  status(): AccountSyncStatus[] {
    return [...this.accounts.values()].map((sync) => sync.status());
  }

  // Makes sure the text of a message is stored. Does nothing for mail without a provider.
  async loadBody(messageId: number): Promise<void> {
    const { store } = this.options;
    const message = store.getRemoteMessage(messageId);
    if (!message || store.getBodyContent(messageId) !== null) return;
    const sync = this.accounts.get(message.accountId);
    if (!sync) throw new Error('The account of this message is not signed in');
    await sync.loadBody(messageId, message.remoteId);
  }

  // Fetches an attachment from its provider and writes it to a file.
  async downloadAttachment(attachment: StoredAttachment, path: string): Promise<void> {
    const sync = this.accounts.get(attachment.accountId);
    if (sync instanceof ImapAccountSync) {
      await sync.downloadAttachment(attachment, path);
      return;
    }
    const client = this.clients.get(attachment.accountId);
    if (!client || !attachment.remoteId || !attachment.messageRemoteId) {
      throw new Error('This attachment has no content that could be saved');
    }
    const message = encodeURIComponent(attachment.messageRemoteId);
    const id = encodeURIComponent(attachment.remoteId);
    const response = await client.download(`/me/messages/${message}/attachments/${id}/$value`);
    if (!response.body) throw new Error('The answer has no content');
    try {
      const content = Readable.fromWeb(response.body as ReadableStream);
      await pipeline(content, createWriteStream(path, { mode: 0o600 }));
    } catch (error) {
      // Half a file is worse than none.
      await rm(path, { force: true });
      throw error;
    }
  }

  syncNow(): void {
    for (const sync of this.accounts.values()) sync.syncNow();
  }

  // The user signed in to an account again. An account on a mail server leaves the settings it
  // keeps and reads the new ones. A Microsoft account keeps only a token for the same account,
  // which stays good until it runs out.
  settingsChanged(accountId: number): void {
    const sync = this.accounts.get(accountId);
    if (sync instanceof ImapAccountSync) sync.settingsChanged();
  }

  // Sends the changes the user just made, instead of at the next check.
  sendChanges(): void {
    for (const [accountId, sync] of this.accounts) {
      const { store } = this.options;
      if (store.hasOperations(accountId) || store.hasDraftsToSend(accountId)) sync.wake();
    }
  }

  stop(): void {
    for (const sync of this.accounts.values()) sync.stop();
    this.accounts.clear();
    this.clients.clear();
  }
}
