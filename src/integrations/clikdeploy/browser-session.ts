// Hand a browser sign-in's session to a ClikDeploy connector (auth.session.browser): a vendor whose sign-in refuses servers
// (rocket-money's auth.rocketaccount.com answers 403 to any non-browser client) is signed in here, in a real browser, and the
// session cookies its API is signed in by go to ClikDeploy as the connection. Only the cookies the connector's spec names, for its
// API host, leave the browser; they go on stdin, never argv, and the agent sees only the connection's state.

import type { Page } from 'playwright-core';
import { runCli } from '../../agent/computer/run-cli.js';
import { swallowed } from '../../runtime/lifecycle-log.js';
import { destinationProblem, sendToDestinations, type Destination } from '../../agent/computer/secret-destinations.js';
import { connectionState } from './connection-state.js';
import { cookiesWithValues } from '../../agent/computer/page-environment.js';
import { followPopup } from '../../agent/computer/google-popup.js';
import { GOOGLE_BUTTON } from '../../agent/computer/keygrab.js';

type BrowserSpec = { auth?: { session?: { browser?: boolean; loginUrl?: string; answer?: { cookies?: string[] } } }; http?: { baseUrl?: string; allowedOrigins?: string[] } };

function firstJson(text: string): unknown {
  const at = text.indexOf('{');
  if (at < 0) return undefined;
  try { return JSON.parse(text.slice(at)) as unknown; } catch (error) { swallowed('agent/computer/browser-session', error); return undefined; }
}

/** The stored spec of a connector (connector_spec_get), read through any `data` wrapping. */
function specOf(text: string): BrowserSpec | undefined {
  type Reply = { status?: string; success?: boolean; spec?: BrowserSpec; data?: Reply };
  let reply = firstJson(text) as Reply | undefined;
  for (let depth = 0; reply && depth < 4; depth++, reply = reply.data) {
    if (reply.status === 'error' || reply.success === false) return undefined;
    if (reply.spec?.auth) return reply.spec;
  }
  return undefined;
}

/** The fixed API addresses a browser session is sent to: the spec's base URL and allowed origins (templated ones have no host). */
export function apiAddresses(spec: BrowserSpec): string[] {
  return [spec.http?.baseUrl ?? '', ...(spec.http?.allowedOrigins ?? [])].filter((address) => /^https:\/\/[^{}*]+$/.test(address));
}

/** Of the cookies the browser sends to the API, the named session cookies, one per name (the most specific domain wins). */
export function sessionCookiesOf<T extends { name: string; domain: string }>(cookies: readonly T[], names: readonly string[]): T[] {
  const kept = new Map<string, T>();
  for (const cookie of cookies) {
    if (!names.includes(cookie.name)) continue;
    const held = kept.get(cookie.name);
    if (!held || cookie.domain.replace(/^\./, '').length > held.domain.replace(/^\./, '').length) kept.set(cookie.name, cookie);
  }
  return [...kept.values()];
}

export interface HandOptions {
  signal?: AbortSignal;
  /** The connector signs in with Google (auth.session.signIn): when the browser holds no session, its login page's "Sign in with
   * Google" button is pressed and Google's account chooser followed (the browser's own Google sign-in), never anything typed. */
  signIn?: 'google';
  /** Where the session goes instead of the person's own connection (connect_connector): capture_secret's destinations. */
  sendTo?: readonly Destination[];
  stateDir?: string;
  /** The Google account to choose in the chooser (the profile email). */
  email?: string;
  /** How long to wait for the session cookies after Google hands back (default 20 s). */
  waitMs?: number;
}

const tick = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Press the page's "Sign in with Google" button and follow Google to the end. Answers why it could not, or undefined once Google
 * handed back. The cookies are read afterwards by the caller: only they say the sign-in worked. */
export async function signInWithGoogle(page: Page, loginUrl: string | undefined, options: Pick<HandOptions, 'signal' | 'email'> = {}): Promise<string | undefined> {
  if (loginUrl && /^https:\/\//.test(loginUrl) && new URL(page.url()).origin !== new URL(loginUrl).origin) {
    await page.goto(loginUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  }
  const button = page.getByRole('button', { name: GOOGLE_BUTTON }).or(page.getByRole('link', { name: GOOGLE_BUTTON })).first();
  if (!(await button.isVisible({ timeout: 5_000 }).catch(() => false))) return `the page at ${new URL(page.url()).origin} shows no Sign in with Google button`;
  const before = page.url();
  const popup = page.context().waitForEvent('page', { timeout: 8_000 }).catch(() => undefined);
  await button.click({ timeout: 10_000 });
  const opened = await Promise.race([popup, page.waitForURL((url) => url.href !== before, { timeout: 8_000 }).then(() => undefined, () => undefined)]);
  const followed = await followPopup(page, opened ?? page, { ...(options.email ? { email: options.email } : {}), ...(options.signal ? { signal: options.signal } : {}) });
  return followed.note && /stopped at|did not finish|not recognize|could not be read|keeps coming back/.test(followed.note) ? followed.note : undefined;
}

/** Connect `integration` with the session this page's browser holds. Answers in words the agent can act on; never a value. */
export async function handBrowserSession(page: Page, integration: string, options: HandOptions = {}): Promise<{ ok: boolean; message: string }> {
  const { signal } = options;
  if (options.sendTo?.length) {
    if (!options.stateDir) return { ok: false, message: 'send_to needs the computer state folder' };
    const problem = await destinationProblem(options.stateDir, options.sendTo);
    if (problem) return { ok: false, message: `${problem} Nothing was sent.` };
  }
  const stored = await runCli('clikdeploy', ['tools', 'run', 'connector_spec_get', '--args-json', JSON.stringify({ id: integration })], { signal, timeoutMs: 30_000, maxChars: 4_000_000 });
  if (stored.missing) return { ok: false, message: 'the clikdeploy command is not installed on this computer' };
  const spec = specOf(stored.text);
  if (!spec) return { ok: false, message: `could not read the ${integration} connector from ClikDeploy` };
  const session = spec.auth?.session;
  if (!session?.browser) return { ok: false, message: `${integration} does not sign in through a browser (its spec has no auth.session.browser): connect it with capture_secret or send_login instead` };
  const names = session.answer?.cookies ?? [];
  const addresses = apiAddresses(spec);
  if (!names.length || !addresses.length) return { ok: false, message: `${integration}'s spec names no session cookie or no fixed API address, so there is nothing to hand over` };
  const held = async () => {
    const cookies = sessionCookiesOf((await Promise.all(addresses.map((address) => cookiesWithValues(page, address)))).flat(), names);
    return { cookies, missing: names.filter((name) => !cookies.some((cookie) => cookie.name === name)) };
  };
  let { cookies, missing } = await held();
  let googleSaid: string | undefined;
  if (missing.length && options.signIn === 'google') {
    googleSaid = await signInWithGoogle(page, session.loginUrl, options);
    // Google hands back before the vendor has set its session: the cookies are what say it worked.
    for (const end = Date.now() + (options.waitMs ?? 20_000); !googleSaid && missing.length && Date.now() < end; ) {
      await tick(1_000);
      ({ cookies, missing } = await held());
    }
  }
  if (missing.length) return { ok: false, message: `this browser holds no ${missing.join(', ')} cookie for ${addresses.map((a) => new URL(a).hostname).join(', ')}${googleSaid ? ` (Sign in with Google: ${googleSaid})` : options.signIn === 'google' ? ' after Sign in with Google' : ''}: sign in at ${session.loginUrl ?? 'the vendor'} in this tab first (login), then capture_session again. Nothing was sent.` };
  const body = { integrationId: integration, cookies: cookies.map(({ name, value, domain, path, expires }) => ({ name, value, domain, path, expires })) };
  if (options.sendTo?.length && options.stateDir) {
    const sent = await sendToDestinations(options.stateDir, options.sendTo, JSON.stringify(body.cookies), signal);
    const lines = sent.map((delivery) => `${delivery.ok ? 'SENT' : 'NOT SENT'} - ${delivery.label}: ${delivery.message}`);
    return { ok: sent.every((delivery) => delivery.ok), message: `${integration}'s session (${cookies.map((c) => c.name).join(', ')}):\n${lines.join('\n')}` };
  }
  const sent = await runCli('clikdeploy', ['tools', 'run', 'connect_connector', '--args-json', '-', '--confirm'], { stdin: JSON.stringify(body), signal, timeoutMs: 60_000 });
  if (sent.missing) return { ok: false, message: 'the clikdeploy command is not installed on this computer' };
  const state = await connectionState(integration, signal);
  if (state.connected) return { ok: true, message: `connected: ${integration} holds this browser's session (${cookies.map((c) => c.name).join(', ')}). It lasts as long as the vendor keeps it; when it lapses, sign in here again and capture_session.` };
  // The connect command's own words name the refusal (a field name, never a value: ClikDeploy's errors name fields).
  const said = (sent.text.match(/"(?:error|message)"\s*:\s*"([^"]{1,300})"/) ?? [])[1];
  return { ok: false, message: `NOT connected: ${said ?? state.reason ?? 'ClikDeploy did not connect it'}` };
}
