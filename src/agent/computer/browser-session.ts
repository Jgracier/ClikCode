// Hand a browser sign-in's session to a ClikDeploy connector (auth.session.browser): a vendor whose sign-in refuses servers
// (rocket-money's auth.rocketaccount.com answers 403 to any non-browser client) is signed in here, in a real browser, and the
// session cookies its API is signed in by go to ClikDeploy as the connection. Only the cookies the connector's spec names, for its
// API host, leave the browser; they go on stdin, never argv, and the agent sees only the connection's state.

import type { Page } from 'playwright-core';
import { runCli } from './run-cli.js';
import { swallowed } from '../../runtime/lifecycle-log.js';
import { connectionState } from './secret-destinations.js';
import { cookiesWithValues } from './page-environment.js';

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

/** Connect `integration` with the session this page's browser holds. Answers in words the agent can act on; never a value. */
export async function handBrowserSession(page: Page, integration: string, signal?: AbortSignal): Promise<{ ok: boolean; message: string }> {
  const stored = await runCli('clikdeploy', ['tools', 'run', 'connector_spec_get', '--args-json', JSON.stringify({ id: integration })], { signal, timeoutMs: 30_000, maxChars: 4_000_000 });
  if (stored.missing) return { ok: false, message: 'the clikdeploy command is not installed on this computer' };
  const spec = specOf(stored.text);
  if (!spec) return { ok: false, message: `could not read the ${integration} connector from ClikDeploy` };
  const session = spec.auth?.session;
  if (!session?.browser) return { ok: false, message: `${integration} does not sign in through a browser (its spec has no auth.session.browser): connect it with capture_secret or send_login instead` };
  const names = session.answer?.cookies ?? [];
  const addresses = apiAddresses(spec);
  if (!names.length || !addresses.length) return { ok: false, message: `${integration}'s spec names no session cookie or no fixed API address, so there is nothing to hand over` };
  const all = (await Promise.all(addresses.map((address) => cookiesWithValues(page, address)))).flat();
  const cookies = sessionCookiesOf(all, names);
  const missing = names.filter((name) => !cookies.some((cookie) => cookie.name === name));
  if (missing.length) return { ok: false, message: `this browser holds no ${missing.join(', ')} cookie for ${addresses.map((a) => new URL(a).hostname).join(', ')}: sign in at ${session.loginUrl ?? 'the vendor'} in this tab first (login), then capture_session again. Nothing was sent.` };
  const body = { integrationId: integration, cookies: cookies.map(({ name, value, domain, path, expires }) => ({ name, value, domain, path, expires })) };
  const sent = await runCli('clikdeploy', ['tools', 'run', 'connect_connector', '--args-json', '-', '--confirm'], { stdin: JSON.stringify(body), signal, timeoutMs: 60_000 });
  if (sent.missing) return { ok: false, message: 'the clikdeploy command is not installed on this computer' };
  const state = await connectionState(integration, signal);
  if (state.connected) return { ok: true, message: `connected: ${integration} holds this browser's session (${cookies.map((c) => c.name).join(', ')}). It lasts as long as the vendor keeps it; when it lapses, sign in here again and capture_session.` };
  // The connect command's own words name the refusal (a field name, never a value: ClikDeploy's errors name fields).
  const said = (sent.text.match(/"(?:error|message)"\s*:\s*"([^"]{1,300})"/) ?? [])[1];
  return { ok: false, message: `NOT connected: ${said ?? state.reason ?? 'ClikDeploy did not connect it'}` };
}
