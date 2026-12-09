// The contract between the UI and the core. The UI sends requests and listens to events.
// Queries read from the local database. Commands change it and are answered with an event.

export interface CoreInfo {
  pid: number;
  startedAt: number;
  nodeVersion: string;
}

export interface Account {
  id: number;
  // 'graph' for a Microsoft account with its mail in the app, 'web' for an account in web mode,
  // 'imap' for an IMAP/SMTP account, 'demo' for invented data.
  provider: string;
  email: string;
  displayName: string;
}

export type FolderRole = 'inbox' | 'drafts' | 'sent' | 'deleted' | 'junk' | 'archive' | 'outbox';
// The standard folders that messages can be sent to with one action.
export type MoveRole = 'inbox' | 'deleted' | 'archive' | 'junk';

export interface Folder {
  id: number;
  accountId: number;
  parentId: number | null;
  name: string;
  role: FolderRole | null;
  isFavorite: boolean;
  totalCount: number;
  unreadCount: number;
}

export interface Address {
  name: string;
  address: string;
}

export type Importance = 'low' | 'normal' | 'high';

export interface MessageSummary {
  id: number;
  accountId: number;
  folderId: number;
  threadId: number | null;
  subject: string;
  preview: string;
  from: Address;
  to: Address[];
  receivedAt: number;
  isRead: boolean;
  isFlagged: boolean;
  isFocused: boolean;
  hasAttachments: boolean;
  importance: Importance;
  // A draft written here. It opens in the editor.
  isDraft: boolean;
  // The names of its categories, as the provider keeps them.
  categories: string[];
}

export interface Attachment {
  id: number;
  name: string;
  contentType: string;
  size: number;
  isInline: boolean;
  // The name by which the text of the message refers to this attachment, as in "cid:name".
  contentId: string | null;
}

// A picture that belongs to the text of a message, ready to be shown.
export interface InlineImage {
  contentId: string;
  dataUrl: string;
}

export interface MessageBody {
  contentType: 'html' | 'text';
  content: string;
}

export interface Message extends MessageSummary {
  cc: Address[];
  // The text as the sender wrote it. It is not safe to show before it was cleaned.
  body: MessageBody | null;
  attachments: Attachment[];
  inlineImages: InlineImage[];
}

export type DraftKind = 'new' | 'reply' | 'replyAll' | 'forward';
export type ResponseKind = Exclude<DraftKind, 'new'>;

// What a mailto: link asks to put into a new mail.
export interface MailtoDraft {
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  body: string;
}

// What the user edits in a draft.
export interface DraftContent {
  to: Address[];
  cc: Address[];
  bcc: Address[];
  subject: string;
  // The text the user writes, as HTML from the editor, or as plain text in a plain text draft.
  text: string;
}

export interface Draft extends DraftContent {
  // The ID of its message.
  id: number;
  accountId: number;
  kind: DraftKind;
  from: Address;
  // The earlier message below the text of a reply or forward, as HTML. It is not edited, and
  // not safe to show before it was cleaned. Plain text in a plain text draft.
  quote: string;
  // Written and sent as plain text, without formatting and pictures.
  plainText: boolean;
  // The message that is answered or forwarded, while it is stored here. Its pictures belong to
  // the quote.
  sourceId: number | null;
  // Why the provider refused to send it the last time, until the user sends it again.
  sendError: string | null;
  attachments: DraftAttachment[];
  // The pictures the text shows, by the content ID its "cid:" addresses name.
  inlineImages: InlineImage[];
}

// A file attached to a draft. Uploading: it waits for the provider, also while offline.
// Refused: the provider would not take it, and error says why.
export interface DraftAttachment {
  id: number;
  name: string;
  contentType: string;
  size: number;
  state: 'ready' | 'uploading' | 'refused';
  error: string | null;
}

// A file the user adds to a draft.
export interface NewFile {
  name: string;
  contentType: string;
  content: Uint8Array;
}

export const MAX_RECIPIENTS = 500;
// The largest file Microsoft takes as an attachment.
export const MAX_ATTACHMENT_SIZE = 150 * 1024 * 1024;
export const MAX_FILES_AT_ONCE = 100;
// Pictures in the text are shown while writing, so they are kept smaller. A larger one is
// attached as a file.
export const MAX_PICTURE_SIZE = 25 * 1024 * 1024;
// The kinds of pictures mail programs show inside a text.
export const PICTURE_TYPES = /^image\/(png|jpeg|gif|webp|bmp)$/i;
// A content ID made here: letters, digits and a few signs, so it needs no escaping in "cid:".
export const CONTENT_ID = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,99}$/;

// Why a draft was not sent: nobody to send it to, an entry that is not an address, an attachment
// the provider would not take, or the draft is gone or already being sent.
export type SendRefusal = 'noRecipients' | 'invalidAddress' | 'attachmentRefused' | 'gone';
export const MAX_DRAFT_TEXT = 2_000_000;

// A signature of an account. forNew: a new mail starts with it. forReplies: replies and
// forwards do. Each account has at most one of each.
export interface Signature {
  id: number;
  accountId: number;
  name: string;
  html: string;
  forNew: boolean;
  forReplies: boolean;
}
// A category of an account, as Outlook keeps them: a name and one of its 25 colours, or none.
export interface Category {
  accountId: number;
  name: string;
  color: CategoryColor;
}
export type CategoryColor = 'none' | `preset${number}`;
export const CATEGORY_COLORS = 25;
export const MAX_CATEGORY_NAME = 255;
// More than any mailbox has. A message with more keeps the first ones here.
export const MAX_CATEGORIES = 100;

export const MAX_SIGNATURE_NAME = 100;
export const MAX_SIGNATURE_HTML = 200_000;
export const MAX_SIGNATURES = 100;
// How many seconds a sent message waits before it goes, so the user can undo sending it. The
// setting "ui.undoSend", as in Outlook up to 10.
export const UNDO_SEND_SETTING = 'undoSend';
export const UNDO_SEND_CHOICES = [0, 5, 10] as const;
export const DEFAULT_UNDO_SEND = 5;
export const MAX_UNDO_SEND = 10;

// How new mail is written, the setting "ui.composeFormat": as HTML or as plain text. Answers
// to plain text mail are plain text either way.
export const COMPOSE_FORMAT_SETTING = 'composeFormat';
export type ComposeFormat = 'html' | 'text';
// Whether the reading pane shows mail as plain text, the setting "ui.readPlain": "on" or "off".
export const READ_PLAIN_SETTING = 'readPlain';
// Whether the message list shows sender profile pictures, the setting "ui.listAvatars": "on" or "off".
export const LIST_AVATARS_SETTING = 'listAvatars';

// How much of the text of mail this computer keeps, the setting "ui.offline": that of the last
// 30 days, of the last year, or all of it. Older mail brings its text when it is opened.
export const OFFLINE_SETTING = 'offline';
export type OfflineChoice = 'month' | 'year' | 'all';
export const OFFLINE_CHOICES: readonly OfflineChoice[] = ['month', 'year', 'all'];
export const DEFAULT_OFFLINE: OfflineChoice = 'month';

// Which new mail the desktop announces, the setting "ui.notify". The choices of Outlook's
// mobile app: the Focused part of the inbox, all of it, or nothing.
export const NOTIFY_SETTING = 'notify';
export type NotifyChoice = 'focused' | 'all' | 'off';
export const NOTIFY_CHOICES: readonly NotifyChoice[] = ['focused', 'all', 'off'];
// "on" or "off": a sound with each announcement.
export const NOTIFY_SOUND_SETTING = 'notifySound';

// Which part of an inbox is shown: its Focused or its Other tab. Other folders use 'all'.
export type MessageFilter = 'all' | 'focused' | 'other';

// One folder by its ID, or every folder with this role across accounts.
export type ListTarget = { folderId: number } | { role: 'inbox' };

// The Filter menu above the message list. "To me" means on the To line, as in Outlook.
export type ListFilter = 'all' | 'unread' | 'flagged' | 'toMe' | 'hasFiles';
export type SortField = 'date' | 'from' | 'subject' | 'importance' | 'flag';
export interface MessageSort {
  field: SortField;
  descending: boolean;
}

// Narrows and orders the messages of a folder. Left out, a list shows all, newest first.
export interface ListOptions {
  show?: ListFilter;
  sort?: MessageSort;
  // Stays in the list although it no longer passes the filter: the message the user has open,
  // which would otherwise vanish from an unread list the moment it is read.
  keepId?: number;
  // One entry per conversation, as in Outlook only for a list sorted by date. The entry is the
  // newest message of the conversation in the folder that passes the filter.
  conversations?: boolean;
}

// A conversation is made of the messages with the same thread, in all folders of the account
// except Deleted Items and Junk. Those two count only in their own list.
export interface ConversationSummary {
  size: number;
  // Unread messages of the conversation in the folder of the list.
  unreadCount: number;
  isFlagged: boolean;
  hasAttachments: boolean;
  // The categories of its messages, each once.
  categories: string[];
  // Who wrote in the conversation, newest first, each once.
  senders: Address[];
  // A draft written here belongs to it.
  hasDraft: boolean;
}

export interface ListEntry extends MessageSummary {
  // Only in a list grouped into conversations.
  conversation?: ConversationSummary;
}

export type SyncState =
  // Headers are still being fetched.
  | 'syncing'
  | 'idle'
  | 'offline'
  // The stored sign-in no longer works. The user has to sign in again.
  | 'signInNeeded'
  // The account exists, but has no mailbox at this provider.
  | 'noMailbox'
  | 'error';

export interface AccountSyncStatus {
  accountId: number;
  state: SyncState;
  // Details for the state 'error'.
  message: string | null;
}

export interface MessagePage {
  total: number;
  offset: number;
  messages: ListEntry[];
}

export type CoreRequests = {
  'core.info': { params: undefined; result: CoreInfo };

  'accounts.list': { params: undefined; result: Account[] };
  'folders.list': { params: undefined; result: Folder[] };
  'messages.list': {
    params: ListTarget & {
      filter: MessageFilter;
      offset: number;
      limit: number;
    } & ListOptions;
    result: MessagePage;
  };
  // Number of messages per time span, for a list sorted by date. The boundaries are timestamps,
  // newest first. The result has one more entry than there are boundaries: newer than the first,
  // between each pair, older than the last.
  'messages.countByTime': {
    params: ListTarget & { filter: MessageFilter; boundaries: number[] } & ListOptions;
    result: number[];
  };
  // The groups of a list sorted by anything but date, in the order of the list. The value is the
  // sender or subject as written, or for importance and flag one of high, normal, low, flagged,
  // unflagged.
  'messages.countByGroup': {
    params: ListTarget & { filter: MessageFilter } & ListOptions;
    result: { value: string; count: number }[];
  };
  // The messages of the conversation a message belongs to, newest first, as seen from the list
  // of a folder. Up to MAX_CONVERSATION_SIZE.
  'conversations.get': {
    params: { messageId: number; folderId: number };
    result: MessageSummary[];
  };
  // What rows of a list grouped into conversations stand for: each message with the others of
  // its conversation in its folder, or beyond it as far as the row counts the conversation.
  'messages.ofConversations': {
    params: { ids: number[]; beyondFolder: boolean };
    result: number[];
  };
  'messages.get': { params: { id: number }; result: Message | null };
  // Like messages.get, but fetches the text from the mail provider when it is not stored yet.
  'messages.loadBody': { params: { id: number }; result: Message | null };
  // Fetches pictures that the text of a message links to on the internet. Only addresses that
  // occur in that message are fetched. The result maps each address to the picture as a data URL;
  // what could not be fetched is left out.
  'images.fetch': { params: { messageId: number; urls: string[] }; result: Record<string, string> };
  // Fetches company logos (BIMI / site icon) or sender avatars as data URLs.
  'avatars.fetch': { params: { addresses: string[] }; result: Record<string, string> };
  'messages.search': { params: { query: string; limit: number }; result: MessageSummary[] };
  // People to suggest while a recipient is typed, from the mail of the account.
  'people.suggest': {
    params: { accountId: number; query: string; limit: number };
    result: Address[];
  };

  'signatures.list': { params: undefined; result: Signature[] };
  // Adds a signature, or changes the one with the ID. Answers its ID, or null when the account
  // or the signature is gone, or the account has as many as it can.
  'signatures.save': {
    params: { id?: number; accountId: number; name: string; html: string };
    result: number | null;
  };
  'signatures.delete': { params: { id: number }; result: undefined };
  // Which signatures new mail and replies of the account start with. Null for none.
  'signatures.setDefaults': {
    params: { accountId: number; forNew: number | null; forReplies: number | null };
    result: undefined;
  };

  'messages.setRead': { params: { ids: number[]; isRead: boolean }; result: undefined };
  'messages.setFlagged': { params: { ids: number[]; isFlagged: boolean }; result: undefined };
  // The categories of every account.
  'categories.list': { params: undefined; result: Category[] };
  // Gives messages a category of their account, or takes it away.
  'messages.setCategory': {
    params: { ids: number[]; name: string; on: boolean };
    result: undefined;
  };
  'messages.clearCategories': { params: { ids: number[] }; result: undefined };
  // Moves messages to a folder of their own account.
  'messages.move': { params: { ids: number[]; folderId: number }; result: undefined };
  // Moves messages to the folder with this role in their account: delete, archive, junk and
  // not junk. Messages already there stay.
  'messages.moveToRole': { params: { ids: number[]; role: MoveRole }; result: undefined };

  // Starts a draft: a new message of an account, or an answer to or forward of a message.
  // Returns the ID of the draft, or null when the account has no Drafts folder.
  'drafts.create': {
    params:
      | { kind: 'new'; accountId: number; mailto?: MailtoDraft }
      | { kind: ResponseKind; messageId: number };
    result: number | null;
  };
  // Opens a draft in the editor, also one written elsewhere. Null when it is no draft (any
  // more). Fails when its text cannot be fetched now.
  'drafts.open': { params: { id: number }; result: Draft | null };
  // Stores what the user wrote. It goes to the provider in the background.
  'drafts.save': { params: { id: number; content: DraftContent }; result: undefined };
  // Writes the draft as plain text or as HTML from now on, after storing what the user wrote.
  // Returns the draft as it is then, or null when it is no draft (any more).
  'drafts.setFormat': {
    params: { id: number; plainText: boolean; content: DraftContent };
    result: Draft | null;
  };
  // Writes a new mail from another account of the user. The draft starts again in the Drafts
  // folder of that account with what the editor has, so the result is another draft: the one
  // to go on with. Null when this draft cannot change its account, as an answer cannot.
  'drafts.setAccount': {
    params: { id: number; accountId: number; content: DraftContent };
    result: Draft | null;
  };
  // The editor closed, with what it had not saved yet. A draft nobody wrote in is removed.
  'drafts.close': { params: { id: number; content?: DraftContent }; result: undefined };
  // Throws a draft away: to Deleted Items, or for good when the provider never had it.
  'drafts.discard': { params: { id: number }; result: undefined };
  // Attaches files to a draft, or removes one. They reach the provider in the background. The
  // result is the list of attachments after the change, or null when there is no such draft.
  'drafts.attach': { params: { id: number; files: NewFile[] }; result: DraftAttachment[] | null };
  'drafts.removeAttachment': {
    params: { id: number; attachmentId: number };
    result: DraftAttachment[] | null;
  };
  'drafts.attachments': { params: { id: number }; result: DraftAttachment[] | null };
  // A picture for the text, which shows it by "cid:" and the content ID. False when there is
  // no such draft to change, or the ID is taken.
  'drafts.addPicture': {
    params: { id: number; contentId: string; file: NewFile };
    result: boolean;
  };
  // Saves what the editor has and sends the draft. It waits in the Outbox until the provider
  // took it, and goes no earlier than after undoMs. Refused here when nobody would get it or an
  // address is not one: then it stays a draft and the result says why.
  'drafts.send': {
    params: { id: number; content: DraftContent };
    result: { status: 'sending'; undoMs: number } | { status: 'refused'; reason: SendRefusal };
  };
  // Takes a message back from the Outbox, as a draft where it was before. False when it is too
  // late: the request to send it left already.
  'drafts.unsend': { params: { id: number }; result: boolean };

  'sync.status': { params: undefined; result: AccountSyncStatus[] };
  // Checks all accounts for news right away.
  'sync.now': { params: undefined; result: undefined };

  // Settings of the user interface. Keys start with "ui.".
  'settings.get': { params: undefined; result: Record<string, string> };
  'settings.set': { params: { key: string; value: string }; result: undefined };
};

// Events only say what changed. The UI asks again for the data it shows.
export type CoreEvents = {
  'accounts.changed': undefined;
  'folders.changed': undefined;
  'messages.changed': { folderIds: number[] };
  'settings.changed': undefined;
  'signatures.changed': undefined;
  'categories.changed': undefined;
  'sync.changed': AccountSyncStatus[];
  // The provider refused to send a message. It is a draft again, with the reason.
  'drafts.refused': { id: number };
  // A message was sent, but the server refused it for these recipients. The others got it.
  'drafts.recipientsRefused': { subject: string; addresses: string[] };
  // New unread mail in an inbox, newest first. Not sent for what the first sync of a folder
  // brings in. The UI decides whether to announce it.
  'mail.arrived': { messages: MessageSummary[] };
};

export type CoreEvent = {
  [Type in keyof CoreEvents]: { type: Type; payload: CoreEvents[Type] };
}[keyof CoreEvents];

export type CoreRequest = <Method extends keyof CoreRequests>(
  method: Method,
  params: CoreRequests[Method]['params'],
) => Promise<CoreRequests[Method]['result']>;

// Requests that only the main process may send to the core, for example after a sign-in.
export type HostRequests = {
  // Adds the account, or returns the existing one if it was added before.
  'accounts.add': {
    params: {
      provider: 'graph' | 'web' | 'imap';
      remoteId: string;
      email: string;
      displayName: string;
    };
    result: { id: number };
  };
  // Deletes the account with all its local data. Returns its ID at the provider.
  'accounts.remove': {
    params: { id: number };
    result: { provider: string | null; remoteId: string | null };
  };
  // The accounts of one provider with their IDs at that provider.
  'accounts.listRemote': {
    params: { provider: string };
    result: { id: number; remoteId: string; email: string }[];
  };
  'attachments.info': {
    params: { id: number };
    result: { name: string; size: number; contentType: string } | null;
  };
  // Writes the attachment to a file. The main process chooses the path, never the UI.
  'attachments.download': { params: { id: number; path: string }; result: undefined };
};

export type TokenResult =
  | { status: 'ok'; accessToken: string; expiresAt: number }
  | { status: 'signInNeeded' }
  | { status: 'offline' }
  | { status: 'failed'; message: string };

export type MailSecurity = 'ssl' | 'starttls' | 'none';
export type AutoconfigSource = 'ispdb' | 'domain' | 'srv' | 'preset' | 'guess';

export interface ImapConfig {
  email: string;
  displayName: string;
  username: string;
  imapHost: string;
  imapPort: number;
  imapSecurity: MailSecurity;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: MailSecurity;
}

export interface ImapAccountInput extends ImapConfig {
  password: string;
}

export interface ImapSecrets extends ImapConfig {
  password: string;
}

export interface AutoconfigResult {
  found: boolean;
  source: AutoconfigSource;
  displayName?: string;
  // The provider lets mail programs sign in only in ways the app does not have for mail
  // servers, like the sign-in of Microsoft. A password will not work.
  noPassword?: boolean;
  username: string;
  imapHost: string;
  imapPort: number;
  imapSecurity: MailSecurity;
  smtpHost: string;
  smtpPort: number;
  smtpSecurity: MailSecurity;
}

export type ImapCredentialsResult =
  | { status: 'ok'; config: ImapSecrets }
  | { status: 'signInNeeded' }
  | { status: 'failed'; message: string };

// What the core asks of the main process. The main process keeps the sign-ins.
export type HostServices = {
  'auth.getToken': { params: { remoteId: string; forceRefresh: boolean }; result: TokenResult };
  'auth.getImapConfig': { params: { remoteId: string }; result: ImapCredentialsResult };
};

// Microsoft runs two versions of Outlook on the web. Which one an account belongs to cannot be
// told from its address alone.
export type WebAccountKind = 'work' | 'personal';

export type AddAccountResult =
  | { status: 'added'; accountId: number }
  | { status: 'cancelled' }
  // The organization of the account does not let its users approve the app themselves.
  | { status: 'blocked'; adminConsentUrl: string }
  | { status: 'failed'; message: string };

// Account functions that need the main process: it runs the sign-in and keeps the secrets.
export interface AccountsBridge {
  addMicrosoft(): Promise<AddAccountResult>;
  // Adds an account in web mode. The address is only a label and a hint for the sign-in page.
  addWeb(email: string, kind: WebAccountKind): Promise<AddAccountResult>;
  discoverImap(email: string): Promise<AutoconfigResult>;
  addImap(input: ImapAccountInput): Promise<AddAccountResult>;
  cancelAdd(): void;
  remove(accountId: number): Promise<void>;
}

export type PrintResult =
  { status: 'done' } | { status: 'cancelled' } | { status: 'failed'; message: string };

export type AttachmentResult =
  | { status: 'done' }
  | { status: 'cancelled' }
  // Files that can run programs are not opened straight from a mail. They can be saved.
  | { status: 'blocked' }
  | { status: 'failed'; message: string };

// Opening and saving attachments needs the main process: file dialogs and other programs.
export interface AttachmentsBridge {
  open(attachmentId: number): Promise<AttachmentResult>;
  save(attachmentId: number): Promise<AttachmentResult>;
}

// What a click on a notice opens: a message, or the inbox of an account.
export type NoticeTarget = { messageId: number } | { accountId: number };

export interface DesktopNotice {
  title: string;
  body: string;
  target: NoticeTarget;
}

// Notices on the desktop, shown by the main process.
export interface NotificationsBridge {
  // Shows the notices in this order, so the last ends up on top. Quiet: the desktop is set not
  // to disturb, so the app plays no sound either.
  show(notices: DesktopNotice[]): Promise<{ quiet: boolean }>;
  // A click on a notice. The window has come to the front by then.
  onOpen(listener: (target: NoticeTarget) => void): () => void;
}

// Where in the window the web view of an account is shown, in CSS pixels.
export interface ViewBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

// The parts of Outlook on the web that the app bar switches between.
export type WebModule = 'mail' | 'calendar' | 'people';
// Pages the app can open in Outlook on the web: a module, or its settings.
export type WebPage = WebModule | 'settings';

// Accounts in web mode. The main process shows Outlook on the web in a view of its own, on
// top of the place the UI names. The UI never sees the page, only a still picture of it while
// a dialog of the app lies on top.
export interface WebBridge {
  show(accountId: number, bounds: ViewBounds): void;
  hide(): void;
  reload(accountId: number): void;
  open(accountId: number, page: WebPage): void;
  // A picture of the page as a data URL, or null while there is none.
  snapshot(accountId: number): Promise<string | null>;
  // Called when an account in web mode moves to another module, also from inside the page.
  onModule(listener: (accountId: number, module: WebModule) => void): () => void;
  // Whether new mail in Outlook on the web is announced. On loads all accounts in web mode in
  // the background, so their pages run and tell of new mail through onNewMail.
  setNotifications(on: boolean): void;
  onNewMail(listener: (accountId: number) => void): () => void;
}

export interface SessionInfo {
  // A demo session works on invented data in a database of its own.
  demo: boolean;
  // False when the system has no keyring, so sign-ins can only be stored weakly protected.
  secureStorage: boolean;
}

// The log files of the app, for bug reports.
export interface LogsBridge {
  openFolder(): void;
}

export interface SessionBridge {
  getInfo(): Promise<SessionInfo>;
  // Switches between the demo and the real data. The window reloads.
  setDemo(demo: boolean): Promise<void>;
  // Deletes everything the app keeps on this computer and starts without accounts. The window
  // reloads.
  deleteAllData(): Promise<void>;
}

export type TitleBarStyle = 'custom' | 'native';
export type ThemeChoice = 'system' | 'light' | 'dark';

export interface TitleBarColors {
  background: string;
  symbols: string;
}

// Window functions. They are answered by the main process, not by the core.
export interface WindowBridge {
  getTitleBarStyle(): Promise<TitleBarStyle>;
  // Recreates the window, because a window cannot change its frame while it is open.
  setTitleBarStyle(style: TitleBarStyle): Promise<void>;
  setTitleBarColors(colors: TitleBarColors): void;
  // Tells web pages whether the app is light or dark. Outlook on the web follows it when its
  // own setting says so.
  setTheme(theme: ThemeChoice): void;
  // Prints a page of mail, made by the app, through the print dialog of the system. Without any
  // printer set up, it offers to save the page as a PDF instead.
  print(page: string): Promise<PrintResult>;
  // The unread mail of the inboxes, shown on the app's icon by taskbars and docks that can.
  setUnreadCount(count: number): void;
  // A mailto: link clicked in the app, to open a new mail with its fields filled in.
  onOpenMailto(listener: (mailto: MailtoDraft) => void): () => void;
  // The address of the link under the mouse, or of the one the keys moved to. Empty when there
  // is none.
  onLinkHovered(listener: (url: string) => void): () => void;
}

// What the preload script exposes to the UI as window.outlo.
export interface OutloBridge {
  request: CoreRequest;
  subscribe(listener: (event: CoreEvent) => void): () => void;
  window: WindowBridge;
  accounts: AccountsBridge;
  attachments: AttachmentsBridge;
  web: WebBridge;
  notifications: NotificationsBridge;
  session: SessionBridge;
  logs: LogsBridge;
}

export const MAX_PAGE_SIZE = 500;
// The most messages one command changes. The UI sends more in parts.
export const MAX_IDS_PER_COMMAND = 10_000;
// The most people one request suggests.
export const MAX_SUGGESTIONS = 50;
export const MAX_CONVERSATION_SIZE = 500;
export const MAX_TIME_BOUNDARIES = 32;
export const MAX_IMAGE_URLS = 100;
// The longest page that may be printed, in characters. Pictures in it make it long.
export const MAX_PRINT_PAGE = 200 * 1024 * 1024;
export const TITLE_BAR_HEIGHT = 48;

export const WINDOW_GET_TITLE_BAR = 'window:get-title-bar';
export const WINDOW_SET_TITLE_BAR = 'window:set-title-bar';
export const WINDOW_SET_COLORS = 'window:set-colors';
export const WINDOW_SET_THEME = 'window:set-theme';
export const WINDOW_PRINT = 'window:print';
export const WINDOW_SET_UNREAD = 'window:set-unread';
export const WINDOW_OPEN_MAILTO = 'window:open-mailto';
export const WINDOW_LINK_HOVERED = 'window:link-hovered';
export const ACCOUNTS_ADD_MICROSOFT = 'accounts:add-microsoft';
export const ACCOUNTS_ADD_WEB = 'accounts:add-web';
export const ACCOUNTS_DISCOVER_IMAP = 'accounts:discover-imap';
export const ACCOUNTS_ADD_IMAP = 'accounts:add-imap';
export const ACCOUNTS_CANCEL_ADD = 'accounts:cancel-add';
export const ACCOUNTS_REMOVE = 'accounts:remove';
export const ATTACHMENTS_OPEN = 'attachments:open';
export const ATTACHMENTS_SAVE = 'attachments:save';
export const WEB_SHOW = 'web:show';
export const WEB_HIDE = 'web:hide';
export const WEB_RELOAD = 'web:reload';
export const WEB_OPEN = 'web:open';
export const WEB_SNAPSHOT = 'web:snapshot';
export const WEB_MODULE = 'web:module';
export const WEB_NOTIFICATIONS = 'web:notifications';
export const WEB_BADGE = 'web:badge';
export const WEB_NEW_MAIL = 'web:new-mail';
export const SESSION_GET_INFO = 'session:get-info';
export const SESSION_SET_DEMO = 'session:set-demo';
export const SESSION_DELETE_ALL_DATA = 'session:delete-all-data';
export const LOGS_OPEN_FOLDER = 'logs:open-folder';
export const NOTIFY_SHOW = 'notify:show';
export const NOTIFY_OPEN = 'notify:open';
// Limits of a notice, longer text is cut.
export const MAX_NOTICE_TITLE = 200;
export const MAX_NOTICE_BODY = 1000;

export const CORE_PORT_REQUEST = 'core-port-request';
export const CORE_PORT = 'core-port';
