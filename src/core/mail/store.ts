import type { SQLInputValue, StatementSync } from 'node:sqlite';
import type {
  Account,
  Address,
  Attachment,
  Category,
  CategoryColor,
  ConversationSummary,
  Draft,
  DraftAttachment,
  DraftContent,
  DraftKind,
  Folder,
  FolderRole,
  Importance,
  InlineImage,
  ListEntry,
  ListFilter,
  ListOptions,
  MailtoDraft,
  Message,
  MessageBody,
  MessageFilter,
  MessagePage,
  MessageSort,
  MessageSummary,
  NewFile,
  ResponseKind,
  Signature,
  SortField,
} from '@shared/api';
import { MAX_CATEGORIES, MAX_CONVERSATION_SIZE, MAX_SIGNATURES, PICTURE_TYPES } from '@shared/api';
import { transaction, type Database } from '../db/database';
import { categoryNames, type RemoteMessage } from '../graph/mapping';
import type { RemoteCategory } from '../sync/categories';
import { htmlToPlainText, plainTextToHtml } from '@shared/plain-text';
import {
  buildQuote,
  convertDraft,
  draftBody,
  draftPreview,
  responseRecipients,
  responseSubject,
  splitDraftBody,
} from './compose';
import { toFtsTerms } from './fts-query';
import { bodyText } from './text';

type Row = Record<string, unknown>;

const IMPORTANCE: Importance[] = ['low', 'normal', 'high'];

// Picture types that are shown inside the text of a message. No SVG: it can carry scripts.
export const INLINE_IMAGE_TYPES = PICTURE_TYPES;

// Changes the user can make to a message. Read and flag set a column, a move sets the folder,
// categories the list of category names.
export type OperationKind = 'read' | 'flag' | 'move' | 'categories';
type FieldKind = 'read' | 'flag';
const CHANGE_COLUMNS: Record<FieldKind, string> = { read: 'is_read', flag: 'is_flagged' };
// True or false for read and flag, the provider's ID of a folder for a move, the names as a JSON
// array for categories.
export type OperationValue = boolean | string;

// Category names as stored, or none where the text is not such a list.
export function parseCategories(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  try {
    const list: unknown = JSON.parse(value);
    return Array.isArray(list) ? categoryNames(list) : [];
  } catch {
    return [];
  }
}

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

// The same categories, in any order.
function sameCategories(a: OperationValue, b: OperationValue): boolean {
  const names = (value: OperationValue) =>
    parseCategories(value)
      .map((name) => name.toLowerCase())
      .sort()
      .join('\n');
  return names(a) === names(b);
}
interface WaitingChange {
  value: OperationValue;
  before: OperationValue;
}
type WaitingChanges = Partial<Record<OperationKind, WaitingChange>>;

// Senders one cannot write back to, by the part of their address before the "@".
const NO_REPLY = `(substr(address, 1, instr(address, '@') - 1) GLOB 'no*reply*'
  OR substr(address, 1, instr(address, '@') - 1) GLOB 'do*not*reply*'
  OR substr(address, 1, instr(address, '@') - 1) IN ('mailer-daemon', 'postmaster'))`;
const MONTH = 30 * 24 * 60 * 60 * 1000;

// Above a signature in a new draft: the line to write on and an empty one, as in Outlook.
export const SIGNATURE_GAP = '<p></p><p></p>';

// A draft that does not wait in the Outbox to be sent.
const IS_DRAFT = `(m.is_draft = 1 AND NOT EXISTS (SELECT 1 FROM drafts d
  WHERE d.message_id = m.id AND d.send_requested_at IS NOT NULL))`;

const SUMMARY_COLUMNS = `
  m.id, m.account_id, m.folder_id, m.thread_id, m.subject, m.preview, m.from_name,
  m.from_address, m.to_recipients, m.received_at, m.is_read, m.is_flagged, m.is_focused,
  m.has_attachments, m.importance, ${IS_DRAFT} AS is_draft, m.categories`;

export interface NewFolder {
  accountId: number;
  parentId: number | null;
  name: string;
  role: FolderRole | null;
  sortOrder: number;
  isFavorite: boolean;
}

export interface NewMessage {
  accountId: number;
  folderId: number;
  threadId: number | null;
  subject: string;
  preview: string;
  from: Address;
  to: Address[];
  cc: Address[];
  receivedAt: number;
  isRead: boolean;
  isFlagged: boolean;
  isFocused: boolean;
  hasAttachments: boolean;
  importance: Importance;
  isDraft?: boolean;
  categories?: string[];
}

// A folder as the provider reports it. The list given to saveRemoteFolders is always complete.
export interface RemoteFolder {
  remoteId: string;
  parentRemoteId: string | null;
  name: string;
  role: FolderRole | null;
  sortOrder: number;
  totalCount: number;
  unreadCount: number;
}

export interface SyncFolder {
  id: number;
  remoteId: string;
  role: FolderRole | null;
  syncLink: string | null;
  // 0: nothing waiting, 1: a round from the start is running, 2: a round of changes is running.
  syncPending: number;
  syncRound: number;
}

export interface NewAttachment {
  name: string;
  contentType: string;
  size: number;
  isInline: boolean;
  remoteId?: string;
  contentId?: string | null;
  // Only for pictures inside the text. They are stored with the message.
  content?: Uint8Array;
}

// A change that waits for the provider.
export interface Operation {
  id: number;
  accountId: number;
  kind: string;
  remoteId: string | null;
  // As stored, so a newer change that came in while this one was on its way can be told apart.
  data: string;
  value: OperationValue;
  // What the provider had before, which comes back here when it refuses the change.
  before: OperationValue;
  attempts: number;
}

// An attachment change that waits for the provider: a file to upload, one to remove there, or,
// once the provider has made a forward, the attachments it brought to compare with.
const ATTACHMENT_DUE = `(a.pending = 'upload' OR (a.pending = 'remove' AND a.remote_id IS NOT NULL)
  OR (a.pending IN ('inherited', 'remove') AND a.remote_id IS NULL
    AND (SELECT remote_id FROM messages WHERE id = a.message_id) IS NOT NULL))`;

// A draft the provider does not have as it is here: a newer version, an attachment change, or
// the wish to send it.
const DRAFT_DUE = `(d.version > d.saved_version OR d.send_requested_at IS NOT NULL
  OR EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = d.message_id AND ${ATTACHMENT_DUE}))`;

// A draft as it goes to the provider.
export interface DraftToSend {
  messageId: number;
  accountId: number;
  remoteId: string | null;
  kind: DraftKind;
  sourceRemoteId: string | null;
  version: number;
  savedVersion: number;
  attempts: number;
  // The user asked to send it, and whether a request to send it already left.
  sending: boolean;
  // When the user asked to send it. The same for every try to send it.
  sendRequestedAt: number | null;
  sendAttempted: boolean;
  subject: string;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  body: MessageBody;
  // Attachment changes the provider does not have yet. It is not sent before it has them.
  attachmentsDue: boolean;
  // An attachment the provider would not take. The draft is not sent with it.
  refused: { name: string; error: string } | null;
}

// The next attachment change for the provider: compare the attachments of a forward it made,
// remove one there, or upload one, in parts when it is large.
export type AttachmentChange =
  | { kind: 'compare' }
  | { kind: 'remove'; id: number; remoteId: string }
  | {
      kind: 'upload';
      id: number;
      name: string;
      contentType: string;
      size: number;
      uploadUrl: string | null;
      offset: number;
      // Set for a picture of the text, which the text shows by this ID.
      contentId: string | null;
    };

// What is needed to fetch an attachment from its provider or to write it to a file.
export interface StoredAttachment {
  name: string;
  contentType: string;
  size: number;
  accountId: number;
  remoteId: string | null;
  messageRemoteId: string | null;
  content: Uint8Array | null;
}

function toAccount(row: Row): Account {
  return {
    id: row.id as number,
    provider: row.provider as string,
    email: row.email as string,
    displayName: row.display_name as string,
  };
}

function toFolder(row: Row): Folder {
  return {
    id: row.id as number,
    accountId: row.account_id as number,
    parentId: row.parent_id as number | null,
    name: row.name as string,
    role: row.role as FolderRole | null,
    isFavorite: row.is_favorite === 1,
    totalCount: row.total_count as number,
    unreadCount: row.unread_count as number,
  };
}

function toSummary(row: Row): MessageSummary {
  return {
    id: row.id as number,
    accountId: row.account_id as number,
    folderId: row.folder_id as number,
    threadId: row.thread_id as number | null,
    subject: row.subject as string,
    preview: row.preview as string,
    from: { name: row.from_name as string, address: row.from_address as string },
    to: JSON.parse(row.to_recipients as string) as Address[],
    receivedAt: row.received_at as number,
    isRead: row.is_read === 1,
    isFlagged: row.is_flagged === 1,
    isFocused: row.is_focused === 1,
    hasAttachments: row.has_attachments === 1,
    importance: IMPORTANCE[row.importance as number] ?? 'normal',
    isDraft: row.is_draft === 1,
    categories: parseCategories(row.categories),
  };
}

function toOperation(row: Row): Operation {
  const data = JSON.parse(row.data as string) as { value?: unknown; before?: unknown };
  const known = (entry: unknown): OperationValue =>
    typeof entry === 'boolean' || typeof entry === 'string' ? entry : false;
  return {
    id: row.id as number,
    accountId: row.account_id as number,
    kind: row.kind as string,
    remoteId: row.remote_id as string | null,
    data: row.data as string,
    value: known(data.value),
    before: known(data.before),
    attempts: row.attempts as number,
  };
}

// A picture of a text, for showing it: only kinds every mail program shows inside a text.
function toInlineImage(row: Row): InlineImage | null {
  const type = row.content_type as string;
  if (!row.content || !row.content_id || !INLINE_IMAGE_TYPES.test(type)) return null;
  const base64 = Buffer.from(row.content as Uint8Array).toString('base64');
  return {
    contentId: row.content_id as string,
    dataUrl: `data:${type.toLowerCase()};base64,${base64}`,
  };
}

// The content IDs a text shows pictures by, in "cid:" addresses.
function usedContentIds(html: string): Set<string> {
  const used = new Set<string>();
  for (const match of html.matchAll(/\bsrc\s*=\s*["']?cid:([^"'\s>]+)/gi)) {
    try {
      used.add(decodeURIComponent(match[1]!));
    } catch {
      used.add(match[1]!);
    }
  }
  return used;
}

function toAttachment(row: Row): Attachment {
  return {
    id: row.id as number,
    name: row.name as string,
    contentType: row.content_type as string,
    size: row.size as number,
    isInline: row.is_inline === 1,
    contentId: row.content_id as string | null,
  };
}

// The conditions of the Filter menu, for the messages table under the given name. "To me" means
// on the To line; a copy (Cc) does not count.
const SHOW: Record<ListFilter, ((table: string) => string) | null> = {
  all: null,
  unread: (table) => `${table}.is_read = 0`,
  flagged: (table) => `${table}.is_flagged = 1`,
  hasFiles: (table) => `${table}.has_attachments = 1`,
  toMe: (table) => `EXISTS (
    SELECT 1 FROM json_each(${table}.to_recipients) r JOIN accounts a ON a.id = ${table}.account_id
    WHERE lower(json_extract(r.value, '$.address')) = lower(a.email))`,
};

const MAX_SENDERS = 5;

// What a list sorted by a field is grouped by. The list is ordered by the same expression, so
// the groups and the list agree. Case does not split a group.
export const GROUP_KEYS: Record<Exclude<SortField, 'date'>, string> = {
  from: "(CASE WHEN m.from_name <> '' THEN m.from_name ELSE m.from_address END) COLLATE NOCASE",
  subject: 'm.subject COLLATE NOCASE',
  importance: 'm.importance',
  flag: 'm.is_flagged',
};

function groupsConversations(options: ListOptions): boolean {
  return options.conversations === true && (options.sort?.field ?? 'date') === 'date';
}

// Whether a message of the table under the given name passes the tab and the filter.
function passes(
  table: string,
  filter: MessageFilter,
  options: ListOptions,
): { condition: string; params: SQLInputValue[] } {
  const parts = ['1'];
  const params: SQLInputValue[] = [];
  if (filter !== 'all') parts.push(`${table}.is_focused = ${filter === 'focused' ? 1 : 0}`);
  const condition = SHOW[options.show ?? 'all']?.(table);
  if (condition && options.keepId !== undefined) {
    parts.push(`(${condition} OR ${table}.id = ?)`);
    params.push(options.keepId);
  } else if (condition) {
    parts.push(condition);
  }
  return { condition: parts.join(' AND '), params };
}

// Which messages of a folder (or of every folder with a role) a list shows. Only fixed parts of
// SQL are put together here; every value is a parameter.
function listWhere(
  folder: number | FolderRole,
  filter: MessageFilter,
  options: ListOptions,
): { where: string; params: SQLInputValue[] } {
  const own = passes('m', filter, options);
  const inFolder =
    typeof folder === 'number'
      ? 'm.folder_id = ?'
      : 'm.folder_id IN (SELECT id FROM folders WHERE role = ?)';
  const parts = [inFolder, own.condition];
  const params: SQLInputValue[] = [folder, ...own.params];
  if (groupsConversations(options)) {
    // A conversation shows as its newest message in the folder that passes the filter.
    const newer = passes('n', filter, options);
    parts.push(`(m.thread_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM messages n WHERE n.folder_id = m.folder_id AND n.thread_id = m.thread_id
        AND (n.received_at > m.received_at OR (n.received_at = m.received_at AND n.id > m.id))
        AND ${newer.condition}))`);
    params.push(...newer.params);
  }
  return { where: parts.join(' AND '), params };
}

function orderBy(sort: MessageSort | undefined): string {
  const field = sort?.field ?? 'date';
  const direction = sort?.descending === false ? 'ASC' : 'DESC';
  if (field === 'date') return `m.received_at ${direction}, m.id ${direction}`;
  // Inside a group the newest message comes first, whichever way the groups run.
  return `${GROUP_KEYS[field]} ${direction}, m.received_at DESC, m.id DESC`;
}

function groupValue(field: SortField, value: unknown): string {
  if (field === 'importance') return IMPORTANCE[value as number] ?? 'normal';
  if (field === 'flag') return value === 1 ? 'flagged' : 'unflagged';
  return String(value);
}

// All reads and writes of mail data go through this class. Statements are prepared once.
export class MailStore {
  private readonly statements = new Map<string, StatementSync>();
  // Changes on their way to the provider right now.
  private readonly sending = new Set<number>();

  constructor(private readonly db: Database) {}

  private sql(text: string): StatementSync {
    let statement = this.statements.get(text);
    if (!statement) {
      statement = this.db.prepare(text);
      this.statements.set(text, statement);
    }
    return statement;
  }

  transaction<Result>(run: () => Result): Result {
    return transaction(this.db, run);
  }

  // Queries

  listAccounts(): Account[] {
    return this.sql('SELECT * FROM accounts ORDER BY sort_order, id').all().map(toAccount);
  }

  getAccount(id: number): Account | null {
    const row = this.sql('SELECT * FROM accounts WHERE id = ?').get(id);
    return row ? toAccount(row) : null;
  }

  listFolders(): Folder[] {
    return this.sql('SELECT * FROM folders ORDER BY account_id, sort_order, id')
      .all()
      .map(toFolder);
  }

  listMessages(
    folder: number | FolderRole,
    filter: MessageFilter,
    offset: number,
    limit: number,
    options: ListOptions = {},
  ): MessagePage {
    const { where, params } = listWhere(folder, filter, options);
    const grouped = groupsConversations(options);
    // Every conversation with a message that passes has one entry, so counting conversations
    // gives the same number. It is three times faster than asking each message.
    const counted = grouped
      ? listWhere(folder, filter, { ...options, conversations: false })
      : { where, params };
    const what = grouped ? 'count(DISTINCT coalesce(m.thread_id, -m.id))' : 'count(*)';
    const count = this.sql(`SELECT ${what} AS total FROM messages m WHERE ${counted.where}`).get(
      ...counted.params,
    ) as { total: number };
    const rows = this.sql(
      `SELECT ${SUMMARY_COLUMNS} FROM messages m WHERE ${where}
       ORDER BY ${orderBy(options.sort)} LIMIT ? OFFSET ?`,
    ).all(...params, limit, offset);
    const messages = rows.map(toSummary);
    return {
      total: count.total,
      offset,
      messages: grouped ? this.withConversations(folder, messages) : messages,
    };
  }

  // Adds to each message what the list shows of its conversation.
  private withConversations(folder: number | FolderRole, messages: MessageSummary[]): ListEntry[] {
    const threadIds = JSON.stringify([
      ...new Set(messages.flatMap((message) => message.threadId ?? [])),
    ]);
    // Deleted Items and Junk only count in their own list.
    const inList = typeof folder === 'number' ? 'm.folder_id = ?' : 'f.role IS ?';
    const scope = `(f.role IS NULL OR f.role NOT IN ('deleted', 'junk') OR ${inList})`;
    const inThreads = `m.thread_id IN (SELECT value FROM json_each(?)) AND ${scope}`;
    const totals = new Map(
      this.sql(
        `SELECT m.thread_id, count(*) AS size, sum(${inList} AND m.is_read = 0) AS unread,
           max(m.is_flagged) AS flagged, max(m.has_attachments) AS files,
           max(${IS_DRAFT}) AS drafts
         FROM messages m JOIN folders f ON f.id = m.folder_id WHERE ${inThreads}
         GROUP BY m.thread_id`,
      )
        .all(folder, threadIds, folder)
        .map((row) => [row.thread_id as number, row]),
    );
    // The categories of each conversation, those of its newest messages first.
    const categories = new Map<number, string[]>();
    const tagged = this.sql(
      `SELECT m.thread_id, m.categories FROM messages m JOIN folders f ON f.id = m.folder_id
       WHERE ${inThreads} AND m.categories <> '[]'
       ORDER BY m.thread_id, m.received_at DESC, m.id DESC`,
    ).all(threadIds, folder);
    for (const row of tagged) {
      const list = categories.get(row.thread_id as number) ?? [];
      for (const name of parseCategories(row.categories)) {
        if (!list.some((entry) => sameName(entry, name))) list.push(name);
      }
      categories.set(row.thread_id as number, list);
    }
    const senders = new Map<number, Address[]>();
    // A draft has not been sent by anyone yet.
    const rows = this.sql(
      `SELECT m.thread_id, m.from_name, m.from_address
       FROM messages m JOIN folders f ON f.id = m.folder_id WHERE ${inThreads}
         AND m.is_draft = 0
       ORDER BY m.thread_id, m.received_at DESC, m.id DESC`,
    ).all(threadIds, folder);
    for (const row of rows) {
      const list = senders.get(row.thread_id as number) ?? [];
      const address = row.from_address as string;
      const known = list.some((entry) => entry.address.toLowerCase() === address.toLowerCase());
      if (!known && list.length < MAX_SENDERS)
        list.push({ name: row.from_name as string, address });
      senders.set(row.thread_id as number, list);
    }

    return messages.map((message) => {
      const total = message.threadId === null ? undefined : totals.get(message.threadId);
      const conversation: ConversationSummary = total
        ? {
            size: total.size as number,
            unreadCount: total.unread as number,
            isFlagged: total.flagged === 1,
            hasAttachments: total.files === 1,
            categories: categories.get(message.threadId!) ?? [],
            senders: senders.get(message.threadId!) ?? [message.from],
            hasDraft: total.drafts === 1,
          }
        : {
            size: 1,
            unreadCount: message.isRead ? 0 : 1,
            isFlagged: message.isFlagged,
            hasAttachments: message.hasAttachments,
            categories: message.categories,
            senders: [message.from],
            hasDraft: message.isDraft,
          };
      return { ...message, conversation };
    });
  }

  // The conversation of a message as seen from the list of a folder, newest first.
  getConversation(messageId: number, folderId: number): MessageSummary[] {
    return this.sql(
      `SELECT ${SUMMARY_COLUMNS} FROM messages m JOIN folders f ON f.id = m.folder_id
       WHERE m.id = ?1 OR (
         m.thread_id = (SELECT thread_id FROM messages WHERE id = ?1)
         AND (f.role IS NULL OR f.role NOT IN ('deleted', 'junk') OR m.folder_id = ?2))
       ORDER BY m.received_at DESC, m.id DESC LIMIT ?3`,
    )
      .all(messageId, folderId, MAX_CONVERSATION_SIZE)
      .map(toSummary);
  }

  // The messages these messages stand for in a list grouped into conversations: each with the
  // others of its conversation in its folder. Beyond the folder: as far as the row counts the
  // conversation, which leaves out Deleted Items and Junk unless the message is in there.
  conversationsOf(ids: number[], beyondFolder: boolean): number[] {
    return this.sql(
      `WITH picked AS (
         SELECT id, folder_id, thread_id FROM messages WHERE id IN (SELECT value FROM json_each(?1)))
       SELECT id FROM picked
       UNION
       SELECT m.id FROM picked p JOIN messages m ON m.thread_id = p.thread_id
         JOIN folders f ON f.id = m.folder_id
       WHERE m.folder_id = p.folder_id
         OR (?2 = 1 AND (f.role IS NULL OR f.role NOT IN ('deleted', 'junk')))`,
    )
      .all(JSON.stringify(ids), beyondFolder ? 1 : 0)
      .map((row) => row.id as number);
  }

  countByTime(
    folder: number | FolderRole,
    filter: MessageFilter,
    boundaries: number[],
    options: ListOptions = {},
  ): number[] {
    const { where, params } = listWhere(folder, filter, options);
    // One pass over the folder index. Each column counts the messages newer than one boundary.
    const columns = boundaries.map(
      (_, index) => `count(*) FILTER (WHERE m.received_at >= ?) AS c${index}`,
    );
    const row = this.sql(
      `SELECT count(*) AS total, ${['0 AS none', ...columns].join(', ')}
       FROM messages m WHERE ${where}`,
    ).get(...boundaries, ...params) as Record<string, number>;

    const newerThan = boundaries.map((_, index) => row[`c${index}`] ?? 0);
    return [...newerThan, row.total ?? 0].map(
      (count, index) => count - (newerThan[index - 1] ?? 0),
    );
  }

  // The groups of a list that is sorted by anything but date. A list sorted by date is grouped
  // by day in the UI, with countByTime.
  countByGroup(
    folder: number | FolderRole,
    filter: MessageFilter,
    options: ListOptions = {},
  ): { value: string; count: number }[] {
    const field = options.sort?.field ?? 'date';
    if (field === 'date') return [];
    const { where, params } = listWhere(folder, filter, options);
    const direction = options.sort?.descending ? 'DESC' : 'ASC';
    return this.sql(
      `SELECT ${GROUP_KEYS[field]} AS value, count(*) AS count FROM messages m WHERE ${where}
       GROUP BY 1 ORDER BY 1 ${direction}`,
    )
      .all(...params)
      .map((row) => ({ value: groupValue(field, row.value), count: row.count as number }));
  }

  getMessage(id: number): Message | null {
    const row = this.sql(
      `SELECT ${SUMMARY_COLUMNS}, m.cc_recipients, b.content_type, b.content
       FROM messages m LEFT JOIN message_bodies b ON b.message_id = m.id WHERE m.id = ?`,
    ).get(id);
    if (!row) return null;

    const body: MessageBody | null =
      row.content === null
        ? null
        : { contentType: row.content_type as 'html' | 'text', content: row.content as string };
    // Only pictures inside the text are read with their content. A file attached here can be large.
    const rows = this.sql(
      `SELECT a.*, CASE WHEN a.content_id IS NOT NULL THEN c.content END AS content
       FROM attachments a LEFT JOIN attachment_contents c ON c.attachment_id = a.id
       WHERE a.message_id = ? AND coalesce(a.pending, '') NOT IN ('remove', 'unused')
       ORDER BY a.id`,
    ).all(id);
    const inlineImages = rows.map(toInlineImage).filter((image) => image !== null);
    return {
      ...toSummary(row),
      cc: JSON.parse(row.cc_recipients as string) as Address[],
      body,
      attachments: rows.map(toAttachment),
      inlineImages,
    };
  }

  // Every word has to occur in the message, but each may be in another part: "anna invoice"
  // finds a mail from Anna that mentions the invoice only in its text.
  search(query: string, limit: number): MessageSummary[] {
    const terms = toFtsTerms(query);
    if (terms.length === 0) return [];
    const matches = `m.id IN (
      SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?
      UNION SELECT rowid FROM message_text_fts WHERE message_text_fts MATCH ?)`;
    return this.sql(
      `SELECT ${SUMMARY_COLUMNS} FROM messages m WHERE ${terms.map(() => matches).join(' AND ')}
       ORDER BY m.received_at DESC, m.id DESC LIMIT ?`,
    )
      .all(...terms.flatMap((term) => [term, term]), limit)
      .map(toSummary);
  }

  // People for a recipient line whose name or address has words starting with all the words
  // typed. Matches in the name or before the "@" come before those in the domain alone. Then
  // those the user wrote to, often and lately first, then those who only wrote to the user,
  // without senders one cannot answer.
  suggestPeople(accountId: number, query: string, limit: number, now = Date.now()): Address[] {
    const terms = toFtsTerms(query);
    if (terms.length === 0) return [];
    const matches = 'SELECT rowid FROM people_fts WHERE people_fts MATCH ?';
    return this.sql(
      `SELECT name, address FROM people
       WHERE account_id = ? AND id IN (${matches}) AND (sent > 0 OR NOT ${NO_REPLY})
       ORDER BY id IN (${matches}) DESC, sent > 0 DESC,
         (4 * sent + received) / (1.0 + max(0, ? - last_at) / ${MONTH}.0) DESC, last_at DESC, id
       LIMIT ?`,
    )
      .all(accountId, terms.join(' '), `{name local} : (${terms.join(' ')})`, now, limit)
      .map((row) => ({ name: row.name as string, address: row.address as string }));
  }

  // Stored texts in the order of their message IDs, to fill the search index in steps.
  listBodies(afterId: number, limit: number): { messageId: number; body: MessageBody }[] {
    return this.sql(
      `SELECT message_id, content_type, content FROM message_bodies WHERE message_id > ?
       ORDER BY message_id LIMIT ?`,
    )
      .all(afterId, limit)
      .map((row) => ({
        messageId: row.message_id as number,
        body: { contentType: row.content_type as 'html' | 'text', content: row.content as string },
      }));
  }

  // The text of a message as it was received, or null when it is not stored.
  getBodyContent(messageId: number): string | null {
    const row = this.sql('SELECT content FROM message_bodies WHERE message_id = ?').get(messageId);
    return row ? (row.content as string) : null;
  }

  // Where a message comes from. Null for messages without a provider, like demo mail.
  getRemoteMessage(messageId: number): { accountId: number; remoteId: string } | null {
    const row = this.sql(
      'SELECT account_id, remote_id FROM messages WHERE id = ? AND remote_id IS NOT NULL',
    ).get(messageId);
    return row ? { accountId: row.account_id as number, remoteId: row.remote_id as string } : null;
  }

  // The newest messages of an account whose text is not stored yet.
  listMessagesWithoutBody(
    accountId: number,
    since: number,
    limit: number,
  ): { id: number; remoteId: string }[] {
    return this.sql(
      `SELECT m.id, m.remote_id FROM messages m
       WHERE m.account_id = ? AND m.remote_id IS NOT NULL AND m.received_at >= ?
         AND NOT EXISTS (SELECT 1 FROM message_bodies b WHERE b.message_id = m.id)
       ORDER BY m.received_at DESC LIMIT ?`,
    )
      .all(accountId, since, limit)
      .map((row) => ({ id: row.id as number, remoteId: row.remote_id as string }));
  }

  getAttachment(id: number): StoredAttachment | null {
    const row = this.sql(
      `SELECT a.name, a.content_type, a.size, a.remote_id, a.pending, m.account_id,
         m.remote_id AS message_remote_id, c.content,
         (SELECT s.id FROM drafts d JOIN attachments s ON s.message_id = d.source_id
          WHERE d.message_id = a.message_id AND s.name = a.name AND s.size = a.size
            AND s.is_inline = 0 ORDER BY s.id LIMIT 1) AS source_attachment_id
       FROM attachments a JOIN messages m ON m.id = a.message_id
       LEFT JOIN attachment_contents c ON c.attachment_id = a.id WHERE a.id = ?`,
    ).get(id);
    if (!row) return null;
    // A file of a forward that the provider has not made yet is the one of the forwarded message.
    if (row.pending === 'inherited' && row.source_attachment_id !== null) {
      return this.getAttachment(row.source_attachment_id as number);
    }
    return {
      name: row.name as string,
      contentType: row.content_type as string,
      size: row.size as number,
      accountId: row.account_id as number,
      remoteId: row.remote_id as string | null,
      messageRemoteId: row.message_remote_id as string | null,
      content: (row.content as Uint8Array | null) ?? null,
    };
  }

  listSettings(prefix: string): Record<string, string> {
    const rows = this.sql("SELECT key, value FROM settings WHERE key LIKE ? || '%'").all(prefix);
    return Object.fromEntries(rows.map((row) => [row.key as string, row.value as string]));
  }

  // Forgets the text of mail received before the given time, as if it had never been fetched:
  // it comes again when the message is opened. Only mail of a provider, and never drafts or the
  // messages they answer or forward. Returns how many texts went.
  dropTextsBefore(before: number): number {
    const messages = `SELECT m.id FROM messages m JOIN accounts a ON a.id = m.account_id
       WHERE a.provider IN ('graph', 'imap') AND m.remote_id IS NOT NULL AND m.is_draft = 0
         AND m.received_at < ?
         AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.message_id = m.id OR d.source_id = m.id)`;
    return this.transaction(() => {
      // The list of attachments comes with the text, and with it the pictures it shows.
      this.sql(`DELETE FROM attachments WHERE pending IS NULL AND message_id IN (${messages})`).run(
        before,
      );
      const { changes } = this.sql(
        `DELETE FROM message_bodies WHERE message_id IN (${messages})`,
      ).run(before);
      return Number(changes);
    });
  }

  // Gives the room of deleted data back to the disk. Rewrites the whole database.
  compact(): void {
    this.db.exec('VACUUM');
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  }

  getSetting(key: string): string | null {
    const row = this.sql('SELECT value FROM settings WHERE key = ?').get(key);
    return row ? (row.value as string) : null;
  }

  // Commands. Each returns the folders whose content changed.

  setRead(ids: number[], isRead: boolean, now = Date.now()): number[] {
    return this.change('read', ids, isRead, now);
  }

  setFlagged(ids: number[], isFlagged: boolean, now = Date.now()): number[] {
    return this.change('flag', ids, isFlagged, now);
  }

  // Gives messages a category of their account, in the spelling the account has, or takes one
  // away. Messages of an account without that category are left alone.
  setCategory(ids: number[], name: string, on: boolean, now = Date.now()): number[] {
    const known = this.sql('SELECT name FROM categories WHERE account_id = ? AND name = ?');
    return this.changeCategories(
      ids,
      (list, accountId) => {
        if (!on) return list.filter((entry) => !sameName(entry, name));
        const spelled = known.get(accountId, name)?.name as string | undefined;
        if (!spelled || list.some((entry) => sameName(entry, name))) return list;
        return list.length < MAX_CATEGORIES ? [...list, spelled] : list;
      },
      now,
    );
  }

  clearCategories(ids: number[], now = Date.now()): number[] {
    return this.changeCategories(ids, () => [], now);
  }

  private changeCategories(
    ids: number[],
    next: (list: string[], accountId: number) => string[],
    now: number,
  ): number[] {
    const find = this.sql(
      'SELECT folder_id, account_id, remote_id, categories FROM messages WHERE id = ?',
    );
    const update = this.sql('UPDATE messages SET categories = ? WHERE id = ?');
    return this.transaction(() => {
      const changed = new Set<number>();
      for (const id of ids) {
        const row = find.get(id);
        if (!row) continue;
        const accountId = row.account_id as number;
        const before = JSON.stringify(parseCategories(row.categories));
        const after = JSON.stringify(next(parseCategories(row.categories), accountId));
        if (after === before) continue;
        update.run(after, id);
        changed.add(row.folder_id as number);
        if (row.remote_id !== null) {
          this.queue(accountId, 'categories', row.remote_id as string, after, before, now);
        }
      }
      return [...changed];
    });
  }

  // Demo mail without categories, with what decides which it gets.
  listDemoMessagesWithoutCategories(): {
    id: number;
    subject: string;
    receivedAt: number;
    importance: Importance;
    isDraft: boolean;
    role: FolderRole | null;
  }[] {
    return this.sql(
      `SELECT m.id, m.subject, m.received_at, m.importance, m.is_draft, f.role
       FROM messages m JOIN folders f ON f.id = m.folder_id
         JOIN accounts a ON a.id = m.account_id
       WHERE a.provider = 'demo' AND m.categories = '[]'`,
    )
      .all()
      .map((row) => ({
        id: row.id as number,
        subject: row.subject as string,
        receivedAt: row.received_at as number,
        importance: IMPORTANCE[row.importance as number] ?? 'normal',
        isDraft: row.is_draft === 1,
        role: row.role as FolderRole | null,
      }));
  }

  // Sets categories here only, as for the demo, which has no provider to tell. Returns the
  // folders whose content changed.
  writeCategories(entries: { id: number; names: string[] }[]): number[] {
    const update = this.sql('UPDATE messages SET categories = ? WHERE id = ? RETURNING folder_id');
    return this.transaction(() => {
      const changed = new Set<number>();
      for (const { id, names } of entries) {
        const row = update.get(JSON.stringify(categoryNames(names)), id);
        if (row) changed.add(row.folder_id as number);
      }
      return [...changed];
    });
  }

  // The categories of every account, in the order of their account and the provider.
  listCategories(): Category[] {
    return this.sql(
      `SELECT c.account_id, c.name, c.color FROM categories c JOIN accounts a ON a.id = c.account_id
       ORDER BY a.sort_order, a.id, c.position`,
    )
      .all()
      .map((row) => ({
        accountId: row.account_id as number,
        name: row.name as string,
        color: row.color as CategoryColor,
      }));
  }

  // The categories the provider has for an account. Returns whether they changed.
  saveCategories(accountId: number, categories: RemoteCategory[]): boolean {
    return this.transaction(() => {
      const current = this.sql(
        'SELECT name, color FROM categories WHERE account_id = ? ORDER BY position',
      ).all(accountId);
      if (
        current.length === categories.length &&
        current.every(
          (row, index) =>
            row.name === categories[index]!.name && row.color === categories[index]!.color,
        )
      ) {
        return false;
      }
      this.sql('DELETE FROM categories WHERE account_id = ?').run(accountId);
      const insert = this.sql(
        `INSERT INTO categories (account_id, name, color, position) VALUES (?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      );
      categories.forEach((entry, index) => insert.run(accountId, entry.name, entry.color, index));
      return true;
    });
  }

  // Changes messages here at once. For mail of a provider the change also waits in the queue
  // until it was sent there.
  private change(kind: FieldKind, ids: number[], value: boolean, now: number): number[] {
    const column = CHANGE_COLUMNS[kind];
    const update = this.sql(
      `UPDATE messages SET ${column} = ?1 WHERE id = ?2 AND ${column} <> ?1
       RETURNING folder_id, account_id, remote_id`,
    );
    return this.transaction(() => {
      const changes = new Map<number, number>();
      for (const id of ids) {
        const row = update.get(value ? 1 : 0, id);
        if (!row) continue;
        const folderId = row.folder_id as number;
        changes.set(folderId, (changes.get(folderId) ?? 0) + 1);
        if (row.remote_id !== null) {
          this.queue(row.account_id as number, kind, row.remote_id as string, value, !value, now);
        }
      }
      if (kind === 'read') {
        for (const [folderId, count] of changes)
          this.addCounts(folderId, 0, value ? -count : count);
      }
      return [...changes.keys()];
    });
  }

  // Moves messages to a folder of their own account.
  moveMessages(ids: number[], folderId: number, now = Date.now()): number[] {
    const target = this.sql('SELECT * FROM folders WHERE id = ?').get(folderId);
    return target ? this.move(ids, () => target, now) : [];
  }

  // Moves messages to the folder with this role in their account, like Deleted Items.
  moveToRole(ids: number[], role: FolderRole, now = Date.now()): number[] {
    const find = this.sql('SELECT * FROM folders WHERE account_id = ? AND role = ?');
    return this.move(ids, (accountId) => find.get(accountId, role), now);
  }

  private move(ids: number[], target: (accountId: number) => Row | undefined, now: number) {
    return this.transaction(() => this.moveRows(ids, target, now));
  }

  private moveRows(
    ids: number[],
    target: (accountId: number) => Row | undefined,
    now: number,
  ): number[] {
    const find = this.sql(
      `SELECT m.account_id, m.folder_id, m.remote_id, m.is_read, f.remote_id AS folder_remote_id,
         m.is_draft = 1 AS draft, lower(m.from_address) = lower(a.email) AS own
       FROM messages m JOIN folders f ON f.id = m.folder_id JOIN accounts a ON a.id = m.account_id
       WHERE m.id = ?`,
    );
    // The round of its new folder, so a round that runs there does not take it for gone.
    const update = this.sql('UPDATE messages SET folder_id = ?, sync_round = ? WHERE id = ?');
    const stopSending = this.sql(
      `UPDATE drafts SET send_requested_at = NULL, send_attempted = 0
       WHERE message_id = ? AND send_requested_at IS NOT NULL
       RETURNING (SELECT remote_id FROM folders WHERE id = send_folder_id) AS folder_remote_id`,
    );
    const changed = new Set<number>();
    for (const id of ids) {
      const message = find.get(id);
      if (!message) continue;
      const accountId = message.account_id as number;
      const from = message.folder_id as number;
      const to = target(accountId);
      if (!to || to.account_id !== accountId || to.id === from) continue;
      // Drafts takes only drafts and Sent Items only mail the user sent, as when it comes back
      // from Deleted Items. Of a conversation moved there, the mail of others stays.
      if (to.role === 'drafts' && !message.draft) continue;
      if (to.role === 'sent' && (message.draft || !message.own)) continue;
      // Mail of a provider can only go to a folder the provider knows. A draft the provider does
      // not have yet moves here only, and follows there once it was made.
      const remoteId = message.remote_id as string | null;
      if (remoteId !== null && (to.remote_id === null || message.folder_remote_id === null)) {
        continue;
      }
      update.run(to.id as number, to.sync_round as number, id);
      const unread = message.is_read ? 0 : 1;
      this.addCounts(from, -1, -unread);
      this.addCounts(to.id as number, 1, unread);
      changed.add(from).add(to.id as number);
      // A message that waits to be sent is not sent once it is taken out of the Outbox. The
      // provider still has it where it was before it went there.
      const sending = stopSending.get(id);
      if (remoteId !== null) {
        const before = (sending?.folder_remote_id ?? message.folder_remote_id) as string;
        this.queue(accountId, 'move', remoteId, to.remote_id as string, before, now);
      }
    }
    return [...changed];
  }

  private addCounts(folderId: number, total: number, unread: number): void {
    this.sql(
      `UPDATE folders SET total_count = max(total_count + ?, 0),
         unread_count = max(unread_count + ?, 0) WHERE id = ?`,
    ).run(total, unread, folderId);
  }

  // One waiting change per message and kind. A newer one takes the place of the one before and
  // keeps what the provider had before both. When it brings back just that, nothing is left to
  // send, unless the one before is on its way.
  private queue(
    accountId: number,
    kind: OperationKind,
    remoteId: string,
    value: OperationValue,
    before: OperationValue,
    now: number,
  ): void {
    const waiting = this.sql(
      'SELECT id, data FROM operations WHERE account_id = ? AND remote_id = ? AND kind = ?',
    ).get(accountId, remoteId, kind);
    if (!waiting) {
      this.sql(
        `INSERT INTO operations (account_id, kind, remote_id, data, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(accountId, kind, remoteId, JSON.stringify({ value, before }), now);
      return;
    }
    const id = waiting.id as number;
    const earlier = (JSON.parse(waiting.data as string) as { before: OperationValue }).before;
    const same = kind === 'categories' ? sameCategories(earlier, value) : earlier === value;
    if (same && !this.sending.has(id)) {
      this.sql('DELETE FROM operations WHERE id = ?').run(id);
      return;
    }
    this.sql('UPDATE operations SET data = ?, next_attempt_at = 0 WHERE id = ?').run(
      JSON.stringify({ value, before: earlier }),
      id,
    );
  }

  // The queue of changes for the provider.

  hasOperations(accountId: number): boolean {
    return (
      this.sql('SELECT 1 FROM operations WHERE account_id = ? LIMIT 1').get(accountId) !== undefined
    );
  }

  // The changes that are due, oldest first.
  listDueOperations(accountId: number, now: number, limit: number): Operation[] {
    return this.sql(
      `SELECT * FROM operations WHERE account_id = ? AND next_attempt_at <= ?
       ORDER BY id LIMIT ?`,
    )
      .all(accountId, now, limit)
      .map(toOperation);
  }

  // When the next waiting change is due, or null when none waits.
  nextOperationAt(accountId: number): number | null {
    const row = this.sql(
      'SELECT min(next_attempt_at) AS next FROM operations WHERE account_id = ?',
    ).get(accountId);
    return (row?.next as number | null) ?? null;
  }

  // While a change is on its way, a newer one must not cancel it here.
  markSending(operations: Operation[], sending: boolean): void {
    for (const operation of operations) {
      if (sending) this.sending.add(operation.id);
      else this.sending.delete(operation.id);
    }
  }

  // The provider took the change. A newer one that came in meanwhile stays, and what the
  // provider has before it is now the value that was sent.
  finishOperation(operation: Operation): void {
    const current = this.sql('SELECT data FROM operations WHERE id = ?').get(operation.id);
    if (!current) return;
    if (current.data === operation.data) {
      this.sql('DELETE FROM operations WHERE id = ?').run(operation.id);
      return;
    }
    const { value } = JSON.parse(current.data as string) as { value: OperationValue };
    this.sql('UPDATE operations SET data = ? WHERE id = ?').run(
      JSON.stringify({ value, before: operation.value }),
      operation.id,
    );
  }

  delayOperation(operation: Operation, until: number): void {
    this.sql('UPDATE operations SET attempts = attempts + 1, next_attempt_at = ? WHERE id = ?').run(
      until,
      operation.id,
    );
  }

  // For a change that cannot be sent, like one of a kind this version does not know.
  dropOperation(operation: Operation): void {
    this.sql('DELETE FROM operations WHERE id = ?').run(operation.id);
  }

  // The provider refused the change: the message gets back what the provider has. Returns the
  // folders whose content changed.
  undoOperation(operation: Operation): number[] {
    return this.transaction(() => {
      this.dropOperation(operation);
      const { accountId, remoteId, kind, before } = operation;
      if (remoteId === null) return [];
      if (kind === 'move') {
        return typeof before === 'string' ? this.moveBack(accountId, remoteId, before) : [];
      }
      if (kind === 'categories') {
        return this.sql(
          `UPDATE messages SET categories = ?1 WHERE account_id = ?2 AND remote_id = ?3
             AND categories <> ?1 RETURNING folder_id`,
        )
          .all(JSON.stringify(parseCategories(before)), accountId, remoteId)
          .map((row) => row.folder_id as number);
      }
      if (kind !== 'read' && kind !== 'flag') return [];
      const column = CHANGE_COLUMNS[kind];
      const row = this.sql(
        `UPDATE messages SET ${column} = ?1 WHERE account_id = ?2 AND remote_id = ?3
           AND ${column} <> ?1 RETURNING folder_id`,
      ).get(before === true ? 1 : 0, accountId, remoteId);
      if (!row) return [];
      const folderId = row.folder_id as number;
      if (kind === 'read') this.addCounts(folderId, 0, before === true ? -1 : 1);
      return [folderId];
    });
  }

  private moveBack(accountId: number, remoteId: string, folderRemoteId: string): number[] {
    const back = this.sql('SELECT * FROM folders WHERE account_id = ? AND remote_id = ?').get(
      accountId,
      folderRemoteId,
    );
    const message = this.sql(
      'SELECT id, folder_id, is_read FROM messages WHERE account_id = ? AND remote_id = ?',
    ).get(accountId, remoteId);
    if (!back || !message || message.folder_id === back.id) return [];
    this.sql('UPDATE messages SET folder_id = ?, sync_round = ? WHERE id = ?').run(
      back.id as number,
      back.sync_round as number,
      message.id as number,
    );
    const unread = message.is_read ? 0 : 1;
    this.addCounts(message.folder_id as number, -1, -unread);
    this.addCounts(back.id as number, 1, unread);
    return [message.folder_id as number, back.id as number];
  }

  // The provider gave a message a new ID, which only happens when it leaves the mailbox.
  replaceRemoteId(accountId: number, from: string, to: string): void {
    this.transaction(() => {
      for (const table of ['messages', 'operations']) {
        this.sql(`UPDATE ${table} SET remote_id = ? WHERE account_id = ? AND remote_id = ?`).run(
          to,
          accountId,
          from,
        );
      }
    });
  }

  setMessageRemoteId(messageId: number, remoteId: string | null): void {
    this.sql('UPDATE messages SET remote_id = ? WHERE id = ?').run(remoteId, messageId);
  }

  // Reads a folder from the start again, when it is not certain what the provider has there.
  restartFolderSync(accountId: number, folderRemoteId: string): void {
    this.sql(
      'UPDATE folders SET sync_link = NULL, sync_pending = 1 WHERE account_id = ? AND remote_id = ?',
    ).run(accountId, folderRemoteId);
  }

  // The changes that wait for the provider, by message.
  private waitingChanges(accountId: number): Map<string, WaitingChanges> {
    const changes = new Map<string, WaitingChanges>();
    const rows = this.sql(
      `SELECT remote_id, kind, data FROM operations
       WHERE account_id = ? AND remote_id IS NOT NULL
         AND kind IN ('read', 'flag', 'move', 'categories')`,
    ).all(accountId);
    for (const row of rows) {
      const remoteId = row.remote_id as string;
      const data = JSON.parse(row.data as string) as WaitingChange;
      changes.set(remoteId, { ...changes.get(remoteId), [row.kind as OperationKind]: data });
    }
    return changes;
  }

  // How the counters of the provider differ from here while changes wait for it, by folder.
  private waitingCounts(accountId: number): Map<number, { total: number; unread: number }> {
    const counts = new Map<number, { total: number; unread: number }>();
    const add = (folderId: number, total: number, unread: number) => {
      const entry = counts.get(folderId) ?? { total: 0, unread: 0 };
      counts.set(folderId, { total: entry.total + total, unread: entry.unread + unread });
    };
    const find = this.sql(
      'SELECT folder_id, is_read FROM messages WHERE account_id = ? AND remote_id = ?',
    );
    const folder = this.sql('SELECT id FROM folders WHERE account_id = ? AND remote_id = ?');
    for (const [remoteId, waiting] of this.waitingChanges(accountId)) {
      if (!waiting.read && !waiting.move) continue;
      const here = find.get(accountId, remoteId);
      if (!here) continue;
      // Where the provider still has the message, and whether it counts it as unread there.
      const there = waiting.move
        ? (folder.get(accountId, String(waiting.move.before))?.id as number | undefined)
        : (here.folder_id as number);
      if (there === undefined) continue;
      const unreadThere = waiting.read ? waiting.read.before !== true : !here.is_read;
      add(here.folder_id as number, 1, here.is_read ? 0 : 1);
      add(there, -1, unreadThere ? -1 : 0);
    }
    // Drafts the provider has not made yet.
    const drafts = this.sql(
      `SELECT m.folder_id, m.is_read FROM messages m JOIN drafts d ON d.message_id = m.id
       WHERE m.account_id = ? AND m.remote_id IS NULL`,
    ).all(accountId);
    for (const row of drafts) add(row.folder_id as number, 1, row.is_read ? 0 : 1);
    return counts;
  }

  // Drafts

  // Starts a draft in the Drafts folder of an account. An answer or forward takes recipients,
  // subject and conversation from its message, and quotes it below the text. Null when there is
  // no such message or no Drafts folder.
  // A draft in plain text when the user writes so, and an answer to a message in plain text
  // also, as Outlook answers in the format of the message.
  createDraft(
    request:
      | { kind: 'new'; accountId: number; mailto?: MailtoDraft }
      | { kind: ResponseKind; messageId: number },
    now = Date.now(),
    plainText = false,
  ): { id: number; folderIds: number[] } | null {
    let accountId: number;
    let source: Message | null = null;
    if (request.kind === 'new') {
      accountId = request.accountId;
    } else {
      source = this.getMessage(request.messageId);
      if (!source) return null;
      accountId = source.accountId;
    }
    const account = this.getAccount(accountId);
    const folder = this.sql(
      "SELECT id, sync_round FROM folders WHERE account_id = ? AND role = 'drafts'",
    ).get(accountId);
    if (!account || !folder) return null;

    let recipients: { to: Address[]; cc: Address[]; bcc: Address[] } = { to: [], cc: [], bcc: [] };
    let subject = '';
    let quote = '';
    let initialBody = '';
    let sourceRemoteId: string | null = null;
    if (request.kind === 'new' && request.mailto) {
      recipients = {
        to: request.mailto.to,
        cc: request.mailto.cc,
        bcc: request.mailto.bcc,
      };
      subject = request.mailto.subject;
      initialBody = request.mailto.body;
    } else if (source && request.kind !== 'new') {
      recipients = { ...responseRecipients(request.kind, source, account.email), bcc: [] };
      subject = responseSubject(request.kind, source.subject);
      quote = buildQuote(source, source.body, source.preview);
      sourceRemoteId = this.getRemoteMessage(source.id)?.remoteId ?? null;
    }
    const plain = plainText || source?.body?.contentType === 'text';
    if (plain) quote = htmlToPlainText(quote);
    // Untouched, the draft still goes when it is closed.
    const text = this.draftStart(accountId, request.kind === 'new', plain, initialBody);
    const bccJson = JSON.stringify(recipients.bcc);
    return this.transaction(() => {
      const id = this.insertMessage({
        accountId,
        folderId: folder.id as number,
        threadId: source?.threadId ?? null,
        subject,
        preview: draftPreview(text, quote, plain),
        from: { name: account.displayName, address: account.email },
        to: recipients.to,
        cc: recipients.cc,
        receivedAt: now,
        isRead: true,
        isFlagged: false,
        isFocused: true,
        hasAttachments: false,
        importance: 'normal',
        isDraft: true,
      });
      // A round that reads the folder from the start meanwhile must not take it for gone.
      this.sql('UPDATE messages SET sync_round = ?, bcc_recipients = ? WHERE id = ?').run(
        folder.sync_round as number,
        bccJson,
        id,
      );
      this.sql(
        `INSERT INTO drafts (message_id, kind, source_id, source_remote_id, bcc_recipients, text,
           quote, format)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        request.kind,
        source?.id ?? null,
        sourceRemoteId,
        bccJson,
        text,
        quote,
        plain ? 'text' : 'html',
      );
      this.writeDraftBody(id, text, quote, plain);
      // A forward takes the files along. The provider adds them when it makes the draft.
      if (source && request.kind === 'forward') {
        this.sql(
          `INSERT INTO attachments (message_id, name, content_type, size, is_inline, pending)
           SELECT ?, name, content_type, size, 0, 'inherited' FROM attachments
           WHERE message_id = ? AND is_inline = 0 AND coalesce(pending, '') <> 'remove'
           ORDER BY id`,
        ).run(id, source.id);
        this.updateHasAttachments(id);
      }
      this.addCounts(folder.id as number, 1, 0);
      return { id, folderIds: this.threadFolders(id) };
    });
  }

  // The signature the account chose for new mail or for answers, as a draft in that format has
  // it. Empty when it chose none.
  private signatureOf(accountId: number, isNew: boolean, plain: boolean): string {
    const signature = this.sql(
      `SELECT html FROM signatures WHERE account_id = ?
         AND ${isNew ? 'for_new' : 'for_replies'} = 1 LIMIT 1`,
    ).get(accountId);
    if (!signature) return '';
    return plain ? htmlToPlainText(signature.html as string) : (signature.html as string);
  }

  // The text a draft starts with: the signature the account chose, below an empty line to write
  // on, and above both what a mail link brought.
  private draftStart(accountId: number, isNew: boolean, plain: boolean, initialBody = ''): string {
    const sig = this.signatureOf(accountId, isNew, plain);
    if (plain) {
      if (initialBody && sig) return `${initialBody}\n\n${sig}`;
      return sig ? `\n\n${sig}` : initialBody;
    }
    const bodyHtml = initialBody ? plainTextToHtml(initialBody) : '';
    if (bodyHtml && sig) return `${bodyHtml}<p></p>${sig}`;
    return sig ? SIGNATURE_GAP + sig : bodyHtml;
  }

  // A new mail is written from another account of the user. A draft is in the Drafts folder of
  // its account and is sent by its provider, so it starts again there with all it has, and the
  // one of the account before is thrown away. The signature follows the sender: a text nobody
  // wrote in gives way to the start of the new account, and a text that still ends with the
  // signature of the account before ends with the one of the new account instead. A signature
  // the user changed or moved stays, as nothing tells it from the text. content is what the
  // editor has.
  // Null when the draft cannot change its account: an answer or forward belongs to the mailbox
  // of its message, a file may be at the provider only, the draft may wait to be sent, and the
  // account needs a Drafts folder.
  changeDraftAccount(
    id: number,
    accountId: number,
    content: DraftContent,
    now = Date.now(),
  ): { id: number; folderIds: number[] } | null {
    const old = this.sql(
      `SELECT d.kind, d.format, d.send_requested_at, m.account_id FROM drafts d
       JOIN messages m ON m.id = d.message_id WHERE d.message_id = ?`,
    ).get(id);
    if (!old || old.kind !== 'new' || old.send_requested_at !== null) return null;
    if (old.account_id === accountId) return { id, folderIds: [] };
    const files = this.sql(
      `SELECT a.name, a.content_type, a.is_inline, a.content_id, c.content FROM attachments a
       LEFT JOIN attachment_contents c ON c.attachment_id = a.id
       WHERE a.message_id = ? AND coalesce(a.pending, '') NOT IN ('remove', 'unused')
       ORDER BY a.id`,
    ).all(id);
    if (files.some((file) => file.content === null)) return null;

    const plain = old.format === 'text';
    const created = this.createDraft({ kind: 'new', accountId }, now, plain);
    if (!created) return null;
    const folderIds = new Set(created.folderIds);
    const blank = (text: string) =>
      (plain ? text : /<img\b/i.test(text) ? text : htmlToPlainText(text)).trim() === '';
    const before = old.account_id as number;
    const start = this.draftStart(before, true, plain);
    const signature = this.signatureOf(before, true, plain);
    let text = content.text;
    if (text === start || (blank(text) && blank(start))) {
      text = this.draftStart(accountId, true, plain);
    } else if (signature !== '' && text.endsWith(signature)) {
      text = text.slice(0, -signature.length) + this.signatureOf(accountId, true, plain);
    }
    for (const folderId of this.saveDraft(created.id, { ...content, text }, now)) {
      folderIds.add(folderId);
    }
    const toFile = (file: (typeof files)[number]): NewFile => ({
      name: file.name as string,
      contentType: file.content_type as string,
      content: file.content as Uint8Array,
    });
    const attached = files.filter((file) => file.is_inline !== 1);
    if (attached.length > 0) this.addAttachments(created.id, attached.map(toFile));
    for (const file of files) {
      if (file.is_inline === 1 && file.content_id !== null) {
        this.addPicture(created.id, file.content_id as string, toFile(file));
      }
    }
    for (const folderId of this.discardDraft(id, now)) folderIds.add(folderId);
    return { id: created.id, folderIds: [...folderIds] };
  }

  getDraft(id: number): Draft | null {
    const row = this.sql(
      `SELECT d.*, m.account_id, m.subject, m.from_name, m.from_address, m.to_recipients,
         m.cc_recipients FROM drafts d JOIN messages m ON m.id = d.message_id
       WHERE d.message_id = ?`,
    ).get(id);
    if (!row) return null;
    return {
      id,
      accountId: row.account_id as number,
      kind: row.kind as DraftKind,
      from: { name: row.from_name as string, address: row.from_address as string },
      to: JSON.parse(row.to_recipients as string) as Address[],
      cc: JSON.parse(row.cc_recipients as string) as Address[],
      bcc: JSON.parse(row.bcc_recipients as string) as Address[],
      subject: row.subject as string,
      text: row.text as string,
      quote: row.quote as string,
      plainText: row.format === 'text',
      sourceId: row.source_id as number | null,
      sendError: row.send_error as string | null,
      attachments: this.draftAttachments(id),
      inlineImages: this.sql(
        `SELECT a.content_id, a.content_type, c.content FROM attachments a
         JOIN attachment_contents c ON c.attachment_id = a.id
         WHERE a.message_id = ? AND a.is_inline = 1 AND a.content_id IS NOT NULL
           AND coalesce(a.pending, '') NOT IN ('remove', 'unused') ORDER BY a.id`,
      )
        .all(id)
        .map(toInlineImage)
        .filter((image) => image !== null),
    };
  }

  draftExists(id: number): boolean {
    return this.sql('SELECT 1 FROM drafts WHERE message_id = ?').get(id) !== undefined;
  }

  // A picture for the text of a draft, which shows it by "cid:" and the content ID. Like a file,
  // it is kept here until the provider has it, and the demo keeps it as it is. Returns the
  // folder of the draft, or null when there is no such draft to change or the ID is taken.
  addPicture(id: number, contentId: string, file: NewFile): number[] | null {
    return this.transaction(() => {
      const row = this.sql(
        `SELECT m.folder_id, a.provider FROM drafts d JOIN messages m ON m.id = d.message_id
         JOIN accounts a ON a.id = m.account_id
         WHERE d.message_id = ? AND d.send_requested_at IS NULL`,
      ).get(id);
      if (!row) return null;
      const taken = this.sql('SELECT 1 FROM attachments WHERE message_id = ? AND content_id = ?');
      if (taken.get(id, contentId)) return null;
      const result = this.sql(
        `INSERT INTO attachments (message_id, name, content_type, size, is_inline, content_id,
           pending) VALUES (?, ?, ?, ?, 1, ?, ?)`,
      ).run(
        id,
        file.name,
        file.contentType,
        file.content.length,
        contentId,
        row.provider === 'demo' ? null : 'upload',
      );
      this.sql('INSERT INTO attachment_contents (attachment_id, content) VALUES (?, ?)').run(
        Number(result.lastInsertRowid),
        file.content,
      );
      this.sql('UPDATE drafts SET attempts = 0, next_attempt_at = 0 WHERE message_id = ?').run(id);
      return [row.folder_id as number];
    });
  }

  // The pictures of a draft follow its text. One that left the text is kept here, so undo
  // brings it back, but the provider does not get it, or loses it. One that came back goes
  // there again.
  private matchPictures(id: number, html: string): void {
    const used = usedContentIds(html);
    const rows = this.sql(
      `SELECT a.id, a.content_id, a.remote_id, a.pending, p.provider,
         EXISTS (SELECT 1 FROM attachment_contents WHERE attachment_id = a.id) AS kept
       FROM attachments a JOIN messages m ON m.id = a.message_id
       JOIN accounts p ON p.id = m.account_id
       WHERE a.message_id = ? AND a.is_inline = 1 AND a.content_id IS NOT NULL`,
    ).all(id);
    const set = this.sql(
      `UPDATE attachments SET pending = ?, error = NULL, upload_url = NULL, upload_offset = 0
       WHERE id = ?`,
    );
    for (const row of rows) {
      const pending = row.pending as string | null;
      let next = pending;
      if (used.has(row.content_id as string)) {
        if (pending === 'unused') next = row.provider === 'demo' ? null : 'upload';
        else if (pending === 'remove') next = null;
      } else if (pending === 'upload' || pending === 'refused') {
        next = 'unused';
      } else if (pending === null) {
        if (row.remote_id !== null) next = 'remove';
        else if (row.kept) next = 'unused';
      }
      if (next !== pending) set.run(next, row.id as number);
    }
  }

  // The files of a draft as the editor shows them. Pictures inside the text are not among them.
  draftAttachments(id: number): DraftAttachment[] {
    return this.sql(
      `SELECT id, name, content_type, size, pending, error FROM attachments
       WHERE message_id = ? AND is_inline = 0 AND coalesce(pending, '') <> 'remove' ORDER BY id`,
    )
      .all(id)
      .map((row) => ({
        id: row.id as number,
        name: row.name as string,
        contentType: row.content_type as string,
        size: row.size as number,
        state:
          row.pending === 'upload' ? 'uploading' : row.pending === 'refused' ? 'refused' : 'ready',
        error: row.error as string | null,
      }));
  }

  // Attaches files to a draft. They are kept here until the provider has them. The demo has
  // no provider: its files are kept as they are. Null when there is no such draft to change.
  addAttachments(
    id: number,
    files: NewFile[],
  ): { attachments: DraftAttachment[]; folderIds: number[] } | null {
    return this.transaction(() => {
      const row = this.sql(
        `SELECT m.folder_id, a.provider FROM drafts d JOIN messages m ON m.id = d.message_id
         JOIN accounts a ON a.id = m.account_id
         WHERE d.message_id = ? AND d.send_requested_at IS NULL`,
      ).get(id);
      if (!row) return null;
      const insert = this.sql(
        `INSERT INTO attachments (message_id, name, content_type, size, is_inline, pending)
         VALUES (?, ?, ?, ?, 0, ?)`,
      );
      const keep = this.sql(
        'INSERT INTO attachment_contents (attachment_id, content) VALUES (?, ?)',
      );
      for (const file of files) {
        const pending = row.provider === 'demo' ? null : 'upload';
        const result = insert.run(id, file.name, file.contentType, file.content.length, pending);
        keep.run(Number(result.lastInsertRowid), file.content);
      }
      this.draftChanged(id);
      return { attachments: this.draftAttachments(id), folderIds: [row.folder_id as number] };
    });
  }

  // Removes a file from a draft. One the provider has, or will bring with a forward, is
  // removed there too.
  removeAttachment(
    id: number,
    attachmentId: number,
  ): { attachments: DraftAttachment[]; folderIds: number[] } | null {
    return this.transaction(() => {
      const draft = this.sql(
        `SELECT m.folder_id FROM drafts d JOIN messages m ON m.id = d.message_id
         WHERE d.message_id = ? AND d.send_requested_at IS NULL`,
      ).get(id);
      if (!draft) return null;
      // Pictures leave with the text, not here.
      const row = this.sql(
        'SELECT remote_id, pending FROM attachments WHERE id = ? AND message_id = ? AND is_inline = 0',
      ).get(attachmentId, id);
      if (row && row.pending !== 'remove') {
        if (row.remote_id === null && row.pending !== 'inherited') {
          this.sql('DELETE FROM attachments WHERE id = ?').run(attachmentId);
        } else {
          this.sql(
            `UPDATE attachments SET pending = 'remove', upload_url = NULL, upload_offset = 0
             WHERE id = ?`,
          ).run(attachmentId);
        }
        this.draftChanged(id);
      }
      return { attachments: this.draftAttachments(id), folderIds: [draft.folder_id as number] };
    });
  }

  // The files changed: the draft is a new version, and the list shows whether it has files.
  private draftChanged(id: number): void {
    this.sql(
      `UPDATE drafts SET version = version + 1, attempts = 0, next_attempt_at = 0
       WHERE message_id = ?`,
    ).run(id);
    this.updateHasAttachments(id);
  }

  private updateHasAttachments(id: number): void {
    this.sql(
      `UPDATE messages SET has_attachments = EXISTS (SELECT 1 FROM attachments
         WHERE message_id = ?1 AND is_inline = 0
           AND coalesce(pending, '') NOT IN ('remove', 'refused'))
       WHERE id = ?1`,
    ).run(id);
  }

  // A draft opens in the editor. One written elsewhere is taken from its text: what the user
  // wrote above, the earlier message below. Null when the message is no draft, or its text is
  // not here yet.
  openDraft(id: number): Draft | null {
    return this.transaction(() => {
      const existing = this.getDraft(id);
      if (existing) return existing;
      const row = this.sql(
        `SELECT m.bcc_recipients, m.from_address, b.content_type, b.content, a.display_name,
           a.email FROM messages m JOIN message_bodies b ON b.message_id = m.id
         JOIN accounts a ON a.id = m.account_id WHERE m.id = ? AND m.is_draft = 1`,
      ).get(id);
      if (!row) return null;
      const { text, quote, plainText } = splitDraftBody({
        contentType: row.content_type as MessageBody['contentType'],
        content: row.content as string,
      });
      this.sql(
        `INSERT INTO drafts (message_id, kind, bcc_recipients, text, quote, format, adopted)
         VALUES (?, 'new', ?, ?, ?, ?, 1)`,
      ).run(id, row.bcc_recipients as string, text, quote, plainText ? 'text' : 'html');
      // The provider leaves out the sender of a draft until it is sent.
      if (row.from_address === '') {
        this.sql('UPDATE messages SET from_name = ?, from_address = ? WHERE id = ?').run(
          row.display_name as string,
          row.email as string,
          id,
        );
      }
      return this.getDraft(id);
    });
  }

  // Stores what the user wrote as a new version for the provider. Returns the folders whose
  // content changed: none when nothing did.
  saveDraft(id: number, content: DraftContent, now = Date.now()): number[] {
    return this.transaction(() => {
      const row = this.sql(
        `SELECT d.text, d.quote, d.format, d.bcc_recipients, m.subject, m.to_recipients,
           m.cc_recipients, m.folder_id, f.sync_round FROM drafts d
         JOIN messages m ON m.id = d.message_id JOIN folders f ON f.id = m.folder_id
         WHERE d.message_id = ?`,
      ).get(id);
      if (!row) return [];
      const plain = row.format === 'text';
      const people = (list: Address[]) =>
        JSON.stringify(list.map(({ name, address }) => ({ name, address })));
      const [to, cc, bcc] = [people(content.to), people(content.cc), people(content.bcc)];
      const same =
        row.text === content.text &&
        row.subject === content.subject &&
        row.to_recipients === to &&
        row.cc_recipients === cc &&
        row.bcc_recipients === bcc;
      if (same) return [];
      const quote = row.quote as string;
      this.sql(
        `UPDATE messages SET subject = ?, preview = ?, to_recipients = ?, cc_recipients = ?,
           bcc_recipients = ?, received_at = ?, sync_round = ? WHERE id = ?`,
      ).run(
        content.subject,
        draftPreview(content.text, quote, plain),
        to,
        cc,
        bcc,
        now,
        row.sync_round as number,
        id,
      );
      this.sql(
        `UPDATE drafts SET text = ?, bcc_recipients = ?, version = version + 1, attempts = 0,
           next_attempt_at = 0 WHERE message_id = ?`,
      ).run(content.text, bcc, id);
      this.writeDraftBody(id, content.text, quote, plain);
      // Plain text shows no pictures, whatever it says.
      if (row.text !== content.text) this.matchPictures(id, plain ? '' : content.text + quote);
      return [row.folder_id as number];
    });
  }

  // Writes a draft from now on as plain text or as HTML, after saving what the editor had. Plain
  // text loses the formatting and the pictures. Only a draft that was written in counts as
  // changed, so one nobody wrote in still goes when it is closed.
  setDraftFormat(
    id: number,
    plainText: boolean,
    content: DraftContent,
    now = Date.now(),
  ): number[] {
    const saved = this.saveDraft(id, content, now);
    return this.transaction(() => {
      const row = this.sql(
        `SELECT d.text, d.quote, d.format, m.folder_id FROM drafts d
         JOIN messages m ON m.id = d.message_id WHERE d.message_id = ?`,
      ).get(id);
      if (!row || (row.format === 'text') === plainText) return saved;
      const { text, quote } = convertDraft(row.text as string, row.quote as string, plainText);
      this.sql(
        `UPDATE drafts SET format = ?, text = ?, quote = ?,
           version = version + (version > 0), attempts = 0, next_attempt_at = 0
         WHERE message_id = ?`,
      ).run(plainText ? 'text' : 'html', text, quote, id);
      this.sql('UPDATE messages SET preview = ? WHERE id = ?').run(
        draftPreview(text, quote, plainText),
        id,
      );
      this.writeDraftBody(id, text, quote, plainText);
      this.matchPictures(id, plainText ? '' : text + quote);
      return [row.folder_id as number];
    });
  }

  // The editor of a draft closed. A draft started here that nobody wrote in goes: the provider
  // never had it. One written elsewhere that nobody changed here is taken from its text again
  // when it opens next, so a change made elsewhere meanwhile shows.
  closeDraft(id: number): number[] {
    return this.transaction(() => {
      this.sql(
        `DELETE FROM drafts WHERE message_id = ? AND adopted = 1 AND version = 0
           AND send_requested_at IS NULL`,
      ).run(id);
      const folderIds = this.threadFolders(id);
      const row = this.sql(
        `DELETE FROM messages WHERE id = ?1 AND remote_id IS NULL
           AND EXISTS (SELECT 1 FROM drafts WHERE message_id = ?1 AND version = 0
             AND adopted = 0 AND send_requested_at IS NULL)
         RETURNING folder_id`,
      ).get(id);
      if (!row) return [];
      this.addCounts(row.folder_id as number, -1, 0);
      return folderIds;
    });
  }

  // The folders with messages of the conversation of a message, which show whether it has a
  // draft. The folder of the message itself is always among them.
  private threadFolders(id: number): number[] {
    return this.sql(
      `SELECT DISTINCT folder_id FROM messages WHERE id = ?1
         OR thread_id = (SELECT thread_id FROM messages WHERE id = ?1)`,
    )
      .all(id)
      .map((row) => row.folder_id as number);
  }

  // Throws a draft away. One the provider has goes to Deleted Items like any message and can be
  // found there. One the provider never had is removed.
  discardDraft(id: number, now = Date.now()): number[] {
    return this.transaction(() => {
      const row = this.sql(
        `SELECT m.remote_id, m.folder_id, m.is_read FROM messages m
         JOIN drafts d ON d.message_id = m.id WHERE m.id = ?`,
      ).get(id);
      if (!row) return [];
      const folderId = row.folder_id as number;
      const folderIds = this.threadFolders(id);
      if (row.remote_id === null) {
        this.sql('DELETE FROM messages WHERE id = ?').run(id);
        this.addCounts(folderId, -1, row.is_read ? 0 : -1);
        return folderIds;
      }
      this.sql('DELETE FROM drafts WHERE message_id = ?').run(id);
      // The files stay as the provider has them.
      this.sql(
        `DELETE FROM attachments WHERE message_id = ? AND (pending IN ('upload', 'inherited',
           'refused', 'unused') OR (pending = 'remove' AND remote_id IS NULL))`,
      ).run(id);
      this.sql(
        "UPDATE attachments SET pending = NULL WHERE message_id = ? AND pending = 'remove'",
      ).run(id);
      this.updateHasAttachments(id);
      const deleted = this.sql("SELECT * FROM folders WHERE account_id = ? AND role = 'deleted'");
      const moved = this.moveRows([id], (accountId) => deleted.get(accountId), now);
      return [...new Set([...folderIds, ...moved])];
    });
  }

  // Drafts that were started but never written in, left behind when the app closed.
  removeUntouchedDrafts(): number[] {
    return this.transaction(() => {
      this.sql(
        'DELETE FROM drafts WHERE adopted = 1 AND version = 0 AND send_requested_at IS NULL',
      ).run();
      const rows = this.sql(
        `DELETE FROM messages WHERE remote_id IS NULL
           AND id IN (SELECT message_id FROM drafts WHERE version = 0 AND adopted = 0
             AND send_requested_at IS NULL)
         RETURNING folder_id`,
      ).all();
      for (const row of rows) this.addCounts(row.folder_id as number, -1, 0);
      return [...new Set(rows.map((row) => row.folder_id as number))];
    });
  }

  private writeDraftBody(messageId: number, text: string, quote: string, plainText: boolean): void {
    const body = draftBody(text, quote, plainText);
    this.sql(
      `INSERT INTO message_bodies (message_id, content_type, content) VALUES (?, ?, ?)
       ON CONFLICT (message_id) DO UPDATE SET content_type = excluded.content_type,
         content = excluded.content`,
    ).run(messageId, body.contentType, body.content);
    this.indexBody(messageId, body);
  }

  // The drafts of an account that the provider does not have as they are here, whose turn it is.
  listDueDrafts(accountId: number, now: number, limit: number): DraftToSend[] {
    return this.sql(
      `SELECT d.message_id FROM drafts d JOIN messages m ON m.id = d.message_id
       WHERE m.account_id = ? AND ${DRAFT_DUE} AND d.next_attempt_at <= ?
       ORDER BY d.next_attempt_at, d.message_id LIMIT ?`,
    )
      .all(accountId, now, limit)
      .flatMap((row) => this.getDraftToSend(row.message_id as number) ?? []);
  }

  getDraftToSend(id: number): DraftToSend | null {
    const row = this.sql(
      `SELECT d.*, m.account_id, m.remote_id, m.subject, m.to_recipients, m.cc_recipients
       FROM drafts d JOIN messages m ON m.id = d.message_id WHERE d.message_id = ?`,
    ).get(id);
    if (!row) return null;
    const refused = this.sql(
      `SELECT name, error FROM attachments WHERE message_id = ? AND pending = 'refused'
       ORDER BY id LIMIT 1`,
    ).get(id);
    return {
      messageId: id,
      accountId: row.account_id as number,
      remoteId: row.remote_id as string | null,
      kind: row.kind as DraftKind,
      sourceRemoteId: row.source_remote_id as string | null,
      version: row.version as number,
      savedVersion: row.saved_version as number,
      attempts: row.attempts as number,
      sending: row.send_requested_at !== null,
      sendRequestedAt: row.send_requested_at as number | null,
      sendAttempted: row.send_attempted === 1,
      subject: row.subject as string,
      to: JSON.parse(row.to_recipients as string) as Address[],
      cc: JSON.parse(row.cc_recipients as string) as Address[],
      bcc: JSON.parse(row.bcc_recipients as string) as Address[],
      body: draftBody(row.text as string, row.quote as string, row.format === 'text'),
      attachmentsDue: this.nextAttachmentChange(id) !== null,
      refused: refused ? { name: refused.name as string, error: refused.error as string } : null,
    };
  }

  // What comes next for the provider about the files of a draft, or null when it has them all.
  // The attachments of a new forward are compared first, then removals go, then uploads.
  nextAttachmentChange(messageId: number): AttachmentChange | null {
    const rows = this.sql(
      `SELECT a.id, a.remote_id, a.name, a.content_type, a.size, a.pending, a.upload_url,
         a.upload_offset, a.is_inline, a.content_id FROM attachments a
       WHERE a.message_id = ? AND ${ATTACHMENT_DUE} ORDER BY a.id`,
    ).all(messageId);
    if (rows.some((row) => row.remote_id === null && row.pending !== 'upload')) {
      return { kind: 'compare' };
    }
    const removal = rows.find((row) => row.pending === 'remove');
    if (removal) {
      return { kind: 'remove', id: removal.id as number, remoteId: removal.remote_id as string };
    }
    const upload = rows[0];
    if (!upload) return null;
    return {
      kind: 'upload',
      id: upload.id as number,
      name: upload.name as string,
      contentType: upload.content_type as string,
      size: upload.size as number,
      uploadUrl: upload.upload_url as string | null,
      offset: upload.upload_offset as number,
      contentId: upload.is_inline === 1 ? (upload.content_id as string) : null,
    };
  }

  // A part of a file waiting to be uploaded. Offset and length are in bytes.
  readAttachmentPart(id: number, offset: number, length: number): Uint8Array {
    const row = this.sql(
      'SELECT substr(content, ?, ?) AS part FROM attachment_contents WHERE attachment_id = ?',
    ).get(offset + 1, length, id);
    return (row?.part as Uint8Array | undefined) ?? new Uint8Array();
  }

  uploadStarted(id: number, uploadUrl: string): void {
    this.sql('UPDATE attachments SET upload_url = ?, upload_offset = 0 WHERE id = ?').run(
      uploadUrl,
      id,
    );
  }

  uploadProgressed(id: number, offset: number): void {
    this.sql('UPDATE attachments SET upload_offset = ? WHERE id = ?').run(offset, id);
  }

  // The place of an upload expired. It starts again from the beginning.
  uploadLost(id: number): void {
    this.sql('UPDATE attachments SET upload_url = NULL, upload_offset = 0 WHERE id = ?').run(id);
  }

  // The IDs at the provider of the files of a message that are known here.
  knownAttachmentIds(messageId: number): string[] {
    return this.sql(
      'SELECT remote_id FROM attachments WHERE message_id = ? AND remote_id IS NOT NULL',
    )
      .all(messageId)
      .map((row) => row.remote_id as string);
  }

  // The provider has the file now. Returns the folder of its message, whose list shows it.
  attachmentUploaded(id: number, remoteId: string): number[] {
    return this.transaction(() => {
      const row = this.sql(
        `UPDATE attachments SET remote_id = ?, pending = NULL, upload_url = NULL,
           upload_offset = 0 WHERE id = ? AND pending = 'upload'
         RETURNING message_id, (SELECT folder_id FROM messages WHERE id = message_id) AS folder_id`,
      ).get(remoteId, id);
      if (!row) return [];
      // The text may have been fetched meanwhile, with the new file in its list.
      this.sql('DELETE FROM attachments WHERE message_id = ? AND remote_id = ? AND id <> ?').run(
        row.message_id as number,
        remoteId,
        id,
      );
      return [row.folder_id as number];
    });
  }

  // The provider removed the file, or does not have it any more. A picture kept here stays for
  // undo, or goes up again if it came back to the text meanwhile.
  attachmentRemoved(id: number): void {
    this.sql(
      `UPDATE attachments SET remote_id = NULL,
         pending = CASE WHEN pending = 'remove' THEN 'unused' ELSE 'upload' END
       WHERE id = ? AND is_inline = 1
         AND EXISTS (SELECT 1 FROM attachment_contents WHERE attachment_id = attachments.id)`,
    ).run(id);
    this.sql("DELETE FROM attachments WHERE id = ? AND pending = 'remove'").run(id);
  }

  // The provider will not take the file. It stays in the draft with the reason, and the draft is
  // not sent with it. Returns the folder of its message.
  attachmentRefused(id: number, error: string): number[] {
    return this.transaction(() => {
      const row = this.sql(
        `UPDATE attachments SET pending = 'refused', error = ?, upload_url = NULL,
           upload_offset = 0 WHERE id = ? AND pending = 'upload'
         RETURNING message_id, (SELECT folder_id FROM messages WHERE id = message_id) AS folder_id`,
      ).get(error, id);
      if (!row) return [];
      this.updateHasAttachments(row.message_id as number);
      return [row.folder_id as number];
    });
  }

  // The provider made a forward with the files of the message it forwards. They take the place
  // of the ones shown meanwhile, found by name and size, and one the user removed meanwhile is
  // removed there too. What the provider did not bring is not part of the draft. Returns the
  // folder of the draft.
  forwardAttachmentsArrived(messageId: number, found: NewAttachment[]): number[] {
    return this.transaction(() => {
      // Ones the sync may have brought in with the text meanwhile are compared again.
      this.sql('DELETE FROM attachments WHERE message_id = ? AND pending IS NULL').run(messageId);
      const waiting = this.sql(
        `SELECT id, name, size FROM attachments WHERE message_id = ? AND remote_id IS NULL
           AND pending IN ('inherited', 'remove') ORDER BY id`,
      ).all(messageId);
      const insert = this.sql(
        `INSERT INTO attachments (message_id, remote_id, name, content_type, size, is_inline,
           content_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const take = this.sql(
        `UPDATE attachments SET remote_id = ?,
           pending = CASE WHEN pending = 'remove' THEN 'remove' END WHERE id = ?`,
      );
      for (const entry of found) {
        if (!entry.remoteId) continue;
        const index = entry.isInline
          ? -1
          : waiting.findIndex((row) => row.name === entry.name && row.size === entry.size);
        if (index >= 0) {
          take.run(entry.remoteId, waiting[index]!.id as number);
          waiting.splice(index, 1);
          continue;
        }
        insert.run(
          messageId,
          entry.remoteId,
          entry.name,
          entry.contentType,
          entry.size,
          entry.isInline ? 1 : 0,
          entry.contentId ?? null,
        );
      }
      this.sql(
        `DELETE FROM attachments WHERE message_id = ? AND remote_id IS NULL
           AND pending IN ('inherited', 'remove')`,
      ).run(messageId);
      this.updateHasAttachments(messageId);
      const folder = this.sql('SELECT folder_id FROM messages WHERE id = ?').get(messageId);
      return folder ? [folder.folder_id as number] : [];
    });
  }

  // A provider that takes a draft whole, like a mail server, brings no files itself and gives
  // them no IDs. A file the draft has from elsewhere, as from the message it forwards, is fetched
  // and kept here.
  keepAttachment(id: number, content: Uint8Array): void {
    this.transaction(() => {
      this.sql(
        `INSERT INTO attachment_contents (attachment_id, content) VALUES (?, ?)
         ON CONFLICT (attachment_id) DO UPDATE SET content = excluded.content`,
      ).run(id, content);
      this.sql(
        `UPDATE attachments SET remote_id = NULL,
           pending = CASE WHEN pending = 'inherited' THEN NULL ELSE pending END WHERE id = ?`,
      ).run(id);
    });
  }

  // Such a provider has the draft now, with all its files: none of them waits any more. They
  // stay here. A picture that left the text is kept for undo. Returns the folder of the draft.
  draftFilesSaved(messageId: number): number[] {
    return this.transaction(() => {
      this.sql(
        `UPDATE attachments SET remote_id = NULL, pending = 'unused'
         WHERE message_id = ? AND pending = 'remove' AND is_inline = 1
           AND EXISTS (SELECT 1 FROM attachment_contents WHERE attachment_id = attachments.id)`,
      ).run(messageId);
      this.sql("DELETE FROM attachments WHERE message_id = ? AND pending = 'remove'").run(
        messageId,
      );
      this.sql(
        `UPDATE attachments SET remote_id = NULL, upload_url = NULL, upload_offset = 0,
           pending = CASE WHEN pending = 'upload' THEN NULL ELSE pending END
         WHERE message_id = ?`,
      ).run(messageId);
      this.updateHasAttachments(messageId);
      const folder = this.sql('SELECT folder_id FROM messages WHERE id = ?').get(messageId);
      return folder ? [folder.folder_id as number] : [];
    });
  }

  // The messages that wait in the Outbox to be sent, of the accounts of a provider.
  waitingToSend(provider: string): number[] {
    return this.sql(
      `SELECT d.message_id FROM drafts d JOIN messages m ON m.id = d.message_id
       JOIN accounts a ON a.id = m.account_id
       WHERE a.provider = ? AND d.send_requested_at IS NOT NULL ORDER BY d.message_id`,
    )
      .all(provider)
      .map((row) => row.message_id as number);
  }

  hasDraftsToSend(accountId: number): boolean {
    return this.nextDraftAt(accountId) !== null;
  }

  // When the next draft is due for the provider, or null when the provider has all of them.
  nextDraftAt(accountId: number): number | null {
    const row = this.sql(
      `SELECT min(d.next_attempt_at) AS next FROM drafts d JOIN messages m ON m.id = d.message_id
       WHERE m.account_id = ? AND ${DRAFT_DUE}`,
    ).get(accountId);
    return (row?.next as number | null) ?? null;
  }

  // The provider made the draft, in its Drafts folder. If it is in another folder here, it is
  // moved there too. One that waits in the Outbox here is sent from where it waited before.
  // False when the draft was thrown away meanwhile: then the one the provider just made goes to
  // Deleted Items.
  draftCreated(accountId: number, messageId: number, remoteId: string, now = Date.now()): boolean {
    return this.transaction(() => {
      const drafts = this.sql(
        "SELECT id, remote_id FROM folders WHERE account_id = ? AND role = 'drafts'",
      ).get(accountId);
      // The sync may have brought the new draft in before its ID was known here.
      const twin = this.sql(
        'DELETE FROM messages WHERE account_id = ? AND remote_id = ? AND id <> ? RETURNING folder_id',
      ).get(accountId, remoteId, messageId);
      if (twin) this.addCounts(twin.folder_id as number, -1, 0);
      const row = this.sql(
        `UPDATE messages SET remote_id = ? WHERE id = ?
         RETURNING coalesce(
           (SELECT send_folder_id FROM drafts WHERE message_id = messages.id
             AND send_requested_at IS NOT NULL),
           folder_id) AS folder_id`,
      ).get(remoteId, messageId);
      const draftsRemoteId = drafts?.remote_id as string | null | undefined;
      if (!draftsRemoteId) return row !== undefined;
      if (!row) {
        const deleted = this.sql(
          "SELECT remote_id FROM folders WHERE account_id = ? AND role = 'deleted'",
        ).get(accountId);
        const target = deleted?.remote_id as string | null | undefined;
        if (target) this.queue(accountId, 'move', remoteId, target, draftsRemoteId, now);
        return false;
      }
      const here = this.sql('SELECT remote_id FROM folders WHERE id = ?').get(
        row.folder_id as number,
      )?.remote_id as string | null | undefined;
      if (row.folder_id !== drafts!.id && here) {
        this.queue(accountId, 'move', remoteId, here, draftsRemoteId, now);
      }
      return true;
    });
  }

  // The provider has this version now. A newer one saved meanwhile still waits.
  draftSaved(messageId: number, version: number): void {
    this.sql(
      `UPDATE drafts SET saved_version = max(saved_version, ?), attempts = 0, next_attempt_at = 0
       WHERE message_id = ?`,
    ).run(version, messageId);
  }

  delayDraft(messageId: number, until: number): void {
    this.sql(
      'UPDATE drafts SET attempts = attempts + 1, next_attempt_at = ? WHERE message_id = ?',
    ).run(until, messageId);
  }

  // The provider has the draft no more: it was sent or deleted elsewhere while the user wrote
  // here. It is made again, so the text is not lost.
  draftGone(messageId: number): void {
    this.transaction(() => {
      this.sql('UPDATE messages SET remote_id = NULL WHERE id = ?').run(messageId);
      this.sql('UPDATE drafts SET send_attempted = 0 WHERE message_id = ?').run(messageId);
      // Files kept here go up again. A forward brings the files of its message again. Others
      // the provider had are lost with the draft there.
      const forward = this.sql(
        "SELECT 1 FROM drafts WHERE message_id = ? AND kind = 'forward' AND source_remote_id IS NOT NULL",
      ).get(messageId);
      this.sql(
        `DELETE FROM attachments WHERE message_id = ? AND is_inline = 0 AND remote_id IS NOT NULL
           AND (pending = 'remove' OR (pending IS NULL AND ? = 0 AND NOT EXISTS
             (SELECT 1 FROM attachment_contents WHERE attachment_id = attachments.id)))`,
      ).run(messageId, forward ? 1 : 0);
      // Pictures kept here go up again; those that left the text stay for undo. The provider
      // makes its copies of the quote's pictures again with an answer or forward.
      this.sql(
        `DELETE FROM attachments WHERE message_id = ? AND is_inline = 1 AND NOT EXISTS
           (SELECT 1 FROM attachment_contents WHERE attachment_id = attachments.id)`,
      ).run(messageId);
      this.sql(
        `UPDATE attachments SET remote_id = NULL, upload_url = NULL, upload_offset = 0,
           pending = CASE WHEN pending IN ('remove', 'unused') THEN 'unused'
             WHEN pending = 'refused' THEN 'refused' ELSE 'upload' END
         WHERE message_id = ? AND is_inline = 1`,
      ).run(messageId);
      this.sql(
        `UPDATE attachments SET remote_id = NULL, upload_url = NULL, upload_offset = 0,
           pending = CASE
             WHEN EXISTS (SELECT 1 FROM attachment_contents WHERE attachment_id = attachments.id)
               AND coalesce(pending, '') <> 'refused' THEN 'upload'
             WHEN pending IS NULL THEN 'inherited'
             ELSE pending END
         WHERE message_id = ? AND is_inline = 0`,
      ).run(messageId);
      this.updateHasAttachments(messageId);
    });
  }

  // The message a draft answers is gone at the provider. The draft is made as a message of its own.
  forgetDraftSource(messageId: number): void {
    this.sql('UPDATE drafts SET source_remote_id = NULL WHERE message_id = ?').run(messageId);
  }

  // Moves a message here only, without a change for the provider. It takes the round of its new
  // folder, so a round that runs there does not take it for gone.
  private placeMessage(id: number, folder: Row): void {
    this.sql('UPDATE messages SET folder_id = ?, sync_round = ? WHERE id = ?').run(
      folder.id as number,
      folder.sync_round as number,
      id,
    );
  }

  // The user sends the draft. It waits in the Outbox until the provider took it, also while
  // offline, and goes no earlier than after the delay, so the user can take it back meanwhile.
  // Returns the folders whose content changed, or null when there is no such draft.
  requestSend(id: number, now = Date.now(), delay = 0): number[] | null {
    return this.transaction(() => {
      const row = this.sql(
        `SELECT m.account_id, m.folder_id, m.is_read FROM drafts d
         JOIN messages m ON m.id = d.message_id
         WHERE d.message_id = ? AND d.send_requested_at IS NULL`,
      ).get(id);
      if (!row) return null;
      const from = row.folder_id as number;
      const folderIds = new Set(this.threadFolders(id));
      this.sql(
        `UPDATE drafts SET send_requested_at = ?, send_folder_id = ?, send_attempted = 0,
           send_error = NULL, attempts = 0, next_attempt_at = ? WHERE message_id = ?`,
      ).run(now, from, delay > 0 ? now + delay : 0, id);
      const outbox = this.sql(
        "SELECT id, sync_round FROM folders WHERE account_id = ? AND role = 'outbox'",
      ).get(row.account_id as number);
      if (outbox && outbox.id !== from) {
        this.placeMessage(id, outbox);
        const unread = row.is_read ? 0 : 1;
        this.addCounts(from, -1, -unread);
        this.addCounts(outbox.id as number, 1, unread);
        folderIds.add(outbox.id as number);
      }
      return [...folderIds];
    });
  }

  // A request to send left for the provider. Until it is known how it ended, the message is not
  // sent again. False once the provider answered that it did not take the message.
  sendAttempted(messageId: number, attempted = true): void {
    this.sql('UPDATE drafts SET send_attempted = ? WHERE message_id = ?').run(
      attempted ? 1 : 0,
      messageId,
    );
  }

  // The provider sent the message. With immutable IDs, its copy in Sent Items keeps the ID, so
  // the message goes there here as well. Without keep, the provider files a copy of its own
  // that the sync brings, and the one here goes. Returns the folders whose content changed.
  draftSent(messageId: number, now = Date.now(), keep = true): number[] {
    return this.transaction(() => {
      // Without a provider, the files of a forward are still those of the forwarded message.
      // They are copied, so they open from the sent message too.
      this.sql(
        `INSERT OR IGNORE INTO attachment_contents (attachment_id, content)
         SELECT a.id, c.content FROM attachments a JOIN drafts d ON d.message_id = a.message_id
         JOIN attachments s ON s.message_id = d.source_id AND s.name = a.name AND s.size = a.size
           AND s.is_inline = 0
         JOIN attachment_contents c ON c.attachment_id = s.id
         WHERE a.message_id = ? AND a.pending = 'inherited' AND a.remote_id IS NULL`,
      ).run(messageId);
      const row = this.sql(
        `DELETE FROM drafts WHERE message_id = ? RETURNING
           (SELECT account_id FROM messages WHERE id = message_id) AS account_id`,
      ).get(messageId);
      if (!row) return [];
      this.sql('UPDATE messages SET is_draft = 0 WHERE id = ?').run(messageId);
      // Files the provider has are fetched from there when opened, like those of other mail.
      this.sql(
        `DELETE FROM attachment_contents WHERE attachment_id IN (SELECT id FROM attachments
           WHERE message_id = ? AND remote_id IS NOT NULL AND is_inline = 0)`,
      ).run(messageId);
      this.sql(
        "DELETE FROM attachments WHERE message_id = ? AND pending IN ('remove', 'unused')",
      ).run(messageId);
      this.sql('UPDATE attachments SET pending = NULL, upload_url = NULL WHERE message_id = ?').run(
        messageId,
      );
      const folderIds = new Set(this.threadFolders(messageId));
      const sent = this.sql(
        "SELECT id, sync_round FROM folders WHERE account_id = ? AND role = 'sent'",
      ).get(row.account_id as number);
      const message = this.sql('SELECT folder_id, is_read FROM messages WHERE id = ?').get(
        messageId,
      );
      if (!message) return [...folderIds];
      const from = message.folder_id as number;
      const unread = message.is_read ? 0 : 1;
      if (sent && keep && sent.id !== from) {
        this.placeMessage(messageId, sent);
        this.sql('UPDATE messages SET received_at = ?, is_read = 1 WHERE id = ?').run(
          now,
          messageId,
        );
        this.addCounts(from, -1, -unread);
        this.addCounts(sent.id as number, 1, 0);
        folderIds.add(sent.id as number);
      } else if (!sent || !keep) {
        // Without a Sent Items folder here, the sync brings the copy once it is there.
        this.sql('DELETE FROM messages WHERE id = ?').run(messageId);
        this.addCounts(from, -1, -unread);
      }
      return [...folderIds];
    });
  }

  // The provider refused to send the message. It goes back to where it waited before, as a
  // draft again, with the reason for the user.
  sendRefused(messageId: number, reason: string): number[] {
    return this.takeBack(messageId, reason) ?? [];
  }

  // The user takes back a message that waits to be sent. Null when it is too late: the request
  // to send it left, or it is no longer waiting.
  unsend(messageId: number): number[] | null {
    return this.takeBack(messageId, null);
  }

  // A message that waits in the Outbox goes back to where it waited before, as a draft again.
  // Without a reason, only while no request to send it has left.
  private takeBack(messageId: number, reason: string | null): number[] | null {
    return this.transaction(() => {
      const row = this.sql(
        `UPDATE drafts SET send_requested_at = NULL, send_attempted = 0, send_error = ?,
           attempts = 0, next_attempt_at = 0
         WHERE message_id = ? AND send_requested_at IS NOT NULL
           AND (? IS NOT NULL OR send_attempted = 0)
         RETURNING send_folder_id, (SELECT account_id FROM messages WHERE id = message_id)
           AS account_id`,
      ).get(reason, messageId, reason);
      if (!row) return null;
      const back =
        (row.send_folder_id !== null &&
          this.sql('SELECT id, sync_round FROM folders WHERE id = ?').get(
            row.send_folder_id as number,
          )) ||
        this.sql("SELECT id, sync_round FROM folders WHERE account_id = ? AND role = 'drafts'").get(
          row.account_id as number,
        );
      const folderIds = new Set(this.threadFolders(messageId));
      const message = this.sql('SELECT folder_id, is_read FROM messages WHERE id = ?').get(
        messageId,
      );
      if (back && message && back.id !== message.folder_id) {
        this.placeMessage(messageId, back);
        const unread = message.is_read ? 0 : 1;
        this.addCounts(message.folder_id as number, -1, -unread);
        this.addCounts(back.id as number, 1, unread);
        folderIds.add(back.id as number);
      }
      return [...folderIds];
    });
  }

  // Drafts with a version the provider does not have yet, or that wait to be sent, by their ID
  // there.
  private pendingDrafts(accountId: number): Set<string> {
    const rows = this.sql(
      `SELECT m.remote_id FROM drafts d JOIN messages m ON m.id = d.message_id
       WHERE m.account_id = ? AND m.remote_id IS NOT NULL AND ${DRAFT_DUE}`,
    ).all(accountId);
    return new Set(rows.map((row) => row.remote_id as string));
  }

  setSetting(key: string, value: string): void {
    this.sql(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    ).run(key, value);
  }

  listSignatures(): Signature[] {
    return this.sql(
      `SELECT s.* FROM signatures s JOIN accounts a ON a.id = s.account_id
       ORDER BY a.sort_order, a.id, lower(s.name), s.id`,
    )
      .all()
      .map((row) => ({
        id: row.id as number,
        accountId: row.account_id as number,
        name: row.name as string,
        html: row.html as string,
        forNew: row.for_new === 1,
        forReplies: row.for_replies === 1,
      }));
  }

  // Adds a signature, or changes the one with the ID. Null when the account or the signature is
  // gone, or the account has as many as it may. Accounts in web mode have the signatures of
  // Outlook on the web.
  saveSignature(
    signature: { id?: number; accountId: number; name: string; html: string },
    now = Date.now(),
  ): number | null {
    const { id, accountId, name, html } = signature;
    return this.transaction(() => {
      if (id !== undefined) {
        const row = this.sql(
          'UPDATE signatures SET name = ?, html = ? WHERE id = ? AND account_id = ? RETURNING id',
        ).get(name, html, id, accountId);
        return row ? id : null;
      }
      const provider = this.getAccount(accountId)?.provider;
      if (provider === undefined || provider === 'web') return null;
      const { count } = this.sql(
        'SELECT count(*) AS count FROM signatures WHERE account_id = ?',
      ).get(accountId)!;
      if ((count as number) >= MAX_SIGNATURES) return null;
      const result = this.sql(
        'INSERT INTO signatures (account_id, name, html, created_at) VALUES (?, ?, ?, ?)',
      ).run(accountId, name, html, now);
      return Number(result.lastInsertRowid);
    });
  }

  deleteSignature(id: number): void {
    this.sql('DELETE FROM signatures WHERE id = ?').run(id);
  }

  // Which signatures new mail and replies of the account start with. Null, or the ID of another
  // account's signature, for none.
  setSignatureDefaults(accountId: number, forNew: number | null, forReplies: number | null): void {
    this.sql(
      'UPDATE signatures SET for_new = id IS ?, for_replies = id IS ? WHERE account_id = ?',
    ).run(forNew, forReplies, accountId);
  }

  // Puts the words of a stored text into the search index, in place of what was there. The
  // index takes a second row with the same ID without complaint, so the old one goes first.
  indexBody(messageId: number, body: MessageBody): void {
    this.sql('DELETE FROM message_text_fts WHERE rowid = ?').run(messageId);
    this.sql('INSERT INTO message_text_fts (rowid, text) VALUES (?, ?)').run(
      messageId,
      bodyText(body),
    );
  }

  clearTextIndex(): void {
    this.sql("INSERT INTO message_text_fts (message_text_fts) VALUES ('delete-all')").run();
  }

  // Writes used by providers when they bring in data.

  insertAccount(provider: string, email: string, displayName: string, sortOrder: number): number {
    const result = this.sql(
      'INSERT INTO accounts (provider, email, display_name, sort_order) VALUES (?, ?, ?, ?)',
    ).run(provider, email, displayName, sortOrder);
    return Number(result.lastInsertRowid);
  }

  // Returns the existing account when this one was added before.
  addAccount(provider: string, remoteId: string, email: string, displayName: string): number {
    const existing = this.sql('SELECT id FROM accounts WHERE provider = ? AND remote_id = ?').get(
      provider,
      remoteId,
    );
    if (existing) return existing.id as number;

    const order = this.sql('SELECT coalesce(max(sort_order), -1) + 1 AS next FROM accounts').get();
    const result = this.sql(
      `INSERT INTO accounts (provider, remote_id, email, display_name, sort_order)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(provider, remoteId, email, displayName, order!.next as number);
    return Number(result.lastInsertRowid);
  }

  // Deletes the account with its folders and messages. Returns what it was.
  removeAccount(id: number): { provider: string; remoteId: string | null } | null {
    const row = this.sql('DELETE FROM accounts WHERE id = ? RETURNING provider, remote_id').get(id);
    return row
      ? { provider: row.provider as string, remoteId: row.remote_id as string | null }
      : null;
  }

  deleteAllAccounts(): void {
    this.db.exec('DELETE FROM accounts');
  }

  insertFolder(folder: NewFolder): number {
    const result = this.sql(
      `INSERT INTO folders (account_id, parent_id, name, role, sort_order, is_favorite)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      folder.accountId,
      folder.parentId,
      folder.name,
      folder.role,
      folder.sortOrder,
      folder.isFavorite ? 1 : 0,
    );
    return Number(result.lastInsertRowid);
  }

  insertThread(accountId: number): number {
    const result = this.sql('INSERT INTO threads (account_id) VALUES (?)').run(accountId);
    return Number(result.lastInsertRowid);
  }

  // Does not touch the folder counters. Call addToFolderCounts or recountFolders afterwards.
  insertMessage(message: NewMessage): number {
    const result = this.sql(
      `INSERT INTO messages (account_id, folder_id, thread_id, subject, preview, from_name,
         from_address, to_recipients, cc_recipients, received_at, is_read, is_flagged, is_focused,
         has_attachments, importance, is_draft, categories)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      message.accountId,
      message.folderId,
      message.threadId,
      message.subject,
      message.preview,
      message.from.name,
      message.from.address,
      JSON.stringify(message.to),
      JSON.stringify(message.cc),
      message.receivedAt,
      message.isRead ? 1 : 0,
      message.isFlagged ? 1 : 0,
      message.isFocused ? 1 : 0,
      message.hasAttachments ? 1 : 0,
      IMPORTANCE.indexOf(message.importance),
      message.isDraft ? 1 : 0,
      JSON.stringify(message.categories ?? []),
    );
    return Number(result.lastInsertRowid);
  }

  addToFolderCounts(folderId: number, total: number, unread: number): void {
    this.sql(
      'UPDATE folders SET total_count = total_count + ?, unread_count = unread_count + ? WHERE id = ?',
    ).run(total, unread, folderId);
  }

  recountFolders(folderIds: number[]): void {
    const recount = this.sql(
      `UPDATE folders SET
         total_count = (SELECT count(*) FROM messages WHERE folder_id = ?1),
         unread_count = (SELECT count(*) FROM messages WHERE folder_id = ?1 AND is_read = 0)
       WHERE id = ?1`,
    );
    for (const folderId of folderIds) recount.run(folderId);
  }

  // Writes used by the sync with a mail provider.

  listRemoteAccounts(provider: string): { id: number; remoteId: string; email: string }[] {
    return this.sql(
      `SELECT id, remote_id, email FROM accounts
       WHERE provider = ? AND remote_id IS NOT NULL ORDER BY id`,
    )
      .all(provider)
      .map((row) => ({
        id: row.id as number,
        remoteId: row.remote_id as string,
        email: row.email as string,
      }));
  }

  listSyncFolders(accountId: number): SyncFolder[] {
    return this.sql(
      `SELECT id, remote_id, role, sync_link, sync_pending, sync_round FROM folders
       WHERE account_id = ? AND remote_id IS NOT NULL ORDER BY sort_order, id`,
    )
      .all(accountId)
      .map((row) => ({
        id: row.id as number,
        remoteId: row.remote_id as string,
        role: row.role as FolderRole | null,
        syncLink: row.sync_link as string | null,
        syncPending: row.sync_pending as number,
        syncRound: row.sync_round as number,
      }));
  }

  // Known messages of a folder with what a mail server keeps as flags of a message, to compare
  // them with what the server has. The categories are the stored text, a JSON list of names.
  listFolderMessageStates(
    folderId: number,
  ): { remoteId: string; isRead: boolean; isFlagged: boolean; categories: string }[] {
    return this.sql(
      `SELECT remote_id, is_read, is_flagged, categories FROM messages
       WHERE folder_id = ? AND remote_id IS NOT NULL`,
    )
      .all(folderId)
      .map((row) => ({
        remoteId: row.remote_id as string,
        isRead: row.is_read === 1,
        isFlagged: row.is_flagged === 1,
        categories: row.categories as string,
      }));
  }

  // The names of the categories of an account, in their order.
  categoryNames(accountId: number): string[] {
    return this.sql('SELECT name FROM categories WHERE account_id = ? ORDER BY position')
      .all(accountId)
      .map((row) => row.name as string);
  }

  // Makes the local folders of an account match the list. Returns whether anything changed.
  saveRemoteFolders(accountId: number, folders: RemoteFolder[]): boolean {
    return this.transaction(() => {
      const known = new Map<string, Row>();
      const rows = this.sql(
        'SELECT * FROM folders WHERE account_id = ? AND remote_id IS NOT NULL',
      ).all(accountId);
      for (const row of rows) known.set(row.remote_id as string, row);
      let changed = false;
      const waiting = this.waitingCounts(accountId);

      // New folders first, so every parent exists before a folder points to it.
      const ids = new Map<string, number>();
      for (const folder of folders) {
        const row = known.get(folder.remoteId);
        if (row) {
          ids.set(folder.remoteId, row.id as number);
          continue;
        }
        const result = this.sql(
          'INSERT INTO folders (account_id, remote_id, name, is_favorite) VALUES (?, ?, ?, ?)',
        ).run(accountId, folder.remoteId, folder.name, folder.role === 'inbox' ? 1 : 0);
        ids.set(folder.remoteId, Number(result.lastInsertRowid));
        changed = true;
      }

      const update = this.sql(
        `UPDATE folders SET parent_id = ?, name = ?, role = ?, sort_order = ?, total_count = ?,
           unread_count = ? WHERE id = ?`,
      );
      for (const folder of folders) {
        const parentId = folder.parentRemoteId ? (ids.get(folder.parentRemoteId) ?? null) : null;
        const id = ids.get(folder.remoteId)!;
        // The counters of the provider do not know yet what waits to be sent there.
        const total = Math.max(folder.totalCount + (waiting.get(id)?.total ?? 0), 0);
        const unread = Math.max(folder.unreadCount + (waiting.get(id)?.unread ?? 0), 0);
        const row = known.get(folder.remoteId);
        const same =
          row &&
          row.parent_id === parentId &&
          row.name === folder.name &&
          row.role === folder.role &&
          row.sort_order === folder.sortOrder &&
          row.total_count === total &&
          row.unread_count === unread;
        if (same) continue;
        update.run(parentId, folder.name, folder.role, folder.sortOrder, total, unread, id);
        changed = true;
      }

      for (const [remoteId, row] of known) {
        if (ids.has(remoteId)) continue;
        this.sql('DELETE FROM folders WHERE id = ?').run(row.id as number);
        changed = true;
      }
      return changed;
    });
  }

  setFolderSync(folderId: number, link: string | null, pending: number): void {
    this.sql('UPDATE folders SET sync_link = ?, sync_pending = ? WHERE id = ?').run(
      link,
      pending,
      folderId,
    );
  }

  // Starts a round that reads the folder from the start. Returns the number of the round.
  startFolderRound(folderId: number): number {
    const row = this.sql(
      `UPDATE folders SET sync_round = sync_round + 1, sync_link = NULL, sync_pending = 1
       WHERE id = ? RETURNING sync_round`,
    ).get(folderId);
    return row!.sync_round as number;
  }

  // Removes what a round from the start did not meet: it is no longer in the folder.
  // A message moved here whose move the provider does not have yet is not gone, and neither is
  // a draft whose latest version, or the draft itself, the provider does not have yet, or one
  // that waits in the Outbox here while the provider still has it in Drafts.
  finishFolderRound(folderId: number, round: number): number {
    const result = this.sql(
      `DELETE FROM messages WHERE folder_id = ? AND sync_round < ? AND remote_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM operations o WHERE o.account_id = messages.account_id
           AND o.remote_id = messages.remote_id AND o.kind = 'move')
         AND NOT EXISTS (SELECT 1 FROM drafts d WHERE d.message_id = messages.id
           AND ${DRAFT_DUE})`,
    ).run(folderId, round);
    return Number(result.changes);
  }

  // Stores one page of a folder's headers. Returns the folders whose content changed, and the
  // messages that were not here before.
  saveRemoteMessages(
    accountId: number,
    folderId: number,
    round: number,
    messages: RemoteMessage[],
    removedIds: string[],
  ): { changedFolderIds: number[]; insertedIds: number[] } {
    const find = this.sql(
      'SELECT id, folder_id, preview, is_draft FROM messages WHERE account_id = ? AND remote_id = ?',
    );
    const dropBody = this.sql('DELETE FROM message_bodies WHERE message_id = ?');
    const met = this.sql('UPDATE messages SET sync_round = ? WHERE id = ? AND folder_id = ?');
    const thread = this.sql(
      `INSERT INTO threads (account_id, remote_id) VALUES (?, ?)
       ON CONFLICT (account_id, remote_id) WHERE remote_id IS NOT NULL
       DO UPDATE SET remote_id = excluded.remote_id RETURNING id`,
    );
    const insert = this.sql(
      `INSERT INTO messages (account_id, folder_id, thread_id, remote_id, subject, preview,
         from_name, from_address, to_recipients, cc_recipients, bcc_recipients, received_at,
         is_read, is_flagged, is_focused, has_attachments, importance, is_draft, categories,
         sync_round)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    // A field the provider left out arrives as NULL and keeps its stored value.
    const update = this.sql(
      `UPDATE messages SET folder_id = ?, sync_round = ?,
         thread_id = coalesce(?, thread_id), subject = coalesce(?, subject),
         preview = coalesce(?, preview), from_name = coalesce(?, from_name),
         from_address = coalesce(?, from_address), to_recipients = coalesce(?, to_recipients),
         cc_recipients = coalesce(?, cc_recipients), bcc_recipients = coalesce(?, bcc_recipients),
         received_at = coalesce(?, received_at), is_read = coalesce(?, is_read),
         is_flagged = coalesce(?, is_flagged), is_focused = coalesce(?, is_focused),
         has_attachments = coalesce(?, has_attachments), importance = coalesce(?, importance),
         is_draft = coalesce(?, is_draft), categories = coalesce(?, categories)
       WHERE id = ?`,
    );
    // A draft sent elsewhere is a draft no more. One with changes for the provider is not met
    // here: reports about it are left alone.
    const sentElsewhere = this.sql('DELETE FROM drafts WHERE message_id = ?');
    // A message that moved may already be stored in its new folder. Then it must stay.
    const remove = this.sql(
      'DELETE FROM messages WHERE account_id = ? AND remote_id = ? AND folder_id = ? RETURNING id',
    );
    const flag = (value: boolean | undefined) => (value === undefined ? null : value ? 1 : 0);
    const json = (value: Address[] | string[] | undefined) =>
      value ? JSON.stringify(value) : null;

    return this.transaction(() => {
      const changed = new Set<number>();
      const inserted: number[] = [];
      const waiting = this.waitingChanges(accountId);
      const pending = this.pendingDrafts(accountId);
      for (const { remoteId, fields: reported } of messages) {
        // What the provider reports before it has the changes made here must not undo them. A
        // message on its way to another folder is left alone, and so is a draft the user wrote
        // more in since the last version the provider has, or one that waits to be sent.
        const own = waiting.get(remoteId);
        if (own?.move || pending.has(remoteId)) continue;
        const existing = find.get(accountId, remoteId);
        // A sent message is never a draft again. A report that says so is older than what is
        // known here, as while the provider still sends a large message that was sent here. The
        // message was still met, should the folder be read from the start.
        if (existing?.is_draft === 0 && reported.isDraft === true) {
          met.run(round, existing.id as number, folderId);
          continue;
        }
        const read = own?.read?.value;
        const flagged = own?.flag?.value;
        const fields = {
          ...reported,
          isRead: typeof read === 'boolean' ? read : reported.isRead,
          isFlagged: typeof flagged === 'boolean' ? flagged : reported.isFlagged,
          categories: own?.categories ? parseCategories(own.categories.value) : reported.categories,
        };
        const threadId = fields.conversationId
          ? (thread.get(accountId, fields.conversationId)!.id as number)
          : null;
        const importance = fields.importance ? IMPORTANCE.indexOf(fields.importance) : null;
        if (existing) {
          // A new preview means the text changed, as with a draft. It is fetched again.
          if (fields.preview !== undefined && fields.preview !== existing.preview) {
            dropBody.run(existing.id as number);
          }
          update.run(
            folderId,
            round,
            threadId,
            fields.subject ?? null,
            fields.preview ?? null,
            fields.from?.name ?? null,
            fields.from?.address ?? null,
            json(fields.to),
            json(fields.cc),
            json(fields.bcc),
            fields.receivedAt ?? null,
            flag(fields.isRead),
            flag(fields.isFlagged),
            flag(fields.isFocused),
            flag(fields.hasAttachments),
            importance,
            flag(fields.isDraft),
            json(fields.categories),
            existing.id as number,
          );
          if (fields.isDraft === false) sentElsewhere.run(existing.id as number);
          changed.add(existing.folder_id as number);
        } else {
          const result = insert.run(
            accountId,
            folderId,
            threadId,
            remoteId,
            fields.subject ?? '',
            fields.preview ?? '',
            fields.from?.name ?? '',
            fields.from?.address ?? '',
            json(fields.to) ?? '[]',
            json(fields.cc) ?? '[]',
            json(fields.bcc) ?? '[]',
            fields.receivedAt ?? 0,
            flag(fields.isRead) ?? 1,
            flag(fields.isFlagged) ?? 0,
            flag(fields.isFocused) ?? 1,
            flag(fields.hasAttachments) ?? 0,
            importance ?? 1,
            flag(fields.isDraft) ?? 0,
            json(fields.categories) ?? '[]',
            round,
          );
          inserted.push(Number(result.lastInsertRowid));
        }
        changed.add(folderId);
      }
      for (const remoteId of removedIds) {
        // A draft gone there while the user writes here is made again with the next save.
        if (pending.has(remoteId)) continue;
        if (remove.get(accountId, remoteId, folderId)) changed.add(folderId);
      }
      return { changedFolderIds: [...changed], insertedIds: inserted };
    });
  }

  // Of these messages, the unread ones in an inbox, newest first: the mail to announce.
  newMail(ids: number[]): MessageSummary[] {
    if (ids.length === 0) return [];
    return this.sql(
      `SELECT ${SUMMARY_COLUMNS} FROM messages m JOIN folders f ON f.id = m.folder_id
       WHERE m.id IN (SELECT value FROM json_each(?)) AND f.role = 'inbox'
         AND m.is_read = 0 AND m.is_draft = 0
       ORDER BY m.received_at DESC, m.id DESC`,
    )
      .all(JSON.stringify(ids))
      .map(toSummary);
  }

  saveBody(messageId: number, body: MessageBody, attachments: NewAttachment[]): void {
    this.transaction(() => {
      this.sql(
        `INSERT INTO message_bodies (message_id, content_type, content) VALUES (?, ?, ?)
         ON CONFLICT (message_id) DO UPDATE SET content_type = excluded.content_type,
           content = excluded.content`,
      ).run(messageId, body.contentType, body.content);
      this.indexBody(messageId, body);
      // A draft keeps the files that wait for the provider, and one removed here stays removed.
      this.sql('DELETE FROM attachments WHERE message_id = ? AND pending IS NULL').run(messageId);
      const known = new Set(
        this.sql('SELECT remote_id FROM attachments WHERE message_id = ? AND remote_id IS NOT NULL')
          .all(messageId)
          .map((row) => row.remote_id as string),
      );
      const insert = this.sql(
        `INSERT INTO attachments (message_id, remote_id, name, content_type, size, is_inline,
           content_id) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      const keep = this.sql(
        'INSERT INTO attachment_contents (attachment_id, content) VALUES (?, ?)',
      );
      for (const attachment of attachments) {
        if (attachment.remoteId && known.has(attachment.remoteId)) continue;
        const result = insert.run(
          messageId,
          attachment.remoteId ?? null,
          attachment.name,
          attachment.contentType,
          attachment.size,
          attachment.isInline ? 1 : 0,
          attachment.contentId ?? null,
        );
        if (attachment.content) keep.run(Number(result.lastInsertRowid), attachment.content);
      }
    });
  }

  setPreviewIfEmpty(messageId: number, preview: string): void {
    if (!preview) return;
    this.sql("UPDATE messages SET preview = ? WHERE id = ? AND preview = ''").run(
      preview,
      messageId,
    );
  }
}
