/** A chat on a vendor harness with no account selected: left so when a switch to the provider stopped at "not signed in" (the
 * Gateway route clears the account, and the sign-in on the other surface was cancelled) while the route and harness changed anyway.
 * It takes one of the provider's accounts instead of failing with "no account selected" -- seen 2026-12-22 on a chat moved
 * from the Gateway to Claude Code. */
import { describe, expect, it } from 'vitest';
import type { AiHarnessAccount } from '../harness/definition.js';
import type { HarnessSession, HarnessState } from '../session/model.js';
import { adoptProviderAccount } from './session-turn.js';

const account = (id: string, extra: Partial<AiHarnessAccount> = {}): AiHarnessAccount => ({
  id, provider: 'anthropic', label: id, authKind: 'vendor-cli', models: [], status: 'ready', credentialRef: `native:${id}`, ...extra,
});
const session = (extra: Partial<HarnessSession> = {}): HarnessSession => ({
  id: 's', route: 'local', nativeHarness: 'claude', provider: 'anthropic', accountId: null, ...extra,
} as HarnessSession);
const stateOf = (accounts: AiHarnessAccount[], sessions: HarnessSession[] = []): HarnessState => ({ accounts, sessions, invocations: [] } as unknown as HarnessState);

describe('a vendor chat with no account', () => {
  it('takes a signed-in account of its provider', () => {
    const chat = session();
    const taken = adoptProviderAccount(stateOf([account('dead', { status: 'needs_login' }), account('live')]), chat);
    expect(taken?.id).toBe('live');
    expect(chat.accountId).toBe('live');
  });

  it('takes a signed-out one when that is all there is, so the turn signs in or moves on instead of failing blind', () => {
    const chat = session();
    expect(adoptProviderAccount(stateOf([account('dead', { status: 'needs_login' })]), chat)?.id).toBe('dead');
    expect(chat.accountId).toBe('dead');
  });

  it('has nothing to take when the provider has no account', () => {
    const chat = session();
    expect(adoptProviderAccount(stateOf([account('other', { provider: 'openai' })]), chat)).toBeUndefined();
    expect(chat.accountId).toBeNull();
  });

  it('leaves a chat that has an account, or runs no vendor harness, alone', () => {
    const has = session({ accountId: 'mine' });
    expect(adoptProviderAccount(stateOf([account('live')]), has)).toBeUndefined();
    expect(has.accountId).toBe('mine');
    const gateway = session({ route: 'gateway', nativeHarness: undefined, provider: 'gateway' });
    expect(adoptProviderAccount(stateOf([account('live')]), gateway)).toBeUndefined();
    expect(gateway.accountId).toBeNull();
  });
});
