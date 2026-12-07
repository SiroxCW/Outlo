import { AuthenticationFailure } from 'imapflow';

// The main process has no password for the account any more.
export class SignInNeededError extends Error {}

// What Node, the IMAP library and the SMTP library call a connection that could not be made or
// was lost. The SMTP library keeps the code of Node in originalCode.
const LOST = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'ETIMEOUT',
  'CONNECT_TIMEOUT',
  'GREETING_TIMEOUT',
  'UPGRADE_TIMEOUT',
  'NoConnection',
  'EConnectionClosed',
  'ClosedAfterConnectTLS',
  'ClosedAfterConnectText',
  'ECONNECTION',
  'ESOCKET',
  'EDNS',
]);

interface Coded {
  code?: unknown;
  originalCode?: unknown;
  authenticationFailed?: unknown;
  responseStatus?: unknown;
}

export function isLostConnection(error: unknown): boolean {
  const { code, originalCode } = (error ?? {}) as Coded;
  return (
    (typeof code === 'string' && LOST.has(code)) ||
    (typeof originalCode === 'string' && LOST.has(originalCode))
  );
}

// The server does not take the user name and password.
export function isSignInProblem(error: unknown): boolean {
  if (error instanceof AuthenticationFailure || error instanceof SignInNeededError) return true;
  return ((error ?? {}) as Coded).authenticationFailed === true;
}

// The mail server answered a command with a refusal. Trying again would not change that.
export function isRefusal(error: unknown): boolean {
  const status = ((error ?? {}) as Coded).responseStatus;
  return status === 'NO' || status === 'BAD';
}
