import { InteractionRequiredAuthError, ServerError } from '@azure/msal-node';
import { describe, expect, it } from 'vitest';
import { classifyTokenError } from './token-errors';

describe('classifyTokenError', () => {
  it('asks for a new sign-in when Microsoft wants the user', () => {
    const error = new InteractionRequiredAuthError('interaction_required', 'Sign in');
    expect(classifyTokenError(error)).toBe('signInNeeded');
  });

  it('asks for a new sign-in when a new permission was not given yet', () => {
    const error = new ServerError(
      'invalid_grant',
      'AADSTS70000: The request was denied because one or more scopes requested are unauthorized or expired.',
    );
    expect(classifyTokenError(error)).toBe('signInNeeded');
  });

  it('tells a lost connection from other failures', () => {
    expect(classifyTokenError(Object.assign(new Error('x'), { errorCode: 'network_error' }))).toBe(
      'offline',
    );
    expect(classifyTokenError(new ServerError('temporarily_unavailable', 'x'))).toBe('failed');
    expect(classifyTokenError(new Error('x'))).toBe('failed');
    expect(classifyTokenError(undefined)).toBe('failed');
  });
});
