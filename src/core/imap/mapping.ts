import type {
  FetchMessageObject,
  ListResponse,
  MessageAddressObject,
  MessageEnvelopeObject,
  MessageStructureObject,
} from 'imapflow';
import type { Address, FolderRole, MessageBody } from '@shared/api';
import { htmlToPlainText, plainTextToHtml } from '@shared/plain-text';
import type { RemoteMessage } from '../graph/mapping';
import { INLINE_IMAGE_TYPES, type NewAttachment, type RemoteFolder } from '../mail/store';
import type { RemoteCategory } from '../sync/categories';

const PREVIEW_LENGTH = 255;

const ROLE_ORDER: FolderRole[] = ['inbox', 'drafts', 'sent', 'deleted', 'junk', 'archive'];

const SPECIAL_USE_ROLES: Record<string, FolderRole> = {
  '\\Inbox': 'inbox',
  '\\Drafts': 'drafts',
  '\\Sent': 'sent',
  '\\Trash': 'deleted',
  '\\Junk': 'junk',
  '\\Archive': 'archive',
};

const NAME_ROLE_FALLBACKS: [RegExp, FolderRole][] = [
  [/^(drafts?|entw[uü]rfe)$/i, 'drafts'],
  [/^(sent|sent items|sent messages|sent mail|gesendet|gesendete( elemente| objekte)?)$/i, 'sent'],
  [
    /^(trash|deleted|deleted items|deleted messages|bin|papierkorb|gel[oö]scht(e elemente)?)$/i,
    'deleted',
  ],
  [/^(junk|spam|junk e-?mail|bulk mail)$/i, 'junk'],
  [/^(archives?|archiv)$/i, 'archive'],
];

// Encodes (folderPath, uidValidity, uid) into a unique per-account message remote_id.
export function encodeImapRemoteId(folderPath: string, uidValidity: string, uid: number): string {
  return `${encodeURIComponent(folderPath)}:${uidValidity}:${uid}`;
}

export function decodeImapRemoteId(
  remoteId: string,
): { folderPath: string; uidValidity: string; uid: number } | null {
  const parts = remoteId.split(':');
  if (parts.length !== 3) return null;
  const uid = Number(parts[2]);
  if (!Number.isInteger(uid) || uid <= 0 || !parts[1]) return null;
  try {
    return { folderPath: decodeURIComponent(parts[0]!), uidValidity: parts[1], uid };
  } catch {
    return null;
  }
}

// To do: Google has a folder with all mail (special use "\\All"), in which every message of the
// other folders is a second time. Here it is a folder like any other, so its mail comes up
// twice in a search and in a conversation. It cannot simply be left out: mail archived at
// Google is in that folder only. The same message has to be known by its ID at Google
// (emailId of a fetched message) and shown once.
export function toRemoteFolders(mailboxes: ListResponse[]): RemoteFolder[] {
  const selectable = mailboxes.filter(
    (entry) => !entry.flags?.has('\\Noselect') && !entry.flags?.has('\\NonExistent'),
  );
  const paths = new Set(selectable.map((entry) => entry.path));
  const roles = new Map<string, FolderRole>();
  const usedRoles = new Set<FolderRole>();

  // First pass: authoritative SPECIAL-USE and INBOX path.
  for (const box of selectable) {
    let role: FolderRole | undefined;
    if (box.path.toUpperCase() === 'INBOX' || box.specialUse === '\\Inbox') role = 'inbox';
    else if (box.specialUse) role = SPECIAL_USE_ROLES[box.specialUse];
    if (role && !usedRoles.has(role)) {
      roles.set(box.path, role);
      usedRoles.add(role);
    }
  }

  // Second pass: name fallback for servers without SPECIAL-USE.
  for (const box of selectable) {
    if (roles.has(box.path)) continue;
    const match = NAME_ROLE_FALLBACKS.find(([pattern]) => pattern.test(box.name.trim()));
    if (match && !usedRoles.has(match[1])) {
      roles.set(box.path, match[1]);
      usedRoles.add(match[1]);
    }
  }

  const rank = (box: ListResponse) => {
    const role = roles.get(box.path);
    return role ? ROLE_ORDER.indexOf(role) : ROLE_ORDER.length;
  };
  const sorted = [...selectable].sort(
    (a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
  );

  const result: RemoteFolder[] = [];
  const visit = (parentPath: string | null) => {
    for (const box of sorted) {
      const parent = box.parentPath && paths.has(box.parentPath) ? box.parentPath : null;
      if (parent !== parentPath) continue;
      const role = roles.get(box.path) ?? null;
      const name = role === 'inbox' && box.name.toUpperCase() === 'INBOX' ? 'Inbox' : box.name;
      result.push({
        remoteId: box.path,
        parentRemoteId: parent,
        name,
        role,
        sortOrder: result.length,
        totalCount: box.status?.messages ?? 0,
        unreadCount: box.status?.unseen ?? 0,
      });
      visit(box.path);
    }
  };
  visit(null);
  return result;
}

function mapAddress(entry: MessageAddressObject | undefined): Address {
  return {
    name: entry?.name ?? '',
    address: entry?.address ?? '',
  };
}

function mapAddresses(list: MessageAddressObject[] | undefined): Address[] {
  return (list ?? []).filter((entry) => entry.address).map(mapAddress);
}

export function hasAttachmentsInStructure(node: MessageStructureObject | undefined): boolean {
  if (!node) return false;
  if (node.childNodes && node.childNodes.length > 0) {
    return node.childNodes.some((child) => hasAttachmentsInStructure(child));
  }
  const disposition = node.disposition?.toLowerCase();
  if (disposition === 'attachment') return true;
  if (disposition === 'inline' && node.id) return false;
  const filename = node.dispositionParameters?.filename ?? node.parameters?.name;
  const type = node.type.toLowerCase();
  return Boolean(filename && type !== 'text/plain' && type !== 'text/html');
}

export function extractThreadId(
  headers: Buffer | undefined,
  envelope: MessageEnvelopeObject | undefined,
  gmThreadId?: string,
): string | null {
  if (gmThreadId) return `gm:${gmThreadId}`;
  if (headers) {
    const raw = headers.toString('utf8').replace(/\r?\n[ \t]+/g, ' ');
    const refMatch = /^references:\s*(.+)$/im.exec(raw);
    if (refMatch) {
      const firstId = /<([^>\s]+)>/.exec(refMatch[1]!);
      if (firstId) return firstId[1]!;
    }
    const replyMatch = /^in-reply-to:\s*(.+)$/im.exec(raw);
    if (replyMatch) {
      const firstId = /<([^>\s]+)>/.exec(replyMatch[1]!);
      if (firstId) return firstId[1]!;
    }
  }
  const inReplyTo = envelope?.inReplyTo?.trim().replace(/^<|>$/g, '');
  if (inReplyTo) return inReplyTo;
  const messageId = envelope?.messageId?.trim().replace(/^<|>$/g, '');
  return messageId || null;
}

function parseDate(value: Date | string | undefined): number | undefined {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : undefined;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

// A mail server has no list of categories. So every account on one gets the same list: the six
// colours Outlook gives a new mailbox.
export const IMAP_CATEGORIES: RemoteCategory[] = [
  { name: 'Blue category', color: 'preset7' },
  { name: 'Green category', color: 'preset4' },
  { name: 'Orange category', color: 'preset1' },
  { name: 'Purple category', color: 'preset8' },
  { name: 'Red category', color: 'preset0' },
  { name: 'Yellow category', color: 'preset3' },
];

// The server keeps a category as a keyword on the message. Five of the colours use the keywords
// that Thunderbird and other mail programs have for their coloured labels, so a label set
// there shows here, and the other way round.
const LABEL_KEYWORDS: Record<string, string> = {
  'red category': '$label1',
  'orange category': '$label2',
  'green category': '$label3',
  'blue category': '$label4',
  'purple category': '$label5',
};

// The keyword of a category. A keyword has no spaces and only plain letters, digits and a few
// signs, so everything else is written as the number of its bytes.
export function keywordOf(category: string): string {
  const label = LABEL_KEYWORDS[category.trim().toLowerCase()];
  if (label) return label;
  let keyword = '';
  for (const byte of Buffer.from(category.trim(), 'utf8')) {
    const sign = String.fromCharCode(byte);
    if (/[A-Za-z0-9.-]/.test(sign)) keyword += sign;
    else if (sign === ' ') keyword += '_';
    else keyword += `=${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return keyword;
}

// The categories of an account that a message has, by its keywords. The server does not tell
// upper and lower case apart in a keyword.
export function categoriesOf(flags: Set<string> | undefined, categories: string[]): string[] {
  if (!flags || flags.size === 0 || categories.length === 0) return [];
  const keywords = new Set([...flags].map((flag) => flag.toLowerCase()));
  return categories.filter((name) => keywords.has(keywordOf(name).toLowerCase()));
}

// Whether a folder keeps keywords. Where it does not, categories stay on this computer.
export function keepsKeywords(mailbox: { permanentFlags?: Set<string> | undefined }): boolean {
  return !mailbox.permanentFlags || mailbox.permanentFlags.has('\\*');
}

// The header of a message as the store takes it. The categories are those of the account, to
// find the ones the message has.
export function toRemoteMessage(
  folderPath: string,
  uidValidity: string,
  role: FolderRole | null,
  msg: FetchMessageObject,
  categories: string[] = [],
): RemoteMessage {
  const envelope = msg.envelope;
  const fromEntry = envelope?.from?.[0] ?? envelope?.sender?.[0];
  const flags = msg.flags ?? new Set<string>();
  const receivedAt = parseDate(msg.internalDate) ?? parseDate(envelope?.date) ?? Date.now();
  return {
    remoteId: encodeImapRemoteId(folderPath, uidValidity, msg.uid),
    fields: {
      conversationId: extractThreadId(msg.headers, envelope, msg.threadId),
      subject: envelope?.subject ?? '',
      from: mapAddress(fromEntry),
      to: mapAddresses(envelope?.to),
      cc: mapAddresses(envelope?.cc),
      bcc: mapAddresses(envelope?.bcc),
      receivedAt,
      isRead: flags.has('\\Seen'),
      isFlagged: flags.has('\\Flagged'),
      isFocused: true,
      hasAttachments: hasAttachmentsInStructure(msg.bodyStructure),
      importance: 'normal',
      isDraft: flags.has('\\Draft') || role === 'drafts',
      categories: categoriesOf(flags, categories),
    },
  };
}

// A part of a message that is text to read.
export interface TextPart {
  part: string;
  html: boolean;
}

// A part that is a file: an attachment, or a picture the text shows.
export interface FilePart {
  part: string;
  name: string;
  contentType: string;
  // The size of the file itself, estimated from the size it has on its way.
  size: number;
  contentId: string | null;
  // Sent as an attachment, even if it has a content ID.
  attached: boolean;
}

export interface BodyPlan {
  texts: TextPart[];
  files: FilePart[];
}

function cleanContentId(id: string | undefined): string | null {
  const cleaned = id?.trim().replace(/^<|>$/g, '');
  return cleaned || null;
}

// Base64 carries 57 bytes in a line of 76 characters and a line break.
function decodedSize(node: MessageStructureObject): number {
  const size = node.size ?? 0;
  return node.encoding?.toLowerCase() === 'base64' ? Math.round((size * 57) / 78) : size;
}

function fileName(node: MessageStructureObject, type: string): string {
  const given = node.dispositionParameters?.filename ?? node.parameters?.name;
  if (given?.trim()) return given.trim();
  if (type === 'message/rfc822') return `${node.envelope?.subject?.trim() || 'message'}.eml`;
  return 'attachment';
}

function planNode(node: MessageStructureObject): BodyPlan {
  const type = node.type.toLowerCase();
  const children = node.childNodes ?? [];
  if (type.startsWith('multipart/') && children.length > 0) {
    const plans = children.map(planNode);
    const files = plans.flatMap((plan) => plan.files);
    if (type !== 'multipart/alternative') return { texts: plans.flatMap((p) => p.texts), files };
    // The same text in several forms: the last one with HTML, else the last one with text.
    const best =
      plans.findLast((plan) => plan.texts.some((text) => text.html)) ??
      plans.findLast((plan) => plan.texts.length > 0);
    return { texts: best?.texts ?? [], files };
  }
  // A part of a message that stands alone is numbered 1.
  const part = node.part ?? '1';
  const disposition = node.disposition?.toLowerCase();
  const named = Boolean(node.dispositionParameters?.filename ?? node.parameters?.name);
  const isText = type === 'text/plain' || type === 'text/html';
  if (isText && disposition !== 'attachment' && !(named && disposition !== 'inline')) {
    return { texts: [{ part, html: type === 'text/html' }], files: [] };
  }
  return {
    texts: [],
    files: [
      {
        part,
        name: fileName(node, type),
        contentType: type,
        size: decodedSize(node),
        contentId: cleanContentId(node.id),
        attached: disposition === 'attachment',
      },
    ],
  };
}

// What to fetch of a message to read it, from the structure the server reports: the parts with
// its text, and its files. A message inside a message is a file.
export function planBody(structure: MessageStructureObject): BodyPlan {
  return planNode(structure);
}

// The text of a message from its parts. Plain parts next to HTML ones, like the footer of a
// mailing list, become HTML as well.
export function joinTexts(parts: { html: boolean; content: string }[]): MessageBody {
  if (!parts.some((entry) => entry.html)) {
    return { contentType: 'text', content: parts.map((entry) => entry.content).join('\n') };
  }
  const html = parts.map((entry) => (entry.html ? entry.content : plainTextToHtml(entry.content)));
  return { contentType: 'html', content: html.join('<br>') };
}

// The files of a message as the store keeps them. A picture counts as part of the text when
// the text shows it by its content ID.
export function toAttachments(files: FilePart[], body: MessageBody): NewAttachment[] {
  return files.map((file) => ({
    remoteId: file.part,
    name: file.name,
    contentType: file.contentType,
    size: file.size,
    isInline: isShown(file, body),
    contentId: file.contentId,
  }));
}

// Whether the text shows this file as a picture.
export function isShown(file: FilePart, body: MessageBody): boolean {
  return (
    !file.attached &&
    file.contentId !== null &&
    body.contentType === 'html' &&
    INLINE_IMAGE_TYPES.test(file.contentType) &&
    body.content.includes(`cid:${file.contentId}`)
  );
}

// The start of the text, for the list of messages. The addresses of links are left out.
export function previewOf(body: MessageBody): string {
  const text =
    body.contentType === 'html'
      ? htmlToPlainText(body.content).replace(/\s*<(?:https?|mailto):[^<>\s]*>/g, '')
      : body.content;
  return text.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_LENGTH);
}
