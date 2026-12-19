import { createHash } from 'node:crypto';
import type { ImapFlow } from 'imapflow';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import SMTPConnection from 'nodemailer/lib/smtp-connection';
import type { Address, ImapSecrets } from '@shared/api';
import { createLog } from '@shared/log';
import { htmlToPlainText } from '@shared/plain-text';
import type { DraftToSend, MailStore } from '../mail/store';
import { readAttachment } from './bodies';
import { commandFailed, isLostConnection, isSignInProblem } from './errors';
import { decodeImapRemoteId, encodeImapRemoteId, keywordOf } from './mapping';

const log = createLog('imap-drafts');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
// Drafts looked at in one step.
const ROUND_SIZE = 20;
// A mail server takes a draft only whole, with all its files. So a draft the user is writing
// goes there at most this often. A message to send goes at once.
const SAVE_PAUSE = 30 * SECOND;

const UNKNOWN_OUTCOME =
  'The connection was lost while the message was on its way, so it is not known whether it ' +
  'was sent. Ask the recipient before you send it again.';

export type WithClient = <T>(task: (client: ImapFlow) => Promise<T>) => Promise<T>;

export interface DraftsContext {
  accountId: number;
  config: ImapSecrets;
  store: MailStore;
  withClient: WithClient;
  // When each draft last went to the server.
  savedAt: Map<number, number>;
  // Asks for a check of the Sent folder, where the server filed a copy by itself.
  checkSent(): void;
  // Tells the user that a message went out, but not to these recipients.
  recipientsRefused(subject: string, addresses: string[]): void;
}

export interface DraftsResult {
  changedFolderIds: number[];
  // Messages that were not sent. They are drafts again, with the reason.
  refusedIds: number[];
  // Why the work stopped, like a lost connection. The drafts that did not go stay due.
  error?: unknown;
}

// Trouble with the server for outgoing mail. It concerns the message, not the mailbox: the
// message waits, the sync of the mailbox goes on.
class SmtpProblem extends Error {
  constructor(readonly reason: unknown) {
    super(reason instanceof Error ? reason.message : String(reason));
  }
}

// A file of the draft that is no longer where it was, like one of a forwarded message that
// was deleted meanwhile.
class FileGoneError extends Error {
  constructor(readonly fileName: string) {
    super(`${fileName}: The file is no longer on the server. Remove it from the message.`);
  }
}

interface Headers {
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
}

const person = (entry: Address) => ({ name: entry.name, address: entry.address });

// Google files a copy of every message its server sends. Other servers leave that to the app.
function filesCopies(config: ImapSecrets): boolean {
  const host = config.imapHost.toLowerCase();
  return host === 'imap.gmail.com' || host === 'imap.googlemail.com';
}

// The same for every try to send the message, so an earlier try can be found again.
function messageIdOf(config: ImapSecrets, draft: DraftToSend): string {
  const domain = config.email.slice(config.email.lastIndexOf('@') + 1) || 'localhost';
  const hash = createHash('sha256')
    .update(`${config.email}\n${draft.messageId}\n${draft.sendRequestedAt ?? 0}`)
    .digest('hex');
  return `<${hash.slice(0, 32)}@${domain}>`;
}

function messageIdIn(raw: Buffer): string | undefined {
  const end = raw.indexOf('\r\n\r\n');
  const head = raw.subarray(0, end === -1 ? raw.length : end).toString('latin1');
  return /^Message-ID:\s*(<[^<>\s]+>)/im.exec(head.replace(/\r\n[ \t]+/g, ' '))?.[1];
}

// The message as the recipients get it. The copy that is kept names the people in Bcc, what
// goes out must not.
export function withoutBcc(raw: Buffer): Buffer {
  const end = raw.indexOf('\r\n\r\n');
  if (end === -1) return raw;
  const head = raw.subarray(0, end + 2).toString('latin1');
  const cleaned = head.replace(/^Bcc:.*\r\n(?:[ \t].*\r\n)*/gim, '');
  if (cleaned.length === head.length) return raw;
  return Buffer.concat([Buffer.from(cleaned, 'latin1'), raw.subarray(end + 2)]);
}

const ignoreRefusal = (error: unknown) => {
  if (isSignInProblem(error) || isLostConnection(error)) throw error;
};

// The ID here of the message with this Message-ID header in a folder, or null. A search
// without an answer fails: read as "no copy", it would let a sent message go out again.
async function findCopy(client: ImapFlow, path: string, messageId: string): Promise<string | null> {
  const lock = await client.getMailboxLock(path);
  try {
    if (!client.mailbox) return null;
    const uids = await client.search({ header: { 'message-id': messageId } }, { uid: true });
    if (!Array.isArray(uids)) throw commandFailed(client, 'search the folder');
    if (uids.length === 0) return null;
    return encodeImapRemoteId(path, String(client.mailbox.uidValidity), Math.max(...uids));
  } finally {
    lock.release();
  }
}

// Stores a message in a folder at the server. Returns whether the server took it, and its ID
// here if that could be found out.
async function addCopy(
  client: ImapFlow,
  path: string,
  raw: Buffer,
  flags: string[],
): Promise<{ stored: boolean; remoteId: string | null }> {
  const added = await client.append(path, raw, flags, new Date());
  if (!added) return { stored: false, remoteId: null };
  if (added.uid && added.uidValidity !== undefined) {
    const remoteId = encodeImapRemoteId(path, String(added.uidValidity), added.uid);
    return { stored: true, remoteId };
  }
  // Not every server tells the ID of the new message. Then it is looked up. The message is
  // stored either way, so a lookup that fails leaves it to the next check of the folder.
  const messageId = messageIdIn(raw);
  const remoteId = messageId ? await findCopy(client, path, messageId).catch(() => null) : null;
  return { stored: true, remoteId };
}

async function removeCopy(client: ImapFlow, remoteId: string): Promise<void> {
  const decoded = decodeImapRemoteId(remoteId);
  if (!decoded) return;
  const lock = await client.getMailboxLock(decoded.folderPath);
  try {
    await client.messageDelete(String(decoded.uid), { uid: true });
  } finally {
    lock.release();
  }
}

// The keywords of the categories a message has here. Its copy at the server gets them, as a
// copy written again would lose them otherwise.
function keywordsOf(store: MailStore, messageId: number): string[] {
  return (store.getMessage(messageId)?.categories ?? []).map(keywordOf);
}

// What makes an answer part of its conversation in the mail programs of the recipients: the
// Message-ID of the message it answers, and of those before it.
async function answerHeaders(ctx: DraftsContext, draft: DraftToSend): Promise<Headers> {
  if (draft.kind !== 'reply' && draft.kind !== 'replyAll') return {};
  // The message may have moved since the draft was started.
  const sourceId = ctx.store.getDraft(draft.messageId)?.sourceId;
  const current = sourceId ? ctx.store.getRemoteMessage(sourceId)?.remoteId : undefined;
  const decoded = decodeImapRemoteId(current ?? draft.sourceRemoteId ?? '');
  if (!decoded) return {};
  try {
    return await ctx.withClient(async (client) => {
      const lock = await client.getMailboxLock(decoded.folderPath);
      try {
        const found = await client.fetchOne(
          String(decoded.uid),
          { envelope: true, headers: ['references'] },
          { uid: true },
        );
        const id = found ? found.envelope?.messageId?.trim() : undefined;
        if (!found || !id) return {};
        const lines = (found.headers?.toString('utf8') ?? '').replace(/\r?\n[ \t]+/g, ' ');
        const earlier = /^references:\s*(.+)$/im.exec(lines)?.[1]?.match(/<[^<>\s]+>/g) ?? [];
        return { inReplyTo: id, references: [...earlier.filter((entry) => entry !== id), id] };
      } finally {
        lock.release();
      }
    });
  } catch (error) {
    // The message it answers is gone. The answer still goes, on its own.
    ignoreRefusal(error);
    return {};
  }
}

// The whole message as it is stored at the server and sent: text, pictures and files.
async function build(ctx: DraftsContext, draft: DraftToSend, headers: Headers): Promise<Buffer> {
  const { store, config } = ctx;
  const attachments: NonNullable<SendMailOptions['attachments']> = [];
  for (const file of store.draftAttachments(draft.messageId)) {
    if (file.state === 'refused') continue;
    const stored = store.getAttachment(file.id);
    if (!stored) continue;
    let content = stored.content;
    if (!content) {
      // The draft has the file from elsewhere: from the message it forwards, or from the draft
      // as another program wrote it. It is fetched once and kept with the draft.
      try {
        content = await ctx.withClient((client) => readAttachment(client, stored));
      } catch (error) {
        ignoreRefusal(error);
        throw new FileGoneError(file.name);
      }
      store.keepAttachment(file.id, content);
    }
    attachments.push({
      filename: file.name,
      contentType: file.contentType,
      content: Buffer.from(content),
    });
  }

  const html = draft.body.contentType === 'html' ? draft.body.content : null;
  if (html !== null) {
    // The pictures of the text, and those of the message quoted below it.
    const own = store.getDraft(draft.messageId);
    const source = own?.sourceId ? store.getMessage(own.sourceId) : null;
    const seen = new Set<string>();
    for (const image of [...(own?.inlineImages ?? []), ...(source?.inlineImages ?? [])]) {
      const { contentId } = image;
      const shown =
        html.includes(`cid:${contentId}`) || html.includes(`cid:${encodeURIComponent(contentId)}`);
      const match = /^data:([^;,]+);base64,(.*)$/s.exec(image.dataUrl);
      if (seen.has(contentId) || !shown || !match) continue;
      seen.add(contentId);
      attachments.push({
        filename: `image.${match[1]!.split('/')[1] ?? 'png'}`,
        contentType: match[1],
        content: Buffer.from(match[2]!, 'base64'),
        cid: contentId,
        contentDisposition: 'inline',
      });
    }
  }

  // Only the content given here goes into the message, never a file or address named in it.
  const composer = nodemailer.createTransport({
    streamTransport: true,
    buffer: true,
    newline: 'windows',
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  const info = await composer.sendMail({
    from: person({
      name: config.displayName === config.email ? '' : config.displayName,
      address: config.email,
    }),
    to: draft.to.map(person),
    cc: draft.cc.map(person),
    bcc: draft.bcc.map(person),
    subject: draft.subject,
    ...(html !== null ? { html, text: htmlToPlainText(html) } : { text: draft.body.content }),
    attachments,
    ...headers,
  });
  return info.message as Buffer;
}

function openSmtp(config: ImapSecrets): Promise<SMTPConnection> {
  const connection = new SMTPConnection({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecurity === 'ssl',
    requireTLS: config.smtpSecurity === 'starttls',
    ignoreTLS: config.smtpSecurity === 'none',
    connectionTimeout: 20 * SECOND,
    greetingTimeout: 10 * SECOND,
    socketTimeout: MINUTE,
  });
  return new Promise((resolve, reject) => {
    const fail = (error: unknown) => {
      connection.close();
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    connection.once('error', fail);
    connection.connect((problem) => {
      if (problem) return fail(problem);
      connection.login({ user: config.username, pass: config.password }, (error) => {
        connection.removeListener('error', fail);
        // From here on an error reaches the callback of what is running.
        connection.on('error', () => {});
        if (error) fail(error);
        else resolve(connection);
      });
    });
  });
}

function smtpSend(
  connection: SMTPConnection,
  envelope: { from: string; to: string[] },
  raw: Buffer,
): Promise<SMTPConnection.SentMessageInfo> {
  return new Promise((resolve, reject) => {
    connection.send(envelope, raw, (error, info) => (error ? reject(error) : resolve(info)));
  });
}

// The number the server answered with, like 550, or 0 when it did not answer.
const responseCode = (error: unknown) =>
  Number((error as { responseCode?: unknown })?.responseCode) || 0;
const responseText = (error: unknown) =>
  String((error as { response?: unknown })?.response || (error as Error)?.message || error);

// Brings a draft the user is writing to the Drafts folder of the server. The new version goes
// there first, then the earlier one is removed. Returns the folders whose content changed.
async function saveThere(ctx: DraftsContext, draft: DraftToSend, now: number): Promise<number[]> {
  const { store, accountId } = ctx;
  const drafts = store.listSyncFolders(accountId).find((entry) => entry.role === 'drafts');
  if (drafts) {
    const raw = await build(ctx, draft, {});
    const copy = await ctx.withClient(async (client) => {
      const flags = ['\\Draft', '\\Seen', ...keywordsOf(store, draft.messageId)];
      const added = await addCopy(client, drafts.remoteId, raw, flags);
      if (added.stored && draft.remoteId) {
        await removeCopy(client, draft.remoteId).catch(ignoreRefusal);
      }
      return added;
    });
    if (!copy.stored) throw new Error('The server did not take the draft');
    // Thrown away meanwhile: the store sends the copy to Deleted Items.
    if (copy.remoteId) store.draftCreated(accountId, draft.messageId, copy.remoteId);
    else if (draft.remoteId) store.setMessageRemoteId(draft.messageId, null);
  }
  ctx.savedAt.set(draft.messageId, now);
  store.draftSaved(draft.messageId, draft.version);
  return store.draftFilesSaved(draft.messageId);
}

// The message went out. Its draft at the server is removed and the message goes to Sent: with
// the ID of the copy there if there is one, or it leaves here when the sync will bring that copy.
async function fileSent(
  ctx: DraftsContext,
  draft: DraftToSend,
  copy: { raw: Buffer; messageId: string } | null,
): Promise<number[]> {
  const { store, accountId, config } = ctx;
  const sent = store.listSyncFolders(accountId).find((entry) => entry.role === 'sent');
  // Without something to file, a copy is known to be there already.
  let there = copy === null && sent !== undefined;
  let copyId: string | null = null;
  try {
    await ctx.withClient(async (client) => {
      if (draft.remoteId) await removeCopy(client, draft.remoteId).catch(ignoreRefusal);
      if (!sent || !copy) return;
      if (filesCopies(config)) {
        there = true;
        copyId = await findCopy(client, sent.remoteId, copy.messageId);
      } else {
        const flags = ['\\Seen', ...keywordsOf(store, draft.messageId)];
        const added = await addCopy(client, sent.remoteId, copy.raw, flags);
        there = added.stored;
        copyId = added.remoteId;
      }
    });
  } catch (error) {
    // The message is sent. Trouble with its copy must not send it again.
    log.warn('The copy of a sent message could not be filed', { account: accountId }, error);
  }
  ctx.savedAt.delete(draft.messageId);
  store.draftFilesSaved(draft.messageId);
  if (copyId) {
    store.setMessageRemoteId(draft.messageId, copyId);
    return store.draftSent(draft.messageId);
  }
  if (there) {
    ctx.checkSent();
    return store.draftSent(draft.messageId, Date.now(), false);
  }
  // No copy at the server: the one here is the only one.
  if (draft.remoteId) store.setMessageRemoteId(draft.messageId, null);
  return store.draftSent(draft.messageId);
}

// Sends a message the user sent here. A message is sent at most once: when a try ended without
// an answer, it is only tried again if the server shows that the message did not go.
async function sendThere(
  ctx: DraftsContext,
  draft: DraftToSend,
  refused: number[],
): Promise<number[]> {
  const { store, accountId, config } = ctx;
  const refuse = (reason: string) => {
    refused.push(draft.messageId);
    return store.sendRefused(draft.messageId, reason);
  };
  if (draft.refused) return refuse(`${draft.refused.name}: ${draft.refused.error}`);
  const messageId = messageIdOf(config, draft);

  if (draft.sendAttempted) {
    const sent = store.listSyncFolders(accountId).find((entry) => entry.role === 'sent');
    const copy = sent
      ? await ctx.withClient((client) => findCopy(client, sent.remoteId, messageId))
      : null;
    if (copy) {
      log.info('A message was sent before the answer was lost', { account: accountId });
      return fileSent(ctx, draft, null);
    }
    // Only a server that files a copy of what it sends shows by a missing copy that the
    // message did not go.
    if (!sent || !filesCopies(config)) return refuse(UNKNOWN_OUTCOME);
    store.sendAttempted(draft.messageId, false);
  }

  let raw: Buffer;
  try {
    raw = await build(ctx, draft, { messageId, ...(await answerHeaders(ctx, draft)) });
  } catch (error) {
    if (error instanceof FileGoneError) return refuse(error.message);
    throw error;
  }
  const recipients = [...draft.to, ...draft.cc, ...draft.bcc].map((entry) => entry.address);

  let connection: SMTPConnection;
  try {
    connection = await openSmtp(config);
  } catch (error) {
    // Nothing went out yet. A sign-in the server refuses for good will not work later either.
    if (responseCode(error) >= 500) {
      log.warn('The server for outgoing mail refused the sign-in', { account: accountId }, error);
      return refuse(responseText(error));
    }
    throw new SmtpProblem(error);
  }
  store.sendAttempted(draft.messageId);
  let info: SMTPConnection.SentMessageInfo;
  try {
    info = await smtpSend(
      connection,
      { from: config.email, to: [...new Set(recipients)] },
      withoutBcc(raw),
    );
    connection.quit();
  } catch (error) {
    connection.close();
    const code = responseCode(error);
    // The server answered, so it did not take the message. Without an answer nobody knows.
    if (code > 0) store.sendAttempted(draft.messageId, false);
    if (code >= 500) {
      log.warn('The server refused to send a message', { account: accountId }, error);
      return refuse(responseText(error));
    }
    throw new SmtpProblem(error);
  }
  // The server takes a message when it accepts one of its recipients. The user has to know
  // about the others, or the message looks as if everyone got it.
  const refusedRecipients = info.rejected.map(String);
  const fields = {
    account: accountId,
    kind: draft.kind,
    refusedRecipients: refusedRecipients.length,
  };
  if (refusedRecipients.length > 0) {
    log.warn('Sent a message, but not to everyone', fields);
    ctx.recipientsRefused(draft.subject, refusedRecipients);
  } else {
    log.info('Sent a message', fields);
  }
  return fileSent(ctx, draft, { raw, messageId });
}

// Whether the turn of a draft has come: a message to send goes at once, a draft the user is
// writing waits for its pause.
const readyAt = (ctx: DraftsContext, draft: DraftToSend) =>
  draft.sending ? 0 : (ctx.savedAt.get(draft.messageId) ?? -SAVE_PAUSE) + SAVE_PAUSE;

// Saves and sends the drafts that are due, up to one round. Null when none is due.
// The text stays here whatever the server answers: a draft is never undone like a change, it
// is tried again later.
export async function sendDrafts(ctx: DraftsContext, now: number): Promise<DraftsResult | null> {
  const { store, accountId } = ctx;
  const due = store
    .listDueDrafts(accountId, now, ROUND_SIZE)
    .filter((draft) => readyAt(ctx, draft) <= now);
  if (due.length === 0) return null;
  const changed = new Set<number>();
  const refusedIds: number[] = [];
  for (const draft of due) {
    try {
      const folderIds = draft.sending
        ? await sendThere(ctx, draft, refusedIds)
        : await saveThere(ctx, draft, now);
      for (const folderId of folderIds) changed.add(folderId);
    } catch (error) {
      const smtp = error instanceof SmtpProblem;
      if (!smtp && (isSignInProblem(error) || isLostConnection(error))) {
        return { changedFolderIds: [...changed], refusedIds, error };
      }
      const wait = Math.min(15 * SECOND * 2 ** draft.attempts, 10 * MINUTE);
      store.delayDraft(draft.messageId, now + wait);
      log.warn(
        smtp ? 'A message waits for the server for outgoing mail' : 'A draft waits for another try',
        { account: accountId, attempt: draft.attempts + 1, waitMs: wait },
        smtp ? error.reason : error,
      );
    }
  }
  return { changedFolderIds: [...changed], refusedIds };
}

// When the next draft has its turn, or Infinity when the server has all of them.
export function nextDraftAt(ctx: DraftsContext, now: number): number {
  const next = ctx.store.nextDraftAt(ctx.accountId);
  if (next === null) return Infinity;
  if (next > now) return next;
  const waiting = ctx.store
    .listDueDrafts(ctx.accountId, now, ROUND_SIZE)
    .map((draft) => readyAt(ctx, draft));
  return Math.max(now, Math.min(...waiting));
}
