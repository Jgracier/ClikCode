/** A vendor that says it signed in but left nothing stored is not signed in: a typed failure, with the reason where it is known. */
import { describe, expect, it } from 'vitest';
import { assertNativeSignIn, SignedInButNotStored } from './auth-files.js';

const claude = { command: 'claude', authFiles: [{ path: '${CLAUDE_CONFIG_DIR}/.credentials.json' }], authKeychain: ['Claude Code-credentials{profileHash}'] };

describe('assertNativeSignIn', () => {
  it('passes when the credential is there', async () => {
    await expect(assertNativeSignIn(claude, { CLAUDE_CONFIG_DIR: '/p' }, { present: async () => true })).resolves.toBeUndefined();
  });

  it('fails typed, naming the Keychain, when nothing is stored and this process cannot reach it', async () => {
    const failure = await assertNativeSignIn(claude, { CLAUDE_CONFIG_DIR: '/p' }, { present: async () => false, unavailable: async () => true }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SignedInButNotStored);
    expect(failure).toMatchObject({ code: 'signed-in-but-not-stored', reason: 'keychain-unavailable' });
    expect((failure as Error).message).toMatch(/^signed-in-but-not-stored \(keychain unavailable/);
  });

  it('fails typed with nothing-stored when the Keychain was reachable', async () => {
    await expect(assertNativeSignIn(claude, {}, { present: async () => false, unavailable: async () => false })).rejects.toMatchObject({ reason: 'nothing-stored' });
  });

  it('requires verified status when the vendor has no credential-file contract', async () => {
    const qoder = { command: 'qoder', authFiles: undefined };
    await expect(assertNativeSignIn(qoder, {}, { status: async () => true })).resolves.toBeUndefined();
    await expect(assertNativeSignIn(qoder, {}, { status: async () => false })).rejects.toBeInstanceOf(SignedInButNotStored);
    await expect(assertNativeSignIn(qoder, {})).rejects.toBeInstanceOf(SignedInButNotStored);
  });
});
