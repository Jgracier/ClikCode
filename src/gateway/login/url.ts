/**
 * Getting a vendor's sign-in URL onto the device the person is actually
 * holding.
 *
 * Every harness runs its own login, and the good ones do the same three
 * things: try to open a browser, print the URL when that fails, and accept a
 * pasted code back. Captured from Claude Code:
 *
 *   Opening browser to sign in…
 *   Browser didn't open? Use the url below to sign in (c to copy)
 *   https://claude.com/cai/oauth/authorize?…
 *   Paste code here if prompted >
 *
 * On a desktop the first step is enough. Over SSH from a phone it never
 * works -- the browser would open on the server -- so what matters is the
 * URL, and selecting a wrapped 300-character URL on a phone is miserable.
 * The one channel that does reach the phone is the clipboard: OSC 52 is
 * interpreted by the terminal emulator, not the host, which is why ClikCode's
 * own /copy already lands there rather than in the server's clipboard.
 *
 * The full URL is shown and linked locally. Sending it to a third-party
 * shortener would hand it a working sign-in link for the user's account.
 */
import { spawnPortable as spawn } from '../../harness/transport/spawn.js';
import { osc52Sequence } from '../../session/attachments.js';
import { loginPortForwardHint } from './link-info.js';
export { shortenLoginUrl } from './link-info.js';
import { HYPERLINK_CLOSE, hyperlinkOpen } from '../../tui/render/hyperlinks.js';
import { stripAnsi } from '../../tui/render/width.js';

/** Show the exact authorization URL as both visible text and link target. */
export function loginLinkLine(url: string, hyperlinked = Boolean(process.stdout.isTTY)): string {
  return hyperlinked && /^https?:\/\//.test(url) && !/[\x00-\x1f\x7f]/.test(url)
    ? `${hyperlinkOpen(url)}${url}${HYPERLINK_CLOSE}`
    : url;
}

/** A sign-in URL, or nothing. Deliberately narrow: only https, and only a
 * URL that looks like an authorisation endpoint, so an ordinary link printed
 * in a banner ("docs at https://…") is not mistaken for one. */
export function extractLoginUrl(text: string): string | undefined {
  // A link drawn inside a box (Cline's) ends at the border: box-drawing
  // and block characters are never part of a URL.
  const urls = joinWrappedLoginUrls(stripAnsi(text)).match(/https:\/\/[^\s"'<>)\]\u2500-\u259f]+/g) ?? [];
  const isAuth = (url: string): boolean =>
    /\b(?:oauth2?|auth|authorize|authorise|login|sign-?in|device|activate)\b|user_code=|_device\b/i.test(url);
  // The longest match wins among equals: an authorisation URL carries its
  // query string, and a truncated prefix of one is not a working link.
  return urls.filter((url) => isAuth(url) && completeLoginUrl(url)).sort((left, right) => right.length - left.length)[0];
}

/** TUI renderers wrap long links into indented rows. Join only URL-only
 * continuation rows, never prose or another URL. Preserve query bytes. */
function joinWrappedLoginUrls(text: string): string {
  const lines = text.split(/\r?\n/).map((line) => line.replace(/[ \t]*[│┃║][ \t]*$/, '').trimEnd());
  const joined: string[] = [];
  for (const line of lines) {
    const continuation = line.replace(/^[ \t│┃║]+/, '').trimEnd();
    const previous = joined.at(-1);
    if (/^[ \t│┃║]+/.test(line) && previous && /https:\/\/[^\s]+$/.test(previous) && !continuation.startsWith('https://')
      && /^[A-Za-z0-9_%~.!$&()*+,;=:@/?#-]+$/.test(continuation)) {
      joined[joined.length - 1] = previous + continuation;
    } else joined.push(line);
  }
  return joined.join('\n');
}

/** Never open a partial Google authorization request from a terminal row
 * or stream chunk. Device-code and other vendors' links remain unchanged. */
export function completeLoginUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.hostname !== 'accounts.google.com') return true;
    if (!/^\/o\/oauth2(?:\/v2)?\/auth$/.test(url.pathname)) return true;
    return ['client_id', 'response_type', 'redirect_uri', 'scope'].every((key) => Boolean(url.searchParams.get(key)))
      && url.searchParams.get('response_type') === 'code'
      && url.searchParams.get('client_id')!.endsWith('.apps.googleusercontent.com');
  } catch { return false; } // fallback-ok: a link that does not parse is not a complete one
}

/** Where a sign-in can finish, said once for every caller (the screen, the login's own method order, the commands): whether its localhost
 * callback reaches this machine from where the person is (`callbacks`), and whether a browser should be opened ON this machine
 * (`opensBrowserHere`; never over ClikDeploy's remote terminal or SSH, where it would help nobody). Nothing else decides either. */
export function signInReach(environment: NodeJS.ProcessEnv = process.env): { callbacks: boolean; opensBrowserHere: boolean } {
  const opensBrowserHere = hasLocalDisplay(environment);
  return { callbacks: opensBrowserHere || environment.CLIKDEPLOY_REMOTE_TERMINAL === '1', opensBrowserHere };
}

/** A sign-in's localhost callback reaches this machine from where the person is: here, or through ClikDeploy Mobile, which forwards the
 * callback port of a link tapped in its terminal. Plain SSH from any other app cannot, so a device sign-in is the one that finishes there. */
export function callbacksReachable(environment: NodeJS.ProcessEnv = process.env): boolean {
  return signInReach(environment).callbacks;
}

/** Is a browser on THIS machine any use? Over SSH it is not: opening one on
 * the server helps nobody sitting at a phone. */
export function hasLocalDisplay(environment: NodeJS.ProcessEnv = process.env): boolean {
  // SSH and ClikDeploy's remote terminal can inherit the host's X/Wayland
  // variables. A display on the computer does not mean the person opening
  // this terminal can reach its browser callback, so prefer the terminal's
  // actual remote-session signal over DISPLAY.
  if (environment.CLIKDEPLOY_REMOTE_TERMINAL === '1' || environment.SSH_CONNECTION || environment.SSH_TTY) return false;
  if (process.platform === 'darwin' || process.platform === 'win32') return true;
  return Boolean(environment.DISPLAY || environment.WAYLAND_DISPLAY);
}

/** Open the URL with the desktop's own handler. Never called without a local
 * display: on a headless box this would silently do nothing useful. */
export function openLoginUrl(url: string, platform: NodeJS.Platform = process.platform): void {
  const [command, args] = platform === 'darwin'
    ? ['open', [url]] as const
    : platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]] as const
      : ['xdg-open', [url]] as const;
  const child = spawn(command, [...args], { stdio: 'ignore', detached: true });
  child.on('error', () => { /* fail-open-ok: no handler installed is not a login failure */ });
  child.unref();
}

/** What to show once a sign-in URL has been seen, plus the escape sequence
 * that puts it on the clipboard of the terminal that is displaying this. */
export function loginUrlNotice(url: string, environment: NodeJS.ProcessEnv = process.env): {
  clipboard: string; lines: readonly string[];
} {
  const local = signInReach(environment).opensBrowserHere;
  return {
    clipboard: osc52Sequence(url, environment),
    lines: [
      `ClikCode · ${loginLinkLine(url)}`,
      ...(loginPortForwardHint(url, environment) ? [loginPortForwardHint(url, environment)!] : []),
      local
        ? 'A browser should have opened here; paste the link if it did not.'
        : 'Paste it into your phone\'s browser, then come back and paste any code below.',
    ],
  };
}

