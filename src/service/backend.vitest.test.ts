/** The service's real backend, with only the vendor faked: its login (what
 * the codex CLI does on the sign-in screen it is given) and the turn's
 * vendor run. Accounts, profiles and the sign-in bookkeeping are ClikCode's own. */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type Conf from 'conf';
import type { SignInScreen } from '../gateway/login/vendor-sign-in.js';
import type { TurnRunOptions } from '../turn/session-turn.js';
import type { TurnEvent } from './turns.js';
import type { LoginView } from './logins.js';

const vendor = vi.hoisted(() => ({
  /** The vendor's login, run in the profile `environment` names, on `screen`. */
  login: async (_environment: Readonly<Record<string, string>>, _screen: SignInScreen | undefined): Promise<void> => undefined,
  /** The vendor's turn. */
  turn: async (_sessionId: string, _prompt: string, _run: TurnRunOptions): Promise<void> => undefined,
}));

vi.mock('../harness/transport/native/login.js', async () => {
  const { AsyncLocalStorage } = await import('node:async_hooks');
  const screens = new AsyncLocalStorage<SignInScreen>();
  return {
    withSignInScreen: <T>(screen: SignInScreen, work: () => Promise<T>) => screens.run(screen, work),
    loginNativeHarness: vi.fn(async (_harness: unknown, environment: Readonly<Record<string, string>>) => vendor.login(environment, screens.getStore())),
  };
});
/** Checks made to throw, to see a failed check read as unknown. */
const broken = vi.hoisted(() => ({ inspect: false, signedOut: false }));
vi.mock('../harness/transport/native/inspect.js', () => ({
  inspectNativeHarnessForPicker: async () => { if (broken.inspect) throw new Error('inspect failed'); return { installed: true }; },
  ensureNativeHarness: async () => false,
}));
vi.mock('../commands/account.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../commands/account.js')>();
  return { ...actual, accountSignedOutOnDisk: async (account: Parameters<typeof actual.accountSignedOutOnDisk>[0]) => {
    if (broken.signedOut) throw new Error('keychain read failed');
    return actual.accountSignedOutOnDisk(account);
  } };
});
vi.mock('../turn/session-turn.js', () => ({
  runSessionTurn: vi.fn(async (_config: unknown, id: string, prompt: string, _signal: AbortSignal, run: TurnRunOptions) => vendor.turn(id, prompt, run)),
}));

/** Codex's credential as it writes it: who signed in is inside the id token. */
const codexAuth = (email: string): string =>
  JSON.stringify({ tokens: { id_token: `h.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.s`, access_token: 'token-value' } });

/** The backend and the state store, loaded once before any test: the backend's module graph (~560 files) takes
 * seconds to load cold, more on a loaded host. Loaded inside the first test, it ate most of that test's 5 s, which
 * then timed out under load -- and a timed-out test's body runs on into the next test's home (its sign-in wrote
 * the state the next test had just set up, so that one failed with "No such account"). */
let machineBackend: typeof import('./backend.js').machineBackend;
let backendCheckErrors: typeof import('./backend.js').backendCheckErrors;
let readState: typeof import('../session/state/read.js').readState;
let writeState: typeof import('../session/state/write.js').writeState;
let publishAccountReading: typeof import('../session/state/account-readings.js').publishAccountReading;
beforeAll(async () => {
  ({ machineBackend, backendCheckErrors } = await import('./backend.js'));
  ({ readState } = await import('../session/state/read.js'));
  ({ writeState } = await import('../session/state/write.js'));
  ({ publishAccountReading } = await import('../session/state/account-readings.js'));
}, 120_000);

const previousHome = process.env.CLIKCODE_HOME;
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'clikcode-service-'));
  process.env.CLIKCODE_HOME = root;
});
afterEach(async () => {
  broken.inspect = false;
  broken.signedOut = false;
  if (previousHome === undefined) delete process.env.CLIKCODE_HOME;
  else process.env.CLIKCODE_HOME = previousHome;
  await rm(root, { recursive: true, force: true });
});

async function settle(read: () => LoginView, done: (view: LoginView) => boolean): Promise<LoginView> {
  for (let tries = 0; tries < 300; tries += 1) {
    const view = read();
    if (done(view)) return view;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`stuck at ${JSON.stringify(read())}`);
}

describe('the machine backend', () => {
  it('signs in a codex account headlessly through ClikCode\'s own login, lists it, and reconnects it in place', async () => {
    vendor.login = async (environment, screen) => {
      screen!.show({ url: 'https://auth.openai.com/codex/device', code: 'WXYZ-1234' });
      const confirm = await screen!.ask('Press Enter once approved', false);
      expect(confirm).toBe('');
      await mkdir(environment.CODEX_HOME!, { recursive: true });
      await writeFile(join(environment.CODEX_HOME!, 'auth.json'), codexAuth('person@example.com'));
    };
    const backend = machineBackend({} as Conf);
    expect((await backend.providers()).find((provider) => provider.harness === 'codex')).toMatchObject({ provider: 'openai', loginKinds: expect.arrayContaining(['device']), installed: true, status: expect.stringMatching(/^(ready|not-signed-in)$/) });

    const login = backend.logins.start({ provider: 'openai' });
    const waiting = await settle(() => login.view(), (view) => view.state === 'awaiting-input');
    expect(waiting).toMatchObject({ verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'WXYZ-1234', prompt: 'Press Enter once approved' });
    login.input('');
    const connected = await settle(() => login.view(), (view) => view.state !== 'awaiting-input' && view.state !== 'awaiting-user' && view.state !== 'starting');
    expect(connected.state).toBe('connected');
    const accounts = await backend.accounts();
    expect(accounts).toEqual([expect.objectContaining({ id: connected.accountId, provider: 'openai', harness: 'codex', label: 'person@example.com', status: 'connected' })]);

    // Reconnect: the same person lands on the same account, never a second one.
    const again = backend.logins.start({ provider: 'codex', accountId: connected.accountId! });
    await settle(() => again.view(), (view) => view.state === 'awaiting-input');
    again.input('');
    expect(await settle(() => again.view(), (view) => view.state === 'connected')).toMatchObject({ accountId: connected.accountId });
    expect((await backend.accounts()).map((account) => account.id)).toEqual([connected.accountId]);

    // Removed: gone from the list, its profile with it.
    expect(await backend.removeAccount(connected.accountId!)).toBe(true);
    expect(await backend.accounts()).toEqual([]);
    expect(await backend.removeAccount(connected.accountId!)).toBe(false);
  });

  it('runs a turn pinned to its account, in a conversation it does not keep, and says a refusal\'s reason', async () => {
    const profile = join(root, 'profiles', 'codex', 'acct');
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, 'auth.json'), codexAuth('person@example.com'));
    const state = await readState();
    state.accounts.push({ id: 'acct', provider: 'openai', label: 'person@example.com', authKind: 'vendor-cli', models: [], status: 'ready', credentialRef: 'native:codex', nativeProfile: { env: 'CODEX_HOME', path: profile } });
    await writeState(state);
    const backend = machineBackend({} as Conf);

    const seen: { session?: unknown; prompt?: string; run?: TurnRunOptions } = {};
    const { globalMcpServers } = await import('../harness/transport/acp-mcp-servers.js');
    const seenServers: Array<{ name: string; transport: string }> = [];
    vendor.turn = async (id, prompt, run) => {
      seen.session = (await readState({ transcripts: [id] })).sessions.find((item) => item.id === id);
      seen.prompt = prompt;
      seen.run = run;
      // What the turn's transports would be handed (withTurnMcpServers' store).
      seenServers.push(...(await globalMcpServers('codex')).map((server) => ({ name: server.name, transport: server.transport })));
      run.prompter!.response('pong');
      run.prompter!.setTurnUsage({ input: 5, output: 1, stopReason: 'completed' });
    };
    const events: TurnEvent[] = [];
    await backend.runTurn({ accountId: 'acct', model: 'gpt-5', system: 'Be brief.', messages: [{ role: 'user', content: 'ping' }] }, (event) => events.push(event), new AbortController().signal);
    expect(events).toEqual([{ type: 'text', text: 'pong' }, { type: 'usage', inputTokens: 5, outputTokens: 1 }, { type: 'done', stopReason: 'completed' }]);
    expect(seen.session).toMatchObject({ accountId: 'acct', nativeHarness: 'codex', route: 'local', model: 'gpt-5', permissionMode: 'bypass' });
    expect(seen.run?.pinnedAccount).toBe(true);
    // No computer asked for: no computer server (the old shape, unchanged).
    expect(seenServers).toEqual([]);
    expect(seen.prompt).toContain('Be brief.');
    // Not kept: the caller holds its own conversation.
    expect((await readState()).sessions).toEqual([]);

    const resets = new Date(Date.now() + 3_600_000).toISOString();
    vendor.turn = async () => {
      const now = await readState();
      now.accounts[0]!.quotaState = 'exhausted';
      now.accounts[0]!.quotaExhaustedAt = new Date().toISOString();
      now.accounts[0]!.quotaRetryAt = resets;
      await writeState(now);
      throw new Error('You\'ve hit your usage limit. Try again later.');
    };
    const refused: TurnEvent[] = [];
    await backend.runTurn({ accountId: 'acct', messages: [{ role: 'user', content: 'ping' }] }, (event) => refused.push(event), new AbortController().signal);
    expect(refused).toEqual([{ type: 'error', reason: 'limited', message: expect.stringContaining('usage limit'), retryAfterSec: expect.any(Number) }]);
    expect((refused[0] as { retryAfterSec: number }).retryAfterSec).toBeGreaterThan(3_500);

    vendor.turn = (_id, _prompt, run) => new Promise((_resolve, reject) => { void run; setTimeout(() => reject(new Error('Stopped')), 200); });
    const slow: TurnEvent[] = [];
    await backend.runTurn({ accountId: 'acct', messages: [{ role: 'user', content: 'ping' }], timeoutMs: 20 }, (event) => slow.push(event), new AbortController().signal);
    expect(slow).toEqual([{ type: 'error', reason: 'timeout', message: expect.any(String) }]);
  });

  it('mounts the computer server beside the platform one when the turn asks for it', async () => {
    const profile = join(root, 'profiles', 'codex', 'acct');
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, 'auth.json'), codexAuth('person@example.com'));
    const state = await readState();
    state.accounts.push({ id: 'acct', provider: 'openai', label: 'person@example.com', authKind: 'vendor-cli', models: [], status: 'ready', credentialRef: 'native:codex', nativeProfile: { env: 'CODEX_HOME', path: profile } });
    await writeState(state);
    const backend = machineBackend({} as Conf);
    const { globalMcpServers } = await import('../harness/transport/acp-mcp-servers.js');
    let handed: Array<{ name: string; transport: string }> = [];
    vendor.turn = async (_id, _prompt, run) => {
      handed = (await globalMcpServers('codex')).map((server) => ({ name: server.name, transport: server.transport }));
      run.prompter!.response('pong');
      run.prompter!.setTurnUsage({ input: 1, output: 1, stopReason: 'completed' });
    };
    const events: TurnEvent[] = [];
    await backend.runTurn({ accountId: 'acct', messages: [{ role: 'user', content: 'ping' }], mcp: { url: 'https://platform.example/mcp', headers: { 'X-API-Key': 'k' } }, computer: { tab: 'svc-test', maxCalls: 7 } }, (event) => events.push(event), new AbortController().signal);
    expect(events.at(-1)).toMatchObject({ type: 'done' });
    // Both servers, in one turn: the platform HTTP one and ClikCode's own computer one over stdio.
    expect(handed).toEqual([{ name: 'platform', transport: 'http' }, { name: 'clikcode', transport: 'stdio' }]);
    // And the computer server's own shape (its mount is the one `agent run --computer` uses).
    const { computerServerSpec } = await import('./backend.js');
    const spec = computerServerSpec({ tab: 'svc-test', maxCalls: 7, blockUrls: ['^https://x'], allowTools: ['browser_use'], captchaVoters: 'none' }, 'svc-test', 'sess-1');
    expect(spec).toMatchObject({ name: 'clikcode', transport: 'stdio' });
    expect(spec.args).toContain('computer');
    expect(spec.args).toContain('--tab');
    expect(spec.args).toContain('svc-test');
    expect(spec.args).toContain('--max-calls');
    expect(spec.args).toContain('--allow-tool');
    expect(spec.args).toContain('--captcha-voters');
    expect(spec.env).toMatchObject({ CLIKCODE_SESSION_ID: 'sess-1' });
    expect(() => computerServerSpec({ allowTools: ['computer_use'] }, 'svc-test', 'sess-1')).toThrow(/no desktop/);
  });

  it('refuses a turn on an account that needs a sign-in without running it', async () => {
    const state = await readState();
    state.accounts.push({ id: 'out', provider: 'openai', label: 'gone@example.com', authKind: 'vendor-cli', models: [], status: 'needs_login', credentialRef: 'native:codex' });
    await writeState(state);
    vendor.turn = async () => { throw new Error('must not run'); };
    const events: TurnEvent[] = [];
    await machineBackend({} as Conf).runTurn({ accountId: 'out', messages: [{ role: 'user', content: 'x' }] }, (event) => events.push(event), new AbortController().signal);
    expect(events).toEqual([{ type: 'error', reason: 'needs-login', message: expect.any(String) }]);
    expect((await machineBackend({} as Conf).accounts())[0]).toMatchObject({ id: 'out', status: 'needs-login' });
  });

  it('reads a check that throws as unknown, counted: its sign-in offered, its install offered, no turn run', async () => {
    const profile = join(root, 'profiles', 'codex', 'acct');
    await mkdir(profile, { recursive: true });
    await writeFile(join(profile, 'auth.json'), codexAuth('person@example.com'));
    const state = await readState();
    // Usage just asked: the list starts no probe of its own to write behind the test.
    state.accounts.push({ id: 'acct', provider: 'openai', label: 'person@example.com', authKind: 'vendor-cli', models: [], status: 'ready', credentialRef: 'native:codex', nativeProfile: { env: 'CODEX_HOME', path: profile } });
    await writeState(state);
    // Published as the probes publish it (writeState never stores a reading): a stamp left on the record was dropped, so
    // the list started a real `codex` usage probe in this profile that outlived the test and raced its cleanup (ENOTEMPTY).
    await publishAccountReading({ id: 'acct', usageCheckedAt: new Date().toISOString() });
    const backend = machineBackend({} as Conf);
    expect((await backend.accounts())[0]).toMatchObject({ id: 'acct', status: 'connected' });

    broken.signedOut = true;
    const before = { ...backendCheckErrors };
    expect((await backend.accounts())[0]).toMatchObject({ id: 'acct', status: 'needs-login', detail: 'its sign-in could not be checked' });
    vendor.turn = async () => { throw new Error('must not run'); };
    const events: TurnEvent[] = [];
    await backend.runTurn({ accountId: 'acct', messages: [{ role: 'user', content: 'x' }] }, (event) => events.push(event), new AbortController().signal);
    expect(events).toEqual([{ type: 'error', reason: 'needs-login', message: expect.stringContaining('could not be checked') }]);
    expect(backendCheckErrors.signedOut).toBe(before.signedOut + 2);

    broken.inspect = true;
    const fresh = machineBackend({} as Conf);
    expect((await fresh.providers()).find((provider) => provider.harness === 'codex')).toMatchObject({ installed: false, status: 'not-installed' });
    expect(backendCheckErrors.installed).toBeGreaterThan(before.installed);
    // Not kept for the minute: once the check works, the next list says installed.
    broken.inspect = false;
    expect((await fresh.providers()).find((provider) => provider.harness === 'codex')).toMatchObject({ installed: true });
  });
});
