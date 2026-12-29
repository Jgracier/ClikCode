/** One email, one stored account. Signing in again as an identity that is already stored updates that account; it never adds a second.
 * Seen 2026-12-22: sign-ins from the terminal and the phone bridge overlapped, and each matched its identity against the account list it
 * had read when it started -- not the one the other had just stored -- so a login added a copy of an account that already existed, and
 * three records held one Anthropic login. CLIKCODE_HOME and the profile folders are throwaway. */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiHarnessAccount } from '../harness/definition.js';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';
import { localHarnessForCommand } from '../runtime/lazy-bridge.js';
import { checkAccountStatus, syncAccountIdentityAfterLogin } from './account.js';

// The vendor's own `claude auth status` is never started here (a probe that gives no answer is what a loaded machine does): the
// identity comes from each profile's own .claude.json, as when that probe times out.
vi.mock('../harness/accounts/vendor-probe.js', async (original) => ({ ...await original<object>(), vendorCommandText: async () => '', probeCommand: async () => undefined }));

const saved = process.env.CLIKCODE_HOME;
let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'cc-identity-')); process.env.CLIKCODE_HOME = root; });
afterEach(async () => {
  if (saved === undefined) delete process.env.CLIKCODE_HOME;
  else process.env.CLIKCODE_HOME = saved;
  await rm(root, { recursive: true, force: true });
});

const harness = () => localHarnessForCommand('claude')!;

/** A Claude profile folder whose sign-in says it is `email`. */
async function profile(name: string, email: string | undefined): Promise<AiHarnessAccount['nativeProfile']> {
  const path = join(root, 'profiles', name);
  await mkdir(path, { recursive: true });
  if (email) await writeFile(join(path, '.claude.json'), JSON.stringify({ oauthAccount: { emailAddress: email } }));
  return { env: 'CLAUDE_CONFIG_DIR', path };
}
async function account(id: string, email: string | undefined, extra: Partial<AiHarnessAccount> = {}): Promise<AiHarnessAccount> {
  return {
    id, provider: harness().provider, label: email ?? id, authKind: 'vendor-cli', models: [], status: 'ready',
    credentialRef: `native:claude:${id}`, nativeProfile: await profile(id, email), ...extra,
  };
}
const anthropic = (accounts: AiHarnessAccount[]) => accounts.filter((item) => item.provider === harness().provider);

describe('signing in as an identity that is already stored', () => {
  it('repairs an existing Antigravity label in place without signing in again', async () => {
    const state = await readState({ transcripts: [] });
    const path = join(root, 'profile');
    const dir = join(path, '.gemini', 'antigravity-cli');
    await mkdir(dir, { recursive: true });
    const credential = join(dir, 'antigravity-oauth-token-unified');
    await writeFile(credential, JSON.stringify({ auth_method: 'consumer', id_token_email: 'me@example.com', token: { access_token: 'access', refresh_token: 'refresh' } }));
    await writeFile(`${credential}-session`, '');
    state.accounts.push({ id: 'agy', provider: 'antigravity', label: 'Antigravity CLI', authKind: 'vendor-cli', models: [], status: 'ready', credentialRef: 'native:agy', nativeProfile: { env: 'HOME', path } });
    await writeState(state);

    expect((await checkAccountStatus('agy')).account).toMatchObject({ id: 'agy', label: 'me@example.com', nativeProfile: { path } });
    expect((await readState({ transcripts: [] })).accounts).toHaveLength(1);
    expect((await readState({ transcripts: [] })).accounts[0]?.label).toBe('me@example.com');
  });

  it('updates the stored account when a login that overlapped never saw it', async () => {
    // The login's own state is read first; the other sign-in then stores the account.
    const stale = await readState({ transcripts: [] });
    const other = await readState({ transcripts: [] });
    other.accounts.push(await account('stored', 'me@example.com'));
    await writeState(other);
    const fresh = await account('fresh', 'me@example.com', { status: 'needs_login' });
    stale.accounts.push(fresh);
    const result = await syncAccountIdentityAfterLogin(harness(), fresh, stale);
    expect(result.id).toBe('stored');
    expect(result.status).toBe('ready');
    const after = anthropic((await readState({ transcripts: [] })).accounts);
    expect(after.map((item) => item.id)).toEqual(['stored']);
  });

  it('the account taken over is signed in with the new credential, whichever sign-in found it: its old verification and models go', async () => {
    const state = await readState({ transcripts: [] });
    state.accounts.push(await account('stored', 'me@example.com', { status: 'needs_login', models: ['old-key-model'], verification: { url: 'https://verify.example' } as never }));
    await writeState(state);
    const login = await readState({ transcripts: [] });
    const fresh = await account('fresh', 'me@example.com');
    login.accounts.push(fresh);
    const result = await syncAccountIdentityAfterLogin(harness(), fresh, login);
    expect(result).toMatchObject({ id: 'stored', status: 'ready', models: [] });
    expect(result.verification).toBeUndefined();
  });

  it('folds every copy of that identity into one, not just the first it finds', async () => {
    const state = await readState({ transcripts: [] });
    state.accounts.push(await account('first', 'me@example.com'), await account('second', 'me@example.com'), await account('third', 'me@example.com'));
    await writeState(state);
    const login = await readState({ transcripts: [] });
    const fresh = await account('fresh', 'me@example.com', { status: 'needs_login' });
    login.accounts.push(fresh);
    await syncAccountIdentityAfterLogin(harness(), fresh, login);
    const after = anthropic((await readState({ transcripts: [] })).accounts);
    expect(after).toHaveLength(1);
    expect(after[0]!.label).toBe('me@example.com');
  });

  it('points the chats and usage of every merged copy at the one that stays', async () => {
    const state = await readState({ transcripts: [] });
    state.accounts.push(await account('keep', 'me@example.com'), await account('copy', 'me@example.com'));
    const now = new Date().toISOString();
    state.sessions.push({ id: 'chat', conversationId: 'chat', route: 'local', accountId: 'copy', provider: null, model: null, effort: 'medium', permissionMode: 'ask', createdAt: now, updatedAt: now, status: 'active' } as never);
    state.invocations.push({ id: 'call', sessionId: 'chat', accountId: 'copy', provider: 'anthropic', at: now, latencyMs: 1 });
    await writeState(state);
    const login = await readState({ transcripts: ['chat'] });
    const fresh = await account('fresh', 'me@example.com', { status: 'needs_login' });
    login.accounts.push(fresh);
    const kept = await syncAccountIdentityAfterLogin(harness(), fresh, login);
    const after = await readState({ transcripts: [] });
    expect(after.sessions.find((item) => item.id === 'chat')!.accountId).toBe(kept.id);
    expect(after.invocations.map((item) => item.accountId)).toEqual([kept.id]);
    expect(anthropic(after.accounts).map((item) => item.id)).toEqual([kept.id]);
  });

  it('keeps two different emails as two accounts', async () => {
    const state = await readState({ transcripts: [] });
    state.accounts.push(await account('mine', 'me@example.com'));
    await writeState(state);
    const login = await readState({ transcripts: [] });
    const fresh = await account('other', 'you@example.com', { status: 'needs_login' });
    login.accounts.push(fresh);
    await syncAccountIdentityAfterLogin(harness(), fresh, login);
    expect(anthropic((await readState({ transcripts: [] })).accounts).map((item) => item.label).sort()).toEqual(['me@example.com', 'you@example.com']);
  });
});
