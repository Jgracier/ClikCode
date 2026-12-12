/** loginEnding: how a sign-in ended, from its final state -- the one derivation the login's view, the worker's
 * needs-sign-in and the panel's card all use. */
import { describe, expect, it, vi } from 'vitest';
import { loginEnding, ServiceLogin } from './logins.js';

const swallowed = vi.hoisted(() => vi.fn());
vi.mock('../runtime/lifecycle-log.js', async (original) => ({ ...(await original<object>()), swallowed }));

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

describe('a login whose change listener throws', () => {
  it('still ends, and the listener\'s fault is logged rather than dropped', () => {
    const login = new ServiceLogin('claude');
    login.onChange = () => { throw new Error('listener broke'); };
    login.cancel();
    expect(login.view()).toMatchObject({ state: 'failed', outcome: 'cancelled' });
    expect(swallowed).toHaveBeenCalledWith('service/logins', expect.objectContaining({ message: 'listener broke' }));
  });
});


describe('sign-in answers have question identity', () => {
  it('replays the receipt without answering a later question', async () => {
    const login = new ServiceLogin('fixture');
    const given: string[] = [];
    const run = login.run({
      resolve: () => undefined, needsInstall: async () => false, install: async () => undefined,
      signIn: async (_command, _options, screen) => {
        given.push(await screen.ask('first', true));
        given.push(await screen.ask('second', true));
        return { id: 'fixture' };
      },
    }, 'fixture', {});
    await Promise.resolve();
    const first = login.view().inputId!;
    expect(first).toBeTruthy();
    login.input('one', first);
    await Promise.resolve();
    const second = login.view().inputId!;
    expect(second).not.toBe(first);
    login.input('one', first);
    expect(login.view().inputId).toBe(second);
    expect(given).toEqual(['one']);
    expect(() => login.input('stale', 'unknown')).toThrow('question has changed');
    login.input('two', second);
    await run;
    expect(given).toEqual(['one', 'two']);
  });
});
