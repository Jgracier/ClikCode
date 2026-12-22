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
import { osc52Sequence } from '../../session/attachments.js';
import { loginPortForwardHint } from './link-info.js';
export { shortenLoginUrl } from './link-info.js';
import { HYPERLINK_CLOSE, hyperlinkOpen, linksOn } from '../../tui/render/hyperlinks.js';
import { stripAnsi } from '../../tui/render/width.js';
import { desktopSession, remoteSession } from '../../agent/computer/browser-launch.js';
import { openOnDesktop } from '../../agent/computer/desktop-open.js';
import type { LoginLink } from './vendor-sign-in.js';

/** Show the exact authorization URL as both visible text and link target, where the terminal draws links (linksOn). */
export function loginLinkLine(url: string, hyperlinked = linksOn()): string {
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

/** Is a browser on THIS machine any use: is the person at this computer's desktop? The computer's own answer (browser-launch.ts):
 * not over SSH or ClikDeploy's remote terminal, whatever display variables they inherited, and on Linux a display this process
 * names, or the session's Wayland socket. */
export function hasLocalDisplay(environment: NodeJS.ProcessEnv = process.env): boolean {
  return !remoteSession(environment) && desktopSession({ env: environment }) !== undefined;
}

/** Open the URL in the person's default browser on this computer's desktop (desktop-open.ts, the one opener). True only when the
 * opener started and did not fail; false at once where the person is not at this desktop. */
export function openLoginUrl(url: string, environment: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const session = remoteSession(environment) ? undefined : desktopSession({ env: environment });
  return session ? openOnDesktop(url, session, { env: environment }) : Promise.resolve(false);
}

/** How a sign-in link reached the person: opened in their browser here, or (not at this desktop, or no browser opened) put on the
 * clipboard of the terminal showing it -- OSC 52 is the terminal's, so over SSH it lands on the phone or laptop holding it. */
export type LoginLinkDelivery = 'opened' | 'copied';

/** Gets a sign-in link to the person (LoginLinkDelivery), the clipboard sequence written with `write`. */
export async function deliverLoginLink(
  url: string, write: (text: string) => void, environment: NodeJS.ProcessEnv = process.env,
): Promise<LoginLinkDelivery> {
  if (signInReach(environment).opensBrowserHere && await openLoginUrl(url, environment)) return 'opened';
  write(osc52Sequence(url, environment));
  return 'copied';
}

/** The line that says how the link reached the person (`opening…` while that is not known yet). */
export function loginDeliveryLine(delivery: LoginLinkDelivery | undefined): string {
  return delivery === 'opened' ? 'opened in your browser' : delivery === 'copied' ? 'full link copied to clipboard' : 'opening…';
}

/** A sign-in link on a plain terminal (no screen of ClikCode's): what it is for, the link, the callback hint where one applies, and
 * how it reached the person once that is known. Every plain-terminal sign-in (a vendor's, an MCP server's, the Gateway's) shows its
 * link with this. `deliver`: false for a link already delivered (the same link shown again). */
export function printLoginLink(
  name: string, link: LoginLink, write: (text: string) => void, environment: NodeJS.ProcessEnv = process.env, deliver = true,
): Promise<LoginLinkDelivery | undefined> {
  const hint = loginPortForwardHint(link.url, environment);
  write(`Sign in to ${name}${link.code ? ` \u00b7 confirm the code ${link.code}` : ''}\n${loginLinkLine(link.url)}\n${hint ? `${hint}\n` : ''}`);
  if (!deliver) return Promise.resolve(undefined);
  return deliverLoginLink(link.url, write, environment).then((delivery) => { write(`${loginDeliveryLine(delivery)}\n`); return delivery; });
}
