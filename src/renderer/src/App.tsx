import {
  Button,
  FluentProvider,
  makeStyles,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  tokens,
} from '@fluentui/react-components';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_UNDO_SEND,
  NOTIFY_CHOICES,
  NOTIFY_SETTING,
  NOTIFY_SOUND_SETTING,
  UNDO_SEND_SETTING,
  type Account,
  type CoreRequests,
  type FolderRole,
  type ListFilter,
  type Message,
  type MessageFilter,
  type MoveRole,
  type NoticeTarget,
  type NotifyChoice,
  type ResponseKind,
  type SessionInfo,
  type TitleBarStyle,
  type WebModule,
} from '@shared/api';
import { AddAccountDialog } from './accounts/AddAccountDialog';
import { RemoveAccountDialog } from './accounts/RemoveAccountDialog';
import { WebAccountView } from './accounts/WebAccountView';
import { Welcome } from './accounts/Welcome';
import { useMessageList, type ListView } from './core/messageList';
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
import { MessageList, type ListCommands } from './mail/MessageList';
import { useNewMailNotices } from './mail/NewMailNotices';
import { formatSort, parseSort } from './mail/sorting';
import { ReadingPane } from './mail/ReadingPane';
import { SearchResults } from './mail/SearchResults';
import { useSendNotices } from './mail/SendNotices';
import { AppBar } from './shell/AppBar';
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
  const [selection, setSelection] = useState<{ id: number; child: boolean }>();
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
    selectedId,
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

  // What an action is for. In conversation view the row of a conversation stands for all its
  // messages in the folder, as in Outlook.
  const targets = async (): Promise<number[]> => {
    if (!message) return [];
    if (
      !conversations ||
      selection?.child ||
      searching ||
      listFolderId === undefined ||
      message.threadId === null
    ) {
      return [message.id];
    }
    const all = await window.outlo
      .request('conversations.get', { messageId: message.id, folderId: listFolderId })
      .catch(() => []);
    const ids = all.filter((entry) => entry.folderId === listFolderId).map((entry) => entry.id);
    return ids.includes(message.id) ? ids : [message.id];
  };

  // Moves what the action is for. Then the next row of the list opens, as in Outlook.
  const moveAway = async (to: { folderId: number } | { role: MoveRole }) => {
    if (!message) return;
    const ids = await targets();
    if (!searching && source) {
      const offset =
        source.offsetOf(message.id, true) ??
        (message.threadId === null ? undefined : source.offsetOfThread(message.threadId, true));
      // Asking the list for a row loads its page, so only rows that exist are asked for.
      const next = [0, 1, -1]
        .map((step) => (offset === undefined ? -1 : offset + step))
        .filter((entry) => entry >= 0 && entry < (state?.total ?? 0))
        .map((entry) => source.get(entry))
        .find((entry) => entry && !ids.includes(entry.id));
      setSelection(next && { id: next.id, child: false });
    }
    if ('folderId' in to)
      await window.outlo.request('messages.move', { ids, folderId: to.folderId });
    else await window.outlo.request('messages.moveToRole', { ids, role: to.role });
  };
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
  const setRead = (open: Message, isRead: boolean) =>
    window.outlo.request('messages.setRead', { ids: [open.id], isRead });
  const setFlagged = (open: Message, isFlagged: boolean) =>
    window.outlo.request('messages.setFlagged', { ids: [open.id], isFlagged });
  // A message taken back, or refused by the provider, opens as a draft again.
  const notices = useSendNotices((id) => setSelection({ id, child: false }), selectedId);
  const undoSend = Number(settings.get(UNDO_SEND_SETTING, String(DEFAULT_UNDO_SEND)));
  const savedNotify = settings.get(NOTIFY_SETTING, 'focused') as NotifyChoice;
  const notify = NOTIFY_CHOICES.includes(savedNotify) ? savedNotify : 'focused';
  const notifySound = settings.get(NOTIFY_SOUND_SETTING, 'on') === 'on';
  useNewMailNotices(notify, notifySound);
  // A click on a notice opens its message in its folder, or the inbox of its account. All
  // inboxes stay open when they are, as new mail shows there too.
  useEffect(() => {
    const open = async (target: NoticeTarget) => {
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
  }, []);
  const ownAddresses = useMemo(
    () =>
      allInboxes && !searching
        ? new Set((mailboxes?.accounts ?? []).map((entry) => entry.email.trim().toLowerCase()))
        : undefined,
    [allInboxes, searching, mailboxes?.accounts],
  );
  const reading = {
    showFrom: mailAccounts.length > 1 || (allInboxes && !searching),
    ownAddresses,
    onRespond: respond,
    // After a draft was sent or thrown away, the message it answered is shown again.
    onClosed: (sourceId: number | null, sent?: SentMessage) => {
      setSelection(sourceId === null ? undefined : { id: sourceId, child: false });
      if (sent) notices.sent(sent.id, sent.undoMs);
    },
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

  // The keys of Outlook. The title bar handles search and refresh, the editor Send and Link.
  const list = useRef<ListCommands>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const newMail =
    canWrite && writingAccountId !== undefined
      ? () => void startDraft({ kind: 'new', accountId: writingAccountId })
      : undefined;
  // What acts on the open message, in the mail of this app and not of a web account.
  const onMessage = (action: (open: Message) => void) => () => {
    if (message && !webAccount) action(message);
  };
  const answer = (kind: ResponseKind) =>
    onMessage((open) => !open.isDraft && respond(kind, open.id));
  useShortcuts({
    newMail: () => newMail?.(),
    reply: answer('reply'),
    replyAll: answer('replyAll'),
    forward: answer('forward'),
    delete: onMessage(() => canMoveTo('deleted') && void moveAway({ role: 'deleted' })),
    archive: onMessage(() => canMoveTo('archive') && void moveAway({ role: 'archive' })),
    read: onMessage((open) => void setRead(open, true)),
    unread: onMessage((open) => void setRead(open, false)),
    flag: onMessage((open) => void setFlagged(open, !open.isFlagged)),
    move: onMessage(() => setMoveOpen(true)),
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
            undoSend={undoSend}
            onUndoSend={(seconds) => settings.set(UNDO_SEND_SETTING, String(seconds))}
            notify={notify}
            onNotify={(choice) => settings.set(NOTIFY_SETTING, choice)}
            notifySound={notifySound}
            onNotifySound={(on) => settings.set(NOTIFY_SOUND_SETTING, on ? 'on' : 'off')}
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
                message={message}
                theme={themeChoice}
                titleBar={titleBar}
                onToggleFolders={() => setFoldersVisible((visible) => !visible)}
                onNewMail={newMail}
                onRespond={
                  message && !message.isDraft ? (kind) => respond(kind, message.id) : undefined
                }
                onSetRead={(isRead) => message && void setRead(message, isRead)}
                onSetFlagged={(isFlagged) => message && void setFlagged(message, isFlagged)}
                // Deleting in Deleted Items would delete for good, which is not offered yet.
                onDelete={
                  canMoveTo('deleted') ? () => void moveAway({ role: 'deleted' }) : undefined
                }
                onArchive={
                  canMoveTo('archive') ? () => void moveAway({ role: 'archive' }) : undefined
                }
                junk={
                  roleOfMessage === 'junk'
                    ? canMoveTo('inbox') && {
                        notJunk: true,
                        onClick: () => void moveAway({ role: 'inbox' }),
                      }
                    : canMoveTo('junk') && {
                        notJunk: false,
                        onClick: () => void moveAway({ role: 'junk' }),
                      }
                }
                folders={message ? accountFolders : []}
                onMove={(folderId) => void moveAway({ folderId })}
                onTheme={(choice) => settings.set('theme', choice)}
                onTitleBar={(style) => void window.outlo.window.setTitleBarStyle(style)}
                demo={session.demo}
                onDemo={setDemo}
                conversations={conversations}
                onConversations={setConversations}
                compose={compose}
                moveOpen={moveOpen}
                onMoveOpenChange={setMoveOpen}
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
                <Welcome onAddAccount={() => setAddingAccount(true)} onDemo={() => setDemo(true)} />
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
                    covered={addingAccount !== false || removing !== undefined || settingsOpen}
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
                          onFilter={setInboxFilter}
                          onView={changeView}
                          onSelect={(selected, child) => setSelection({ id: selected.id, child })}
                          onDelete={
                            canMoveTo('deleted')
                              ? () => void moveAway({ role: 'deleted' })
                              : undefined
                          }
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
                      {conversations ? (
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
            if (message?.accountId === removing.id) setSelection(undefined);
          }}
          onClose={() => setRemoving(undefined)}
        />
      )}
      {notices.toaster}
    </FluentProvider>
  );
}

export function App() {
  // The settings decide the theme, so nothing is drawn before they have arrived.
  const settings = useSettings();
  const session = useSession();
  return settings && session ? <Shell settings={settings} session={session} /> : null;
}
