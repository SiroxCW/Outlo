import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { CryptoProvider, PublicClientApplication } from '@azure/msal-node';
import { app, safeStorage, shell } from 'electron';
import type { AddAccountResult, TokenResult } from '@shared/api';
import { createLog } from '@shared/log';
import { requestCore } from '../core-process';
import { ADMIN_CONSENT_URL, AUTHORITY, CLIENT_ID, SCOPES } from './config';
import { classifyRedirectError, listenForRedirect, SignInAborted, type Loopback } from './loopback';
import { createCachePlugin } from './token-cache';
import { classifyTokenError } from './token-errors';

const SIGN_IN_TIMEOUT = 10 * 60 * 1000;
const log = createLog('sign-in');

let client: PublicClientApplication | undefined;
let running: Loopback | undefined;

const cacheFile = () => join(app.getPath('userData'), 'microsoft-sign-ins.bin');

function getClient(): PublicClientApplication {
  client ??= new PublicClientApplication({
    auth: { clientId: CLIENT_ID, authority: AUTHORITY },
    cache: {
      cachePlugin: createCachePlugin(cacheFile(), {
        encrypt: (text) => safeStorage.encryptStringAsync(text),
        decrypt: async (data) => (await safeStorage.decryptStringAsync(data)).result,
      }),
    },
  });
  return client;
}

// On Linux the key for the encryption comes from the keyring. Without one it is a fixed key.
export async function hasSecureStorage(): Promise<boolean> {
  const available = await safeStorage.isAsyncEncryptionAvailable();
  return available && safeStorage.getSelectedStorageBackend() !== 'basic_text';
}

export async function addMicrosoftAccount(): Promise<AddAccountResult> {
  const result = await signIn();
  // The code of a refusal, like AADSTS90094, tells why without telling who.
  const code = result.status === 'failed' ? /AADSTS\d+/.exec(result.message)?.[0] : undefined;
  const report = result.status === 'failed' ? log.warn : log.info;
  report('Microsoft sign-in ended', {
    status: result.status,
    code,
    ...(result.status === 'added' && { accountId: result.accountId }),
  });
  return result;
}

async function signIn(): Promise<AddAccountResult> {
  if (running) return { status: 'failed', message: 'Another sign-in is still open' };
  try {
    const msal = getClient();
    const crypto = new CryptoProvider();
    const { verifier, challenge } = await crypto.generatePkceCodes();
    const state = crypto.createNewGuid();

    running = await listenForRedirect(state, SIGN_IN_TIMEOUT);
    const { redirectUri } = running;
    const signInUrl = await msal.getAuthCodeUrl({
      scopes: SCOPES,
      redirectUri,
      state,
      codeChallenge: challenge,
      codeChallengeMethod: 'S256',
      prompt: 'select_account',
    });
    await shell.openExternal(signInUrl);

    const redirect = await running.redirect;
    if ('error' in redirect) {
      const kind = classifyRedirectError(redirect);
      if (kind === 'cancelled') return { status: 'cancelled' };
      if (kind === 'blocked') return { status: 'blocked', adminConsentUrl: ADMIN_CONSENT_URL };
      return { status: 'failed', message: redirect.description || redirect.error };
    }

    const result = await msal.acquireTokenByCode({
      code: redirect.code,
      codeVerifier: verifier,
      redirectUri,
      scopes: SCOPES,
    });
    if (!result.account) return { status: 'failed', message: 'Microsoft returned no account' };

    const { id } = await requestCore('accounts.add', {
      provider: 'graph',
      remoteId: result.account.homeAccountId,
      email: result.account.username,
      displayName: result.account.name || result.account.username,
    });
    return { status: 'added', accountId: id };
  } catch (error) {
    if (error instanceof SignInAborted && error.reason === 'cancelled') {
      return { status: 'cancelled' };
    }
    log.warn('The Microsoft sign-in failed', {}, error);
    return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
  } finally {
    running = undefined;
  }
}

export function cancelMicrosoftSignIn(): void {
  running?.cancel();
}

// A fresh access token for an account that signed in before, without showing anything.
export async function getMicrosoftToken(
  homeAccountId: string,
  forceRefresh: boolean,
): Promise<TokenResult> {
  try {
    const msal = getClient();
    const account = await msal.getTokenCache().getAccountByHomeId(homeAccountId);
    if (!account) {
      log.warn('The sign-in of an account is not stored any more');
      return { status: 'signInNeeded' };
    }
    const result = await msal.acquireTokenSilent({ account, scopes: SCOPES, forceRefresh });
    return {
      status: 'ok',
      accessToken: result.accessToken,
      expiresAt: result.expiresOn?.getTime() ?? Date.now(),
    };
  } catch (error) {
    const kind = classifyTokenError(error);
    if (kind === 'signInNeeded') {
      log.warn('Microsoft asks to sign in again', {}, error);
      return { status: 'signInNeeded' };
    }
    if (kind === 'offline') return { status: 'offline' };
    log.error('Getting an access token failed', {}, error);
    return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
  }
}

// Forgets the sign-in of an account that was removed from the app.
export async function forgetMicrosoftAccount(homeAccountId: string): Promise<void> {
  const cache = getClient().getTokenCache();
  const account = await cache.getAccountByHomeId(homeAccountId);
  if (account) await cache.removeAccount(account);
}

// Forgets every sign-in. The client goes too, as it keeps the sign-ins it read in memory.
export function forgetAllMicrosoftSignIns(): void {
  running?.cancel();
  client = undefined;
  rmSync(cacheFile(), { force: true });
}

export { ADMIN_CONSENT_URL };
