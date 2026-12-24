/** Records the API calls a page makes, over Chrome's DevTools protocol, so an agent can read the real endpoints, methods and answer
 * shapes a vendor's own web app uses when its docs are thin.
 *
 * One engine, two uses. `NetworkRecorder` listens on one or more CDP sessions (a Playwright CDPSession in a worker, or a raw session
 * the browser host attached) and keeps each xhr/fetch call and same-site form POST with its real headers and bodies in memory; nothing
 * leaves it except through `buildTrace` (network-trace.ts), which hides every credential. The one-call `network` action
 * (`recordNetwork`) records around a few steps; a session-long recording (`network_record`) is held by the browser host
 * (network-recordings.ts) so it outlives tool calls and CLI processes. */
import type { Page } from 'playwright-core';
import { quiet } from '../../runtime/lifecycle-log.js';
import {
  buildTrace, callShape, credentialsOf, isAppCall, isStaticAsset, MAX_SAME_CALL, MAX_TRACE_CALLS, parseSetCookies, stringLeaves, trimJson,
  type RawCall, type StorageHit, type Trace, type TraceCall, type TraceKind,
} from './network-trace.js';

/** The address with query values dropped: the parameter names show the call's shape, the values may be tokens. */
export function safeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const names = [...new Set([...u.searchParams.keys()])];
    return `${u.origin}${u.pathname}${names.length ? `?${names.map(name => `${name}=…`).join('&')}` : ''}`;
  } catch { return raw.slice(0, 200); }
}

/** The keys of a JSON answer (arrays as `[…]`), a few levels down: the answer's shape without its data. */
export function jsonShape(value: unknown, depth = 3): string {
  if (Array.isArray(value)) return value.length ? `[${depth > 0 ? jsonShape(value[0], depth - 1) : '…'}]` : '[]';
  if (value && typeof value === 'object') {
    if (depth <= 0) return '{…}';
    return `{${Object.entries(value as Record<string, unknown>).slice(0, 25).map(([key, inner]) => `${key}: ${jsonShape(inner, depth - 1)}`).join(', ')}}`;
  }
  return value === null ? 'null' : typeof value;
}

/** What the recorder needs of a CDP session: commands, and its events. A Playwright CDPSession and the host's raw sessions both fit. */
export interface CdpLike {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>;
  on(event: string, listener: (params: never) => void): unknown;
}

/** Answers read in full to find where a credential came from; larger ones are kept as text only. */
const MAX_PARSE = 1_000_000;
const MAX_POST = 65_536;
/** ExtraInfo can arrive before its request, or after completion. Bound even orphaned events. */
export const MAX_EARLY_HEADERS = MAX_TRACE_CALLS;
const KIND: Record<string, TraceKind> = { XHR: 'xhr', Fetch: 'fetch' };

interface CdpRequest { url: string; method: string; headers: Record<string, string>; postData?: string; hasPostData?: boolean }
interface CdpResponse { status: number; headers: Record<string, string>; mimeType?: string }
type Held = { call: RawCall; session: CdpLike; id: string; textual: boolean };

const lowerHeaders = (headers: Record<string, unknown> | undefined): Record<string, string> =>
  Object.fromEntries(Object.entries(headers ?? {}).map(([name, value]) => [name.toLowerCase(), String(value)]));

export interface RecorderOptions {
  /** The site the trace is about; left out, the first top-level page the recording sees sets it. */
  origin?: string;
  /** Keep other sites' calls too (they are dropped from a recording's trace). */
  allParties?: boolean;
  /** Keep only calls whose address contains these words. */
  find?: string;
}

/** A diagnostic read must never keep an intercepted application response paused indefinitely. */
export const RESPONSE_READ_MS = 5_000;
async function readWithin(work: Promise<unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), RESPONSE_READ_MS); })]);
  } finally { clearTimeout(timer); }
}

export class NetworkRecorder {
  readonly startedAt = new Date();
  origin: string | undefined;
  /** A recorded page's own window went to Google's sign-in (the "Sign in with Google" popup, or a redirect through it). */
  signIn: 'google' | undefined;
  private readonly calls: RawCall[] = [];
  private readonly held = new Map<string, Held>();
  private readonly early = new Map<string, Record<string, string>>();
  private readonly shapes = new Map<string, number>();
  private readonly storage = new Map<string, StorageHit>();
  private readonly checked = new Set<string>();
  private readonly pending = new Set<Promise<unknown>>();
  /** Answers read while paused at the response stage, by tagged request id, until the call's loadingFinished takes them. */
  private readonly answers = new Map<string, { body: string; base64Encoded: boolean }>();
  private readonly sessions = new Set<CdpLike>();
  private sessionCount = 0;
  dropped = 0;

  constructor(private readonly options: RecorderOptions = {}) {
    if (options.origin && /^https?:/.test(options.origin)) this.origin = new URL(options.origin).origin;
  }

  /** Listens on a page's session. `topFrame` is the page's target id (its main frame's id), which tells its own navigations apart. */
  async attach(session: CdpLike, topFrame?: string): Promise<void> {
    if (this.sessions.has(session)) return;
    this.sessions.add(session);
    const tag = `s${++this.sessionCount}:`;
    session.on('Network.requestWillBeSent', ((event: { requestId: string; request: CdpRequest; type?: string; frameId?: string; redirectResponse?: CdpResponse }) => {
      this.onRequest(session, tag + event.requestId, event, topFrame);
    }) as (params: never) => void);
    session.on('Network.requestWillBeSentExtraInfo', ((event: { requestId: string; headers: Record<string, unknown> }) => {
      const key = tag + event.requestId;
      const held = this.held.get(key);
      // Wire headers (Cookie among them, which the page's own request never shows) may come before or after the request itself.
      if (held) held.call.headers = { ...held.call.headers, ...lowerHeaders(event.headers) };
      else {
        this.early.delete(key);
        this.early.set(key, lowerHeaders(event.headers));
        if (this.early.size > MAX_EARLY_HEADERS) this.early.delete(this.early.keys().next().value!);
      }
      if (held) this.noteCredentials(held);
    }) as (params: never) => void);
    session.on('Network.responseReceived', ((event: { requestId: string; response: CdpResponse }) => {
      const held = this.held.get(tag + event.requestId);
      if (!held) return;
      held.call.status = event.response.status;
      held.call.responseHeaders = { ...lowerHeaders(event.response.headers), ...held.call.responseHeaders };
      held.call.mimeType = event.response.mimeType;
      held.textual = /json|text|xml|javascript|x-www-form-urlencoded/i.test(event.response.mimeType ?? '');
      if (!held.call.setCookies.length) held.call.setCookies = parseSetCookies(held.call.responseHeaders['set-cookie']);
    }) as (params: never) => void);
    session.on('Network.responseReceivedExtraInfo', ((event: { requestId: string; headers: Record<string, unknown>; statusCode?: number }) => {
      const held = this.held.get(tag + event.requestId);
      if (!held) return;
      const headers = lowerHeaders(event.headers);
      held.call.responseHeaders = { ...held.call.responseHeaders, ...headers };
      const cookies = parseSetCookies(headers['set-cookie']);
      if (cookies.length) held.call.setCookies = cookies;
    }) as (params: never) => void);
    session.on('Network.loadingFinished', ((event: { requestId: string }) => {
      const key = tag + event.requestId;
      const held = this.held.get(key);
      this.early.delete(key);
      const answer = this.answers.get(key);
      this.answers.delete(key);
      if (!held) return;
      this.held.delete(key);
      if (held.textual && held.call.status !== 204) this.track(this.readBody(held, answer));
    }) as (params: never) => void);
    session.on('Network.loadingFailed', ((event: { requestId: string }) => { this.early.delete(tag + event.requestId); this.held.delete(tag + event.requestId); this.answers.delete(tag + event.requestId); }) as (params: never) => void);
    // A page that navigates as soon as its sign-in answers (mainstack, 2026-12-01) takes that answer's body with it: asked for after
    // loadingFinished, Chrome has "No resource with given identifier found". So an app call's answer is also read while it is paused
    // at the response stage, before the page sees it. The pause always ends: continued whatever the read did. This session's
    // interception goes when the recording detaches it.
    session.on('Fetch.requestPaused', ((event: { requestId: string; networkId?: string; responseStatusCode?: number; responseHeaders?: Array<{ name: string; value: string }> }) => {
      this.track(this.readPaused(session, tag, event));
    }) as (params: never) => void);
    await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'XHR', requestStage: 'Response' }, { urlPattern: '*', resourceType: 'Fetch', requestStage: 'Response' }] }).catch(quiet('agent/computer/network-capture'));
    await session.send('Network.enable', { maxPostDataSize: MAX_POST });
  }

  private onRequest(session: CdpLike, key: string, event: { request: CdpRequest; type?: string; frameId?: string; redirectResponse?: CdpResponse }, topFrame?: string): void {
    const { request } = event;
    const wire = this.early.get(key);
    this.early.delete(key);
    // A redirect ends the call it answered (its status is the redirect's) and starts the next one under the same id.
    const before = this.held.get(key);
    if (before && event.redirectResponse) {
      before.call.status = event.redirectResponse.status;
      before.call.responseHeaders = { ...lowerHeaders(event.redirectResponse.headers), ...before.call.responseHeaders };
      before.call.setCookies = before.call.setCookies.length ? before.call.setCookies : parseSetCookies(before.call.responseHeaders['set-cookie']);
      this.held.delete(key);
    }
    const top = event.type === 'Document' && (!topFrame || event.frameId === topFrame);
    if (top && !this.origin && /^https?:/.test(request.url)) this.origin = new URL(request.url).origin;
    // Only a window's own navigation: the Sign in with Google button is an accounts.google.com iframe on most sign-in pages, used or not.
    if (top && googleSignInPage(request.url)) this.signIn = 'google';
    let kind: TraceKind | undefined = KIND[event.type ?? ''];
    if (!kind && event.type === 'Document' && request.method.toUpperCase() === 'POST' && this.origin && safeOrigin(request.url) === this.origin) kind = 'document-form';
    if (!kind || !/^https?:/.test(request.url)) return;
    if (this.options.find && !request.url.toLowerCase().includes(this.options.find.toLowerCase())) return;
    if (isStaticAsset(request.url)) return;
    const headers = { ...lowerHeaders(request.headers), ...wire };
    if (!this.options.allParties && this.origin && !isAppCall(this.origin, { headers, url: request.url, ...(request.postData !== undefined ? { postData: request.postData } : {}) })) return;
    const shape = callShape(request.method, request.url);
    const seen = this.shapes.get(shape) ?? 0;
    if (seen >= MAX_SAME_CALL || this.calls.length >= MAX_TRACE_CALLS) { this.dropped++; return; }
    this.shapes.set(shape, seen + 1);
    this.early.delete(key);
    const call: RawCall = {
      method: request.method, url: request.url, kind, headers,
      ...(request.postData !== undefined ? { postData: request.postData.slice(0, MAX_POST) } : {}),
      status: 0, responseHeaders: {}, setCookies: [],
    };
    this.calls.push(call);
    const held: Held = { call, session, id: key.slice(key.indexOf(':') + 1), textual: false };
    this.held.set(key, held);
    if (request.hasPostData && request.postData === undefined) {
      this.track(session.send('Network.getRequestPostData', { requestId: held.id }).then(got => { const text = (got as { postData?: string }).postData; if (typeof text === 'string') call.postData = text.slice(0, MAX_POST); }, quiet('agent/computer/network-capture')));
    }
    this.noteCredentials(held);
  }

  /** A credential value seen for the first time is looked up in the page's storage now, while it is still there. */
  private noteCredentials(held: Held): void {
    const fresh = credentialsOf(held.call).filter(item => item.in !== 'cookie' && item.value.length >= 8 && !this.checked.has(item.value));
    if (!fresh.length) return;
    for (const item of fresh) this.checked.add(item.value);
    this.track((async () => {
      const read = await held.session.send('Runtime.evaluate', { expression: STORAGE_READ, returnByValue: true }).catch(quiet('agent/computer/network-capture')) as { result?: { value?: unknown } } | undefined;
      const stores = read?.result?.value as { localStorage?: Record<string, string>; sessionStorage?: Record<string, string> } | undefined;
      if (!stores) return;
      for (const { value } of fresh) {
        if (this.storage.has(value)) continue;
        const found = findInStorage(stores, value);
        if (found) this.storage.set(value, found);
      }
    })());
  }

  private async readPaused(session: CdpLike, tag: string, event: { requestId: string; networkId?: string; responseStatusCode?: number; responseHeaders?: Array<{ name: string; value: string }> }): Promise<void> {
    try {
      const status = event.responseStatusCode ?? 0;
      const type = event.responseHeaders?.find(header => header.name.toLowerCase() === 'content-type')?.value ?? '';
      const key = event.networkId ? tag + event.networkId : undefined;
      if (key && this.held.has(key) && status >= 200 && status < 300 && status !== 204 && /json|text\/plain|javascript/i.test(type)) {
        const got = await readWithin(session.send('Fetch.getResponseBody', { requestId: event.requestId })).catch(quiet('agent/computer/network-capture')) as { body?: string; base64Encoded?: boolean } | undefined;
        if (got && typeof got.body === 'string' && got.body.length <= MAX_PARSE * 2) this.answers.set(key, { body: got.body, base64Encoded: !!got.base64Encoded });
      }
    } finally {
      await session.send('Fetch.continueResponse', { requestId: event.requestId })
        .catch(() => session.send('Fetch.continueRequest', { requestId: event.requestId }))
        .catch(quiet('agent/computer/network-capture'));
    }
  }

  private async readBody(held: Held, answer?: { body: string; base64Encoded: boolean }): Promise<void> {
    const live = answer ? undefined : await held.session.send('Network.getResponseBody', { requestId: held.id }).catch(quiet('agent/computer/network-capture')) as { body?: string; base64Encoded?: boolean } | undefined;
    const got = answer ? { body: answer.base64Encoded ? Buffer.from(answer.body, 'base64').toString('utf8') : answer.body, base64Encoded: false } : live;
    if (!got || typeof got.body !== 'string' || got.base64Encoded) return;
    const text = got.body.slice(0, MAX_PARSE);
    if (/json/i.test(held.call.mimeType ?? '') || /^\s*[{[]/.test(text)) {
      try {
        const parsed = JSON.parse(text) as unknown;
        held.call.leaves = stringLeaves(parsed);
        held.call.body = trimJson(parsed);
        return;
      } catch { /* fail-open-ok: kept as text below */ }
    }
    if (/html/i.test(held.call.mimeType ?? '')) return;
    held.call.body = text.slice(0, 8_000);
  }

  private track(work: Promise<unknown>): void {
    const settled = work.catch(quiet('agent/computer/network-capture')).finally(() => this.pending.delete(settled));
    this.pending.add(settled);
  }

  /** Waits for the bodies and storage reads already asked for. */
  async settle(ms = 5_000): Promise<void> {
    const deadline = Date.now() + ms;
    while (this.pending.size && Date.now() < deadline) await Promise.race([Promise.allSettled([...this.pending]), new Promise(resolve => setTimeout(resolve, Math.max(10, deadline - Date.now())).unref?.())]);
  }

  get size(): number { return this.calls.length; }

  trace(stoppedAt = new Date()): Trace {
    return buildTrace({ origin: this.origin ?? 'about:blank', startedAt: this.startedAt, stoppedAt, calls: this.calls, storage: this.storage, ...(this.options.allParties ? { allParties: true } : {}), ...(this.signIn ? { signIn: this.signIn } : {}) });
  }
}

/** Google's own sign-in pages (account chooser, password, consent of a "Sign in with Google"). */
export const googleSignInPage = (url: string): boolean => { try { const u = new URL(url); return u.protocol === 'https:' && u.hostname === 'accounts.google.com'; } catch { return false; } }; // fallback-ok: not an address is no sign-in page
const safeOrigin = (url: string): string | undefined => { try { return new URL(url).origin; } catch { return undefined; } }; // fallback-ok: not an address: no origin

/** Reads both storages in the page, capped, as plain values. */
const STORAGE_READ = `(() => { const read = s => { const out = {}; try { for (let i = 0; i < Math.min(s.length, 500); i++) { const k = s.key(i); const v = s.getItem(k); if (k !== null && v !== null) out[k] = v.slice(0, 20000); } } catch {} return out; }; return { localStorage: read(window.localStorage), sessionStorage: read(window.sessionStorage) }; })()`;

/** The storage key holding a credential value: the value itself, or a stored string (often JSON) that contains it. */
export function findInStorage(stores: { localStorage?: Record<string, string>; sessionStorage?: Record<string, string> }, value: string): StorageHit | undefined {
  for (const storage of ['localStorage', 'sessionStorage'] as const) {
    const entries = Object.entries(stores[storage] ?? {});
    const exact = entries.find(([, stored]) => stored === value || stored === JSON.stringify(value));
    if (exact) return { storage, key: exact[0] };
    const inside = entries.find(([, stored]) => stored.includes(value));
    if (inside) return { storage, key: inside[0] };
  }
  return undefined;
}

/** Records the page's API calls while `run` does something on it (the one-call `network` action). Other sites' calls are kept. */
export async function recordNetwork<T>(page: Page, run: () => Promise<T>, options: { find?: string; bodies?: boolean; quietMs?: number } = {}): Promise<{ result: T; calls: TraceCall[]; dropped: number }> {
  const session = await page.context().newCDPSession(page);
  const recorder = new NetworkRecorder({ allParties: true, ...(options.find ? { find: options.find } : {}), ...(/^https?:/.test(page.url()) ? { origin: page.url() } : {}) });
  try {
    await recorder.attach(session as unknown as CdpLike);
    const result = await run();
    // Answers that arrive just after the last step still count.
    await page.waitForTimeout(options.quietMs ?? 800);
    await recorder.settle();
    return { result, calls: recorder.trace().calls, dropped: recorder.dropped };
  } finally { await session.detach().catch(quiet('agent/computer/network-capture')); }
}

/** The calls as text: method, address, status and answer shape; bodies (already scrubbed) only when asked. */
export function describeCalls(calls: readonly TraceCall[], dropped = 0, bodies = false): string {
  if (!calls.length) return 'No API calls (xhr/fetch) were made.';
  const clip = (value: unknown): string => { const text = typeof value === 'string' ? value : JSON.stringify(value); return text.length > 1_500 ? `${text.slice(0, 1_500)}…` : text; };
  return [`${calls.length} API call${calls.length === 1 ? '' : 's'}${dropped ? ` (${dropped} more not shown)` : ''}:`, ...calls.map(call => [
    `${call.method} ${call.url} → ${call.status || '?'}${call.responseContentType ? ` ${call.responseContentType}` : ''}`,
    call.responseBody !== null && typeof call.responseBody === 'object' ? `\n    answer: ${jsonShape(call.responseBody)}` : '',
    bodies && call.requestBody !== null ? `\n    sent: ${clip(call.requestBody)}` : '',
    bodies && call.responseBody !== null ? `\n    body: ${clip(call.responseBody)}` : '',
    call.auth.length ? `\n    auth: ${call.auth.map(item => `${item.in} ${item.name}${item.scheme ? ` (${item.scheme})` : ''}`).join(', ')}` : '',
    `\n    header names: ${Object.keys(call.requestHeaders).join(', ')}`,
  ].join(''))].join('\n');
}
