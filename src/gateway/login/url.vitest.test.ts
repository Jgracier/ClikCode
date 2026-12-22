import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deliverLoginLink, extractLoginUrl, hasLocalDisplay, loginLinkLine, printLoginLink, shortenLoginUrl,
} from './url.js';
import { stripAnsi } from '../../tui/render/width.js';
import { loginCallbackPort, loginPortForwardHint } from './link-info.js';
import { scriptArgv, shellQuote } from './pty.js';

/** Verbatim from a pty capture of `claude login`, the flow this models. */
const CLAUDE_LOGIN = [
  'Opening browser to sign in…',
  "Browser didn't open? Use the url below to sign in (c to copy)",
  'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a&response_type=code&scope=org%3Acreate_api_key+user%3Aprofile',
  'Paste code here if prompted > ',
].join('\n');

const AUTH_URL = 'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a&response_type=code&scope=org%3Acreate_api_key+user%3Aprofile';

describe('extractLoginUrl', () => {
  it('finds the sign-in URL in a real login', () => {
    expect(extractLoginUrl(CLAUDE_LOGIN)).toBe(AUTH_URL);
  });

  it('reassembles wrapped Google OAuth query parameters without losing bytes', () => {
    const url = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=1071006060591-example.apps.googleusercontent.com&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A9000%2Fcallback&scope=email%20profile&state=state-example';
    const wrapped = url.match(/.{1,80}/g)!.join('\r\n    ');
    expect(extractLoginUrl(`Sign in:\n    ${wrapped}\nPaste the authorization code below`)).toBe(url);
    expect(extractLoginUrl(url.match(/.{1,80}/g)!.map((row) => `│ ${row} │`).join('\n'))).toBe(url);
  });

  it('does not publish a Google URL truncated at the client id', () => {
    expect(extractLoginUrl('https://accounts.google.com/o/oauth2/v2/auth?client_id=1071006060591-tmhssin2h21l')).toBeUndefined();
  });

  it('ignores a documentation link with no auth in it', () => {
    expect(extractLoginUrl('Welcome! Docs at https://example.com/getting-started')).toBeUndefined();
  });

  it('picks the authorisation URL out of a banner that also links docs', () => {
    const text = `Docs: https://example.com/docs\nSign in: ${AUTH_URL}\n`;
    expect(extractLoginUrl(text)).toBe(AUTH_URL);
  });

  it('sees through the colours a vendor TUI prints', () => {
    expect(extractLoginUrl(`\u001b[4;34m${AUTH_URL}\u001b[0m\n`)).toBe(AUTH_URL);
  });

  it('prefers the complete URL over a truncated reprint', () => {
    expect(extractLoginUrl(`https://claude.com/cai/oauth/authorize\n${AUTH_URL}\n`)).toBe(AUTH_URL);
  });
});

describe('stripAnsi', () => {
  it('removes CSI and OSC sequences', () => {
    expect(stripAnsi('\u001b[1mbold\u001b[0m\u001b]0;title\u0007 text')).toBe('bold text');
  });
});

describe('hasLocalDisplay', () => {
  it('is false on a headless Linux box', () => {
    expect(hasLocalDisplay({})).toBe(false);
  });

  it('is true with an X or Wayland display', () => {
    expect(hasLocalDisplay({ DISPLAY: ':0' })).toBe(true);
    expect(hasLocalDisplay({ WAYLAND_DISPLAY: 'wayland-0' })).toBe(true);
  });

  it('finds the session\'s Wayland socket a service-started process has no variable for, as the computer\'s own check does', () => {
    if (process.platform !== 'linux') return;
    const runtime = mkdtempSync(join(tmpdir(), 'clikcode-runtime-'));
    try {
      expect(hasLocalDisplay({ XDG_RUNTIME_DIR: runtime })).toBe(false);
      writeFileSync(join(runtime, 'wayland-0'), '');
      expect(hasLocalDisplay({ XDG_RUNTIME_DIR: runtime })).toBe(true);
    } finally { rmSync(runtime, { recursive: true, force: true }); }
  });

  it('treats a ClikDeploy or SSH terminal as remote even when the host exports a display', () => {
    expect(hasLocalDisplay({ DISPLAY: ':0', CLIKDEPLOY_REMOTE_TERMINAL: '1' })).toBe(false);
    expect(hasLocalDisplay({ WAYLAND_DISPLAY: 'wayland-0', SSH_TTY: '/dev/pts/2' })).toBe(false);
    expect(hasLocalDisplay({ DISPLAY: ':0', SSH_CONNECTION: '192.0.2.1 22 192.0.2.2 4455' })).toBe(false);
  });
});

describe('shortenLoginUrl', () => {
  it('shortens a long URL to its host, for display only', () => {
    expect(shortenLoginUrl(AUTH_URL)).toBe('https://claude.com/…');
  });

  it('leaves a URL that already fits alone', () => {
    expect(shortenLoginUrl('https://example.com/auth')).toBe('https://example.com/auth');
  });

  it('never sends the URL anywhere: over SSH the terminal\'s clipboard gets it in full', async () => {
    let clipboard = '';
    expect(await deliverLoginLink(AUTH_URL, (text) => { clipboard += text; }, { SSH_TTY: '/dev/pts/1' })).toBe('copied');
    expect(Buffer.from(/\u001b\]52;c;([^\u0007]*)\u0007/.exec(clipboard)![1]!, 'base64').toString('utf8')).toBe(AUTH_URL);
  });
});

describe('the sign-in link', () => {
  it('shows the full authorization URL as the clickable text', () => {
    expect(loginLinkLine(AUTH_URL, true)).toBe(`\u001b]8;;${AUTH_URL}\u001b\\${AUTH_URL}\u001b]8;;\u001b\\`);
    expect(loginLinkLine(AUTH_URL, false)).toBe(AUTH_URL);
  });
  it('shows the loopback callback port and SSH forwarding command over SSH only: at the computer the callback is already here', () => {
    const url = `https://provider.example/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:49152/callback')}`;
    expect(loginCallbackPort(url)).toBe(49152);
    expect(loginPortForwardHint(url, { SSH_CONNECTION: '1 2 3 4' })).toBe('Consent callback port 49152 · over SSH forward with ssh -L 49152:127.0.0.1:49152 <host>');
    expect(loginPortForwardHint(url, { DISPLAY: ':0' })).toBeUndefined();
    expect(loginCallbackPort('https://provider.example/authorize?redirect_uri=https%3A%2F%2Fexample.com%3A443%2Fcallback')).toBeUndefined();
    expect(loginPortForwardHint(AUTH_URL, { SSH_TTY: '/dev/pts/1' })).toBeUndefined();
  });
  it('shows the automatic callback behavior in a ClikDeploy terminal', () => {
    const url = `https://provider.example/authorize?redirect_uri=${encodeURIComponent('http://127.0.0.1:1455/auth/callback')}`;
    expect(loginPortForwardHint(url, { CLIKDEPLOY_REMOTE_TERMINAL: '1' })).toBe('Consent callback port 1455 · tap this link in ClikDeploy to forward automatically');
  });
  it('on a plain terminal over SSH: the link, its code, and that it was copied (never that a browser opened)', async () => {
    let shown = '';
    expect(await printLoginLink('Example', { url: AUTH_URL, code: 'AB-CD' }, (text) => { shown += text; }, { SSH_TTY: '/dev/pts/1' })).toBe('copied');
    expect(stripAnsi(shown)).toContain('Sign in to Example · confirm the code AB-CD');
    expect(shown).toContain(AUTH_URL);
    expect(shown).toContain('full link copied to clipboard');
    expect(shown).not.toContain('opened in your browser');
  });
});

describe('scriptArgv', () => {
  it('uses the util-linux form on Linux, with live flushing', () => {
    expect(scriptArgv('claude', ['login'], 'linux')).toEqual(['-q', '-e', '-f', '-c', "stty rows 40 cols 100 2>/dev/null; exec 'claude' 'login'", '/dev/null']);
  });

  it('asks util-linux for the child exit status, which it does not report by default', () => {
    // Without -e, script always exits 0 and a failed sign-in looks successful.
    expect(scriptArgv('claude', ['login'], 'linux')).toContain('-e');
  });

  it('uses the BSD form on macOS, which takes argv rather than a shell string', () => {
    expect(scriptArgv('claude', ['login'], 'darwin')).toEqual(['-q', '/dev/null', '/bin/sh', '-c', 'stty rows 40 cols 100 2>/dev/null; exec "$0" "$@"', 'claude', 'login']);
  });

  it('gives the pty a real size: its input is a pipe, which has none', () => {
    expect(scriptArgv('gemini', [], 'linux')?.[4]).toMatch(/^stty rows 40 cols 100/);
  });

  it('has no answer on Windows, so the caller falls back', () => {
    expect(scriptArgv('claude', ['login'], 'win32')).toBeUndefined();
  });

  it('quotes arguments so a vendor flag cannot become shell syntax', () => {
    expect(shellQuote(['agy', '-p', "hi; rm -rf /"])).toBe("'agy' '-p' 'hi; rm -rf /'");
    expect(shellQuote(["it's"])).toBe("'it'\\''s'");
  });

  it('passes Antigravity\'s real login argv through intact', () => {
    expect(scriptArgv('agy', ['-p', 'hi', '--output-format', 'json'], 'linux')?.[4])
      .toBe("stty rows 40 cols 100 2>/dev/null; exec 'agy' '-p' 'hi' '--output-format' 'json'");
  });
});

describe('which sign-in a session takes', () => {
  it('a localhost callback reaches this machine from a browser here or ClikDeploy Mobile, never from plain SSH', async () => {
    const { signInReach } = await import('./url.js');
    const callbacksReachable = (environment: NodeJS.ProcessEnv): boolean => signInReach(environment).callbacks;
    expect(callbacksReachable({ CLIKDEPLOY_REMOTE_TERMINAL: '1', SSH_CONNECTION: 'x' })).toBe(true);
    expect(callbacksReachable({ SSH_CONNECTION: '1 2 3 4' })).toBe(false);
    expect(callbacksReachable({ SSH_TTY: '/dev/pts/1', DISPLAY: ':0' })).toBe(false);
  });

  it('reads the callback port of every name vendors give it, Command Code\'s `callback` too', async () => {
    const { loginCallbackPort, loginPortForwardHint } = await import('./link-info.js');
    expect(loginCallbackPort('https://commandcode.ai/studio/auth/cli?callback=http%3A%2F%2F127.0.0.1%3A37805%2Fcallback&state=x')).toBe(37805);
    expect(loginCallbackPort('https://openrouter.ai/auth?callback_url=http%3A%2F%2Flocalhost%3A3000')).toBe(3000);
    expect(loginCallbackPort('https://x.example/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A46601%2Foauth2callback')).toBe(46601);
    expect(loginCallbackPort('https://antigravity.google/oauth-callback')).toBeUndefined();
    expect(loginPortForwardHint('https://commandcode.ai/studio/auth/cli?callback=http%3A%2F%2F127.0.0.1%3A37805%2Fcallback', { CLIKDEPLOY_REMOTE_TERMINAL: '1' })).toContain('37805');
  });
});

describe('signInReach', () => {
  it('says once where a sign-in can finish: on ClikDeploy Mobile the callback is forwarded but no browser opens on the server', async () => {
    const { signInReach } = await import('./url.js');
    expect(signInReach({ CLIKDEPLOY_REMOTE_TERMINAL: '1', DISPLAY: ':0' })).toEqual({ callbacks: true, opensBrowserHere: false });
    expect(signInReach({ SSH_CONNECTION: '1 2 3 4', DISPLAY: ':0' })).toEqual({ callbacks: false, opensBrowserHere: false });
    expect(signInReach({ DISPLAY: ':0' })).toEqual({ callbacks: true, opensBrowserHere: true });
  });
});
