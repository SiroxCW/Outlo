import { createWriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ImapFlow } from 'imapflow';
import { MAX_PICTURE_SIZE } from '@shared/api';
import type { MailStore, StoredAttachment } from '../mail/store';
import {
  decodeImapRemoteId,
  isShown,
  joinTexts,
  planBody,
  previewOf,
  toAttachments,
  type FilePart,
} from './mapping';

// More text than this in one part is cut off. Mail that long is not written by people.
const MAX_TEXT_SIZE = 8 * 1024 * 1024;

export class MessageGoneError extends Error {
  constructor() {
    super('The message is no longer on the server');
  }
}

async function collect(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

// The parts of a message the server reports, for the mailbox that is open.
async function planOf(client: ImapFlow, uid: number) {
  const found = await client.fetchOne(String(uid), { bodyStructure: true }, { uid: true });
  if (!found || !found.bodyStructure) throw new MessageGoneError();
  return planBody(found.bodyStructure);
}

// Fetches the text of a message and the list of its files, and stores them. Only the parts
// with text and the pictures the text shows are fetched, not the files attached to it.
export async function fetchBody(
  client: ImapFlow,
  store: MailStore,
  messageId: number,
  remoteId: string,
): Promise<void> {
  const decoded = decodeImapRemoteId(remoteId);
  if (!decoded) return;
  const lock = await client.getMailboxLock(decoded.folderPath);
  try {
    const uid = String(decoded.uid);
    const plan = await planOf(client, decoded.uid);
    const texts: { html: boolean; content: string }[] = [];
    for (const text of plan.texts) {
      // The server's text arrives decoded, in UTF-8.
      const found = await client.download(uid, text.part, { uid: true, maxBytes: MAX_TEXT_SIZE });
      if (!found.content) throw new MessageGoneError();
      texts.push({ html: text.html, content: (await collect(found.content)).toString('utf8') });
    }
    const body = joinTexts(texts);
    const attachments = toAttachments(plan.files, body);
    const pictures = plan.files.filter(
      (file) => isShown(file, body) && file.size <= MAX_PICTURE_SIZE,
    );
    if (pictures.length > 0) {
      const contents = await client.downloadMany(
        uid,
        pictures.map((file) => file.part),
        { uid: true, maxBytes: MAX_PICTURE_SIZE },
      );
      for (const picture of pictures) {
        const content = contents[picture.part]?.content;
        const entry = attachments.find((file) => file.remoteId === picture.part);
        if (content && entry) entry.content = new Uint8Array(content);
      }
    }
    store.saveBody(messageId, body, attachments);
    store.setPreviewIfEmpty(messageId, previewOf(body));
  } finally {
    lock.release();
  }
}

// The part of a message that holds this file. The number of the part is known from when the
// text was fetched. A message stored by an earlier version has another kind of number, and one
// written again has other parts, so the name decides when the number does not fit.
function findFile(files: FilePart[], attachment: StoredAttachment): FilePart | undefined {
  return (
    files.find((file) => file.part === attachment.remoteId && file.name === attachment.name) ??
    files.find((file) => file.name === attachment.name && file.size === attachment.size) ??
    files.find((file) => file.name === attachment.name)
  );
}

// Opens the content of a file of a message at the server. The mailbox stays locked until done
// was called.
async function openFile(
  client: ImapFlow,
  attachment: StoredAttachment,
): Promise<{ content: Readable; done(): void }> {
  const decoded = attachment.messageRemoteId
    ? decodeImapRemoteId(attachment.messageRemoteId)
    : null;
  if (!decoded) throw new Error('This attachment has no content that could be saved');
  const lock = await client.getMailboxLock(decoded.folderPath);
  try {
    const file = findFile((await planOf(client, decoded.uid)).files, attachment);
    if (!file) throw new Error('The attachment was not found in the message');
    // As a file, a text keeps the form it was sent in.
    const found = await client.download(String(decoded.uid), file.part, {
      uid: true,
      decodeText: false,
    });
    if (!found.content) throw new MessageGoneError();
    return { content: found.content, done: () => lock.release() };
  } catch (error) {
    lock.release();
    throw error;
  }
}

// Fetches a file of a message from the server and writes it to a file.
export async function downloadAttachment(
  client: ImapFlow,
  attachment: StoredAttachment,
  path: string,
): Promise<void> {
  const file = await openFile(client, attachment);
  try {
    await pipeline(file.content, createWriteStream(path, { mode: 0o600 }));
  } catch (error) {
    // Half a file is worse than none.
    await rm(path, { force: true });
    throw error;
  } finally {
    file.done();
  }
}

// Fetches a file of a message from the server into memory, to send it along with a draft.
export async function readAttachment(
  client: ImapFlow,
  attachment: StoredAttachment,
): Promise<Buffer> {
  const file = await openFile(client, attachment);
  try {
    return await collect(file.content);
  } finally {
    file.done();
  }
}
