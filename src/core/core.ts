import { writeFile } from 'node:fs/promises';
import {
  COMPOSE_FORMAT_SETTING,
  CONTENT_ID,
  DEFAULT_OFFLINE,
  DEFAULT_UNDO_SEND,
  MAX_ATTACHMENT_SIZE,
  MAX_CATEGORY_NAME,
  MAX_DRAFT_TEXT,
  MAX_FILES_AT_ONCE,
  MAX_IDS_PER_COMMAND,
  MAX_IMAGE_URLS,
  MAX_PAGE_SIZE,
  MAX_PICTURE_SIZE,
  MAX_RECIPIENTS,
  MAX_SIGNATURE_HTML,
  MAX_SIGNATURE_NAME,
  MAX_SUGGESTIONS,
  MAX_TIME_BOUNDARIES,
  MAX_UNDO_SEND,
  OFFLINE_CHOICES,
  OFFLINE_SETTING,
  PICTURE_TYPES,
  UNDO_SEND_SETTING,
  type CoreEvents,
  type CoreRequests,
  type DraftContent,
  type DraftKind,
  type HostRequests,
  type HostServices,
  type ListFilter,
  type ListOptions,
  type MailtoDraft,
  type MessageFilter,
  type MoveRole,
  type NewFile,
  type OfflineChoice,
  type SortField,
} from '@shared/api';
import { isValidAddress } from '@shared/addresses';
import { createLog } from '@shared/log';
import { createClient, createServer, type Endpoint } from '@shared/rpc';
import { openDatabase } from './db/database';
import { inventArrival } from './demo/arrival';
import { createDemoBody } from './demo/body';
import {
  categorizeDemoMail,
  DEFAULT_DEMO_OPTIONS,
  DemoSeeder,
  type DemoOptions,
} from './demo/seeder';
import type { Fetch } from './graph/client';
import { RemoteImages, type ImageLoader } from './mail/remote-images';
import { SenderAvatars } from './mail/sender-avatars';
import { MailStore } from './mail/store';
import { indexStoredTexts } from './mail/text-index';
import { offlineSince } from './sync/account';
import { SyncEngine } from './sync/engine';
import * as check from './validate';

const FILTERS: readonly MessageFilter[] = ['all', 'focused', 'other'];
const LIST_ROLES = ['inbox'] as const;
const LIST_FILTERS: readonly ListFilter[] = ['all', 'unread', 'flagged', 'toMe', 'hasFiles'];
const SORT_FIELDS: readonly SortField[] = ['date', 'from', 'subject', 'importance', 'flag'];
const MOVE_ROLES: readonly MoveRole[] = ['inbox', 'deleted', 'archive', 'junk'];
const DRAFT_KINDS: readonly DraftKind[] = ['new', 'reply', 'replyAll', 'forward'];
const DEMO_SEEDED = 'demo.seeded';
// Set once the demo mail has categories. A demo made before them gets them at its next start.
const DEMO_CATEGORIZED = 'demo.categorized';
const UI_SETTINGS = 'ui.';
// In the demo, new mail comes this long after the user asked for news.
export const DEMO_ARRIVAL_MS = 1500;

const log = createLog('core');
// A request that failed is written down by its name only, never with what it carried.
const onError = (method: string, error: unknown) => log.warn('A request failed', { method }, error);

export interface CoreOptions {
  databasePath: string;
  demo?: Partial<DemoOptions>;
  // How the core reaches mail servers. Electron's network stack in the app, a fake in tests.
  fetch?: Fetch;
  // How pictures from the internet are fetched. Without it none are.
  loadImage?: ImageLoader;
}

function listTarget(input: Record<string, unknown>): number | (typeof LIST_ROLES)[number] {
  if (input.role !== undefined) {
    if (input.folderId !== undefined) throw new Error('folderId and role cannot both be set');
    return check.oneOf(input.role, 'role', LIST_ROLES);
  }
  return check.id(input.folderId, 'folderId');
}

// The optional filter and sort of a message list. Fields that are left out keep their default.
function listOptions(input: Record<string, unknown>): ListOptions {
  const options: ListOptions = {};
  if (input.show !== undefined) options.show = check.oneOf(input.show, 'show', LIST_FILTERS);
  if (input.sort !== undefined) {
    const sort = check.record(input.sort, 'sort');
    options.sort = {
      field: check.oneOf(sort.field, 'sort.field', SORT_FIELDS),
      descending: check.boolean(sort.descending, 'sort.descending'),
    };
  }
  if (input.keepId !== undefined) options.keepId = check.id(input.keepId, 'keepId');
  if (input.conversations !== undefined) {
    options.conversations = check.boolean(input.conversations, 'conversations');
  }
  return options;
}

// Files come from the UI, which read them from where the user picked or dropped them.
function newFiles(value: unknown): NewFile[] {
  if (!Array.isArray(value) || value.length > MAX_FILES_AT_ONCE) {
    throw new Error(`files must be a list of at most ${MAX_FILES_AT_ONCE} files`);
  }
  return value.map((entry, index) => {
    const file = check.record(entry, `files[${index}]`);
    if (!(file.content instanceof Uint8Array) || file.content.length > MAX_ATTACHMENT_SIZE) {
      throw new Error(`files[${index}].content must be at most ${MAX_ATTACHMENT_SIZE} bytes`);
    }
    const contentType = check.text(file.contentType, `files[${index}].contentType`, 200);
    return {
      name: check.text(file.name, `files[${index}].name`, 255).trim() || 'attachment',
      contentType: contentType || 'application/octet-stream',
      content: file.content,
    };
  });
}

function draftContent(value: unknown): DraftContent {
  const input = check.record(value, 'content');
  return {
    to: check.addressList(input.to, 'to', MAX_RECIPIENTS),
    cc: check.addressList(input.cc, 'cc', MAX_RECIPIENTS),
    bcc: check.addressList(input.bcc, 'bcc', MAX_RECIPIENTS),
    subject: check.text(input.subject, 'subject', 2000),
    text: check.text(input.text, 'text', MAX_DRAFT_TEXT),
  };
}

function mailtoDraft(value: unknown): MailtoDraft {
  const input = check.record(value, 'mailto');
  return {
    to: check.addressList(input.to, 'mailto.to', MAX_RECIPIENTS),
    cc: check.addressList(input.cc, 'mailto.cc', MAX_RECIPIENTS),
    bcc: check.addressList(input.bcc, 'mailto.bcc', MAX_RECIPIENTS),
    subject: check.text(input.subject, 'mailto.subject', 2000),
    body: check.text(input.body, 'mailto.body', MAX_DRAFT_TEXT),
  };
}

// The core without any Electron code, so tests can run it under plain Node.
export function createCore(options: CoreOptions) {
  const startedAt = Date.now();
  const db = openDatabase(options.databasePath);
  const store = new MailStore(db);
  let closed = false;
  let seeding: Promise<void> = Promise.resolve();
  let engine: SyncEngine | undefined;
  const remoteImages = options.loadImage ? new RemoteImages(options.loadImage) : undefined;
  const senderAvatars = options.loadImage
    ? new SenderAvatars({ loadImage: options.loadImage })
    : undefined;
  const accounts = store.listAccounts();
  log.info('Opened the database', {
    accounts: accounts.length,
    graph: accounts.filter((entry) => entry.provider === 'graph').length,
    imap: accounts.filter((entry) => entry.provider === 'imap').length,
    web: accounts.filter((entry) => entry.provider === 'web').length,
    demo: accounts.filter((entry) => entry.provider === 'demo').length,
  });
  const untouched = store.removeUntouchedDrafts();
  if (untouched.length > 0)
    log.info('Removed drafts nobody wrote in', { folders: untouched.length });
  // The demo has no provider: its mail counts as sent once the time to undo it has passed. What
  // waited when the app closed counts as sent now.
  for (const id of store.waitingToSend('demo')) store.draftSent(id);
  const demoSending = new Map<number, ReturnType<typeof setTimeout>>();
  let demoArrival: ReturnType<typeof setTimeout> | undefined;
  // Until it is done, search finds texts stored before this start by their headers only.
  const textsIndexed = indexStoredTexts(store, () => closed).catch((error) =>
    log.error('Indexing the stored texts failed', {}, error),
  );

  // Headers first, bodies later: the text of a demo message is made up when it is opened.
  function getMessage(messageId: number) {
    const message = store.getMessage(messageId);
    if (!message || message.body) return message;
    if (store.getAccount(message.accountId)?.provider !== 'demo') return message;
    const { body, attachments } = createDemoBody(message);
    store.saveBody(messageId, body, attachments);
    return store.getMessage(messageId);
  }

  const server = createServer<CoreRequests, CoreEvents>(
    {
      'core.info': () => ({ pid: process.pid, startedAt, nodeVersion: process.versions.node }),

      'accounts.list': () => store.listAccounts(),
      'folders.list': () => store.listFolders(),

      'messages.list': (params) => {
        const input = check.record(params, 'params');
        return store.listMessages(
          listTarget(input),
          check.oneOf(input.filter, 'filter', FILTERS),
          check.integer(input.offset, 'offset', 0, Number.MAX_SAFE_INTEGER),
          check.integer(input.limit, 'limit', 1, MAX_PAGE_SIZE),
          listOptions(input),
        );
      },

      'messages.countByTime': (params) => {
        const input = check.record(params, 'params');
        return store.countByTime(
          listTarget(input),
          check.oneOf(input.filter, 'filter', FILTERS),
          check.timestamps(input.boundaries, 'boundaries', MAX_TIME_BOUNDARIES),
          listOptions(input),
        );
      },

      'messages.countByGroup': (params) => {
        const input = check.record(params, 'params');
        return store.countByGroup(
          listTarget(input),
          check.oneOf(input.filter, 'filter', FILTERS),
          listOptions(input),
        );
      },

      'conversations.get': (params) => {
        const input = check.record(params, 'params');
        return store.getConversation(
          check.id(input.messageId, 'messageId'),
          check.id(input.folderId, 'folderId'),
        );
      },

      'messages.ofConversations': (params) => {
        const input = check.record(params, 'params');
        return store.conversationsOf(
          check.idList(input.ids, 'ids', MAX_IDS_PER_COMMAND),
          check.boolean(input.beyondFolder, 'beyondFolder'),
        );
      },

      'messages.get': (params) => getMessage(check.id(check.record(params, 'params').id, 'id')),

      'messages.loadBody': async (params) => {
        const messageId = check.id(check.record(params, 'params').id, 'id');
        await engine?.loadBody(messageId);
        return getMessage(messageId);
      },

      'images.fetch': async (params) => {
        const input = check.record(params, 'params');
        const content = store.getBodyContent(check.id(input.messageId, 'messageId'));
        if (!remoteImages || content === null) return {};
        // The UI cannot use this to fetch arbitrary addresses: they have to occur in the message.
        const urls = check
          .textList(input.urls, 'urls', MAX_IMAGE_URLS, 4000)
          .filter((url) => content.includes(url) || content.includes(url.replaceAll('&', '&amp;')));
        return remoteImages.fetch(urls);
      },

      'avatars.fetch': async (params) => {
        if (!senderAvatars) return {};
        const input = check.record(params, 'params');
        return senderAvatars.fetch(check.textList(input.addresses, 'addresses', 50, 320));
      },

      'messages.search': (params) => {
        const input = check.record(params, 'params');
        return store.search(
          check.text(input.query, 'query', 200),
          check.integer(input.limit, 'limit', 1, MAX_PAGE_SIZE),
        );
      },

      'people.suggest': (params) => {
        const input = check.record(params, 'params');
        return store.suggestPeople(
          check.id(input.accountId, 'accountId'),
          check.text(input.query, 'query', 200),
          check.integer(input.limit, 'limit', 1, MAX_SUGGESTIONS),
        );
      },

      'signatures.list': () => store.listSignatures(),

      'signatures.save': (params) => {
        const input = check.record(params, 'params');
        const name = check.text(input.name, 'name', MAX_SIGNATURE_NAME).trim();
        if (name === '') throw new Error('name must not be empty');
        const id = store.saveSignature({
          id: input.id === undefined ? undefined : check.id(input.id, 'id'),
          accountId: check.id(input.accountId, 'accountId'),
          name,
          html: check.text(input.html, 'html', MAX_SIGNATURE_HTML),
        });
        if (id !== null) server.emit('signatures.changed', undefined);
        return id;
      },

      'signatures.delete': (params) => {
        store.deleteSignature(check.id(check.record(params, 'params').id, 'id'));
        server.emit('signatures.changed', undefined);
        return undefined;
      },

      'signatures.setDefaults': (params) => {
        const input = check.record(params, 'params');
        const optional = (value: unknown, name: string) =>
          value === null ? null : check.id(value, name);
        store.setSignatureDefaults(
          check.id(input.accountId, 'accountId'),
          optional(input.forNew, 'forNew'),
          optional(input.forReplies, 'forReplies'),
        );
        server.emit('signatures.changed', undefined);
        return undefined;
      },

      'messages.setRead': (params) => {
        const input = check.record(params, 'params');
        const folderIds = store.setRead(
          check.idList(input.ids, 'ids', MAX_IDS_PER_COMMAND),
          check.boolean(input.isRead, 'isRead'),
        );
        announce(folderIds, true);
        engine?.sendChanges();
        return undefined;
      },

      'messages.setFlagged': (params) => {
        const input = check.record(params, 'params');
        const folderIds = store.setFlagged(
          check.idList(input.ids, 'ids', MAX_IDS_PER_COMMAND),
          check.boolean(input.isFlagged, 'isFlagged'),
        );
        announce(folderIds, false);
        engine?.sendChanges();
        return undefined;
      },

      'categories.list': () => store.listCategories(),

      'messages.setCategory': (params) => {
        const input = check.record(params, 'params');
        const name = check.text(input.name, 'name', MAX_CATEGORY_NAME);
        if (name.trim() === '') throw new Error('name must not be empty');
        const folderIds = store.setCategory(
          check.idList(input.ids, 'ids', MAX_IDS_PER_COMMAND),
          name,
          check.boolean(input.on, 'on'),
        );
        announce(folderIds, false);
        engine?.sendChanges();
        return undefined;
      },

      'messages.clearCategories': (params) => {
        const input = check.record(params, 'params');
        const folderIds = store.clearCategories(
          check.idList(input.ids, 'ids', MAX_IDS_PER_COMMAND),
        );
        announce(folderIds, false);
        engine?.sendChanges();
        return undefined;
      },

      'messages.move': (params) => {
        const input = check.record(params, 'params');
        const folderIds = store.moveMessages(
          check.idList(input.ids, 'ids', MAX_IDS_PER_COMMAND),
          check.id(input.folderId, 'folderId'),
        );
        announce(folderIds, true);
        engine?.sendChanges();
        return undefined;
      },

      'messages.moveToRole': (params) => {
        const input = check.record(params, 'params');
        const folderIds = store.moveToRole(
          check.idList(input.ids, 'ids', MAX_IDS_PER_COMMAND),
          check.oneOf(input.role, 'role', MOVE_ROLES),
        );
        announce(folderIds, true);
        engine?.sendChanges();
        return undefined;
      },

      'drafts.create': (params) => {
        const input = check.record(params, 'params');
        const kind = check.oneOf(input.kind, 'kind', DRAFT_KINDS);
        const created = store.createDraft(
          kind === 'new'
            ? {
                kind,
                accountId: check.id(input.accountId, 'accountId'),
                ...(input.mailto !== undefined && { mailto: mailtoDraft(input.mailto) }),
              }
            : { kind, messageId: check.id(input.messageId, 'messageId') },
          Date.now(),
          store.getSetting(`${UI_SETTINGS}${COMPOSE_FORMAT_SETTING}`) === 'text',
        );
        if (created) announce(created.folderIds, true);
        return created?.id ?? null;
      },

      'drafts.open': async (params) => {
        const id = check.id(check.record(params, 'params').id, 'id');
        // A draft written elsewhere opens from its text, which may have to be fetched first.
        if (store.getBodyContent(id) === null && getMessage(id)?.body === null) {
          await engine?.loadBody(id);
        }
        return store.openDraft(id);
      },

      'drafts.save': (params) => {
        const input = check.record(params, 'params');
        const folderIds = store.saveDraft(check.id(input.id, 'id'), draftContent(input.content));
        announce(folderIds, false);
        if (folderIds.length > 0) engine?.sendChanges();
        return undefined;
      },

      'drafts.setFormat': (params) => {
        const input = check.record(params, 'params');
        const id = check.id(input.id, 'id');
        const folderIds = store.setDraftFormat(
          id,
          check.boolean(input.plainText, 'plainText'),
          draftContent(input.content),
        );
        announce(folderIds, false);
        if (folderIds.length > 0) engine?.sendChanges();
        return store.getDraft(id);
      },

      'drafts.setAccount': (params) => {
        const input = check.record(params, 'params');
        const changed = store.changeDraftAccount(
          check.id(input.id, 'id'),
          check.id(input.accountId, 'accountId'),
          draftContent(input.content),
        );
        if (!changed) return null;
        announce(changed.folderIds, true);
        engine?.sendChanges();
        return store.getDraft(changed.id);
      },

      'drafts.close': (params) => {
        const input = check.record(params, 'params');
        const id = check.id(input.id, 'id');
        const saved =
          input.content === undefined ? [] : store.saveDraft(id, draftContent(input.content));
        const removed = store.closeDraft(id);
        announce([...new Set([...saved, ...removed])], removed.length > 0);
        if (saved.length > 0) engine?.sendChanges();
        return undefined;
      },

      'drafts.discard': (params) => {
        const folderIds = store.discardDraft(check.id(check.record(params, 'params').id, 'id'));
        announce(folderIds, true);
        engine?.sendChanges();
        return undefined;
      },

      'drafts.attach': (params) => {
        const input = check.record(params, 'params');
        const changed = store.addAttachments(check.id(input.id, 'id'), newFiles(input.files));
        if (!changed) return null;
        announce(changed.folderIds, false);
        engine?.sendChanges();
        return changed.attachments;
      },

      'drafts.removeAttachment': (params) => {
        const input = check.record(params, 'params');
        const changed = store.removeAttachment(
          check.id(input.id, 'id'),
          check.id(input.attachmentId, 'attachmentId'),
        );
        if (!changed) return null;
        announce(changed.folderIds, false);
        engine?.sendChanges();
        return changed.attachments;
      },

      'drafts.attachments': (params) => {
        const id = check.id(check.record(params, 'params').id, 'id');
        return store.draftExists(id) ? store.draftAttachments(id) : null;
      },

      'drafts.addPicture': (params) => {
        const input = check.record(params, 'params');
        const contentId = check.text(input.contentId, 'contentId', 100);
        if (!CONTENT_ID.test(contentId)) throw new Error('contentId has signs it may not have');
        const [file] = newFiles([input.file]);
        if (file!.content.length > MAX_PICTURE_SIZE || !PICTURE_TYPES.test(file!.contentType)) {
          throw new Error(`file must be a picture of at most ${MAX_PICTURE_SIZE} bytes`);
        }
        const folderIds = store.addPicture(check.id(input.id, 'id'), contentId, file!);
        if (!folderIds) return false;
        announce(folderIds, false);
        engine?.sendChanges();
        return true;
      },

      'drafts.send': (params) => {
        const input = check.record(params, 'params');
        const id = check.id(input.id, 'id');
        const content = draftContent(input.content);
        // What the editor had is kept in any case.
        const saved = store.saveDraft(id, content);
        announce(saved, false);
        const everyone = [...content.to, ...content.cc, ...content.bcc];
        if (everyone.length === 0) return { status: 'refused', reason: 'noRecipients' } as const;
        if (everyone.some((entry) => !isValidAddress(entry.address))) {
          return { status: 'refused', reason: 'invalidAddress' } as const;
        }
        const draft = store.getDraft(id);
        if (draft?.attachments.some((entry) => entry.state === 'refused')) {
          return { status: 'refused', reason: 'attachmentRefused' } as const;
        }
        const accountId = draft?.accountId;
        const delay = undoDelay();
        const requested = store.requestSend(id, Date.now(), delay);
        if (!requested || accountId === undefined) {
          return { status: 'refused', reason: 'gone' } as const;
        }
        announce(requested, true);
        if (store.getAccount(accountId)?.provider === 'demo') sendInDemo(id, delay);
        engine?.sendChanges();
        return { status: 'sending', undoMs: delay } as const;
      },

      'drafts.unsend': (params) => {
        const id = check.id(check.record(params, 'params').id, 'id');
        const folderIds = store.unsend(id);
        if (!folderIds) return false;
        announce(folderIds, true);
        // A version the provider does not have yet goes there as a draft.
        engine?.sendChanges();
        return true;
      },

      'sync.status': () => engine?.status() ?? [],
      'sync.now': () => {
        engine?.syncNow();
        arriveInDemo();
        return undefined;
      },

      'settings.get': () => store.listSettings(UI_SETTINGS),

      'settings.set': (params) => {
        const input = check.record(params, 'params');
        const key = check.text(input.key, 'key', 64);
        if (!/^ui\.[A-Za-z0-9.]+$/.test(key)) throw new Error('key must start with "ui."');
        const before = keptOffline();
        store.setSetting(key, check.text(input.value, 'value', 2000));
        if (keptOffline() !== before) offlineChanged(before, keptOffline());
        server.emit('settings.changed', undefined);
        return undefined;
      },
    },
    { onError },
  );

  // Only the main process is connected to this one. The UI cannot call these methods.
  const hostServer = createServer<HostRequests, Record<string, never>>(
    {
      'accounts.add': (params) => {
        const input = check.record(params, 'params');
        const id = store.addAccount(
          check.oneOf(input.provider, 'provider', ['graph', 'web', 'imap'] as const),
          check.text(input.remoteId, 'remoteId', 200),
          check.text(input.email, 'email', 320),
          check.text(input.displayName, 'displayName', 200),
        );
        server.emit('accounts.changed', undefined);
        // An account that was added before leaves its old settings. A new one has none yet.
        engine?.settingsChanged(id);
        engine?.refresh();
        return { id };
      },

      'accounts.remove': (params) => {
        const removed = store.removeAccount(check.id(check.record(params, 'params').id, 'id'));
        server.emit('accounts.changed', undefined);
        server.emit('folders.changed', undefined);
        engine?.refresh();
        return removed ?? { provider: null, remoteId: null };
      },

      'accounts.listRemote': (params) => {
        const provider = check.text(check.record(params, 'params').provider, 'provider', 20);
        return store.listRemoteAccounts(provider);
      },

      'attachments.info': (params) => {
        const found = store.getAttachment(check.id(check.record(params, 'params').id, 'id'));
        return found && { name: found.name, size: found.size, contentType: found.contentType };
      },

      'attachments.download': async (params) => {
        const input = check.record(params, 'params');
        const id = check.id(input.id, 'id');
        const path = check.text(input.path, 'path', 4096);
        const attachment = store.getAttachment(id);
        if (!attachment) throw new Error('The attachment does not exist any more');
        // Never executable, and readable by the user only.
        if (attachment.content) await writeFile(path, attachment.content, { mode: 0o600 });
        else if (engine) await engine.downloadAttachment(attachment, path);
        else throw new Error('This attachment has no content that could be saved');
        return undefined;
      },
    },
    { onError },
  );

  function announce(folderIds: number[], countsChanged: boolean): void {
    if (folderIds.length === 0) return;
    server.emit('messages.changed', { folderIds });
    if (countsChanged) server.emit('folders.changed', undefined);
  }

  // How much text of mail is kept on this computer. A setting of the UI.
  function keptOffline(): OfflineChoice {
    const value = store.getSetting(`${UI_SETTINGS}${OFFLINE_SETTING}`);
    return OFFLINE_CHOICES.find((choice) => choice === value) ?? DEFAULT_OFFLINE;
  }

  // With less, the texts of older mail go and their room goes back to the disk. With more, the
  // sync fetches what is missing.
  function offlineChanged(before: OfflineChoice, after: OfflineChoice): void {
    const now = Date.now();
    const since = offlineSince(after, now);
    if (since > offlineSince(before, now)) {
      const started = performance.now();
      const texts = store.dropTextsBefore(since);
      try {
        if (texts > 0) store.compact();
      } catch (error) {
        log.warn('The database could not give its room back', {}, error);
      }
      log.info('Less mail kept offline', {
        keep: after,
        texts,
        ms: Math.round(performance.now() - started),
      });
    }
    engine?.offlineChanged();
  }

  // How long a sent message waits, so the user can take it back. A setting of the UI.
  function undoDelay(): number {
    const value = store.getSetting(`${UI_SETTINGS}${UNDO_SEND_SETTING}`);
    const seconds = value !== null && /^\d{1,2}$/.test(value) ? Number(value) : DEFAULT_UNDO_SEND;
    return Math.min(seconds, MAX_UNDO_SEND) * 1000;
  }

  function sendInDemo(id: number, delay: number): void {
    clearTimeout(demoSending.get(id));
    const send = () => {
      demoSending.delete(id);
      if (!closed && store.getDraftToSend(id)?.sending) announce(store.draftSent(id), true);
    };
    if (delay === 0) send();
    else demoSending.set(id, setTimeout(send, delay));
  }

  // The demo has no provider. Asking it for news brings one new message to the inbox of its
  // first account, a moment later as a check would.
  function arriveInDemo(): void {
    const account = store.listAccounts().find((entry) => entry.provider === 'demo');
    const inbox = store
      .listFolders()
      .find((folder) => folder.accountId === account?.id && folder.role === 'inbox');
    if (!account || !inbox || demoArrival) return;
    demoArrival = setTimeout(() => {
      demoArrival = undefined;
      if (closed) return;
      const owner = { name: account.displayName, address: account.email };
      const threadId = store.insertThread(account.id);
      const id = store.insertMessage(
        inventArrival(account.id, inbox.id, threadId, owner, Date.now()),
      );
      store.addToFolderCounts(inbox.id, 1, 1);
      announce([inbox.id], true);
      server.emit('mail.arrived', { messages: store.newMail([id]) });
    }, DEMO_ARRIVAL_MS);
  }

  // Fills an empty database with demo data. Runs in batches, so requests are answered meanwhile.
  function seedDemoData(): Promise<void> {
    if (store.getSetting(DEMO_SEEDED) === '1') {
      if (store.getSetting(DEMO_CATEGORIZED) !== '1') {
        announce(categorizeDemoMail(store), false);
        store.setSetting(DEMO_CATEGORIZED, '1');
      }
      return seeding;
    }
    // A run that was interrupted leaves half a data set behind. Start again from nothing.
    store.deleteAllAccounts();

    const seeder = new DemoSeeder(store, {
      ...DEFAULT_DEMO_OPTIONS,
      now: Date.now(),
      ...options.demo,
    });
    seeder.seedStructure();
    server.emit('accounts.changed', undefined);
    server.emit('folders.changed', undefined);

    seeding = new Promise((resolve, reject) => {
      const step = () => {
        if (closed) return resolve();
        try {
          const folderIds = seeder.seedNextBatch();
          if (!folderIds) {
            store.setSetting(DEMO_SEEDED, '1');
            store.setSetting(DEMO_CATEGORIZED, '1');
            return resolve();
          }
          announce(folderIds, true);
          setImmediate(step);
        } catch (error) {
          reject(error as Error);
        }
      };
      setImmediate(step);
    });
    return seeding;
  }

  return {
    connect: (endpoint: Endpoint) => server.connect(endpoint),
    connectHost: (endpoint: Endpoint) => hostServer.connect(endpoint),

    // The line on which the core asks the main process for access tokens. The mail sync
    // starts once it is there.
    connectServices(endpoint: Endpoint): void {
      if (engine || closed) return;
      const host = createClient<HostServices>(endpoint);
      engine = new SyncEngine({
        store,
        fetch: options.fetch ?? ((url, init) => fetch(url, init)),
        requestHost: (method, params) => host.request(method, params),
        offline: keptOffline,
        events: {
          foldersChanged: () => server.emit('folders.changed', undefined),
          categoriesChanged: () => server.emit('categories.changed', undefined),
          messagesChanged: (folderIds) => server.emit('messages.changed', { folderIds }),
          statusChanged: () => engine && server.emit('sync.changed', engine.status()),
          sendRefused: (ids) => ids.forEach((id) => server.emit('drafts.refused', { id })),
          recipientsRefused: (subject, addresses) =>
            server.emit('drafts.recipientsRefused', { subject, addresses }),
          mailArrived: (messages) => server.emit('mail.arrived', { messages }),
        },
      });
      engine.refresh();
    },

    seedDemoData,
    textsIndexed,
    close(): void {
      closed = true;
      for (const timer of demoSending.values()) clearTimeout(timer);
      clearTimeout(demoArrival);
      engine?.stop();
      db.close();
    },
  };
}
