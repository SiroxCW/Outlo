import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  session,
  shell,
  WebContentsView,
  type Session,
  type WebContents,
} from 'electron';
import {
  ACCOUNTS_ADD_WEB,
  WEB_HIDE,
  WEB_MODULE,
  WEB_BADGE,
  WEB_NEW_MAIL,
  WEB_NOTIFICATIONS,
  WEB_OPEN,
  WEB_RELOAD,
  WEB_SHOW,
  WEB_SNAPSHOT,
  type AddAccountResult,
  type ViewBounds,
  type WebAccountKind,
  type WebPage,
} from '@shared/api';
import { isSafeExternalUrl } from '@shared/links';
import { createLog } from '@shared/log';
import { isDemoSession, requestCore } from './core-process';
import { watchLinks } from './page-links';
import { appWindow, isTrustedSender } from './renderer-site';
import { isBadge, NO_BADGE, readBadge, type BadgeState } from './web-badge';
import {
  classifyWebUrl,
  hostOf,
  mayLoadInWebView,
  moduleOf,
  OUTLOOK_STYLE,
  pageUrl,
  plainUserAgent,
  shouldRestartSignIn,
  startUrl,
  WebNavigationTracker,
} from './web-policy';

// An account in web mode shows Outlook on the web in a view of its own. Each account has its
// own session, so two accounts stay signed in side by side and none sees the cookies of another.
// The preload of the view only tells when Outlook marks new mail on its badge. The page
// reaches nothing else of the app.
interface WebAccount {
  accountId: number;
  session: Session;
  view: WebContentsView | undefined;
  email: string;
  kind: WebAccountKind;
  badge: BadgeState;
}

// The key of an account is its ID at the provider in the database: the kind of account, then a
// random name. The key also names the session.
const kindOf = (key: string): WebAccountKind => (key.startsWith('personal-') ? 'personal' : 'work');

const accounts = new Map<string, WebAccount>();
const bySession = new WeakMap<Session, WebAccount>();
let shown: { account: WebAccount; window: BrowserWindow } | undefined;
// Whether new mail of Outlook on the web is announced, as the app's notifications are on or off.
let notifying = false;

const log = createLog('web');

// Sign-in servers of the user's own organization that the user allowed, per account.
const hostsFile = () => join(app.getPath('userData'), 'web-accounts.json');
let allowedHostsCache: Record<string, string[]> | undefined;

function readAllowedHosts(): Record<string, string[]> {
  if (allowedHostsCache) return allowedHostsCache;
  try {
    const parsed = JSON.parse(readFileSync(hostsFile(), 'utf8')) as unknown;
    allowedHostsCache =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, string[]>)
        : {};
  } catch {
    allowedHostsCache = {};
  }
  return allowedHostsCache;
}
function writeAllowedHosts(key: string, hosts: string[] | undefined): void {
  const all = { ...readAllowedHosts() };
  if (hosts) all[key] = hosts;
  else delete all[key];
  allowedHostsCache = all;
  try {
    mkdirSync(dirname(hostsFile()), { recursive: true });
    writeFileSync(hostsFile(), JSON.stringify(all), { mode: 0o600 });
  } catch (error) {
    log.warn('Allowed sign-in servers could not be saved', {}, error);
  }
}

// The session of an account, set up before anything is loaded in it. The key is a random name
// that is never used again, so a new account can never inherit the cookies of a removed one.
function prepare(key: string, accountId: number, email: string): WebAccount {
  let account = accounts.get(key);
  if (account) return account;

  const webSession = session.fromPartition(`persist:web-${key}`);
  webSession.setUserAgent(plainUserAgent(webSession.getUserAgent()));
  // Outlook may show notifications while the app's are on, and write to the clipboard.
  // Nothing else is granted.
  const granted = (origin: string, permission: string) =>
    classifyWebUrl(origin) === 'outlook' &&
    ((permission === 'notifications' && notifying) || permission === 'clipboard-sanitized-write');
  webSession.setPermissionRequestHandler((contents, permission, callback) =>
    callback(granted(contents.getURL(), permission)),
  );
  webSession.setPermissionCheckHandler((_contents, permission, origin) =>
    granted(origin, permission),
  );

  account = {
    accountId,
    session: webSession,
    view: undefined,
    email,
    kind: kindOf(key),
    badge: NO_BADGE,
  };
  accounts.set(key, account);
  bySession.set(webSession, account);
  return account;
}

export function isWebAccountContents(contents: WebContents): boolean {
  return bySession.has(contents.session);
}

function openOutside(url: string): void {
  if (isSafeExternalUrl(url)) void shell.openExternal(url);
}

// Microsoft's sign-in page wants to continue somewhere else. Only the user can tell whether
// that is the sign-in page of their organization.
async function askForSignInServer(
  account: WebAccount,
  contents: WebContents,
  key: string,
  url: string,
  fromNavigation: boolean,
  onAnswered: () => void,
): Promise<void> {
  const host = hostOf(url);
  const window = shown?.window ?? BrowserWindow.getAllWindows()[0];
  if (!host || !window) return;
  const { response } = await dialog.showMessageBox(window, {
    type: 'question',
    title: 'Outlo Mail',
    message: `Continue the sign-in at ${host}?`,
    detail:
      'Microsoft is sending you to this address. Allow it here only if it is the sign-in page ' +
      'of your organization. Anything else is better opened in your browser.',
    buttons: ['Cancel', 'Open in browser', 'Allow here'],
    defaultId: 0,
    cancelId: 0,
  });
  log.info('Sign-in server prompt answered', {
    response,
    destroyed: contents.isDestroyed(),
    fromNavigation,
  });
  if (response === 1) {
    onAnswered();
    openOutside(url);
    return;
  }
  if (response !== 2) {
    if (response !== 0) log.warn('Unexpected sign-in server prompt response', { response });
    onAnswered();
    return;
  }

  writeAllowedHosts(key, [...new Set([...(readAllowedHosts()[key] ?? []), host])]);
  onAnswered();

  const target = contents.isDestroyed() ? account.view?.webContents : contents;
  if (!target || target.isDestroyed()) return;
  const restart = startUrl(account.email, account.kind);
  const next = shouldRestartSignIn(url, fromNavigation, target === account.view?.webContents)
    ? restart
    : url;
  try {
    await target.loadURL(next);
  } catch (error) {
    log.warn(
      'Sign-in page could not be loaded after allowing host',
      { restarted: next === restart },
      error,
    );
    if (next !== restart && !target.isDestroyed()) {
      await target.loadURL(restart).catch((retryError) => {
        log.warn('Sign-in restart failed', {}, retryError);
      });
    }
  }
}

// Applied to everything that runs in the session of a web account: the view itself and the
// windows Outlook opens, for example for a message in a window of its own.
export function guardWebAccountContents(contents: WebContents): void {
  const account = bySession.get(contents.session);
  const key = [...accounts].find(([, entry]) => entry === account)?.[0];
  if (!account || !key) return;
  const allowed = () => readAllowedHosts()[key] ?? [];
  const tracker = new WebNavigationTracker();
  let asking = false;

  const guard = (
    event: Electron.Event,
    url: string,
    isMainFrame: boolean,
    fromNavigation: boolean,
  ) => {
    // Frames inside Outlook load from many Microsoft addresses. Only the page itself is guarded.
    if (!isMainFrame) return;
    const action = tracker.decide(contents.getURL(), url, allowed());
    if (action === 'allow') return;
    event.preventDefault();
    if (action === 'askSignIn') {
      if (asking) return;
      asking = true;
      void askForSignInServer(account, contents, key, url, fromNavigation, () => {
        asking = false;
      }).finally(() => {
        asking = false;
      });
    } else {
      openOutside(url);
    }
  };
  contents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) tracker.start(event.url, allowed());
  });
  contents.on('will-navigate', (event) => guard(event, event.url, event.isMainFrame, true));
  contents.on('will-redirect', (event) => guard(event, event.url, event.isMainFrame, false));
  contents.on('did-navigate', () => tracker.finish());
  contents.on('did-finish-load', () => tracker.finish());
  contents.on('did-fail-load', (_event, _code, _description, _url, isMainFrame) => {
    if (isMainFrame) tracker.finish();
  });

  contents.setWindowOpenHandler(({ url }) => {
    // Outlook starts some windows empty and fills them afterwards. The guard above covers
    // where they go next.
    if (url !== 'about:blank' && !mayLoadInWebView(url, allowed())) {
      openOutside(url);
      return { action: 'deny' };
    }
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        autoHideMenuBar: true,
        webPreferences: {
          session: account.session,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webviewTag: false,
        },
      },
    };
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
  watchLinks(contents, openOutside);
}

// Seen while a page loads. Matches the cards of the app in its light and dark look.
const viewBackground = () => (nativeTheme.shouldUseDarkColors ? '#292929' : '#ffffff');

// Tells the window which module the shown account is in, so its app bar can mark it.
function reportModule(account: WebAccount, url: string): void {
  const module = moduleOf(url);
  if (!module || shown?.account !== account || shown.window.isDestroyed()) return;
  shown.window.webContents.send(WEB_MODULE, account.accountId, module);
}

function createView(account: WebAccount): WebContentsView {
  const view = new WebContentsView({
    webPreferences: {
      session: account.session,
      preload: join(__dirname, '../preload/web.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
    },
  });
  // The same rounded corners as the cards of the app (borderRadiusLarge of Fluent).
  view.setBorderRadius(6);
  view.setBackgroundColor(viewBackground());
  const contents = view.webContents;
  // A style sheet lasts as long as the page, so each newly loaded Outlook gets it again.
  contents.on('dom-ready', () => {
    if (classifyWebUrl(contents.getURL()) === 'outlook') {
      void contents.insertCSS(OUTLOOK_STYLE, { cssOrigin: 'user' });
    }
  });
  contents.on('did-navigate', (_event, url) => reportModule(account, url));
  contents.on('did-navigate-in-page', (_event, url, isMainFrame) => {
    if (isMainFrame) reportModule(account, url);
  });
  void contents.loadURL(startUrl(account.email, account.kind));
  return view;
}

const WEB_PAGES: readonly unknown[] = ['mail', 'calendar', 'people', 'settings'];
const isWebPage = (value: unknown): value is WebPage => WEB_PAGES.includes(value);

function hide(): void {
  if (!shown) return;
  const { account, window } = shown;
  shown = undefined;
  if (account.view && !window.isDestroyed()) window.contentView.removeChildView(account.view);
}

// Loads the pages of all accounts in web mode, so Outlook runs and marks new mail. Each stays
// out of sight until it is opened.
async function loadAll(): Promise<void> {
  const stored = await requestCore('accounts.listRemote', { provider: 'web' });
  if (!notifying || isDemoSession()) return;
  for (const entry of stored) {
    const account = prepare(entry.remoteId, entry.id, entry.email);
    account.view ??= createView(account);
  }
}

async function findAccount(accountId: number): Promise<[string, WebAccount] | undefined> {
  const known = [...accounts].find(([, account]) => account.accountId === accountId);
  if (known) return known;
  const stored = await requestCore('accounts.listRemote', { provider: 'web' });
  const entry = stored.find((candidate) => candidate.id === accountId);
  return entry && [entry.remoteId, prepare(entry.remoteId, entry.id, entry.email)];
}

// Closes everything of a web account and deletes what its session stored.
export async function forgetWebAccount(key: string): Promise<void> {
  const account = accounts.get(key) ?? prepare(key, -1, '');
  if (shown?.account === account) hide();
  account.view?.webContents.close();
  accounts.delete(key);
  writeAllowedHosts(key, undefined);
  for (const contents of BrowserWindow.getAllWindows().map((window) => window.webContents)) {
    if (contents.session === account.session) contents.close();
  }
  await account.session.clearStorageData();
  await account.session.clearCache();
  await account.session.clearAuthCache();
}

// Hides and closes all web views, for example when the app switches to the demo.
export function closeWebAccounts(): void {
  hide();
  for (const account of accounts.values()) {
    account.view?.webContents.close();
    account.view = undefined;
  }
}

// Forgets all accounts in web mode, also those not opened since the start: their sessions are
// emptied, and their folders go at the next start.
export async function forgetAllWebAccounts(): Promise<void> {
  closeWebAccounts();
  const opened = [...accounts.keys()].map((key) => `web-${key}`);
  for (const name of new Set([...opened, ...partitionNames()])) {
    const webSession = session.fromPartition(`persist:${name}`);
    await webSession.clearStorageData();
    await webSession.clearCache();
    await webSession.clearAuthCache();
  }
  accounts.clear();
  allowedHostsCache = undefined;
  rmSync(hostsFile(), { force: true });
}

const partitionsDirectory = () => join(app.getPath('userData'), 'Partitions');

// The folders of web sessions. None is the normal case: then the folder does not exist.
function partitionNames(): string[] {
  try {
    return readdirSync(partitionsDirectory()).filter((name) => name.startsWith('web-'));
  } catch {
    return [];
  }
}

// Removing an account empties its session, but the folder of the session stays behind until
// the app is closed. Folders that belong to no account are deleted at the next start.
async function removeLeftovers(): Promise<void> {
  // The demo knows no web accounts. Judged from there, every folder would look left over.
  if (isDemoSession()) return;
  const stored = await requestCore('accounts.listRemote', { provider: 'web' });
  const known = new Set(stored.map((entry) => `web-${entry.remoteId}`));
  for (const name of partitionNames()) {
    if (!known.has(name))
      rmSync(join(partitionsDirectory(), name), { recursive: true, force: true });
  }
}

export function handleWebAccountRequests(): void {
  removeLeftovers().catch(() => undefined);

  const addWeb = async (
    event: Electron.IpcMainInvokeEvent,
    email: unknown,
    kind: unknown,
  ): Promise<AddAccountResult> => {
    if (!isTrustedSender(event) || typeof email !== 'string') {
      return { status: 'failed', message: 'Not allowed' };
    }
    if (kind !== 'work' && kind !== 'personal') return { status: 'failed', message: 'Not allowed' };
    if (isDemoSession()) return { status: 'failed', message: 'Leave the demo first' };
    const label = email.trim().slice(0, 320);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(label)) {
      return { status: 'failed', message: 'This is not an email address' };
    }
    const { id } = await requestCore('accounts.add', {
      provider: 'web',
      remoteId: `${kind}-${randomUUID()}`,
      email: label,
      displayName: label,
    });
    return { status: 'added', accountId: id };
  };
  ipcMain.handle(ACCOUNTS_ADD_WEB, addWeb);

  ipcMain.on(WEB_SHOW, (event, accountId: unknown, bounds: ViewBounds) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    if (!isTrustedSender(event) || !window || typeof accountId !== 'number') return;
    if (isDemoSession()) return;
    const values = [bounds?.x, bounds?.y, bounds?.width, bounds?.height];
    if (!values.every((value) => Number.isFinite(value) && value >= 0 && value < 100_000)) return;

    void findAccount(accountId).then((found) => {
      if (!found || window.isDestroyed()) return;
      const [, account] = found;
      // The page is only loaded when the account is opened for the first time.
      account.view ??= createView(account);
      if (shown && (shown.account !== account || shown.window !== window)) hide();
      const appearing = !shown;
      if (appearing) window.contentView.addChildView(account.view);
      shown = { account, window };
      if (appearing) reportModule(account, account.view.webContents.getURL());
      account.view.setBounds({
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        width: Math.round(bounds.width),
        height: Math.round(bounds.height),
      });
    });
  });

  ipcMain.on(WEB_NOTIFICATIONS, (event, on: unknown) => {
    if (!isTrustedSender(event) || typeof on !== 'boolean') return;
    if (notifying !== on) log.info('Notices of Outlook on the web', { on });
    notifying = on;
    if (on) loadAll().catch((error) => log.warn('Web accounts could not be loaded', {}, error));
  });

  // Sent by the preload of a view when Outlook sets its badge. The window announces new mail.
  ipcMain.on(WEB_BADGE, (event, badge: unknown) => {
    const account = bySession.get(event.sender.session);
    if (account?.view?.webContents !== event.sender || !isBadge(badge)) return;
    if (classifyWebUrl(event.sender.getURL()) !== 'outlook') return;
    const read = readBadge(account.badge, badge, Date.now());
    account.badge = read.state;
    log.info('Badge of Outlook on the web', {
      account: account.accountId,
      badge: badge ?? 'dot',
      newMail: read.newMail,
    });
    if (read.newMail && notifying) appWindow()?.webContents.send(WEB_NEW_MAIL, account.accountId);
  });

  ipcMain.on(WEB_HIDE, (event) => {
    if (isTrustedSender(event)) hide();
  });

  ipcMain.on(WEB_RELOAD, (event, accountId: unknown) => {
    if (!isTrustedSender(event) || typeof accountId !== 'number') return;
    const account = [...accounts.values()].find((entry) => entry.accountId === accountId);
    if (!account?.view) return;
    // Back to the start page if the view ended up somewhere else, a plain reload otherwise.
    const contents = account.view.webContents;
    if (classifyWebUrl(contents.getURL()) === 'outlook') contents.reload();
    else void contents.loadURL(startUrl(account.email, account.kind));
  });

  // The app bar of the app stands in for the one of Outlook, which is hidden.
  ipcMain.on(WEB_OPEN, (event, accountId: unknown, page: unknown) => {
    if (!isTrustedSender(event) || typeof accountId !== 'number' || !isWebPage(page)) return;
    const account = [...accounts.values()].find((entry) => entry.accountId === accountId);
    const contents = account?.view?.webContents;
    if (!account || !contents) return;
    const current = contents.getURL();
    // Like in Outlook, a click on the module that is open already changes nothing.
    if (page !== 'settings' && moduleOf(current) === page) return;
    void contents.loadURL(pageUrl(page, account.kind, current));
  });

  // While a dialog of the app lies on top, the UI shows this picture in place of the page.
  ipcMain.handle(WEB_SNAPSHOT, async (event, accountId: unknown) => {
    if (!isTrustedSender(event) || !shown || shown.account.accountId !== accountId) return null;
    const image = await shown.account.view?.webContents.capturePage();
    if (!image || image.isEmpty()) return null;
    return `data:image/jpeg;base64,${image.toJPEG(85).toString('base64')}`;
  });

  nativeTheme.on('updated', () => {
    for (const account of accounts.values()) account.view?.setBackgroundColor(viewBackground());
  });
}
