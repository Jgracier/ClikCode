/** A vendor that says it signed in but left nothing stored is not signed in: a typed failure, with the reason where it is known. */
import { describe, expect, it } from 'vitest';
import { assertCredentialStored, SignedInButNotStored } from './auth-files.js';

const claude = { command: 'claude', authFiles: [{ path: '${CLAUDE_CONFIG_DIR}/.credentials.json' }], authKeychain: ['Claude Code-credentials{profileHash}'] };

describe('assertCredentialStored', () => {
  it('passes when the credential is there', async () => {
    await expect(assertCredentialStored(claude, { CLAUDE_CONFIG_DIR: '/p' }, { present: async () => true })).resolves.toBeUndefined();
  });

  it('fails typed, naming the Keychain, when nothing is stored and this process cannot reach it', async () => {
    const failure = await assertCredentialStored(claude, { CLAUDE_CONFIG_DIR: '/p' }, { present: async () => false, unavailable: async () => true }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SignedInButNotStored);
    expect(failure).toMatchObject({ code: 'signed-in-but-not-stored', reason: 'keychain-unavailable' });
    expect((failure as Error).message).toMatch(/^signed-in-but-not-stored \(keychain unavailable/);
  });

  it('fails typed with nothing-stored when the Keychain was reachable', async () => {
    await expect(assertCredentialStored(claude, {}, { present: async () => false, unavailable: async () => false })).rejects.toMatchObject({ reason: 'nothing-stored' });
  });

  it('asks nothing of a vendor whose credential ClikCode cannot see', async () => {
    await expect(assertCredentialStored({ command: 'x', authFiles: undefined as never }, {}, { present: async () => false })).resolves.toBeUndefined();
  });
});
