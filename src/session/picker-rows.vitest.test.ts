/** The pickers' rows as data: one rule for the terminal and the editor. Each
 * test below is a place where the copies used to disagree, and says which
 * rule won. The vendor is never asked: PATH, credentials on disk, effort
 * discovery is stubbed. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type Conf from 'conf';
import type { AiHarnessAccount } from '../harness/definition.js';
import type { HarnessSession, HarnessState } from './model.js';
import { localHarnessForCommand } from '../runtime/lazy-bridge.js';
import { accountUsageText, type AccountUsageReading } from '../harness/accounts/usage-reading.js';

const vendor = vi.hoisted(() => ({
  installed: new Set<string>(),
  evidence: new Set<string>(),
  efforts: undefined as string[] | undefined,
}));
vi.mock('../harness/transport/native/inspect.js', async (original) => ({
  ...await original<object>(),
  inspectNativeHarnessForPicker: async (spec: { command: string }) => ({ installed: vendor.installed.has(spec.command) }),
}));
vi.mock('../harness/accounts/auth-files.js', async (original) => ({
  ...await original<object>(),
  authEvidencePresent: async (spec: { binary?: string }) => vendor.evidence.has(spec.binary ?? ''),
}));
vi.mock('../harness/accounts/effort-choices.js', async (original) => ({
  ...await original<object>(),
  effortChoicesFor: async () => {
    if (!vendor.efforts) throw new Error('help would not run');
    return { values: vendor.efforts, source: 'vendor-help' };
  },
}));
const { accountRow, accountUsage, effortChoices, harnessSignedIn, providerRows } = await import('./picker-rows.js');

const NOW = Date.parse('2026-10-06T12:00:00Z');
const LATER = new Date(NOW + 3_600_000).toISOString();
const EARLIER = new Date(NOW - 3_600_000).toISOString();

function account(extra: Partial<AiHarnessAccount> = {}): AiHarnessAccount {
  return { id: 'a1', provider: 'openai', label: 'me@example.com', authKind: 'vendor-cli', models: [], status: 'ready', credentialRef: 'native:codex', ...extra };
}

function session(extra: Partial<HarnessSession> = {}): HarnessSession {
  return {
    id: 's1', route: 'local', accountId: 'a1', provider: 'openai', nativeHarness: 'codex', model: null,
    effort: 'medium', createdAt: '', updatedAt: '', status: 'active', ...extra,
  };
}

function state(accounts: AiHarnessAccount[] = []): HarnessState {
  return {
    version: 1, installationId: 't', localApiToken: 't', devicePrivateKeyPem: '', devicePublicKey: {},
    accounts, sessions: [], invocations: [], globalSettings: { effort: 'medium', permissionMode: 'ask' },
    providerSettings: {},
  };
}

const codex = localHarnessForCommand('codex')!;

beforeEach(() => {
  vendor.installed = new Set();
  vendor.evidence = new Set();
  vendor.efforts = undefined;
});

describe('signed in', () => {
  // Was three rules: the editor (ready account or credential), new-chat
  // auto-select (ready AND not out of usage, or credential) and the terminal
  // picker (not computed). Running out is not signing out.
  it('counts a ready account that is out of usage', async () => {
    const spent = account({ usage: { at: new Date(NOW).toISOString(), label: '5h 0% left', windows: [{ name: '5h', usedPct: 100, resetsAt: LATER }] } as AiHarnessAccount['usage'] });
    expect(await harnessSignedIn(codex, [spent], false)).toBe(true);
  });

  it('counts a credential on disk only for an installed harness, and never a signed-out account', async () => {
    vendor.evidence.add(codex.binary!);
    expect(await harnessSignedIn(codex, [account({ status: 'needs_login' })], false)).toBe(false);
    expect(await harnessSignedIn(codex, [account({ status: 'needs_login' })], true)).toBe(true);
  });

  it('is on every provider row, the terminal\'s included, after the Gateway, which lists no separate ClikCode Local', async () => {
    vendor.installed.add('codex');
    const config = { get: () => undefined } as unknown as Conf;
    const rows = await providerRows(config, state([account()]), session());
    expect(rows[0]!.id).toBe('gateway');
    // Models on this computer are hosted AI under the Gateway, not a provider of their own.
    expect(rows.map((row) => row.id)).not.toContain('clikcode-local');
    expect(rows.find((row) => row.id === 'codex')).toMatchObject({ installed: true, install: 'ready', signedIn: true, current: true });
  });
});

describe('the one provider status', () => {
  const config = { get: () => undefined } as unknown as Conf;
  const row = async (accounts: AiHarnessAccount[]) => (await providerRows(config, state(accounts), undefined)).find((item) => item.id === 'codex')!;

  it('is ready when installed and the credential is on disk', async () => {
    vendor.installed.add('codex'); vendor.evidence.add('codex');
    expect(await row([account()])).toMatchObject({ status: 'ready', signedIn: true });
    expect((await row([account()])).compat).toBeUndefined();
  });

  it('is not-signed-in for a ready account whose credential is gone from disk (the iMac case), and with no account at all', async () => {
    vendor.installed.add('codex');
    expect(await row([account()])).toMatchObject({ status: 'not-signed-in' });
    expect(await row([])).toMatchObject({ status: 'not-signed-in', signedIn: false });
  });

  it('is not-installed when the program is absent, whatever the accounts say', async () => {
    expect(await row([account()])).toMatchObject({ status: 'not-installed', installed: false });
  });

  it('says whether claude runs through the macOS legacy shim, beside the status', async () => {
    const { macosCompatActive } = await import('../harness/compat/macos-legacy.js');
    expect(macosCompatActive()).toBe(false);
    const { providerStateOf } = await import('./provider-status.js');
    expect(providerStateOf({ command: 'claude' }, true, true)).toEqual({ status: 'ready' });
    expect(providerStateOf({ command: 'claude' }, true, false)).toEqual({ status: 'not-signed-in' });
    expect(providerStateOf({ command: 'claude' }, false, false)).toEqual({ status: 'not-installed' });
  });
});

describe('which provider row is current', () => {
  const config = { get: () => undefined } as unknown as Conf;
  it('is the Gateway for a chat on a model on this computer, as for one on a Gateway model', async () => {
    for (const route of ['gateway', 'clikcode-local'] as const) {
      const rows = await providerRows(config, state([account()]), { ...session(), route } as HarnessSession);
      expect(rows.find((row) => row.id === 'gateway')?.current).toBe(true);
      expect(rows.filter((row) => row.current).map((row) => row.id)).toEqual(['gateway']);
    }
  });

  it('is the harness, and not the Gateway, for a chat on a vendor harness', async () => {
    const rows = await providerRows(config, state([account()]), session());
    expect(rows.find((row) => row.id === 'gateway')?.current).toBe(false);
    expect(rows.find((row) => row.id === 'codex')?.current).toBe(true);
  });
});

describe('account rows', () => {
  // The same rule in both copies: one problem per row, verify > reauth > out of usage.
  it('shows the one problem that matters, and the actions that can fix it', () => {
    const spent = { quotaState: 'exhausted' as const, quotaExhaustedAt: new Date(NOW).toISOString(), quotaRetryAt: LATER, usage: { at: new Date(NOW).toISOString(), windows: [{ name: '5h', usedPct: 100, resetsAt: LATER }] } as AiHarnessAccount['usage'] };
    expect(accountRow(account({ ...spent, status: 'needs_login', verification: { at: '' } as never }), codex, session(), NOW))
      .toMatchObject({ problem: 'verify', actions: ['reauthenticate', 'verified', 'remove'], current: true });
    expect(accountRow(account({ ...spent, status: 'needs_login' }), codex, session(), NOW)).toMatchObject({ problem: 'reauth', actions: ['reauthenticate', 'remove'] });
    expect(accountRow(account(spent), codex, undefined, NOW)).toMatchObject({ problem: 'out-of-usage', actions: ['disconnect'], current: false });
  });

  it('calls an account never signed in "sign-in", with signing in its only action', () => {
    expect(accountRow(account({ status: 'needs_login', neverSignedIn: true }), codex, session(), NOW)).toMatchObject({ problem: 'sign-in', actions: ['reauthenticate'] });
  });
});

describe('usage', () => {
  it('keeps the final 1% visible after a successful request disproves exhaustion', () => {
    const live = account({ disprovenWindows: [`weekly@${LATER}`], usage: {
      at: new Date(NOW).toISOString(), label: 'Weekly 0% left', windows: [{ name: 'weekly', usedPct: 100, resetsAt: LATER }],
    } as AiHarnessAccount['usage'] });
    expect(accountUsage(live, state([live]), NOW)).toMatchObject({ label: 'Weekly 1% left', windows: [{ usedPct: 99 }] });
    expect(accountRow(live, codex, undefined, NOW).problem).toBeUndefined();
    expect((live.usage as AccountUsageReading | undefined)?.windows?.[0]?.usedPct).toBe(100);
  });
  it('reads current windows first', () => {
    const live = account({ usage: { at: new Date(NOW).toISOString(), label: '5h 40% left', windows: [{ name: '5h', usedPct: 60, resetsAt: LATER }] } as AiHarnessAccount['usage'] });
    expect(accountUsage(live, state([live]), NOW)).toEqual({ label: '5h 40% left', windows: [{ name: '5h', usedPct: 60, resetsAt: LATER }] });
  });

  it('reads no estimate once the windows have passed: only what the vendor said', () => {
    const stale = account({ usage: { at: new Date(NOW).toISOString(), label: '5h 40% left', windows: [{ name: '5h', usedPct: 60, resetsAt: EARLIER }] } as AiHarnessAccount['usage'] });
    expect(accountUsage(stale, state([stale]), NOW)).toBeUndefined();
  });

  // /usage showed a balance with no window (Auggie, Amp, Kilo); the editor's
  // account list dropped it. The balance is the vendor's own answer: shown.
  it('shows a balance that has no window', () => {
    const balance = account({ usage: { at: new Date(NOW).toISOString(), label: '$3.20 left' } as AiHarnessAccount['usage'] });
    expect(accountUsage(balance, state([balance]), NOW)).toEqual({ label: '$3.20 left', windows: [] });
    expect(accountUsageText({ label: '$3.20 left', windows: [] })).toBe('$3.20 left');
  });
});

describe('effort choices', () => {
  // Settings offered no effort row on the Gateway; /effort and the editor did.
  it('offers the Gateway\'s scale on a Gateway chat', async () => {
    const choices = await effortChoices(state(), session({ route: 'gateway', nativeHarness: undefined, provider: 'gateway', effort: 'platform-managed' }));
    expect(choices).toMatchObject({ gateway: true });
    expect(choices!.choices).toContain('high');
    expect(choices!.current).toBeUndefined();
  });

  // The editor fell back to the generic list when discovery failed, /effort
  // threw: both now fall back to the harness's own catalog list.
  it('falls back to the catalog\'s levels when the harness cannot be asked', async () => {
    expect(await effortChoices(state(), session())).toEqual({ current: 'medium', choices: codex.effortValues });
    vendor.efforts = ['low', 'high'];
    expect((await effortChoices(state(), session()))!.choices).toEqual(['low', 'high']);
  });

  it('offers none on ClikCode Local', async () => {
    expect(await effortChoices(state(), session({ route: 'clikcode-local', nativeHarness: undefined }))).toBeUndefined();
  });
});
