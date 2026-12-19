import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { app, safeStorage } from 'electron';
import { ImapFlow, AuthenticationFailure } from 'imapflow';
import nodemailer from 'nodemailer';
import type {
  AddAccountResult,
  ImapAccountInput,
  ImapCredentialsResult,
  ImapSecrets,
  MailSecurity,
} from '@shared/api';
import { isValidAddress } from '@shared/addresses';
import { createLog } from '@shared/log';
import { requestCore } from '../core-process';

const log = createLog('imap-auth');
const CONNECT_TIMEOUT_MS = 15_000;
const HOSTNAME = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
const SECURITY_VALUES: readonly MailSecurity[] = ['ssl', 'starttls', 'none'];

const storeFile = () => join(app.getPath('userData'), 'imap-accounts.bin');

let accountsCache: Record<string, ImapSecrets> | undefined;
// The connection check that is running, if any.
let active: { cancel(): void } | undefined;

// A file that is there but cannot be read, as while the keyring is locked, is an error and not
// an empty list: the next account stored would otherwise replace the passwords of all others.
async function readAll(): Promise<Record<string, ImapSecrets>> {
  if (accountsCache) return accountsCache;
  let encrypted: Buffer;
  try {
    encrypted = readFileSync(storeFile());
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    accountsCache = {};
    return accountsCache;
  }
  const decrypted = (await safeStorage.decryptStringAsync(encrypted)).result;
  const parsed = JSON.parse(decrypted) as unknown;
  accountsCache =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, ImapSecrets>)
      : {};
  return accountsCache;
}

async function writeAll(accounts: Record<string, ImapSecrets>): Promise<void> {
  accountsCache = accounts;
  const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(accounts));
  writeFileSync(storeFile(), encrypted, { mode: 0o600 });
}

function validateInput(raw: unknown): ImapAccountInput {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid IMAP settings');
  }
  const input = raw as Record<string, unknown>;
  const email = typeof input.email === 'string' ? input.email.trim() : '';
  if (!isValidAddress(email)) throw new Error('Enter a valid email address');
  const displayName =
    typeof input.displayName === 'string' && input.displayName.trim()
      ? input.displayName.trim().slice(0, 200)
      : email;
  const username =
    typeof input.username === 'string' && input.username.trim()
      ? input.username.trim().slice(0, 320)
      : email;
  const password = typeof input.password === 'string' ? input.password : '';
  if (password.length === 0) throw new Error('Enter your password or app password');

  const imapHost = typeof input.imapHost === 'string' ? input.imapHost.trim().toLowerCase() : '';
  const smtpHost = typeof input.smtpHost === 'string' ? input.smtpHost.trim().toLowerCase() : '';
  if (!HOSTNAME.test(imapHost)) throw new Error('Enter a valid IMAP server hostname');
  if (!HOSTNAME.test(smtpHost)) throw new Error('Enter a valid SMTP server hostname');

  const imapPort = Number(input.imapPort);
  const smtpPort = Number(input.smtpPort);
  if (!Number.isInteger(imapPort) || imapPort < 1 || imapPort > 65535) {
    throw new Error('Enter a valid IMAP port (1-65535)');
  }
  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) {
    throw new Error('Enter a valid SMTP port (1-65535)');
  }

  const imapSecurity = input.imapSecurity as MailSecurity;
  const smtpSecurity = input.smtpSecurity as MailSecurity;
  if (!SECURITY_VALUES.includes(imapSecurity) || !SECURITY_VALUES.includes(smtpSecurity)) {
    throw new Error('Invalid connection security setting');
  }

  return {
    email,
    displayName,
    username,
    password,
    imapHost,
    imapPort,
    imapSecurity,
    smtpHost,
    smtpPort,
    smtpSecurity,
  };
}

function formatConnectionError(phase: 'IMAP' | 'SMTP', error: unknown): string {
  const err = error as {
    code?: string;
    responseCode?: number;
    message?: string;
    authenticationFailed?: unknown;
  };
  // The IMAP library marks a refused password on the error of the command, which is not
  // always an AuthenticationFailure.
  if (
    error instanceof AuthenticationFailure ||
    err?.authenticationFailed === true ||
    err?.responseCode === 535 ||
    err?.code === 'EAUTH'
  ) {
    return `${phase} sign-in failed: check your username and password (or app password).`;
  }
  if (err?.code === 'ENOTFOUND' || err?.code === 'EAI_AGAIN') {
    return `${phase} server could not be found. Check the hostname.`;
  }
  if (err?.code === 'ECONNREFUSED') {
    return `${phase} server refused the connection. Check the host and port.`;
  }
  if (err?.code === 'ETIMEDOUT' || err?.code === 'CONNECT_TIMEOUT' || err?.code === 'ESOCKET') {
    return `Timed out connecting to the ${phase} server. Check host, port, and security.`;
  }
  const detail = error instanceof Error ? error.message : String(error);
  return `${phase} connection failed: ${detail}`;
}

// Signs in at both servers once. The check can be closed from outside through onClose, which
// gets the way to close what is open at the moment.
async function verifyImapAndSmtp(
  input: ImapAccountInput,
  isCancelled: () => boolean,
  onClose: (close: () => void) => void,
): Promise<void> {
  const imap = new ImapFlow({
    host: input.imapHost,
    port: input.imapPort,
    secure: input.imapSecurity === 'ssl',
    doSTARTTLS:
      input.imapSecurity === 'starttls' ? true : input.imapSecurity === 'none' ? false : undefined,
    auth: { user: input.username, pass: input.password },
    logger: false,
    // The server is not told which operating system this is, nor its version.
    clientInfo: { os: false },
    connectionTimeout: CONNECT_TIMEOUT_MS,
    greetingTimeout: 10_000,
  });
  // The call that is running fails with the same error.
  imap.on('error', () => {});
  onClose(() => {
    try {
      imap.close();
    } catch {
      // Ignore close errors while cancelling.
    }
  });
  try {
    await imap.connect();
    await imap.logout().catch(() => imap.close());
  } catch (error) {
    try {
      imap.close();
    } catch {
      // Ignore close errors.
    }
    if (isCancelled()) throw new CancelledError();
    throw new Error(formatConnectionError('IMAP', error), { cause: error });
  }

  if (isCancelled()) throw new CancelledError();

  const transporter = nodemailer.createTransport({
    host: input.smtpHost,
    port: input.smtpPort,
    secure: input.smtpSecurity === 'ssl',
    requireTLS: input.smtpSecurity === 'starttls',
    ignoreTLS: input.smtpSecurity === 'none',
    auth: { user: input.username, pass: input.password },
    connectionTimeout: CONNECT_TIMEOUT_MS,
    greetingTimeout: 10_000,
    socketTimeout: CONNECT_TIMEOUT_MS,
  });
  onClose(() => transporter.close());
  try {
    await transporter.verify();
  } catch (error) {
    if (isCancelled()) throw new CancelledError();
    throw new Error(formatConnectionError('SMTP', error), { cause: error });
  } finally {
    transporter.close();
  }
}

class CancelledError extends Error {}

export async function addImapAccount(rawInput: unknown): Promise<AddAccountResult> {
  if (active) {
    return { status: 'failed', message: 'Another connection check is already running' };
  }
  let cancelled = false;
  let close: (() => void) | undefined;
  const check = {
    cancel() {
      cancelled = true;
      close?.();
    },
  };
  active = check;
  try {
    const input = validateInput(rawInput);
    await verifyImapAndSmtp(
      input,
      () => cancelled,
      (closer) => (close = closer),
    );
    if (cancelled) return { status: 'cancelled' };

    const remoteId = input.email.toLowerCase();
    const all = { ...(await readAll()) };
    all[remoteId] = input;
    await writeAll(all);

    const { id } = await requestCore('accounts.add', {
      provider: 'imap',
      remoteId,
      email: input.email,
      displayName: input.displayName,
    });
    log.info('Added IMAP account', { accountId: id });
    return { status: 'added', accountId: id };
  } catch (error) {
    if (error instanceof CancelledError || cancelled) return { status: 'cancelled' };
    const message = error instanceof Error ? error.message : String(error);
    log.warn('IMAP account setup failed', {}, error);
    return { status: 'failed', message };
  } finally {
    if (active === check) active = undefined;
  }
}

export function cancelImapAdd(): void {
  active?.cancel();
}

export async function getImapConfig(remoteId: string): Promise<ImapCredentialsResult> {
  try {
    const all = await readAll();
    const config = all[remoteId];
    if (!config) return { status: 'signInNeeded' };
    return { status: 'ok', config };
  } catch (error) {
    return { status: 'failed', message: error instanceof Error ? error.message : String(error) };
  }
}

export async function forgetImapAccount(remoteId: string): Promise<void> {
  try {
    const all = { ...(await readAll()) };
    if (!(remoteId in all)) return;
    delete all[remoteId];
    await writeAll(all);
  } catch (error) {
    // The account is gone from the app all the same. Its password stays in the file, unread.
    log.warn('The password of a removed account could not be deleted', {}, error);
  }
}

export function forgetAllImapAccounts(): void {
  cancelImapAdd();
  accountsCache = {};
  rmSync(storeFile(), { force: true });
}
