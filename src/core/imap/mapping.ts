import type {
  FetchMessageObject,
  ListResponse,
  MessageAddressObject,
  MessageEnvelopeObject,
  MessageStructureObject,
} from 'imapflow';
import { simpleParser } from 'mailparser';
import { MAX_PICTURE_SIZE, type Address, type FolderRole, type MessageBody } from '@shared/api';
import type { RemoteMessage } from '../graph/mapping';
import { INLINE_IMAGE_TYPES, type NewAttachment, type RemoteFolder } from '../mail/store';
import { htmlToText } from '../mail/text';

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

export function toRemoteMessage(
  folderPath: string,
  uidValidity: string,
  role: FolderRole | null,
  msg: FetchMessageObject,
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
      categories: [],
    },
  };
}

function cleanCid(cid: string | undefined): string | null {
  const cleaned = cid?.trim().replace(/^<|>$/g, '');
  return cleaned || null;
}

export async function parseImapBody(raw: Buffer): Promise<{
  body: MessageBody;
  attachments: NewAttachment[];
  preview: string;
}> {
  const parsed = await simpleParser(raw);
  const hasHtml = typeof parsed.html === 'string' && parsed.html.trim().length > 0;
  const body: MessageBody = hasHtml
    ? { contentType: 'html', content: parsed.html as string }
    : { contentType: 'text', content: parsed.text ?? '' };

  const previewSource = parsed.text || (hasHtml ? htmlToText(body.content) : '');
  const preview = previewSource.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_LENGTH);

  const attachments: NewAttachment[] = parsed.attachments.map((att, index) => {
    const contentId = cleanCid(att.cid ?? att.contentId);
    const contentType = att.contentType || 'application/octet-stream';
    const isInline = Boolean(
      att.related || (att.contentDisposition === 'inline' && contentId !== null),
    );
    const size = att.size ?? att.content.length;
    const keepInline =
      body.contentType === 'html' &&
      contentId !== null &&
      body.content.includes(`cid:${contentId}`) &&
      INLINE_IMAGE_TYPES.test(contentType) &&
      size <= MAX_PICTURE_SIZE;

    return {
      remoteId: String(index),
      name: att.filename || 'attachment',
      contentType,
      size,
      isInline,
      contentId,
      content: keepInline ? new Uint8Array(att.content) : undefined,
    };
  });

  return { body, attachments, preview };
}
