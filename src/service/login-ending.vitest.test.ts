/** loginEnding: how a sign-in ended, from its final state -- the one derivation the login's view, the worker's
 * needs-sign-in and the panel's card all use. */
import { describe, expect, it } from 'vitest';
import { loginEnding } from './logins.js';

describe('loginEnding', () => {
  it('connected is signed-in, with no reason', () => {
    expect(loginEnding({ state: 'connected' })).toEqual({ outcome: 'signed-in' });
  });
  it('a failure carries its typed reason, login-error when it has none', () => {
    expect(loginEnding({ state: 'failed', reason: 'signed-in-but-not-stored:keychain-unavailable' })).toEqual({ outcome: 'failed', reason: 'signed-in-but-not-stored:keychain-unavailable' });
    expect(loginEnding({ state: 'failed' })).toEqual({ outcome: 'failed', reason: 'login-error' });
    expect(loginEnding({ state: 'timeout', reason: 'timeout' })).toEqual({ outcome: 'failed', reason: 'timeout' });
  });
  it('cancelled says a reason only when one was given (not the user\'s own cancel)', () => {
    expect(loginEnding({ state: 'failed', cancelled: true })).toEqual({ outcome: 'cancelled' });
    expect(loginEnding({ state: 'failed', cancelled: true, reason: 'worker-exit' })).toEqual({ outcome: 'cancelled', reason: 'worker-exit' });
  });
  it('a final state that already says its outcome is taken as it is', () => {
    expect(loginEnding({ state: 'failed', outcome: 'cancelled', reason: 'worker-exit' })).toEqual({ outcome: 'cancelled', reason: 'worker-exit' });
    expect(loginEnding({ state: 'connected', outcome: 'signed-in' })).toEqual({ outcome: 'signed-in' });
  });
});
