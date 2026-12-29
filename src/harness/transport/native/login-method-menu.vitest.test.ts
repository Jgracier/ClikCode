import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { localHarnessForCommand } from '@clikcode/router/ai-local-harness';
import type { SignInScreen } from '../../../login/vendor-sign-in.js';
import { loginNativeHarness, withSignInScreen } from './login.js';

const vendor = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('./inspect.js', async (original) => ({
  ...await original<typeof import('./inspect.js')>(), ensureNativeHarness: async () => undefined,
}));
vi.mock('../../../login/vendor-sign-in.js', async (original) => ({
  ...await original<typeof import('../../../login/vendor-sign-in.js')>(), runVendorSignIn: vendor.run,
}));

it('shows the Antigravity methods before launching the chosen native login', async () => {
  const home = await mkdtemp(join(tmpdir(), 'agy-login-menu-'));
  const harness = localHarnessForCommand('antigravity')!;
  const choose = vi.fn(async () => 0);
  const screen: SignInScreen = {
    signal: new AbortController().signal, choose, ask: vi.fn(), show: vi.fn(), stop: vi.fn(),
  };
  vendor.run.mockImplementationOnce(async () => {
    expect(choose).toHaveBeenCalledWith('Sign in to Antigravity CLI', ['Sign in with Google', 'Use an API key']);
    const dir = join(home, '.gemini', 'antigravity-cli');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'antigravity-oauth-token-unified'), JSON.stringify({ auth_method: 'fixture', token: { access_token: 'fixture', refresh_token: 'fixture' } }));
    await writeFile(join(dir, 'antigravity-oauth-token-unified-session'), '');
  });
  try {
    await withSignInScreen(screen, () => loginNativeHarness(harness, { HOME: home }));
    expect(vendor.run).toHaveBeenCalledOnce();
    expect(vendor.run.mock.calls[0]?.[0]?.args[0]).toBe('login');
    expect(vendor.run.mock.calls[0]?.[0]?.signedIn).toBeUndefined();
    expect(screen.ask).not.toHaveBeenCalled();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
