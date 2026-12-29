import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { signInOutcomeSaid, withSignIn } from './account.js';
import { runVendorSignIn, type SignInScreen } from '../login/vendor-sign-in.js';
import { loginNativeHarness } from '../harness/transport/native/login.js';
import { hyperlinkOpen, HYPERLINK_CLOSE } from '../tui/render/hyperlinks.js';
import { sanitizeTerminalText } from '../tui/render/text.js';
import { noteRows } from '../tui/render/tool-rows.js';

describe.skipIf(process.platform === 'win32')('a sign-in on the prompter\'s own screen', () => {
  let dir: string;
  const display = { DISPLAY: process.env.DISPLAY, WAYLAND_DISPLAY: process.env.WAYLAND_DISPLAY };
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'clikcode-sign-in-cli-'));
    // No local browser: nothing may open on the machine running the tests.
    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;
  });
  afterEach(async () => {
    Object.assign(process.env, Object.fromEntries(Object.entries(display).filter(([, value]) => value !== undefined)));
    await rm(dir, { recursive: true, force: true });
  });

  const prompter = () => {
    const calls: string[] = [];
    const controller = new AbortController();
    const screen: SignInScreen = {
      signal: controller.signal,
      show: (link) => { calls.push(`show ${link.url} ${link.code ?? ''}`.trim()); },
      hide: () => { calls.push('hide'); },
      ask: async (prompt) => { calls.push(`ask ${prompt}`); return ''; },
      choose: async () => undefined,
      stop: () => { calls.push('stop'); },
    };
    return {
      value: {
        signInScreen: (name: string) => { calls.push(`screen ${name}`); return screen; },
        activity: (message: string) => { calls.push(`activity ${message.replace(/\u001b\[[0-9;]*m/g, '')}`); },
      },
      calls,
      cancel: () => controller.abort(),
    };
  };

  const vendor = async (wait: number): Promise<string> => {
    const path = join(dir, 'grok');
    await writeFile(path, `#!/bin/sh\necho "  https://accounts.x.ai/oauth2/device?user_code=5FCB-TTXG"\necho "Confirm this code in your browser:"\necho "  5FCB-TTXG"\nsleep ${wait}\n`);
    await chmod(path, 0o755);
    return path;
  };

  it('a vendor signed in with a key it makes on a page (OpenCode) shows that page as the sign-in\'s link, before asking for the key', async () => {
    const path = join(dir, 'opencode');
    await writeFile(path, '#!/bin/sh\nexit 0\n');
    await chmod(path, 0o755);
    const { localHarnessForCommand } = await import('../runtime/lazy-bridge.js');
    const spec = { ...localHarnessForCommand('opencode')!, binary: path };
    const { value, calls } = prompter();
    await withSignIn(value, 'OpenCode', () => loginNativeHarness(spec, { HOME: dir })).catch(() => undefined);
    const shown = calls.indexOf('show https://opencode.ai/auth');
    expect(shown).toBeGreaterThan(-1);
    const asked = calls.findIndex((call) => call.startsWith('ask OpenCode API key'));
    expect(asked).toBeGreaterThan(shown);
    // No key was given (the test screen answers ''): the page for making one comes down before the vendor's own menus.
    expect(calls.indexOf('hide')).toBeGreaterThan(asked);
  });

  it('shows the link and code on that screen, takes it down, and says nothing of a sign-in that worked', async () => {
    const spec = { command: 'grok', binary: await vendor(0.5), displayName: 'Grok Build', loginArgv: [] };
    const { value, calls } = prompter();
    await withSignIn(value, 'Grok Build', () => loginNativeHarness(spec, {}));
    expect(calls).toEqual([
      'screen Grok Build',
      'show https://accounts.x.ai/oauth2/device?user_code=5FCB-TTXG 5FCB-TTXG',
      'stop',
    ]);
  });

  it('cancels from the screen, saying nothing: the cancel was the user\'s', async () => {
    const spec = { command: 'grok', binary: await vendor(30), displayName: 'Grok Build', loginArgv: [] };
    const { value, calls, cancel } = prompter();
    const login = withSignIn(value, 'Grok Build', () => loginNativeHarness(spec, {}));
    setTimeout(cancel, 1_000);
    await expect(login).rejects.toThrow(/cancelled/);
    expect(calls.at(-1)).toBe('stop');
    expect(calls.some((call) => call.startsWith('activity'))).toBe(false);
    await login.catch((error: unknown) => expect(signInOutcomeSaid(error)).toBe('cancelled'));
  });

  it.each([
    ['https://accounts.google.com/v3/signin/continue?plt=fixture&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&authuser', true],
    ['https://untrusted.example/v3/signin/continue?plt=fixture', false],
  ])('only links real Google verification destinations (%s)', async (url, trusted) => {
    const binary = join(dir, 'agy');
    await writeFile(binary, `#!/bin/sh\nprintf '%s\\n' 'Error: Account verification is required for your personal Antigravity plan. Verify your account to continue. (${url})'\nsleep 0.3\nexit 1\n`);
    await chmod(binary, 0o755);
    const { value, calls } = prompter();
    await expect(withSignIn(value, 'Antigravity CLI', () => runVendorSignIn({
      binary, args: [], env: {}, displayName: 'Antigravity CLI', local: true, ui: value.signInScreen('vendor'),
    }))).rejects.toThrow(/verification is required/i);
    expect(calls.some((call) => call.startsWith('show'))).toBe(false);
    const note = calls.at(-1)!;
    if (trusted) {
      expect(note).toContain(`${hyperlinkOpen(url)}Verify Google account${HYPERLINK_CLOSE}, then retry sign-in.`);
      const rows = noteRows(sanitizeTerminalText(note, { keepSgr: true, singleLine: true }), 21);
      expect(rows.filter((row) => row.includes(hyperlinkOpen(url))).length).toBeGreaterThan(1);
    } else {
      expect(note).not.toContain(hyperlinkOpen(url));
    }
  });
});
