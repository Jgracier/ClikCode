import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessSession } from '../session/model.js';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';

/** What the vendor's own sign-in does in the profile it is run in. */
const vendor = vi.hoisted(() => ({ signIn: async (_environment: Readonly<Record<string, string>>): Promise<void> => { throw new Error('sign-in cancelled'); } }));
vi.mock('../harness/transport/native/login.js', async (original) => {
  const login = await original<typeof import('../harness/transport/native/login.js')>();
  return {
    ...login,
    loginNativeHarness: vi.fn(async (harness: Parameters<typeof login.verifyNativeSignIn>[0], environment: Readonly<Record<string, string>>) => {
      await vendor.signIn(environment);
      await login.verifyNativeSignIn(harness, environment);
    }),
  };
});

const vendorStatus = vi.hoisted(() => vi.fn<(spec: unknown, args: readonly string[], environment: Readonly<Record<string, string>>) => Promise<string>>());
vi.mock('../harness/transport/native/command.js', async (original) => ({
  ...await original<typeof import('../harness/transport/native/command.js')>(),
  captureNativeHarnessOutput: vendorStatus,
}));

/** Codex's credential, as it writes it: who signed in is inside the id token. */
const codexAuth = (email: string, token: string): string =>
  JSON.stringify({ tokens: { id_token: `h.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.s`, access_token: token } });

const previousHome = process.env.CLIKCODE_HOME;
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'clikcode-login-'));
  process.env.CLIKCODE_HOME = root;
  vendor.signIn = async () => { throw new Error('sign-in cancelled'); };
  vendorStatus.mockReset();
});
afterEach(async () => {
  if (previousHome === undefined) delete process.env.CLIKCODE_HOME;
  else process.env.CLIKCODE_HOME = previousHome;
  await rm(root, { recursive: true, force: true });
});

/** An OpenAI account that was signed in once and no longer is: its profile
 * holds an expired credential nobody can read an identity from. */
async function signedOutAccount(options: { chats: boolean }): Promise<string> {
  const profile = join(root, 'profiles', 'codex', 'older');
  await mkdir(join(profile, 'sessions'), { recursive: true });
  await writeFile(join(profile, 'auth.json'), '{}');
  await writeFile(join(profile, 'sessions', 'thread.jsonl'), 'a vendor chat');
  const state = await readState();
  state.accounts.push({
    id: 'older', provider: 'openai', label: 'user@example.com', authKind: 'vendor-cli', models: [], status: 'needs_login',
    credentialRef: 'native:codex', nativeProfile: { env: 'CODEX_HOME', path: profile },
  });
  if (options.chats) {
    const now = new Date().toISOString();
    state.sessions.push({
      id: 's1', conversationId: 's1', route: 'local', accountId: 'older', provider: 'openai', model: null, nativeSessionId: 'thread',
      effort: 'medium', permissionMode: 'ask', createdAt: now, updatedAt: now, status: 'active',
    } as unknown as HarnessSession);
  }
  await writeState(state);
  return profile;
}

describe('account sign-in profiles', () => {
  it('adds no account, and leaves no profile, when the vendor\'s login ended without writing a credential', async () => {
    // Junie, stopped by a question nobody answered, exits 0 having written nothing.
    vendor.signIn = async () => undefined;
    const { aiAccountLogin } = await import('./account.js');
    await expect(aiAccountLogin('codex')).rejects.toThrow('login ended before ClikCode could verify this account');
    expect((await readState()).accounts.filter((account) => account.provider === 'openai')).toEqual([]);
    expect(await readdir(join(root, 'profiles', 'codex')).catch(() => [])).toEqual([]);
  });

  it('requires Qoder status to confirm authentication in the new account profile', async () => {
    vendor.signIn = async () => undefined;
    vendorStatus.mockResolvedValueOnce('{"logged_in":false}').mockResolvedValueOnce('{"logged_in":true}');
    const { aiAccountLogin } = await import('./account.js');
    await expect(aiAccountLogin('qoder')).rejects.toThrow('login ended before ClikCode could verify this account');
    expect((await readState()).accounts.filter((account) => account.provider === 'qoder')).toEqual([]);
    await aiAccountLogin('qoder');
    expect((await readState()).accounts.filter((account) => account.provider === 'qoder')).toMatchObject([{ status: 'ready' }]);
    expect(vendorStatus).toHaveBeenLastCalledWith(expect.objectContaining({ command: 'qoder' }),
      ['status', '--output', 'json'], expect.objectContaining({ HOME: expect.stringContaining(join('profiles', 'qoder')) }), 10_000);
  });

  it('a new key for an account that reveals no identity (OpenCode\'s own) signs that account in again: no "OpenCode 2" beside the dead one', async () => {
    const { writeProfileKey } = await import('../harness/accounts/profile-key.js');
    const state = await readState();
    state.accounts.push({ id: 'old', provider: 'opencode', label: 'OpenCode', authKind: 'vendor-cli', models: ['opencode/beam-free'], status: 'needs_login', credentialRef: 'native:opencode', quotaState: 'exhausted' });
    await writeState(state);
    vendor.signIn = async (environment) => { await writeProfileKey(environment.HOME!, 'OPENCODE_API_KEY', 'fresh-key'); };
    const { aiAccountLogin } = await import('./account.js');
    expect(await aiAccountLogin('opencode')).toBe('OpenCode');
    const accounts = (await readState()).accounts.filter((account) => account.provider === 'opencode');
    expect(accounts.map((account) => [account.id, account.label, account.status])).toEqual([['old', 'OpenCode', 'ready']]);
    expect(accounts[0]!.nativeProfile?.path).toContain(join('profiles', 'opencode'));
    // What the expired key listed is not what the new one does: read again.
    expect(accounts[0]!.models).toEqual([]);
    expect(accounts[0]!.quotaState).not.toBe('exhausted');
    // Named, it is that account again even while it still reads as ready.
    expect(await aiAccountLogin('opencode', 'OpenCode')).toBe('OpenCode');
    expect((await readState()).accounts.filter((account) => account.provider === 'opencode')).toHaveLength(1);
  });

  it('removes the profile a failed sign-in created', async () => {
    const { aiAccountLogin } = await import('./account.js');
    await expect(aiAccountLogin('codex')).rejects.toThrow('sign-in cancelled');
    expect(await readdir(join(root, 'profiles', 'codex')).catch(() => [])).toEqual([]);
  });

  it('re-authenticating an account with vendor chats signs in that account, in its own profile, and adds no second one', async () => {
    const profile = await signedOutAccount({ chats: true });
    vendor.signIn = async (environment) => { await writeFile(join(environment.CODEX_HOME!, 'auth.json'), codexAuth('user@example.com', 'fresh')); };
    const { aiAccountLogin } = await import('./account.js');
    expect(await aiAccountLogin('codex')).toBe('user@example.com');

    const accounts = (await readState()).accounts.filter((account) => account.provider === 'openai');
    expect(accounts.map((account) => [account.id, account.label, account.status])).toEqual([['older', 'user@example.com', 'ready']]);
    expect(accounts[0]!.nativeProfile?.path).toBe(profile);
    // The credential followed the account; its chats never moved; the profile the sign-in was made in is gone.
    expect(JSON.parse(await readFile(join(profile, 'auth.json'), 'utf8')).tokens.access_token).toBe('fresh');
    expect(await readFile(join(profile, 'sessions', 'thread.jsonl'), 'utf8')).toBe('a vendor chat');
    expect(await readdir(join(root, 'profiles', 'codex'))).toEqual(['older']);
  });

  it('re-authenticating an account with no chats moves it to the profile it signed in from', async () => {
    await signedOutAccount({ chats: false });
    vendor.signIn = async (environment) => { await writeFile(join(environment.CODEX_HOME!, 'auth.json'), codexAuth('user@example.com', 'fresh')); };
    const { aiAccountLogin } = await import('./account.js');
    await aiAccountLogin('codex');

    const accounts = (await readState()).accounts.filter((account) => account.provider === 'openai');
    expect(accounts.map((account) => [account.id, account.label, account.status])).toEqual([['older', 'user@example.com', 'ready']]);
    const profiles = await readdir(join(root, 'profiles', 'codex'));
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).not.toBe('older');
    expect(accounts[0]!.nativeProfile?.path).toBe(join(root, 'profiles', 'codex', profiles[0]!));
  });

  it('a sign-in as someone new is still a new account', async () => {
    await signedOutAccount({ chats: true });
    vendor.signIn = async (environment) => { await writeFile(join(environment.CODEX_HOME!, 'auth.json'), codexAuth('other@example.com', 'fresh')); };
    const { aiAccountLogin } = await import('./account.js');
    expect(await aiAccountLogin('codex')).toBe('other@example.com');
    const accounts = (await readState()).accounts.filter((account) => account.provider === 'openai');
    expect(accounts.map((account) => [account.label, account.status])).toEqual([['user@example.com', 'needs_login'], ['other@example.com', 'ready']]);
  });
});
