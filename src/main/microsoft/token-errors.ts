import { InteractionRequiredAuthError } from '@azure/msal-node';

// What a failed token request without a window means for the account.
export function classifyTokenError(error: unknown): 'signInNeeded' | 'offline' | 'failed' {
  if (error instanceof InteractionRequiredAuthError) return 'signInNeeded';
  const code = (error as { errorCode?: unknown } | null)?.errorCode;
  // The stored sign-in no longer works: it expired or was revoked, or the app asks for a
  // permission the user has not given yet (AADSTS70000). Only a new sign-in helps.
  if (code === 'invalid_grant') return 'signInNeeded';
  if (typeof code === 'string' && /network|endpoints_resolution|timeout/.test(code)) {
    return 'offline';
  }
  return 'failed';
}
