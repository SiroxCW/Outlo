import type { Address } from '@shared/api';
import { createLog } from '@shared/log';
import { GraphError, OfflineError, SignInNeededError, type GraphClient } from '../graph/client';
import type { AttachmentChange, DraftToSend, MailStore } from '../mail/store';
import { listAttachments } from './bodies';
import type { SendResult } from './operations';

const log = createLog('drafts');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
// Drafts saved in one step, one after the other.
const ROUND_SIZE = 5;
// Smaller files go up in one request. Larger ones go in parts, each a multiple of 320 KiB and
// below the 4 MB Microsoft takes at once.
const SMALL_FILE = 3 * 1024 * 1024;
const PART_SIZE = 12 * 320 * 1024;
// How the provider makes a draft that answers or forwards a message. It makes it part of the
// conversation, which a draft of its own would not be.
const ANSWER_PATHS = {
  reply: 'createReply',
  replyAll: 'createReplyAll',
  forward: 'createForward',
} as const;

interface Created {
  id: string;
}

// The fields of a draft as Graph takes them.
function toGraph(draft: DraftToSend) {
  const people = (list: Address[]) =>
    list.map((entry) => ({
      emailAddress: entry.name
        ? { name: entry.name, address: entry.address }
        : { address: entry.address },
    }));
  return {
    subject: draft.subject,
    body: {
      contentType: draft.body.contentType === 'text' ? 'Text' : 'HTML',
      content: draft.body.content,
    },
    toRecipients: people(draft.to),
    ccRecipients: people(draft.cc),
    bccRecipients: people(draft.bcc),
  };
}

const isGone = (error: unknown) => error instanceof GraphError && error.status === 404;
// The provider will not send the message as it is, like with a recipient it does not accept.
// Trying again would not change that. Waiting, time-outs and server trouble may pass.
const isRefusal = (error: unknown): error is GraphError =>
  error instanceof GraphError &&
  error.status >= 400 &&
  error.status < 500 &&
  ![401, 404, 408, 429].includes(error.status);

// The ID of a file that just arrived at the provider. The answer to the last part names it in an
// address of the older Outlook API, so it is looked up by its name among the files of the draft
// instead. Microsoft counts the size a little differently, so the name decides.
async function findUploaded(
  client: GraphClient,
  store: MailStore,
  draft: DraftToSend,
  change: Extract<AttachmentChange, { kind: 'upload' }>,
  location: string | null,
): Promise<string> {
  const known = new Set(store.knownAttachmentIds(draft.messageId));
  // A picture of the text is known by its content ID.
  const candidates = (await listAttachments(client, draft.remoteId!)).filter(
    (entry) =>
      !known.has(entry.remoteId!) &&
      (change.contentId === null
        ? entry.name === change.name
        : entry.isInline && entry.contentId === change.contentId),
  );
  const found =
    candidates.find((entry) => entry.size === change.size) ?? candidates[candidates.length - 1];
  const fromLocation = /attachments\('([^']+)'\)/i.exec(location ?? '')?.[1];
  const id = found?.remoteId ?? fromLocation;
  if (!id)
    throw new GraphError(0, 'NoAttachment', 'The uploaded file is not among the attachments');
  return id;
}

// A picture of the text is marked as such, with the ID the text shows it by.
const inline = (change: Extract<AttachmentChange, { kind: 'upload' }>) =>
  change.contentId === null ? {} : { isInline: true, contentId: change.contentId };

// Uploads the next part of a large file, after asking for a place to upload it to.
async function uploadPart(
  client: GraphClient,
  store: MailStore,
  draft: DraftToSend,
  change: Extract<AttachmentChange, { kind: 'upload' }>,
): Promise<number[]> {
  let { uploadUrl, offset } = change;
  if (!uploadUrl) {
    const path = `/me/messages/${encodeURIComponent(draft.remoteId!)}/attachments`;
    const session = await client.request<{ uploadUrl?: string }>(`${path}/createUploadSession`, {
      method: 'POST',
      body: {
        AttachmentItem: {
          attachmentType: 'file',
          name: change.name,
          size: change.size,
          contentType: change.contentType,
          ...inline(change),
        },
      },
    });
    if (!session.uploadUrl) {
      throw new GraphError(0, 'NoUploadUrl', 'The answer does not say where the file goes');
    }
    uploadUrl = session.uploadUrl;
    offset = 0;
    store.uploadStarted(change.id, uploadUrl);
  }
  const part = store.readAttachmentPart(change.id, offset, PART_SIZE);
  let answer: Awaited<ReturnType<GraphClient['uploadPart']>>;
  try {
    answer = await client.uploadPart(uploadUrl, part, offset, change.size);
  } catch (error) {
    // The place expired or lost track. The file starts again from the beginning.
    if (error instanceof GraphError && [401, 403, 404, 410, 416].includes(error.status)) {
      log.info('An upload starts again', { account: draft.accountId, status: error.status });
      store.uploadLost(change.id);
      return [];
    }
    throw error;
  }
  const end = offset + part.length;
  if (end < change.size && answer.location === null) {
    store.uploadProgressed(change.id, answer.next ?? end);
    return [];
  }
  const remoteId = await findUploaded(client, store, draft, change, answer.location);
  log.info('Uploaded an attachment', { account: draft.accountId, bytes: change.size, parts: true });
  return store.attachmentUploaded(change.id, remoteId);
}

// The next step with the files of a draft the provider has: compare the files a forward brought,
// remove one, or upload one or a part of it. Returns the folders whose content changed.
async function syncAttachments(
  client: GraphClient,
  store: MailStore,
  draft: DraftToSend,
): Promise<number[]> {
  const change = store.nextAttachmentChange(draft.messageId);
  if (!change || draft.remoteId === null) return [];
  const path = `/me/messages/${encodeURIComponent(draft.remoteId)}/attachments`;
  if (change.kind === 'compare') {
    const found = await listAttachments(client, draft.remoteId);
    return store.forwardAttachmentsArrived(draft.messageId, found);
  }
  if (change.kind === 'remove') {
    try {
      await client.request(`${path}/${encodeURIComponent(change.remoteId)}`, { method: 'DELETE' });
    } catch (error) {
      if (!isGone(error)) throw error;
    }
    store.attachmentRemoved(change.id);
    return [];
  }
  try {
    if (change.size >= SMALL_FILE) return await uploadPart(client, store, draft, change);
    const content = store.readAttachmentPart(change.id, 0, change.size);
    const made = await client.request<Created>(path, {
      method: 'POST',
      body: {
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: change.name,
        contentType: change.contentType,
        contentBytes: Buffer.from(content).toString('base64'),
        ...inline(change),
      },
    });
    log.info('Uploaded an attachment', { account: draft.accountId, bytes: change.size });
    return store.attachmentUploaded(change.id, made.id);
  } catch (error) {
    if (isGone(error)) {
      log.info('A draft is gone at the provider and is made again', { account: draft.accountId });
      store.draftGone(draft.messageId);
      return [];
    }
    if (isRefusal(error)) {
      log.warn('The provider refused an attachment', { account: draft.accountId }, error);
      return store.attachmentRefused(change.id, error.message);
    }
    throw error;
  }
}

// Brings one draft to the provider: makes it there if it is not there yet, then sets what the
// user wrote, then brings the files, one step at a time. Returns the folders whose content
// changed.
async function saveThere(
  client: GraphClient,
  store: MailStore,
  draft: DraftToSend,
): Promise<number[]> {
  const { accountId, messageId } = draft;
  if (draft.remoteId !== null && draft.version <= draft.savedVersion) {
    return syncAttachments(client, store, draft);
  }
  let current: DraftToSend | null = draft;
  if (draft.remoteId === null) {
    let answer: Created | undefined;
    if (draft.kind !== 'new' && draft.sourceRemoteId) {
      const source = encodeURIComponent(draft.sourceRemoteId);
      try {
        answer = await client.request<Created>(
          `/me/messages/${source}/${ANSWER_PATHS[draft.kind]}`,
          { method: 'POST', body: {} },
        );
      } catch (error) {
        if (!isGone(error)) throw error;
        log.info('The message a draft answers is gone. The draft is made on its own', {
          account: accountId,
        });
        store.forgetDraftSource(messageId);
      }
    }
    if (!answer) {
      const made = await client.request<Created>('/me/messages', {
        method: 'POST',
        body: toGraph(draft),
      });
      log.info('Made a draft at the provider', { account: accountId, kind: 'new' });
      // Thrown away meanwhile: the store sends the new draft to Deleted Items.
      if (store.draftCreated(accountId, messageId, made.id)) {
        store.draftSaved(messageId, draft.version);
      }
      return [];
    }
    log.info('Made a draft at the provider', { account: accountId, kind: draft.kind });
    if (!store.draftCreated(accountId, messageId, answer.id)) return [];
    // What the user wrote meanwhile goes along.
    current = store.getDraftToSend(messageId);
    if (!current?.remoteId) return [];
  }
  try {
    await client.request(`/me/messages/${encodeURIComponent(current.remoteId!)}`, {
      method: 'PATCH',
      body: toGraph(current),
    });
  } catch (error) {
    if (!isGone(error)) throw error;
    log.info('A draft is gone at the provider and is made again', { account: accountId });
    store.draftGone(messageId);
    return [];
  }
  store.draftSaved(messageId, current.version);
  return [];
}

// Whether a message the app asked to send, without hearing back, was sent. With immutable IDs
// the sent copy keeps the ID of the draft and is a draft no more. One that is gone altogether
// was sent and then deleted, more likely than deleted before it went: a second copy must not go.
async function wasSent(client: GraphClient, remoteId: string): Promise<boolean> {
  try {
    const found = await client.request<{ isDraft?: boolean }>(
      `/me/messages/${encodeURIComponent(remoteId)}?$select=isDraft`,
    );
    return found.isDraft === false;
  } catch (error) {
    if (isGone(error)) return true;
    throw error;
  }
}

// Sends a draft the user sent here: first the provider gets the latest version, then the
// request to send it. A draft is sent at most once. Returns the folders whose content changed;
// a message the provider refused goes to refused.
async function sendThere(
  client: GraphClient,
  store: MailStore,
  draft: DraftToSend,
  refused: number[],
): Promise<number[]> {
  const { accountId, messageId } = draft;
  const refuse = (reason: string) => {
    refused.push(messageId);
    return store.sendRefused(messageId, reason);
  };
  if (draft.sendAttempted && draft.remoteId !== null && (await wasSent(client, draft.remoteId))) {
    log.info('A message was sent before the answer was lost', { account: accountId });
    return store.draftSent(messageId);
  }
  const saved =
    draft.remoteId === null || draft.version > draft.savedVersion || draft.attachmentsDue
      ? await saveThere(client, store, draft)
      : [];
  // Made again, written in, files on their way or stopped meanwhile: the next round goes on.
  const current = store.getDraftToSend(messageId);
  if (
    !current?.sending ||
    current.remoteId === null ||
    current.version > current.savedVersion ||
    current.attachmentsDue
  ) {
    return saved;
  }
  if (current.refused) {
    log.warn('A message is not sent with an attachment the provider refused', {
      account: accountId,
    });
    return [...saved, ...refuse(`${current.refused.name}: ${current.refused.error}`)];
  }
  store.sendAttempted(messageId);
  try {
    await client.request(`/me/messages/${encodeURIComponent(current.remoteId)}/send`, {
      method: 'POST',
    });
  } catch (error) {
    if (isGone(error)) {
      log.info('A draft to send is gone at the provider and is made again', {
        account: accountId,
      });
      store.draftGone(messageId);
      return [];
    }
    if (isRefusal(error)) {
      log.warn('The provider refused to send a message', { account: accountId }, error);
      return refuse(error.message);
    }
    throw error;
  }
  log.info('Sent a message', { account: accountId, kind: draft.kind });
  return store.draftSent(messageId);
}

// Saves the drafts that are due at the provider, up to one round. Null when none is due.
// The text stays here whatever the provider answers: a draft is never undone like a change, it
// is tried again later.
export async function sendDrafts(
  client: GraphClient,
  store: MailStore,
  accountId: number,
  now: number,
): Promise<SendResult | null> {
  const due = store.listDueDrafts(accountId, now, ROUND_SIZE);
  if (due.length === 0) return null;
  const changed = new Set<number>();
  const refusedIds: number[] = [];
  for (const draft of due) {
    try {
      if (draft.sending) {
        for (const folderId of await sendThere(client, store, draft, refusedIds)) {
          changed.add(folderId);
        }
      } else {
        for (const folderId of await saveThere(client, store, draft)) changed.add(folderId);
      }
    } catch (error) {
      if (error instanceof OfflineError || error instanceof SignInNeededError) {
        return { changedFolderIds: [...changed], error, refusedIds };
      }
      const wait = Math.min(15 * SECOND * 2 ** draft.attempts, 10 * MINUTE);
      store.delayDraft(draft.messageId, now + wait);
      log.warn(
        'A draft waits for another try',
        { account: accountId, attempt: draft.attempts + 1, waitMs: wait },
        error,
      );
    }
  }
  return { changedFolderIds: [...changed], refusedIds };
}
