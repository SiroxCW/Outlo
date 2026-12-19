import { ipcMain } from 'electron';
import {
  ACCOUNTS_ADD_IMAP,
  ACCOUNTS_ADD_MICROSOFT,
  ACCOUNTS_CANCEL_ADD,
  ACCOUNTS_DISCOVER_IMAP,
  ACCOUNTS_REMOVE,
  SESSION_DELETE_ALL_DATA,
  SESSION_GET_INFO,
  SESSION_SET_DEMO,
  type AddAccountResult,
  type SessionInfo,
} from '@shared/api';
import { isDemoSession, requestCore, setDemoSession } from './core-process';
import { addImapAccount, cancelImapAdd, forgetImapAccount } from './imap/accounts';
import { discoverImapConfig } from './imap/autoconfig';
import { deleteAllLocalData } from './local-data';
import {
  addMicrosoftAccount,
  cancelMicrosoftSignIn,
  forgetMicrosoftAccount,
  hasSecureStorage,
} from './microsoft/sign-in';
import { isTrustedSender } from './renderer-site';
import { closeWebAccounts, forgetWebAccount } from './web-accounts';
import { writeDemoSession } from './window-settings';

export function handleAccountRequests(): void {
  ipcMain.handle(ACCOUNTS_ADD_MICROSOFT, (event): Promise<AddAccountResult> | AddAccountResult => {
    if (!isTrustedSender(event)) return { status: 'failed', message: 'Not allowed' };
    // The demo works on invented data only. Real accounts belong into the real session.
    if (isDemoSession()) return { status: 'failed', message: 'Leave the demo first' };
    return addMicrosoftAccount();
  });

  ipcMain.handle(ACCOUNTS_DISCOVER_IMAP, (_event, email: unknown) => {
    if (!isTrustedSender(_event) || typeof email !== 'string') {
      throw new Error('Not allowed');
    }
    return discoverImapConfig(email);
  });

  ipcMain.handle(
    ACCOUNTS_ADD_IMAP,
    (event, input: unknown): Promise<AddAccountResult> | AddAccountResult => {
      if (!isTrustedSender(event)) return { status: 'failed', message: 'Not allowed' };
      if (isDemoSession()) return { status: 'failed', message: 'Leave the demo first' };
      return addImapAccount(input);
    },
  );

  ipcMain.on(ACCOUNTS_CANCEL_ADD, (event) => {
    if (isTrustedSender(event)) {
      cancelMicrosoftSignIn();
      cancelImapAdd();
    }
  });

  ipcMain.handle(ACCOUNTS_REMOVE, async (event, accountId: unknown) => {
    if (!isTrustedSender(event) || typeof accountId !== 'number' || isDemoSession()) return;
    const { provider, remoteId } = await requestCore('accounts.remove', { id: accountId });
    if (!remoteId) return;
    if (provider === 'web') await forgetWebAccount(remoteId);
    else if (provider === 'imap') await forgetImapAccount(remoteId);
    else await forgetMicrosoftAccount(remoteId);
  });

  ipcMain.handle(SESSION_GET_INFO, async (): Promise<SessionInfo> => ({
    demo: isDemoSession(),
    secureStorage: await hasSecureStorage(),
  }));

  ipcMain.handle(SESSION_SET_DEMO, async (event, demo: unknown) => {
    if (!isTrustedSender(event) || typeof demo !== 'boolean') return;
    writeDemoSession(demo);
    closeWebAccounts();
    await setDemoSession(demo);
  });

  ipcMain.handle(SESSION_DELETE_ALL_DATA, async (event) => {
    if (isTrustedSender(event)) await deleteAllLocalData();
  });
}
