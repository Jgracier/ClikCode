/** Switching a chat to a provider reports the target's status and signs in at once when it is installed and signed out; a sign-in
 * that is cancelled or fails leaves the chat on its previous provider. Install, login and the vendor's disk are stubbed. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { localHarnessForCommand } from '../../runtime/lazy-bridge.js';
import type { AiHarnessAccount } from '../../harness/definition.js';
import type { HarnessSession } from '../../session/model.js';
import { readState } from '../../session/state/read.js';
import { writeState } from '../../session/state/write.js';

const vendor = vi.hoisted(() => ({
  expired: new Set<string>(),
  installed: new Set<string>(['claude']), signedIn: false, loginError: undefined as (Error & { cancelled?: boolean }) | undefined,
  logins: 0, selected: 0, logged: [] as Array<{ event: string; fields: Record<string, unknown> }>,
}));
vi.mock('./harness.js', () => ({ aiHarnessSelect: async () => { vendor.selected += 1; } }));
vi.mock('../../worker/turn-bridge.js', () => ({ workerTurn: async () => undefined }));
vi.mock('../../harness/transport/native/inspect.js', async (original) => ({
  ...await original<object>(),
  inspectNativeHarnessForPicker: async (spec: { command: string }) => ({ installed: vendor.installed.has(spec.command) }),
}));
vi.mock('../../harness/transport/native/login.js', async (original) => ({
  ...await original<object>(),
  loginNativeHarness: async () => {
    vendor.logins += 1;
    if (vendor.loginError) throw vendor.loginError;
    vendor.signedIn = true;
  },
}));
vi.mock('../../harness/accounts/auth-files.js', async (original) => ({
  ...await original<object>(),
  authEvidencePresent: async () => vendor.signedIn,
}));
vi.mock('../account.js', async (original) => ({
  ...await original<object>(),
  withSignIn: async (_prompter: unknown, _name: string, work: () => Promise<unknown>) => work(),
  signInOutcomeSaid: (error: { cancelled?: boolean }) => (error?.cancelled ? 'cancelled' : error ? 'failed' : undefined),
  signInCancelledLine: (error: { cancelled?: boolean }) => (error?.cancelled ? 'Sign-in to Claude Code cancelled' : undefined),
  accountSignedOutOnDisk: async (account: AiHarnessAccount) => vendor.expired.has(account.id),
  syncAccountIdentityAfterLogin: async (_harness: unknown, account: unknown) => account,
}));
vi.mock('../../runtime/lifecycle-log.js', async (original) => ({
  ...await original<object>(),
  lifecycle: (event: string, fields: Record<string, unknown>) => { vendor.logged.push({ event, fields }); },
}));
const { moveToProvider } = await import('./conversations.js');
const { ProviderSignInError, prepareProviderSwitch } = await import('./provider-switch.js');

const saved = process.env.CLIKCODE_HOME;
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cc-switch-'));
  process.env.CLIKCODE_HOME = root;
  Object.assign(vendor, { expired: new Set<string>(), installed: new Set(['claude']), signedIn: false, loginError: undefined, logins: 0, selected: 0, logged: [] });
  const state = await readState();
  const now = new Date().toISOString();
  state.sessions.push({
    id: 's1', conversationId: 's1', route: 'local', accountId: null, provider: 'openai', model: 'gpt-5', nativeHarness: 'codex',
    effort: 'medium', permissionMode: 'ask', createdAt: now, updatedAt: now, status: 'active', nativeSessionId: 'codex-thread', messages: [],
  } as HarnessSession);
  await writeState(state);
});
afterEach(async () => {
  if (saved === undefined) delete process.env.CLIKCODE_HOME;
  else process.env.CLIKCODE_HOME = saved;
  await rm(root, { recursive: true, force: true });
});

const prompter = {} as never;
const switchLogs = () => vendor.logged.filter((entry) => entry.event === 'provider.switch').map((entry) => entry.fields);

describe('switching to a provider', () => {
  it('signs in at once when the target is installed and signed out, then moves', async () => {
    const result = await moveToProvider('s1', 'claude', { prompter });
    expect(vendor.logins).toBe(1);
    expect(result).toMatchObject({ provider: 'claude', status: 'not-signed-in', signedIn: true, outcome: 'signed-in' });
    expect((await readState()).sessions[0]).toMatchObject({ nativeHarness: 'claude', provider: 'anthropic' });
    expect(switchLogs()).toEqual([{ provider: 'claude', status: 'not-signed-in', signedIn: true, outcome: 'signed-in' }]);
  });

  it('asks nothing of a provider that is already signed in, and reports it ready', async () => {
    vendor.signedIn = true;
    expect(await moveToProvider('s1', 'claude', { prompter })).toMatchObject({ status: 'ready', signedIn: true, outcome: 'switched' });
    expect(vendor.logins).toBe(0);
  });

  it('stays on the previous provider when the sign-in is cancelled, and says why', async () => {
    vendor.loginError = Object.assign(new Error('closed'), { cancelled: true });
    const failure = await moveToProvider('s1', 'claude', { prompter }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderSignInError);
    expect((failure as InstanceType<typeof ProviderSignInError>).detail).toMatchObject({ provider: 'claude', status: 'not-signed-in', outcome: 'sign-in-cancelled', signedIn: false });
    expect((failure as Error).message).toContain('Sign-in to Claude Code cancelled');
    expect((await readState()).sessions[0]).toMatchObject({ nativeHarness: 'codex', provider: 'openai', nativeSessionId: 'codex-thread' });
    expect(vendor.selected).toBe(0);
    expect(switchLogs()).toEqual([{ provider: 'claude', status: 'not-signed-in', signedIn: false, outcome: 'sign-in-cancelled' }]);
  });

  it('stays on the previous provider when the sign-in fails', async () => {
    vendor.loginError = new Error('browser never opened');
    const failure = await moveToProvider('s1', 'claude', { prompter }).catch((error: unknown) => error) as InstanceType<typeof ProviderSignInError>;
    expect(failure.detail.outcome).toBe('sign-in-failed');
    expect((await readState()).sessions[0]!.nativeHarness).toBe('codex');
  });

  it('reports not-installed and leaves installing it to the move', async () => {
    vendor.installed.delete('claude');
    expect(await moveToProvider('s1', 'claude', { prompter })).toMatchObject({ status: 'not-installed', outcome: 'switched' });
    expect(vendor.logins).toBe(0);
    expect(vendor.selected).toBe(1);
  });

  it('signs in a chat that is already on the provider, without moving anything', async () => {
    await moveToProvider('s1', 'claude', { prompter });
    vendor.signedIn = false; vendor.logins = 0;
    expect(await moveToProvider('s1', 'claude', { prompter })).toMatchObject({ status: 'not-signed-in', outcome: 'signed-in' });
    expect(vendor.logins).toBe(1);
  });
});


describe('switching uses the chosen account credentials', () => {
  it.each([true, false])('the chosen profile is expired: %s, regardless of another account', async (expired) => {
    const account = (id: string): AiHarnessAccount => ({ id, provider: 'anthropic', label: id, authKind: 'vendor-cli', models: [], status: 'ready', credentialRef: 'fixture' });
    const chosen = account('chosen');
    const other = account('other');
    vendor.expired.add(expired ? chosen.id : other.id);
    vendor.signedIn = true;
    const state = await readState();
    state.accounts.push(chosen, other);
    const result = await prepareProviderSwitch(localHarnessForCommand('claude')!, state, chosen, prompter, true);
    expect(vendor.logins).toBe(expired ? 1 : 0);
    expect(result.outcome).toBe(expired ? 'signed-in' : 'switched');
  });
});
