/** The provider status next to the compat flag: claude through the legacy shim is still ready when signed in. */
import { describe, expect, it, vi } from 'vitest';

const compat = vi.hoisted(() => ({ active: true }));
vi.mock('../harness/compat/macos-legacy.js', () => ({ macosCompatActive: () => compat.active }));
const disk = vi.hoisted(() => ({ signedOut: vi.fn(async (): Promise<boolean> => false), evidence: vi.fn(async (): Promise<boolean> => true) }));
vi.mock('../commands/account.js', () => ({ accountSignedOutOnDisk: disk.signedOut }));
vi.mock('../harness/accounts/auth-files.js', () => ({ hasAuthEvidence: () => true, authEvidencePresent: disk.evidence }));
const { providerStateOf, providerSignedIn, providerStatusErrors } = await import('./provider-status.js');

describe('provider status with the macOS compat shim', () => {
  it('stays ready or not-signed-in, and adds compat only for an installed claude', () => {
    expect(providerStateOf({ command: 'claude' }, true, true)).toEqual({ status: 'ready', compat: true });
    expect(providerStateOf({ command: 'claude' }, true, false)).toEqual({ status: 'not-signed-in', compat: true });
    expect(providerStateOf({ command: 'claude' }, false, false)).toEqual({ status: 'not-installed' });
    expect(providerStateOf({ command: 'codex' }, true, true)).toEqual({ status: 'ready' });
  });
  it('says nothing about compat when the shim is not in use', () => {
    compat.active = false;
    expect(providerStateOf({ command: 'claude' }, true, true)).toEqual({ status: 'ready' });
  });
});

describe('a credential check that fails is unknown, not signed in', () => {
  const harness = { command: 'claude', provider: 'anthropic' } as never;
  const account = { id: 'a1', provider: 'anthropic', status: 'ready', authKind: 'vendor-cli' } as never;

  it('a ready account whose on-disk check is fine is signed in', async () => {
    disk.signedOut.mockResolvedValueOnce(false);
    expect(await providerSignedIn(harness, [account], true)).toBe(true);
  });

  it('an account check that throws does not count as signed in, and is counted', async () => {
    const before = providerStatusErrors.account;
    disk.signedOut.mockRejectedValueOnce(new Error('keychain locked'));
    disk.evidence.mockResolvedValueOnce(false);
    expect(await providerSignedIn(harness, [account], true)).toBe(false);
    expect(providerStatusErrors.account).toBe(before + 1);
    expect(providerStateOf({ command: 'codex' }, true, false).status).toBe('not-signed-in');
  });

  it('a default-profile evidence check that throws is not signed in, and is counted', async () => {
    const before = providerStatusErrors.evidence;
    disk.evidence.mockRejectedValueOnce(new Error('EACCES'));
    expect(await providerSignedIn(harness, [], true)).toBe(false);
    expect(providerStatusErrors.evidence).toBe(before + 1);
  });
});
