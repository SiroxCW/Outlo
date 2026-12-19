import {
  Button,
  FluentProvider,
  makeStyles,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  tokens,
} from '@fluentui/react-components';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  COMPOSE_FORMAT_SETTING,
  DEFAULT_OFFLINE,
  DEFAULT_UNDO_SEND,
  LIST_AVATARS_SETTING,
  NOTIFY_CHOICES,
  NOTIFY_SETTING,
  NOTIFY_SOUND_SETTING,
  OFFLINE_CHOICES,
  OFFLINE_SETTING,
  READ_PLAIN_SETTING,
  UNDO_SEND_SETTING,
  type Account,
  type CoreRequests,
  type FolderRole,
  type ListFilter,
  type MailtoDraft,
  type MessageFilter,
  type MessageSummary,
  type MoveRole,
  type NoticeTarget,
  type NotifyChoice,
  type OfflineChoice,
  type ResponseKind,
  type SessionInfo,
  type TitleBarStyle,
  type WebModule,
} from '@shared/api';
import { AddAccountDialog } from './accounts/AddAccountDialog';
import { DeleteDataDialog } from './accounts/DeleteDataDialog';
import { AvatarsDialog } from './shell/AvatarsDialog';
import { RemoveAccountDialog } from './accounts/RemoveAccountDialog';
import { WebAccountView } from './accounts/WebAccountView';
import { Welcome } from './accounts/Welcome';
import { useMessageList, type ListView } from './core/messageList';
import { useCategories } from './core/useCategories';
import { useMailboxes } from './core/useFolders';
import { useMessage } from './core/useMessage';
import { useSession } from './core/useSession';
import { useSettings, type Settings } from './core/useSettings';
import { useSyncStatus } from './core/useSyncStatus';
import { t } from './i18n';
import { FolderPane } from './mail/FolderPane';
import { useActiveCompose } from './mail/composeActions';
import type { SentMessage } from './mail/Compose';
import { ConversationPane } from './mail/ConversationPane';
import type { MailActions } from './mail/mailActions';
import { MessageList, type ListCommands } from './mail/MessageList';
import { printMessage } from './mail/print';
import { bodyAsShown } from './mail/sanitize';
import { MessageMenu } from './mail/MessageMenu';
import type { QuickAction } from './mail/MessageRow';
import { useNewMailNotices } from './mail/NewMailNotices';
import { CategoriesProvider } from './mail/categories';
import {
  CATEGORY_REACH,
  canMoveInto,
  canMoveRows,
  categoriesOf,
  FLAG_REACH,
  idsOf,
  inParts,
  junkOf,
  marksOf,
  READ_REACH,
  shared,
  type PickedRow,
  type Reach,
  type Target,
} from './mail/picking';
import { formatSort, parseSort } from './mail/sorting';
import { PickedPlaceholder, ReadingPane } from './mail/ReadingPane';
import { SearchResults } from './mail/SearchResults';
import { SignaturesDialog } from './mail/SignaturesDialog';
import { useSendNotices } from './mail/SendNotices';
import { AppBar } from './shell/AppBar';
import { HoveredLink } from './shell/HoveredLink';
import { Ribbon } from './shell/Ribbon';
import { SettingsMenu } from './shell/SettingsMenu';
import { useShortcuts } from './shell/shortcuts';
import { Splitter } from './shell/Splitter';
import { TitleBar } from './shell/TitleBar';
import { barBackground, darkTheme, lightTheme, THEME_CHOICES, type ThemeChoice } from './theme';
import { useSystemDarkMode } from './useSystemDarkMode';

const useStyles = makeStyles({
  root: {
    height: '100%',
    display: 'flex',
    flexDirection: 'column',
    backgroundColor: tokens.colorNeutralBackground3,
  },
  body: { flexGrow: 1, display: 'flex', minHeight: 0 },
  main: { flexGrow: 1, display: 'flex', flexDirection: 'column', minWidth: 0 },
  content: { flexGrow: 1, display: 'flex', minHeight: 0, padding: '8px 8px 8px 0' },
  pane: { flexShrink: 0, minWidth: 0 },
  card: {
    minWidth: 0,
    borderRadius: tokens.borderRadiusLarge,
    backgroundColor: tokens.colorNeutralBackground1,
    boxShadow: tokens.shadow2,
    overflow: 'hidden',
  },
  reading: { flexGrow: 1, minWidth: 0 },
  banner: { flexShrink: 0, margin: '8px 8px 0' },
  error: { padding: '24px', color: tokens.colorPaletteRedForeground1 },
});

function Shell({ settings, session }: { settings: Settings; session: SessionInfo }) {
  const styles = useStyles();
  const systemDark = useSystemDarkMode();
  const saved = settings.get('theme', 'system') as ThemeChoice;
  const themeChoice = THEME_CHOICES.includes(saved) ? saved : 'system';
  const dark = themeChoice === 'system' ? systemDark : themeChoice === 'dark';
  const theme = dark ? darkTheme : lightTheme;
  // Makes the scroll bars and other built-in controls follow the theme.
  useEffect(() => {
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
  }, [dark]);
  useEffect(() => window.outlo.window.setTheme(themeChoice), [themeChoice]);

  const [titleBar, setTitleBar] = useState<TitleBarStyle>('custom');
  useEffect(() => {
    void window.outlo.window.getTitleBarStyle().then(setTitleBar);
  }, []);
  useEffect(() => {
    window.outlo.window.setTitleBarColors({
      background: barBackground(dark),
      symbols: theme.colorNeutralForeground1,
    });
  }, [theme, dark]);

  const { mailboxes, error } = useMailboxes();
  const syncStatus = useSyncStatus();
  const [chosenTarget, setChosenTarget] = useState<number | 'inboxes'>();
  const [inboxFilter, setInboxFilter] = useState<MessageFilter>('focused');
  const [show, setShow] = useState<ListFilter>('all');
  // The open message. Child: picked below its conversation, where it stands for itself only.
  const [selection, setOpenSelection] = useState<{ id: number; child: boolean }>();
  // Two or more rows picked with Ctrl or Shift, in the list they were picked in. No message is
  // open then. The one open before stays in a filtered list, as it did while open.
  const [picked, setPicked] = useState<{
    rows: PickedRow[];
    keepId: number | undefined;
    source: unknown;
  }>();
  const setSelection = useCallback((next: { id: number; child: boolean } | undefined) => {
    setPicked(undefined);
    setOpenSelection(next);
  }, []);
  const selectedId = selection?.id;
  const [search, setSearch] = useState('');
  const [foldersVisible, setFoldersVisible] = useState(true);
  // False: closed. True: add an account. An account: sign it in fully, to replace its web mode.
  const [addingAccount, setAddingAccount] = useState<boolean | Account>(false);
  const [chosenWebAccountId, setChosenWebAccountId] = useState<number>();
  // Which module each account in web mode shows, as reported by the main process.
  const [webModules, setWebModules] = useState<Record<number, WebModule>>({});
  useEffect(
    () =>
      window.outlo.web.onModule((accountId, module) =>
        setWebModules((current) => ({ ...current, [accountId]: module })),
      ),
    [],
  );
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [removing, setRemoving] = useState<Account>();
  // Open: the account the signature settings start with.
  const [signaturesFor, setSignaturesFor] = useState<{ accountId: number | undefined }>();
  const [deletingData, setDeletingData] = useState(false);
  const [askingAvatars, setAskingAvatars] = useState(false);
  const setDemo = (demo: boolean) => void window.outlo.session.setDemo(demo);
  const [folderWidth, setFolderWidth] = useState(() => Number(settings.get('folderWidth', '240')));
  const [listWidth, setListWidth] = useState(() => Number(settings.get('listWidth', '360')));

  const folders = useMemo(() => mailboxes?.folders ?? [], [mailboxes?.folders]);
  const inboxIds = useMemo(
    () => folders.filter((entry) => entry.role === 'inbox').map((entry) => entry.id),
    [folders],
  );
  const allInboxes = chosenTarget === 'inboxes' && inboxIds.length > 0;
  // Until the user picks a folder, show the first inbox.
  const folder = allInboxes
    ? undefined
    : (folders.find((entry) => entry.id === chosenTarget) ??
      folders.find((entry) => entry.role === 'inbox'));
  const filter: MessageFilter = allInboxes || folder?.role === 'inbox' ? inboxFilter : 'all';
  // Each folder keeps its own sort. The filter is for the moment and ends with the folder.
  // Grouping into conversations holds for all folders, as in Outlook.
  const conversations = settings.get('conversations', 'on') === 'on';
  const setConversations = (on: boolean) => settings.set('conversations', on ? 'on' : 'off');
  const sortKey = allInboxes ? 'sort.allInboxes' : folder ? `sort.${folder.id}` : undefined;
  const view: ListView = {
    show,
    sort: parseSort(sortKey ? settings.get(sortKey, '') : ''),
    conversations,
  };
  const changeView = (next: ListView) => {
    setShow(next.show);
    if (sortKey) settings.set(sortKey, formatSort(next.sort));
  };
  const folderNames = useMemo(
    () => new Map(folders.map((entry) => [entry.id, entry.name])),
    [folders],
  );
  const { source, state } = useMessageList(
    allInboxes ? 'inbox' : folder?.id,
    inboxIds,
    filter,
    view,
    selectedId ?? picked?.keepId,
  );

  const opened = useMessage(selectedId);
  const compose = useActiveCompose();
  const message = selectedId === undefined ? null : opened.message;

  // Opening an unread message marks it as read, once per opening. While it stays open, the user
  // can mark it unread and it stays so.
  const openedId = useRef<number>(undefined);
  useEffect(() => {
    if (selectedId === undefined) openedId.current = undefined;
    if (!message || openedId.current === message.id) return;
    openedId.current = message.id;
    if (!message.isRead) {
      void window.outlo.request('messages.setRead', { ids: [message.id], isRead: true });
    }
  }, [message, selectedId]);

  const searching = search.trim() !== '';
  const listFolderId = searching
    ? undefined
    : (folder?.id ??
      (allInboxes && message
        ? folders.find((entry) => entry.accountId === message.accountId && entry.role === 'inbox')
            ?.id
        : undefined));

  // The messages of the open conversation in the list, so a picked one shows as it is now.
  const [openChildren, setOpenChildren] = useState<MessageSummary[]>([]);
  // The rows picked in this list, as it shows them now.
  const activePicked = picked && picked.source === source && !searching ? picked : undefined;
  const shownNow = (row: PickedRow): PickedRow => {
    const entry = row.child
      ? openChildren.find((child) => child.id === row.entry.id)
      : source?.peek(row.entry.id)?.entry;
    return entry ? { ...row, entry } : row;
  };
  const pickedRows = activePicked?.rows.map(shownNow);
  // Picks rows of the list: one opens, two or more stay picked, none closes what is open.
  const pick = (rows: PickedRow[]) => {
    if (rows.length < 2) {
      setSelection(rows[0] && { id: rows[0].entry.id, child: rows[0].child });
      return;
    }
    setPicked({ rows, keepId: selectedId ?? activePicked?.keepId, source });
    setOpenSelection(undefined);
  };

  const expand = (ids: number[], beyondFolder: boolean) =>
    window.outlo.request('messages.ofConversations', { ids, beyondFolder });
  // In conversation view the open message stands for its conversation, as in Outlook, unless it
  // was picked below its conversation or is not in the list, like a draft just written.
  const openTargets = async (reach: Reach): Promise<number[]> => {
    if (!message) return [];
    if (
      reach === 'own' ||
      !conversations ||
      selection?.child ||
      searching ||
      listFolderId === undefined ||
      message.folderId !== listFolderId ||
      message.threadId === null
    ) {
      return [message.id];
    }
    const all = await window.outlo
      .request('conversations.get', { messageId: message.id, folderId: listFolderId })
      .catch(() => []);
    const ids = all
      .filter((entry) => reach === 'conversation' || entry.folderId === listFolderId)
      .map((entry) => entry.id);
    return ids.includes(message.id) ? ids : [message.id];
  };
  // Rows of their own were taken when their menu opened. The menu stays open while it ticks a
  // category, so it has to see them as they are now.
  const rowsOf = (target: Target) => (target === 'selection' ? pickedRows : target.map(shownNow));
  // The messages an action is for.
  const targetIds = (target: Target, reach: Reach) => {
    const rows = rowsOf(target);
    return rows ? idsOf(rows, reach, expand) : openTargets(reach);
  };
  const inEach = (ids: number[], send: (part: number[]) => Promise<unknown>) =>
    Promise.all(inParts(ids).map(send));
  const setReadOf = async (target: Target, isRead: boolean) => {
    const ids = await targetIds(target, READ_REACH[isRead ? 'read' : 'unread']);
    await inEach(ids, (part) => window.outlo.request('messages.setRead', { ids: part, isRead }));
  };
  const setFlaggedOf = async (target: Target, isFlagged: boolean) => {
    const ids = await targetIds(target, FLAG_REACH[isFlagged ? 'flag' : 'unflag']);
    await inEach(ids, (part) =>
      window.outlo.request('messages.setFlagged', { ids: part, isFlagged }),
    );
  };
  const setCategoryOf = async (target: Target, name: string, on: boolean) => {
    const ids = await targetIds(target, CATEGORY_REACH[on ? 'add' : 'remove']);
    await inEach(ids, (part) =>
      window.outlo.request('messages.setCategory', { ids: part, name, on }),
    );
  };
  const clearCategoriesOf = async (target: Target) => {
    const ids = await targetIds(target, CATEGORY_REACH.remove);
    await inEach(ids, (part) => window.outlo.request('messages.clearCategories', { ids: part }));
  };
  const categories = useCategories();

  // After a move, picked rows that stay keep so. When the open message or all picked rows go,
  // the row below opens, or else the one above, as in Outlook.
  const openNext = (target: Target, ids: number[]) => {
    const gone = new Set(ids);
    if (pickedRows && target !== 'selection') {
      const left = pickedRows.filter((row) => !gone.has(row.entry.id));
      if (left.length < pickedRows.length) pick(left);
      return;
    }
    if (searching || !source) return;
    if (!pickedRows && (selectedId === undefined || !gone.has(selectedId))) return;
    const offsets = (pickedRows ?? (message ? [{ entry: message, child: false }] : []))
      .map(
        ({ entry }) =>
          source.peek(entry.id)?.offset ??
          (entry.threadId === null ? undefined : source.offsetOfThread(entry.threadId, true)),
      )
      .filter((offset) => offset !== undefined);
    const first = Math.min(...offsets);
    const last = Math.max(...offsets);
    const around = offsets.length === 1 ? [first, first + 1, first - 1] : [last + 1, first - 1];
    // Asking the list for a row loads its page, so only rows that exist are asked for.
    const next = around
      .filter((offset) => offset >= 0 && offset < (state?.total ?? 0))
      .map((offset) => source.get(offset))
      .find((entry) => entry && !gone.has(entry.id));
    setSelection(next && { id: next.id, child: false });
  };

  // Moves what the action is for.
  const moveAway = async (target: Target, to: { folderId: number } | { role: MoveRole }) => {
    const ids = await targetIds(target, 'folder');
    if (ids.length === 0) return;
    openNext(target, ids);
    await inEach(ids, (part) =>
      'folderId' in to
        ? window.outlo.request('messages.move', { ids: part, folderId: to.folderId })
        : window.outlo.request('messages.moveToRole', { ids: part, role: to.role }),
    );
  };
  const accounts = mailboxes?.accounts ?? [];
  const accountFolders = folders.filter((entry) => entry.accountId === message?.accountId);
  const roleOfMessage = folders.find((entry) => entry.id === message?.folderId)?.role;
  // A folder with that role exists for the message, and it is not in there already.
  const canMoveTo = (role: FolderRole) =>
    message != null &&
    roleOfMessage !== role &&
    accountFolders.some((entry) => entry.role === role);

  // A new mail is written from the account of the folder, or the first one with mail.
  const mailAccounts = mailboxes?.accounts.filter((entry) => entry.provider !== 'web') ?? [];
  const writingAccountId = folder?.accountId ?? mailAccounts[0]?.id;
  const canWrite = folders.some(
    (entry) => entry.accountId === writingAccountId && entry.role === 'drafts',
  );
  // Starts a draft and opens it. An answer opens in the conversation of its message.
  const startDraft = async (request: CoreRequests['drafts.create']['params']) => {
    const id = await window.outlo.request('drafts.create', request).catch(() => null);
    if (id !== null) setSelection({ id, child: false });
  };
  const respond = (kind: ResponseKind, messageId: number) => void startDraft({ kind, messageId });
  // A mailto: link writes from the account of the open message, or else the writing account.
  const openMailto = (mailto: MailtoDraft) => {
    const candidates = [
      message?.accountId,
      writingAccountId,
      ...mailAccounts.map((entry) => entry.id),
    ];
    const accountId = candidates.find(
      (id) =>
        id !== undefined &&
        folders.some((entry) => entry.accountId === id && entry.role === 'drafts'),
    );
    if (accountId === undefined) return;
    setChosenWebAccountId(undefined);
    void startDraft({ kind: 'new', accountId, mailto });
  };
  const openMailtoRef = useRef(openMailto);
  useEffect(() => {
    openMailtoRef.current = openMailto;
  });
  useEffect(() => window.outlo.window.onOpenMailto((mailto) => openMailtoRef.current(mailto)), []);

  // What can be done with the open message, for the ribbon and the keys. Deleting in Deleted
  // Items would delete for good, which is not offered yet.
  const moveChosen = (to: { folderId: number } | { role: MoveRole }) => () =>
    void moveAway('selection', to);
  const openActions: MailActions = {
    respond: message && !message.isDraft ? (kind) => respond(kind, message.id) : undefined,
    delete: canMoveTo('deleted') ? moveChosen({ role: 'deleted' }) : undefined,
    archive: canMoveTo('archive') ? moveChosen({ role: 'archive' }) : undefined,
    junk:
      roleOfMessage === 'junk'
        ? canMoveTo('inbox') && { notJunk: true, onClick: moveChosen({ role: 'inbox' }) }
        : canMoveTo('junk') && { notJunk: false, onClick: moveChosen({ role: 'junk' }) },
    folders: message ? accountFolders : [],
    accepts: (target) =>
      message != null && canMoveInto([{ entry: message, child: true }], target, folders, accounts),
    move: (folderId) => void moveAway('selection', { folderId }),
    marks: message ? { isRead: message.isRead, isFlagged: message.isFlagged } : undefined,
    setRead: (isRead) => void setReadOf('selection', isRead),
    setFlagged: (isFlagged) => void setFlaggedOf('selection', isFlagged),
    categories: message
      ? {
          accountId: message.accountId,
          all: message.categories,
          any: message.categories.length > 0,
        }
      : undefined,
    setCategory: (name, on) => void setCategoryOf('selection', name, on),
    clearCategories: () => void clearCategoriesOf('selection'),
  };
  // What can be done with rows: the picked ones, or the one of a menu.
  const rowActions = (target: Target, rows: readonly PickedRow[]): MailActions => {
    const accountId = shared(rows, (row) => row.entry.accountId);
    const single = rows.length === 1 ? rows[0]!.entry : undefined;
    const junk = junkOf(rows, folders);
    const moveTo = (role: MoveRole) => () => void moveAway(target, { role });
    return {
      respond: single && !single.isDraft ? (kind) => respond(kind, single.id) : undefined,
      delete: canMoveRows(rows, folders, 'deleted') ? moveTo('deleted') : undefined,
      archive: canMoveRows(rows, folders, 'archive') ? moveTo('archive') : undefined,
      junk: junk && { notJunk: junk.notJunk, onClick: moveTo(junk.notJunk ? 'inbox' : 'junk') },
      folders:
        accountId === undefined ? [] : folders.filter((entry) => entry.accountId === accountId),
      accepts: (target) => canMoveInto(rows, target, folders, accounts),
      move: (folderId) => void moveAway(target, { folderId }),
      marks: rows.length > 0 ? marksOf(rows) : undefined,
      setRead: (isRead) => void setReadOf(target, isRead),
      setFlagged: (isFlagged) => void setFlaggedOf(target, isFlagged),
      categories: accountId === undefined ? undefined : { accountId, ...categoriesOf(rows) },
      setCategory: (name, on) => void setCategoryOf(target, name, on),
      clearCategories: () => void clearCategoriesOf(target),
    };
  };
  const actionsFor = (target: Target) => {
    const rows = rowsOf(target);
    return rows ? rowActions(target, rows) : openActions;
  };
  const chosen = actionsFor('selection');
  // The buttons of a row act on that row only.
  const quick = (row: PickedRow, action: QuickAction) => {
    if (action === 'delete') void moveAway([row], { role: 'deleted' });
    else if (action === 'read' || action === 'unread') void setReadOf([row], action === 'read');
    else void setFlaggedOf([row], action === 'flag');
  };
  const [menu, setMenu] = useState<{ target: Target; at: { x: number; y: number } }>();
  const [dragged, setDragged] = useState<Target>();
  const draggedRows = dragged && rowsOf(dragged);
  // A message taken back, or refused by the provider, opens as a draft again.
  const notices = useSendNotices((id) => setSelection({ id, child: false }), selectedId);
  const undoSend = Number(settings.get(UNDO_SEND_SETTING, String(DEFAULT_UNDO_SEND)));
  const savedNotify = settings.get(NOTIFY_SETTING, 'focused') as NotifyChoice;
  const notify = NOTIFY_CHOICES.includes(savedNotify) ? savedNotify : 'focused';
  const notifySound = settings.get(NOTIFY_SOUND_SETTING, 'on') === 'on';
  const savedOffline = settings.get(OFFLINE_SETTING, DEFAULT_OFFLINE) as OfflineChoice;
  const offline = OFFLINE_CHOICES.includes(savedOffline) ? savedOffline : DEFAULT_OFFLINE;
  const composePlain = settings.get(COMPOSE_FORMAT_SETTING, 'html') === 'text';
  const readPlain = settings.get(READ_PLAIN_SETTING, 'off') === 'on';
  const showAvatars = settings.get(LIST_AVATARS_SETTING, 'off') === 'on';
  // Profile pictures come from the internet. The user is told so before they are switched on.
  const setAvatars = (on: boolean) => {
    if (on) setAskingAvatars(true);
    else settings.set(LIST_AVATARS_SETTING, 'off');
  };
  useNewMailNotices(notify, notifySound);
  // A click on a notice opens its message in its folder, or the inbox of its account. All
  // inboxes stay open when they are, as new mail shows there too. A notice of Outlook on the
  // web opens its account.
  useEffect(() => {
    const open = async (target: NoticeTarget) => {
      if ('accountId' in target) {
        const accounts = await window.outlo.request('accounts.list', undefined);
        const account = accounts.find((entry) => entry.id === target.accountId);
        if (account?.provider === 'web') {
          setChosenWebAccountId(account.id);
          setSearch('');
          return;
        }
      }
      const opened =
        'messageId' in target
          ? await window.outlo.request('messages.get', { id: target.messageId })
          : null;
      const all = await window.outlo.request('folders.list', undefined);
      const place = all.find((entry) =>
        opened
          ? entry.id === opened.folderId
          : 'accountId' in target && entry.accountId === target.accountId && entry.role === 'inbox',
      );
      if (!place) return;
      setChosenWebAccountId(undefined);
      setChosenTarget((current) =>
        current === 'inboxes' && place.role === 'inbox' ? current : place.id,
      );
      setInboxFilter(opened?.isFocused === false ? 'other' : 'focused');
      setShow('all');
      setSearch('');
      setSelection(opened ? { id: opened.id, child: false } : undefined);
    };
    return window.outlo.notifications.onOpen((target) => void open(target).catch(() => {}));
  }, [setSelection]);
  const ownAddresses = useMemo(
    () =>
      allInboxes && !searching
        ? new Set((mailboxes?.accounts ?? []).map((entry) => entry.email.trim().toLowerCase()))
        : undefined,
    [allInboxes, searching, mailboxes?.accounts],
  );
  // The open message puts here how it is printed as shown, with the pictures the user loaded.
  const printRef = useRef<() => void>(undefined);
  const reading = {
    senders: mailAccounts,
    ownAddresses,
    printRef,
    plainText: readPlain,
    onRespond: respond,
    // After a draft was sent or thrown away, the message it answered is shown again.
    onClosed: (sourceId: number | null, sent?: SentMessage) => {
      setSelection(sourceId === null ? undefined : { id: sourceId, child: false });
      if (sent) notices.sent(sent.id, sent.undoMs);
    },
    onMoved: (id: number) => setSelection({ id, child: false }),
  };

  // An account in web mode is shown when the user picked it, or when there is no mail to show.
  const webAccounts = mailboxes?.accounts.filter((entry) => entry.provider === 'web') ?? [];
  // Right after an account was added, the list of accounts does not contain it yet. Showing
  // another account for that moment would load a page nobody asked for.
  const chosenArrived =
    chosenWebAccountId === undefined ||
    mailboxes?.accounts.some((entry) => entry.id === chosenWebAccountId) === true;
  const webAccount =
    searching || !chosenArrived
      ? undefined
      : (webAccounts.find((entry) => entry.id === chosenWebAccountId) ??
        (folders.length === 0 ? webAccounts[0] : undefined));
  const noAccounts = !session.demo && mailboxes?.accounts.length === 0;
  // The unread mail of all inboxes on the app's icon in the taskbar, as All inboxes counts it.
  // Accounts in web mode cannot tell how many.
  const unreadInInboxes = folders.reduce(
    (sum, entry) => (entry.role === 'inbox' ? sum + entry.unreadCount : sum),
    0,
  );
  useEffect(() => window.outlo.window.setUnreadCount(unreadInInboxes), [unreadInInboxes]);
  // Outlook on the web runs in the background while notifications are on, to tell of new mail.
  const webAccountIds = webAccounts.map((entry) => entry.id).join();
  const notifyOn = notify !== 'off';
  useEffect(() => window.outlo.web.setNotifications(notifyOn), [notifyOn, webAccountIds]);

  // The keys of Outlook. The title bar handles search and refresh, the editor Send and Link.
  const list = useRef<ListCommands>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const newMail =
    canWrite && writingAccountId !== undefined
      ? () => void startDraft({ kind: 'new', accountId: writingAccountId })
      : undefined;
  // What acts on the open message or the picked rows, in the mail of this app and not of a web
  // account.
  const onChosen = (action: () => void) => () => {
    if ((message || pickedRows) && !webAccount) action();
  };
  // Prints the open message. One folded away in its conversation is printed from what is stored.
  const print =
    message?.body && !message.isDraft && !pickedRows && !webAccount
      ? () =>
          (
            printRef.current ??
            (() =>
              void printMessage(
                { ...message, body: bodyAsShown(message.body!, readPlain) },
                null,
                message.attachments.filter((attachment) => !attachment.isInline),
              ))
          )()
      : undefined;
  useShortcuts({
    newMail: () => newMail?.(),
    print: () => print?.(),
    reply: onChosen(() => chosen.respond?.('reply')),
    replyAll: onChosen(() => chosen.respond?.('replyAll')),
    forward: onChosen(() => chosen.respond?.('forward')),
    delete: onChosen(() => chosen.delete?.()),
    archive: onChosen(() => chosen.archive?.()),
    read: onChosen(() => chosen.setRead(true)),
    unread: onChosen(() => chosen.setRead(false)),
    flag: onChosen(() => chosen.marks && chosen.setFlagged(!chosen.marks.isFlagged)),
    move: onChosen(() => setMoveOpen(true)),
    next: () => !webAccount && !searching && list.current?.step(1),
    previous: () => !webAccount && !searching && list.current?.step(-1),
  });

  const selectList = (next: number | 'inboxes') => {
    setChosenWebAccountId(undefined);
    setChosenTarget(next);
    setSelection(undefined);
    setShow('all');
    setSearch('');
  };

  return (
    // No class of our own on the provider: Fluent copies the provider's classes to the layer
    // that holds menus and dialogs, and a layout class there would cover the whole window.
    <FluentProvider theme={theme} style={{ height: '100%' }}>
      <CategoriesProvider categories={categories}>
        <div className={styles.root}>
          <TitleBar
            customFrame={titleBar === 'custom'}
            dark={dark}
            showSearch={!webAccount}
            search={search}
            onSearch={setSearch}
            onRefresh={() => {
              if (webAccount) window.outlo.web.reload(webAccount.id);
              else if (mailAccounts.length > 0) void window.outlo.request('sync.now', undefined);
            }}
          >
            <SettingsMenu
              theme={themeChoice}
              onTheme={(choice) => settings.set('theme', choice)}
              titleBar={titleBar}
              onTitleBar={(style) => void window.outlo.window.setTitleBarStyle(style)}
              demo={session.demo}
              onDemo={setDemo}
              conversations={conversations}
              onConversations={setConversations}
              avatars={showAvatars}
              onAvatars={setAvatars}
              undoSend={undoSend}
              onUndoSend={(seconds) => settings.set(UNDO_SEND_SETTING, String(seconds))}
              notify={notify}
              onNotify={(choice) => settings.set(NOTIFY_SETTING, choice)}
              notifySound={notifySound}
              onNotifySound={(on) => settings.set(NOTIFY_SOUND_SETTING, on ? 'on' : 'off')}
              offline={offline}
              onOffline={(choice) => settings.set(OFFLINE_SETTING, choice)}
              composePlain={composePlain}
              onComposePlain={(on) => settings.set(COMPOSE_FORMAT_SETTING, on ? 'text' : 'html')}
              readPlain={readPlain}
              onReadPlain={(on) => settings.set(READ_PLAIN_SETTING, on ? 'on' : 'off')}
              onSignatures={
                mailAccounts.length > 0
                  ? () => setSignaturesFor({ accountId: writingAccountId })
                  : undefined
              }
              onDeleteData={() => setDeletingData(true)}
              onOpenChange={setSettingsOpen}
            />
          </TitleBar>
          <div className={styles.body}>
            <AppBar
              dark={dark}
              web={
                webAccount && {
                  module: webModules[webAccount.id] ?? 'mail',
                  onOpen: (module) => window.outlo.web.open(webAccount.id, module),
                }
              }
            />
            <div className={styles.main}>
              {/* Outlook on the web brings its own ribbon, and this one would do nothing for it. */}
              {!webAccount && (
                <Ribbon
                  actions={chosen}
                  theme={themeChoice}
                  titleBar={titleBar}
                  onToggleFolders={() => setFoldersVisible((visible) => !visible)}
                  onNewMail={newMail}
                  onTheme={(choice) => settings.set('theme', choice)}
                  onTitleBar={(style) => void window.outlo.window.setTitleBarStyle(style)}
                  demo={session.demo}
                  onDemo={setDemo}
                  conversations={conversations}
                  onConversations={setConversations}
                  avatars={showAvatars}
                  onAvatars={setAvatars}
                  compose={compose}
                  onSignatures={(accountId) => setSignaturesFor({ accountId })}
                  moveOpen={moveOpen}
                  onMoveOpenChange={setMoveOpen}
                  onPrint={print}
                />
              )}
              {session.demo && (
                <MessageBar className={styles.banner}>
                  <MessageBarBody>{t('demo.banner')}</MessageBarBody>
                  <MessageBarActions>
                    <Button size="small" onClick={() => setDemo(false)}>
                      {t('demo.leave')}
                    </Button>
                  </MessageBarActions>
                </MessageBar>
              )}
              {noAccounts ? (
                <div className={styles.content}>
                  <Welcome
                    onAddAccount={() => setAddingAccount(true)}
                    onDemo={() => setDemo(true)}
                  />
                </div>
              ) : (
                <div className={styles.content}>
                  {/* Without the ribbon there is no button to bring the pane back, and it is the
                    only way to leave a web account. So it stays while one is open. */}
                  {(foldersVisible || webAccount) && mailboxes && (
                    <>
                      <div className={styles.pane} style={{ width: folderWidth }}>
                        <FolderPane
                          mailboxes={mailboxes}
                          onAddAccount={session.demo ? undefined : () => setAddingAccount(true)}
                          onRemoveAccount={session.demo ? undefined : setRemoving}
                          syncStatus={syncStatus}
                          selectedFolderId={
                            searching || webAccount || allInboxes ? undefined : folder?.id
                          }
                          selectedAllInboxes={!searching && !webAccount && allInboxes}
                          selectedWebAccountId={webAccount?.id}
                          onSelectWeb={(accountId) => {
                            setChosenWebAccountId(accountId);
                            setSearch('');
                          }}
                          onFullSignIn={setAddingAccount}
                          onSelect={selectList}
                          onSelectAllInboxes={() => selectList('inboxes')}
                          drop={
                            draggedRows && draggedRows.length > 0 && dragged
                              ? {
                                  accepts: (target) =>
                                    canMoveInto(draggedRows, target, folders, accounts),
                                  onDrop: (target) => {
                                    setDragged(undefined);
                                    void moveAway(dragged, { folderId: target.id });
                                  },
                                }
                              : undefined
                          }
                        />
                      </div>
                      <Splitter
                        width={folderWidth}
                        min={160}
                        max={420}
                        onResize={setFolderWidth}
                        onCommit={(width) => settings.set('folderWidth', String(width))}
                      />
                    </>
                  )}
                  {webAccount ? (
                    <WebAccountView
                      account={webAccount}
                      noticeRoom={notices.room}
                      covered={
                        addingAccount !== false ||
                        removing !== undefined ||
                        signaturesFor !== undefined ||
                        deletingData ||
                        askingAvatars ||
                        settingsOpen
                      }
                      // Only once Outlook is open, and only where the app is dark: a light app
                      // matches the light Outlook that Microsoft starts with.
                      themeTip={
                        dark &&
                        webModules[webAccount.id] !== undefined &&
                        settings.get(`webThemeTip.${webAccount.id}`, '') !== 'done'
                      }
                      onThemeTipDone={() => settings.set(`webThemeTip.${webAccount.id}`, 'done')}
                    />
                  ) : (
                    <>
                      <div className={`${styles.pane} ${styles.card}`} style={{ width: listWidth }}>
                        {error && (
                          <div className={styles.error}>{`${t('error.core')}: ${error}`}</div>
                        )}
                        {searching ? (
                          <SearchResults
                            query={search}
                            selectedId={selectedId}
                            folders={folders}
                            showAvatars={showAvatars}
                            onSelect={(selected) => setSelection({ id: selected.id, child: false })}
                          />
                        ) : (
                          <MessageList
                            commands={list}
                            folder={folder}
                            allInboxes={allInboxes}
                            folders={folders}
                            filter={filter}
                            view={view}
                            source={source}
                            state={state}
                            selectedId={selectedId}
                            selectedChild={selection?.child === true}
                            showAvatars={showAvatars}
                            onFilter={setInboxFilter}
                            onView={changeView}
                            onSelect={(selected, child) => setSelection({ id: selected.id, child })}
                            picked={pickedRows}
                            onPick={pick}
                            onChildren={setOpenChildren}
                            onMenu={(target, at) => setMenu({ target, at })}
                            onDrag={setDragged}
                            onQuick={quick}
                            onDelete={chosen.delete}
                          />
                        )}
                      </div>
                      <Splitter
                        width={listWidth}
                        min={280}
                        max={720}
                        onResize={setListWidth}
                        onCommit={(width) => settings.set('listWidth', String(width))}
                      />
                      <div className={styles.reading}>
                        {pickedRows ? (
                          <PickedPlaceholder
                            count={pickedRows.length}
                            onClear={() => setSelection(undefined)}
                          />
                        ) : conversations ? (
                          <ConversationPane
                            selected={{ ...opened, message }}
                            dark={dark}
                            listFolderId={listFolderId}
                            folderNames={folderNames}
                            {...reading}
                          />
                        ) : (
                          <ReadingPane open={{ ...opened, message }} dark={dark} {...reading} />
                        )}
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
        {addingAccount && (
          <AddAccountDialog
            secureStorage={session.secureStorage}
            replaces={addingAccount === true ? undefined : addingAccount}
            onAdded={(accountId) => {
              setAddingAccount(false);
              setChosenWebAccountId(accountId);
            }}
            onClose={() => setAddingAccount(false)}
          />
        )}
        {removing && (
          <RemoveAccountDialog
            account={removing}
            // Forget the choice of a removed account, so the next one can take its place.
            onRemoved={() => {
              if (removing.id === chosenWebAccountId) setChosenWebAccountId(undefined);
              const ofAccount = (accountId: number | undefined) => accountId === removing.id;
              if (
                ofAccount(message?.accountId) ||
                pickedRows?.some((row) => ofAccount(row.entry.accountId))
              ) {
                setSelection(undefined);
              }
            }}
            onClose={() => setRemoving(undefined)}
          />
        )}
        {deletingData && <DeleteDataDialog onClose={() => setDeletingData(false)} />}
        {askingAvatars && (
          <AvatarsDialog
            onTurnOn={() => {
              settings.set(LIST_AVATARS_SETTING, 'on');
              setAskingAvatars(false);
            }}
            onClose={() => setAskingAvatars(false)}
          />
        )}
        {signaturesFor && (
          <SignaturesDialog
            accounts={mailAccounts}
            accountId={signaturesFor.accountId}
            onClose={() => setSignaturesFor(undefined)}
          />
        )}
        <MessageMenu
          at={menu?.at}
          actions={menu && actionsFor(menu.target)}
          onClose={() => setMenu(undefined)}
        />
        {notices.toaster}
        <HoveredLink />
      </CategoriesProvider>
    </FluentProvider>
  );
}

export function App() {
  // The settings decide the theme, so nothing is drawn before they have arrived.
  const settings = useSettings();
  const session = useSession();
  return settings && session ? <Shell settings={settings} session={session} /> : null;
}
