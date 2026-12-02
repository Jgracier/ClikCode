import { afterEach, describe, expect, it, vi } from 'vitest';

const found = new Set<string>();
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: (_file: string, args: string[], _options: unknown, done: (error: Error | null) => void) => {
    done(found.has(args[2]!) ? null : new Error('The specified item could not be found in the keychain.'));
  },
}));

const { authFilePresent, keychainService } = await import('./auth-files.js');
const { AI_LOCAL_HARNESSES } = await import('@clikcode/router/ai-local-harness');

describe('a Claude sign-in on a Mac', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  afterEach(() => { Object.defineProperty(process, 'platform', platform); found.clear(); });

  it('counts the Keychain item Claude Code writes instead of a .credentials.json', async () => {
    // Measured on an iMac: the login stored "Claude Code-credentials-<hash>"
    // and no file, and ClikCode said the sign-in ended without signing in.
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const claude = AI_LOCAL_HARNESSES.find((item) => item.command === 'claude')!;
    const profile = { CLAUDE_CONFIG_DIR: '/nonexistent/profiles/claude/new' };
    expect(await authFilePresent(claude, profile, {})).toBe(false);
    found.add(keychainService('Claude Code-credentials{profileHash}', profile.CLAUDE_CONFIG_DIR));
    expect(await authFilePresent(claude, profile, {})).toBe(true);
  });

  it('never consults the Keychain off a Mac', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const claude = AI_LOCAL_HARNESSES.find((item) => item.command === 'claude')!;
    const profile = { CLAUDE_CONFIG_DIR: '/nonexistent/profiles/claude/new' };
    found.add(keychainService('Claude Code-credentials{profileHash}', profile.CLAUDE_CONFIG_DIR));
    expect(await authFilePresent(claude, profile, {})).toBe(false);
  });
});
