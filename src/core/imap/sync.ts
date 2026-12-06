import { writeFile } from 'node:fs/promises';
import { ImapFlow, AuthenticationFailure } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import {
  DEFAULT_OFFLINE,
  type AccountSyncStatus,
  type Address,
  type FolderRole,
  type HostServices,
  type ImapSecrets,
  type MessageSummary,
  type OfflineChoice,
  type SyncState,
} from '@shared/api';
import { createLog } from '@shared/log';
import type { RemoteMessage } from '../graph/mapping';
import type { MailStore, Operation, StoredAttachment, SyncFolder } from '../mail/store';
import { offlineSince, type SyncEvents } from '../sync/account';
import {
  decodeImapRemoteId,
  encodeImapRemoteId,
  parseImapBody,
  toRemoteFolders,
  toRemoteMessage,
} from './mapping';

const log = createLog('imap-sync');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const INBOX_INTERVAL = 30 * SECOND;
const OTHER_INTERVAL = 5 * MINUTE;
const FOLDER_LIST_INTERVAL = 5 * MINUTE;
const PREFETCH_BATCH = 50;
const FIRST_PAGE_SIZE = 50;
const PAGE_SIZE = 200;
const MAX_ATTEMPTS = 10;

const PRIORITY: (FolderRole | null)[] = ['inbox', 'sent', 'drafts', 'archive', null];

export type ImapRequestHost = <Method extends keyof HostServices>(
  method: Method,
  params: HostServices[Method]['params'],
) => Promise<HostServices[Method]['result']>;

interface ImapSyncLink {
  uidValidity: string;
  pendingUids?: number[];
}

export interface ImapAccountSyncOptions {
  accountId: number;
  remoteId: string;
  requestHost: ImapRequestHost;
  store: MailStore;
  events: SyncEvents;
  offline?: () => OfflineChoice;
}

class SignInNeededError extends Error {}

function priority(folder: SyncFolder): number {
  const index = PRIORITY.indexOf(folder.role);
  return index === -1 ? PRIORITY.length : index;
}

function interval(folder: SyncFolder): number {
  return folder.role === 'inbox' || folder.role === 'sent' ? INBOX_INTERVAL : OTHER_INTERVAL;
}

function parseLink(syncLink: string | null): ImapSyncLink | null {
  if (!syncLink) return null;
  try {
    const parsed = JSON.parse(syncLink) as Partial<ImapSyncLink>;
    if (typeof parsed.uidValidity === 'string') {
      return {
        uidValidity: parsed.uidValidity,
        pendingUids: Array.isArray(parsed.pendingUids)
          ? parsed.pendingUids.filter((n) => typeof n === 'number')
          : undefined,
      };
    }
  } catch {
    // Ignore malformed cursor and resync from start.
  }
  return null;
}

function isAuthError(error: unknown): boolean {
  if (error instanceof AuthenticationFailure || error instanceof SignInNeededError) return true;
  const err = error as { responseCode?: number; code?: string; authenticationFailed?: boolean };
  return Boolean(err?.authenticationFailed || err?.responseCode === 535 || err?.code === 'EAUTH');
}

function isOfflineError(error: unknown): boolean {
  const code = (error as { code?: string })?.code ?? '';
  return [
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'CONNECT_TIMEOUT',
    'NoConnection',
  ].includes(code);
}

function isPermanentImapError(error: unknown): boolean {
  const err = error as { responseStatus?: string; responseCode?: number };
  return err?.responseStatus === 'NO' || err?.responseStatus === 'BAD' || err?.responseCode === 550;
}

function formatAddress(entry: Address): { name: string; address: string } {
  return entry.name
    ? { name: entry.name, address: entry.address }
    : { name: '', address: entry.address };
}

function isGmailHost(host: string): boolean {
  const lower = host.toLowerCase();
  return lower === 'imap.gmail.com' || lower === 'imap.googlemail.com';
}

export class ImapAccountSync {
  private state: SyncState = 'syncing';
  private message: string | null = null;
  private config: ImapSecrets | undefined;
  private client: ImapFlow | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private foldersAt: number | undefined;
  private readonly checkedAt = new Map<number, number>();
  private bodyQueue: { id: number; remoteId: string }[] = [];
  private readonly bodiesSkipped = new Set<number>();
  private readonly bodiesLoading = new Map<number, Promise<void>>();
  private failures = 0;
  private stopped = false;
  private woken = false;
  private wakeUp: (() => void) | undefined;

  constructor(private readonly options: ImapAccountSyncOptions) {}

  status(): AccountSyncStatus {
    return { accountId: this.options.accountId, state: this.state, message: this.message };
  }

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

  offlineChanged(): void {
    this.bodyQueue = [];
    this.wake();
  }

  syncNow(): void {
    this.foldersAt = undefined;
    this.checkedAt.clear();
    this.woken = true;
    this.wakeUp?.();
  }

  wake(): void {
    if (this.state === 'signInNeeded') return;
    this.woken = true;
    this.wakeUp?.();
  }

  loadBody(messageId: number, remoteId: string): Promise<void> {
    let loading = this.bodiesLoading.get(messageId);
    if (!loading) {
      loading = this.withClient((client) => this.fetchBody(client, messageId, remoteId)).finally(
        () => this.bodiesLoading.delete(messageId),
      );
      this.bodiesLoading.set(messageId, loading);
    }
    return loading;
  }

  async downloadAttachment(attachment: StoredAttachment, path: string): Promise<void> {
    if (!attachment.remoteId || !attachment.messageRemoteId) {
      throw new Error('This attachment has no content that could be saved');
    }
    const decoded = decodeImapRemoteId(attachment.messageRemoteId);
    if (!decoded) throw new Error('This attachment has no content that could be saved');
    const content = await this.withClient(async (client) => {
      const lock = await client.getMailboxLock(decoded.folderPath);
      try {
        const fetched = await client.fetchOne(String(decoded.uid), { source: true }, { uid: true });
        if (!fetched || !fetched.source) throw new Error('The message is no longer on the server');
        const parsed = await simpleParser(fetched.source);
        const index = Number(attachment.remoteId);
        const match =
          (Number.isInteger(index) ? parsed.attachments[index] : undefined) ??
          parsed.attachments.find((entry) => entry.filename === attachment.name);
        if (!match) throw new Error('The attachment was not found in the message');
        return match.content;
      } finally {
        lock.release();
      }
    });
    await writeFile(path, content, { mode: 0o600 });
  }

  private dropClient(): void {
    const old = this.client;
    this.client = undefined;
    if (!old) return;
    try {
      old.close();
    } catch {
      // Ignore socket close errors.
    }
  }

  private async ensureConfig(): Promise<ImapSecrets> {
    if (this.config) return this.config;
    const result = await this.options.requestHost('auth.getImapConfig', {
      remoteId: this.options.remoteId,
    });
    if (result.status === 'ok') {
      this.config = result.config;
      return result.config;
    }
    if (result.status === 'signInNeeded') throw new SignInNeededError('Sign-in needed');
    throw new Error(result.message);
  }

  private async getClient(): Promise<ImapFlow> {
    if (this.client?.usable) return this.client;
    this.dropClient();
    const config = await this.ensureConfig();
    const client = new ImapFlow({
      host: config.imapHost,
      port: config.imapPort,
      secure: config.imapSecurity === 'ssl',
      doSTARTTLS:
        config.imapSecurity === 'starttls'
          ? true
          : config.imapSecurity === 'none'
            ? false
            : undefined,
      auth: { user: config.username, pass: config.password },
      logger: false,
      autoIdleDelay: 1500,
      connectionTimeout: 20_000,
      greetingTimeout: 10_000,
    });

    const wakeInbox = () => {
      const inbox = this.options.store
        .listSyncFolders(this.options.accountId)
        .find((entry) => entry.role === 'inbox');
      if (inbox) this.checkedAt.delete(inbox.id);
      this.wake();
    };
    client.on('exists', wakeInbox);
    client.on('expunge', wakeInbox);
    client.on('flags', wakeInbox);
    client.on('close', () => {
      if (this.client === client) this.client = undefined;
    });

    try {
      await client.connect();
    } catch (error) {
      try {
        client.close();
      } catch {
        // Ignore.
      }
      if (isAuthError(error)) this.config = undefined;
      throw error;
    }
    this.client = client;
    return client;
  }

  // Serializes all ImapFlow commands on one connection at a time.
  private withClient<T>(task: (client: ImapFlow) => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      const client = await this.getClient();
      try {
        return await task(client);
      } catch (error) {
        if (!client.usable) this.dropClient();
        if (isAuthError(error)) this.config = undefined;
        throw error;
      }
    });
    this.queue = run.catch(() => {});
    return run;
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
    if (!working(state)) log.warn('IMAP sync stopped', fields, error);
    else if (!working(this.state)) log.info('IMAP sync works again', fields);
    this.state = state;
    this.message = message;
    this.options.events.statusChanged();
  }

  private async stepSafely(): Promise<number> {
    try {
      const wait = await this.step();
      this.failures = 0;
      return wait;
    } catch (error) {
      this.failures++;
      const backoff = Math.min(15 * SECOND * 2 ** (this.failures - 1), 10 * MINUTE);
      if (isAuthError(error)) {
        this.setState('signInNeeded', null, error);
        return 60 * MINUTE;
      }
      if (isOfflineError(error)) {
        this.setState('offline', null, error);
        return Math.min(backoff, MINUTE);
      }
      this.setState('error', error instanceof Error ? error.message : String(error), error);
      return backoff;
    }
  }

  private async step(): Promise<number> {
    const { accountId, store, events } = this.options;
    const now = Date.now();

    if (await this.sendOperations(now)) return 0;
    if (await this.sendDrafts(now)) return 0;

    if (this.foldersAt === undefined || now - this.foldersAt >= FOLDER_LIST_INTERVAL) {
      const mailboxes = await this.withClient((client) =>
        client.list({ statusQuery: { messages: true, unseen: true } }),
      );
      const folders = toRemoteFolders(mailboxes);
      const changed = store.saveRemoteFolders(accountId, folders);
      if (changed) events.foldersChanged();
      this.foldersAt = now;
      return 0;
    }

    const folders = store.listSyncFolders(accountId).sort((a, b) => priority(a) - priority(b));
    const due = folders.find((folder) => {
      const checked = this.checkedAt.get(folder.id);
      return (
        folder.syncPending === 0 && (checked === undefined || now - checked >= interval(folder))
      );
    });
    const folder = due ?? folders.find((entry) => entry.syncPending !== 0);

    if (!folder) {
      if (await this.prefetchBody(now)) {
        this.setState('syncing');
        return 0;
      }
      this.setState('idle');
      // Keep INBOX open so ImapFlow auto-IDLE pushes new mail immediately.
      const inbox = folders.find((entry) => entry.role === 'inbox');
      if (inbox) {
        await this.withClient(async (client) => {
          if (!client.mailbox || client.mailbox.path !== inbox.remoteId) {
            await client.mailboxOpen(inbox.remoteId);
          }
        }).catch(() => {});
      }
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
    const result = await this.withClient((client) => this.syncFolderPage(client, folder));
    if (!result.more) this.checkedAt.set(folder.id, now);
    if (result.changedFolderIds.length > 0) {
      events.messagesChanged(result.changedFolderIds);
      if (!result.more) this.foldersAt = undefined;
    }
    if (result.arrived.length > 0) events.mailArrived(result.arrived);
    return 0;
  }

  private async fetchBody(client: ImapFlow, messageId: number, remoteId: string): Promise<void> {
    const decoded = decodeImapRemoteId(remoteId);
    if (!decoded) return;
    const lock = await client.getMailboxLock(decoded.folderPath);
    try {
      const msg = await client.fetchOne(String(decoded.uid), { source: true }, { uid: true });
      if (!msg || !msg.source) throw new Error('Message is no longer on the server');
      const parsed = await parseImapBody(msg.source);
      this.options.store.saveBody(messageId, parsed.body, parsed.attachments);
      this.options.store.setPreviewIfEmpty(messageId, parsed.preview);
    } finally {
      lock.release();
    }
  }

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
      if (isAuthError(error) || isOfflineError(error)) throw error;
      log.warn('Skipped an IMAP body that could not be fetched', { messageId: next.id }, error);
      this.bodiesSkipped.add(next.id);
    }
    return true;
  }

  private async syncFolderPage(
    client: ImapFlow,
    folder: SyncFolder,
  ): Promise<{ changedFolderIds: number[]; more: boolean; arrived: MessageSummary[] }> {
    const { accountId, store } = this.options;
    const lock = await client.getMailboxLock(folder.remoteId);
    try {
      const mailbox = client.mailbox;
      if (!mailbox) return { changedFolderIds: [], more: false, arrived: [] };
      const uidValidity = String(mailbox.uidValidity);
      const cursor = parseLink(folder.syncLink);
      const changed = new Set<number>();

      // Full round: first read, UIDVALIDITY changed, or paginated remaining UIDs.
      if (!cursor || cursor.uidValidity !== uidValidity || folder.syncPending === 1) {
        let round = folder.syncRound;
        let pendingUids = cursor?.uidValidity === uidValidity ? cursor.pendingUids : undefined;
        let batchSize = PAGE_SIZE;

        if (!pendingUids) {
          round = store.startFolderRound(folder.id);
          batchSize = FIRST_PAGE_SIZE;
          const allUids =
            mailbox.exists > 0 ? (await client.search({ all: true }, { uid: true })) || [] : [];
          pendingUids = [...allUids].sort((a, b) => b - a);
        }

        const batch = pendingUids.slice(0, batchSize);
        const rest = pendingUids.slice(batchSize);
        const fetched =
          batch.length > 0 ? await this.fetchMessages(client, folder, uidValidity, batch) : [];
        const saved = store.saveRemoteMessages(accountId, folder.id, round, fetched, []);
        for (const id of saved.changedFolderIds) changed.add(id);

        const firstRead = round === 1;
        const arrived =
          folder.role === 'inbox' && !firstRead ? store.newMail(saved.insertedIds) : [];

        if (rest.length > 0) {
          store.setFolderSync(folder.id, JSON.stringify({ uidValidity, pendingUids: rest }), 1);
          return { changedFolderIds: [...changed], more: true, arrived };
        }
        if (store.finishFolderRound(folder.id, round) > 0) changed.add(folder.id);
        store.setFolderSync(folder.id, JSON.stringify({ uidValidity }), 0);
        return { changedFolderIds: [...changed], more: false, arrived };
      }

      // Incremental check: compare server UIDs & flags against local store.
      const serverEntries =
        mailbox.exists > 0
          ? await client.fetchAll('1:*', { uid: true, flags: true }, { uid: true })
          : [];
      const known = new Map(
        store.listFolderMessageStates(folder.id).map((entry) => [entry.remoteId, entry]),
      );

      const serverByRemoteId = new Map<
        string,
        { uid: number; isRead: boolean; isFlagged: boolean }
      >();
      const newUids: number[] = [];
      const flagUpdates: RemoteMessage[] = [];

      for (const entry of serverEntries) {
        const remoteId = encodeImapRemoteId(folder.remoteId, uidValidity, entry.uid);
        const flags = entry.flags ?? new Set<string>();
        const isRead = flags.has('\\Seen');
        const isFlagged = flags.has('\\Flagged');
        serverByRemoteId.set(remoteId, { uid: entry.uid, isRead, isFlagged });

        const local = known.get(remoteId);
        if (!local) {
          newUids.push(entry.uid);
        } else if (local.isRead !== isRead || local.isFlagged !== isFlagged) {
          flagUpdates.push({ remoteId, fields: { isRead, isFlagged } });
        }
      }

      const removedIds: string[] = [];
      for (const remoteId of known.keys()) {
        if (!serverByRemoteId.has(remoteId)) removedIds.push(remoteId);
      }

      newUids.sort((a, b) => b - a);
      const batch = newUids.slice(0, PAGE_SIZE);
      const rest = newUids.slice(PAGE_SIZE);
      const fetched =
        batch.length > 0 ? await this.fetchMessages(client, folder, uidValidity, batch) : [];

      const saved = store.saveRemoteMessages(
        accountId,
        folder.id,
        folder.syncRound,
        [...fetched, ...flagUpdates],
        removedIds,
      );
      for (const id of saved.changedFolderIds) changed.add(id);
      const arrived = folder.role === 'inbox' ? store.newMail(saved.insertedIds) : [];

      if (rest.length > 0) {
        store.setFolderSync(folder.id, JSON.stringify({ uidValidity, pendingUids: rest }), 2);
        return { changedFolderIds: [...changed], more: true, arrived };
      }
      store.setFolderSync(folder.id, JSON.stringify({ uidValidity }), 0);
      return { changedFolderIds: [...changed], more: false, arrived };
    } finally {
      lock.release();
    }
  }

  private async fetchMessages(
    client: ImapFlow,
    folder: SyncFolder,
    uidValidity: string,
    uids: number[],
  ): Promise<RemoteMessage[]> {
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
    return messages.map((msg) => toRemoteMessage(folder.remoteId, uidValidity, folder.role, msg));
  }

  private async sendOperations(now: number): Promise<boolean> {
    const { accountId, store, events } = this.options;
    const due = store.listDueOperations(accountId, now, 20);
    if (due.length === 0) return false;

    const changed = new Set<number>();
    store.markSending(due, true);
    try {
      for (const op of due) {
        try {
          await this.applyOperation(op);
          store.finishOperation(op);
        } catch (error) {
          if (isAuthError(error) || isOfflineError(error)) throw error;
          if (isPermanentImapError(error) || op.attempts + 1 >= MAX_ATTEMPTS) {
            for (const folderId of store.undoOperation(op)) changed.add(folderId);
          } else {
            const wait = Math.min(15 * SECOND * 2 ** op.attempts, 10 * MINUTE);
            store.delayOperation(op, now + wait);
          }
        }
      }
    } finally {
      store.markSending(due, false);
    }

    if (changed.size > 0) {
      events.messagesChanged([...changed]);
      events.foldersChanged();
    }
    return true;
  }

  private async applyOperation(op: Operation): Promise<void> {
    if (!op.remoteId) return;
    const decoded = decodeImapRemoteId(op.remoteId);
    if (!decoded) return;
    const { accountId, store } = this.options;

    await this.withClient(async (client) => {
      const lock = await client.getMailboxLock(decoded.folderPath);
      let newRemoteId: string | undefined;
      try {
        if (op.kind === 'read') {
          if (op.value === true) {
            await client.messageFlagsAdd(String(decoded.uid), ['\\Seen'], { uid: true });
          } else {
            await client.messageFlagsRemove(String(decoded.uid), ['\\Seen'], { uid: true });
          }
        } else if (op.kind === 'flag') {
          if (op.value === true) {
            await client.messageFlagsAdd(String(decoded.uid), ['\\Flagged'], { uid: true });
          } else {
            await client.messageFlagsRemove(String(decoded.uid), ['\\Flagged'], { uid: true });
          }
        } else if (op.kind === 'move' && typeof op.value === 'string') {
          const targetPath = op.value;
          const moved = await client.messageMove(String(decoded.uid), targetPath, { uid: true });
          const newUid = moved && moved.uidMap?.get(decoded.uid);
          if (newUid) {
            const status = await client.status(targetPath, { uidValidity: true });
            if (status && status.uidValidity !== undefined) {
              newRemoteId = encodeImapRemoteId(targetPath, String(status.uidValidity), newUid);
            }
          }
        }
      } finally {
        lock.release();
      }
      if (newRemoteId && newRemoteId !== op.remoteId) {
        store.replaceRemoteId(accountId, op.remoteId!, newRemoteId);
      }
    });
  }

  private async buildMimeBuffer(
    config: ImapSecrets,
    draft: NonNullable<ReturnType<MailStore['getDraftToSend']>>,
  ): Promise<Buffer> {
    const { store } = this.options;
    const attachments: SendMailOptions['attachments'] = [];
    // Collect attachments stored on the draft (excluding removed/unused/refused).
    const rows = store.draftAttachments(draft.messageId);
    for (const att of rows) {
      if (att.state === 'refused') continue;
      const stored = store.getAttachment(att.id);
      if (stored?.content) {
        attachments.push({
          filename: stored.name,
          contentType: stored.contentType,
          content: Buffer.from(stored.content),
        });
      }
    }
    const fullDraft = store.getDraft(draft.messageId);
    for (const img of fullDraft?.inlineImages ?? []) {
      const comma = img.dataUrl.indexOf(',');
      if (comma === -1) continue;
      const meta = img.dataUrl.slice(5, comma);
      const mimeType = meta.split(';')[0] || 'image/png';
      const content = Buffer.from(img.dataUrl.slice(comma + 1), 'base64');
      attachments.push({
        filename: `${img.contentId}.${mimeType.split('/')[1] || 'png'}`,
        contentType: mimeType,
        content,
        cid: img.contentId,
        contentDisposition: 'inline',
      });
    }

    const composer = nodemailer.createTransport({ streamTransport: true, buffer: true });
    const info = await composer.sendMail({
      from: formatAddress({ name: config.displayName, address: config.email }),
      to: draft.to.map(formatAddress),
      cc: draft.cc.map(formatAddress),
      bcc: draft.bcc.map(formatAddress),
      subject: draft.subject,
      ...(draft.body.contentType === 'html'
        ? { html: draft.body.content }
        : { text: draft.body.content }),
      attachments,
    });
    return info.message as Buffer;
  }

  private async sendDrafts(now: number): Promise<boolean> {
    const { accountId, store, events } = this.options;
    const due = store.listDueDrafts(accountId, now, 5);
    if (due.length === 0) return false;

    const config = await this.ensureConfig();
    const changed = new Set<number>();
    const refusedIds: number[] = [];

    for (const draft of due) {
      try {
        if (draft.sending) {
          if (draft.refused) {
            refusedIds.push(draft.messageId);
            for (const f of store.sendRefused(
              draft.messageId,
              `${draft.refused.name}: ${draft.refused.error}`,
            )) {
              changed.add(f);
            }
            continue;
          }
          store.sendAttempted(draft.messageId);
          const raw = await this.buildMimeBuffer(config, draft);
          const transporter = nodemailer.createTransport({
            host: config.smtpHost,
            port: config.smtpPort,
            secure: config.smtpSecurity === 'ssl',
            requireTLS: config.smtpSecurity === 'starttls',
            ignoreTLS: config.smtpSecurity === 'none',
            auth: { user: config.username, pass: config.password },
            connectionTimeout: 20_000,
            socketTimeout: 30_000,
          });
          try {
            await transporter.sendMail({
              envelope: {
                from: config.email,
                to: [...draft.to, ...draft.cc, ...draft.bcc].map((entry) => entry.address),
              },
              raw,
            });
          } catch (error) {
            const responseCode = (error as { responseCode?: number })?.responseCode ?? 0;
            if (responseCode >= 500 && responseCode < 600) {
              refusedIds.push(draft.messageId);
              const reason = error instanceof Error ? error.message : String(error);
              for (const f of store.sendRefused(draft.messageId, reason)) changed.add(f);
              continue;
            }
            throw error;
          } finally {
            transporter.close();
          }

          let sentRemoteId: string | null = null;
          await this.withClient(async (client) => {
            if (draft.remoteId) {
              const decoded = decodeImapRemoteId(draft.remoteId);
              if (decoded) {
                const lock = await client.getMailboxLock(decoded.folderPath);
                try {
                  await client.messageDelete(String(decoded.uid), { uid: true });
                } finally {
                  lock.release();
                }
              }
            }
            const sentFolder = store
              .listSyncFolders(accountId)
              .find((entry) => entry.role === 'sent');
            if (sentFolder && !isGmailHost(config.imapHost)) {
              const appended = await client
                .append(sentFolder.remoteId, raw, ['\\Seen'], new Date())
                .catch(() => false as const);
              if (appended && appended.uid && appended.uidValidity !== undefined) {
                sentRemoteId = encodeImapRemoteId(
                  sentFolder.remoteId,
                  String(appended.uidValidity),
                  appended.uid,
                );
              }
            }
          }).catch(() => {});

          if (draft.remoteId || sentRemoteId) {
            store.setMessageRemoteId(draft.messageId, sentRemoteId);
          }
          for (const f of store.draftSent(draft.messageId, Date.now())) changed.add(f);
        } else {
          // Save draft to IMAP Drafts folder.
          const draftsFolder = store
            .listSyncFolders(accountId)
            .find((entry) => entry.role === 'drafts');
          if (!draftsFolder) {
            store.draftSaved(draft.messageId, draft.version);
            continue;
          }
          const raw = await this.buildMimeBuffer(config, draft);
          const newRemoteId = await this.withClient(async (client) => {
            if (draft.remoteId) {
              const decoded = decodeImapRemoteId(draft.remoteId);
              if (decoded) {
                const lock = await client.getMailboxLock(decoded.folderPath);
                try {
                  await client.messageDelete(String(decoded.uid), { uid: true });
                } finally {
                  lock.release();
                }
              }
            }
            const appended = await client.append(
              draftsFolder.remoteId,
              raw,
              ['\\Draft', '\\Seen'],
              new Date(),
            );
            if (appended && appended.uid && appended.uidValidity !== undefined) {
              return encodeImapRemoteId(
                draftsFolder.remoteId,
                String(appended.uidValidity),
                appended.uid,
              );
            }
            return null;
          });
          if (newRemoteId) {
            store.draftCreated(accountId, draft.messageId, newRemoteId);
          }
          store.draftSaved(draft.messageId, draft.version);
        }
      } catch (error) {
        if (isAuthError(error) || isOfflineError(error)) throw error;
        const wait = Math.min(15 * SECOND * 2 ** draft.attempts, 10 * MINUTE);
        store.delayDraft(draft.messageId, now + wait);
      }
    }

    if (changed.size > 0) {
      events.messagesChanged([...changed]);
      events.foldersChanged();
    }
    if (refusedIds.length > 0) events.sendRefused(refusedIds);
    return true;
  }
}
