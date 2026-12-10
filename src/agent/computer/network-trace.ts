/** The API-call trace a recording writes (`version: 1`), built from the raw calls the recorder (network-capture.ts) held in memory.
 *
 * Everything here is pure: the raw calls carry real values (headers, cookies, bodies), and this is the one place they are turned into
 * what may leave the process. Credential values are compared here, never written: each request's credential is traced to where it came
 * from (a JSON path in an earlier recorded answer, a localStorage or sessionStorage key, a cookie) and every value that was or looks
 * like a secret becomes "[secret]". */
import { keyShaped } from './secret-finder.js';

export const TRACE_VERSION = 1;
/** Calls kept in one trace, and per method + address + query names. */
export const MAX_TRACE_CALLS = 400;
export const MAX_SAME_CALL = 3;
const REQUEST_BODY_BYTES = 4_096;
const RESPONSE_BODY_BYTES = 8_192;
const RESPONSE_DEPTH = 6;
const RESPONSE_ITEMS = 3;
export const SECRET = '[secret]';

export type TraceKind = 'fetch' | 'xhr' | 'document-form';
export type AuthSource = { call: number; path: string } | { storage: 'localStorage' | 'sessionStorage'; key: string } | { cookie: string } | null;
export interface TraceAuth { in: 'header' | 'cookie' | 'query'; name: string; scheme: 'bearer' | 'basic' | 'token' | null; from: AuthSource;
  /** The value itself, only for a key every visitor's browser is given in the app's own code (publishableKey): a builder sends it as is. */
  publishable?: string }
export interface TraceCall {
  method: string; url: string; status: number; resourceType: TraceKind; firstParty: boolean;
  requestHeaders: Record<string, string>; requestContentType: string | null; requestBody: unknown;
  responseContentType: string | null; responseBody: unknown; setsCookies: string[]; auth: TraceAuth[]; login: boolean;
}
export interface Trace { version: 1; origin: string; startedAt: string; stoppedAt: string; calls: TraceCall[] }

/** One request as the recorder saw it, real values included. Never written anywhere as it is. */
export interface RawCall {
  method: string; url: string; kind: TraceKind;
  /** Request headers as sent (lower-case names), Cookie included when Chrome reported it. */
  headers: Record<string, string>;
  postData?: string;
  /** 0: no answer (failed, or still waiting at stop). */
  status: number;
  responseHeaders: Record<string, string>;
  /** `name=value` of each Set-Cookie line the answer carried. */
  setCookies: Array<{ name: string; value: string }>;
  mimeType?: string;
  /** The answer, parsed when it was JSON (else its text when textual), already cut to the trace's array and depth limits. */
  body?: unknown;
  /** Every string in the whole answer (before cutting) with its JSON path: where a later credential may have come from. */
  leaves?: Map<string, string>;
}

/** Where a credential value was found in page storage when the recorder first saw it. */
export type StorageHit = { storage: 'localStorage' | 'sessionStorage'; key: string };

// ── first party ──

/** Two-label suffixes under which a name is registered one label further down (example.co.uk), and hosting suffixes where each
 * customer's subdomain is its own site (acme.vercel.app). Not the whole public suffix list: the common cases a vendor app uses. */
const MULTI_SUFFIX = /^(?:(?:co|com|net|org|gov|edu|ac|or|ne|go|gob|nic|ltd|plc|sch|mil)\.[a-z]{2})$/;
const HOSTED = new Set(['vercel.app', 'netlify.app', 'herokuapp.com', 'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'web.app', 'firebaseapp.com', 'appspot.com',
  'azurewebsites.net', 'cloudfront.net', 'amazonaws.com', 'onrender.com', 'fly.dev', 'up.railway.app', 'glitch.me', 'repl.co', 'ngrok.io', 'ngrok-free.app', 'clikdeploy.app']);

/** The registrable part of a host name: app.vendor.com and api.vendor.com are both vendor.com. An IP address or a one-label name
 * (localhost) is itself. */
export function registrableDomain(host: string): string {
  const name = host.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  if (/^[\d.]+$/.test(name) || name.includes(':')) return name;
  const labels = name.split('.');
  if (labels.length <= 2) return name;
  const lastTwo = labels.slice(-2).join('.');
  const lastThree = labels.slice(-3).join('.');
  if (HOSTED.has(lastThree) && labels.length > 3) return labels.slice(-4).join('.');
  if (HOSTED.has(lastTwo) || MULTI_SUFFIX.test(lastTwo)) return lastThree;
  return lastTwo;
}

export function isFirstParty(origin: string, url: string): boolean {
  try { return registrableDomain(new URL(origin).hostname) === registrableDomain(new URL(url).hostname); } catch { return false; } // fallback-ok: an address that does not parse is no site's
}

/** A call the app makes to its own backend: on the page's site, or on another site with a credential a backend takes: an Authorization
 * header, a header named for a key or token, or a publishable key (Firebase's ?key=AIza…). A Supabase or Firebase app reads its data
 * from the provider's host that way. A tracker's ids ride in the query (Google Analytics' gtm) or in headers of other names
 * (x-browser-validation), so trackers, sign-in providers and CDNs stay out. */
export function isAppCall(origin: string, call: Pick<RawCall, 'headers' | 'url'> & { postData?: string }): boolean {
  if (isFirstParty(origin, call.url)) return true;
  if (credentialsOf(call).some(credential => publishableKey(credential.value) || (credential.in === 'header' && secretName(credential.name)))) return true;
  // A sign-in sent to another site (Cognito's cognito-idp, an auth API on its own domain) carries the password, and its answer
  // holds the token the app's reads send: without it a recording shows the token but never where it came from (stralign, 2026-12-01).
  return !!call.postData && hasPasswordField(requestBodyValue(call.postData, contentTypeOf(call.headers)));
}

/** Addresses of files, not API calls: a fetch() of a script, a stylesheet, a picture or a font. */
export function isStaticAsset(url: string, mimeType?: string): boolean {
  if (mimeType && /^(?:image|font|video|audio)\/|^text\/css|javascript|wasm/.test(mimeType)) return true;
  try { return /\.(?:js|mjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|wasm)$/i.test(new URL(url).pathname); } catch { return false; } // fallback-ok: an address that does not parse is not a file's
}

/** Calls that count as one for the per-call cap: the method, the address without its query values, and the query's names. */
export function callShape(method: string, url: string): string {
  try {
    const u = new URL(url);
    return `${method.toUpperCase()} ${u.origin}${u.pathname}?${[...new Set(u.searchParams.keys())].sort().join('&')}`;
  } catch { return `${method.toUpperCase()} ${url}`; }
}

// ── what is a secret ──

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JWT = /^eyJ[\w-]+\.[\w-]+\.[\w-]*$/;
/** A name that says the value is a credential: a header, a query parameter, a JSON key or a form field. */
const SECRET_NAME = /pass(?:word|wd|phrase)?$|^pwd$|secret|token|api[-_]?key|apikey|access[-_]?key|private[-_]?key|^key$|[-_]key$|auth(?!ors?(?:$|[-_]))|session|^sid$|sessid|signature|^sig$|csrf|xsrf|cookie|credential|^otp$|^code$|^pin$|jwt|bearer/i;
/** A password-like form or JSON field: a request carrying one is a sign-in. */
const PASSWORD_NAME = /pass(?:word|wd|phrase)?$|^pwd$/i;
/** Header names that carry nothing secret even when the value looks random. */
const PLAIN_HEADER = /^(?:accept|accept-encoding|accept-language|content-type|content-length|user-agent|referer|origin|host|connection|cache-control|pragma|priority|dnt|te|if-none-match|if-modified-since|upgrade-insecure-requests|traceparent|tracestate|baggage|sentry-trace|x-request-id|x-correlation-id|x-amzn-trace-id|x-b3-[\w-]+|x-client-trace-id|x-requested-with|sec-[\w-]+|x-browser-[\w-]+|x-client-data)$/i;
/** Cookies that track or gate bots, not sign-ins. */
const TRACKING_COOKIE = /^(?:_ga|_gid|_gat|_fbp|_fbc|_gcl|__utm|ajs_|amplitude|mp_|_hj|intercom-|optimizely|_clck|_clsk|_uet|ln_or|__cf_bm|cf_clearance|_cfuvid|__stripe_m|__stripe_s|OptanonConsent|OptanonAlertBoxClosed|_dd_s|_pk_|_tt_|__hs|hubspotutk|partnero_|_rdt_|_scid|_ttp|__kla_id|_lr_|ph_|crisp-|_vwo|_vis_opt|__q_state|__zlcmid|_tccl_|__adroll|_mkto_trk|_li_|li_|bcookie|bscookie|lidc|__ssid|_reb2b|_sp_|_parsely|AMP_|_twpid|_lfa)/i;
const SESSION_COOKIE = /sess|sid$|^sid|auth|token|jwt|login|remember|csrf|xsrf|identity|access|refresh|account|user[-_]?id|^id$|^_?session/i;

/** A value that looks like a credential wherever it sits: a JWT, a PEM block, or a long random token (not a UUID, which is an id). */
export function secretLooking(value: string): boolean {
  const v = value.trim();
  if (v.length < 16 || UUID.test(v)) return false;
  if (JWT.test(v) || v.includes('-----BEGIN')) return true;
  return v.length >= 24 && keyShaped(v);
}

/** A record's id (a Mongo ObjectId, a hex or dashed UUID, a number): random-looking, but the account's data, not a credential. In a URL path
 * or under a name that does not say secret it is kept: hidden, 99 of 232 recordings lost the address of their reads to `/[secret]/`
 * (mainstack's /businesses/<ObjectId>/store, 2026-12-01). */
export const idShaped = (value: string): boolean => /^[0-9a-f]{12,40}$/i.test(value) || UUID.test(value) || /^\d+$/.test(value);

/** A form field's own name: a bracketed one (Rails/PHP `user[password]`, facturenet 2026-12-01) is judged by its last part. */
const leafName = (name: string): string => name.replace(/^.*\[([^\]]+)\]$/, '$1');
export const secretName = (name: string): boolean => SECRET_NAME.test(name) || SECRET_NAME.test(leafName(name));

// ── credentials a request carries ──

/** A key the app ships to every visitor in its own JavaScript, so not a secret: a Supabase project's anon key (a JWT whose role is
 * anon) or publishable key, and a Google/Firebase web API key. A user's session token (role authenticated) is never one. */
export function publishableKey(value: string): boolean {
  const v = value.trim();
  if (/^sb_publishable_[\w-]{8,}$/.test(v) || /^AIza[\w-]{35}$/.test(v)) return true;
  if (!JWT.test(v)) return false;
  try { return (JSON.parse(Buffer.from(v.split('.')[1]!, 'base64url').toString('utf8')) as { role?: unknown }).role === 'anon'; } catch { return false; } // fallback-ok: a token that does not decode is not a publishable key
}

export interface Credential { in: TraceAuth['in']; name: string; scheme: TraceAuth['scheme']; value: string }

export function parseCookies(header: string | undefined): Array<{ name: string; value: string }> {
  if (!header) return [];
  return header.split(/;\s*/).map(part => { const at = part.indexOf('='); return at > 0 ? { name: part.slice(0, at).trim(), value: part.slice(at + 1).trim() } : undefined; })
    .filter((item): item is { name: string; value: string } => Boolean(item?.name));
}

/** The `name=value` of each Set-Cookie line (CDP joins several with newlines). */
export function parseSetCookies(header: string | undefined): Array<{ name: string; value: string }> {
  if (!header) return [];
  return header.split('\n').map(line => line.split(';')[0]!.trim()).map(pair => { const at = pair.indexOf('='); return at > 0 ? { name: pair.slice(0, at).trim(), value: pair.slice(at + 1).trim() } : undefined; })
    .filter((item): item is { name: string; value: string } => Boolean(item?.name));
}

/** The credentials one request carries: its Authorization header, any header named or shaped like a secret, its session-like cookies
 * and its token-like query parameters. Each with the real value, for comparison only. */
export function credentialsOf(call: Pick<RawCall, 'headers' | 'url'>): Credential[] {
  const out: Credential[] = [];
  for (const [name, raw] of Object.entries(call.headers)) {
    const lower = name.toLowerCase();
    if (lower === 'cookie' || lower.startsWith(':') || !raw) continue;
    if (lower === 'authorization' || lower === 'proxy-authorization') {
      const match = /^(\w+)\s+(.+)$/.exec(raw.trim());
      const word = match?.[1]!.toLowerCase();
      const scheme = word === 'bearer' ? 'bearer' : word === 'basic' ? 'basic' : word === 'token' ? 'token' : null;
      out.push({ in: 'header', name: canonicalHeader(name), scheme, value: scheme ? match![2]!.trim() : raw.trim() });
      continue;
    }
    if (PLAIN_HEADER.test(lower)) continue;
    if (secretName(lower) || secretLooking(raw)) out.push({ in: 'header', name: canonicalHeader(name), scheme: null, value: raw.trim() });
  }
  for (const cookie of parseCookies(call.headers['cookie'])) {
    if (!cookie.value || TRACKING_COOKIE.test(cookie.name)) continue;
    if (SESSION_COOKIE.test(cookie.name) || secretLooking(decodeSafe(cookie.value))) out.push({ in: 'cookie', name: cookie.name, scheme: null, value: cookie.value });
  }
  try {
    for (const [name, value] of new URL(call.url).searchParams) {
      if (value && (secretName(name) || secretLooking(value))) out.push({ in: 'query', name, scheme: null, value });
    }
  } catch { /* fail-open-ok: not a URL, no query */ }
  return out;
}

const canonicalHeader = (name: string): string => name.toLowerCase() === 'authorization' ? 'Authorization' : name.toLowerCase();
const decodeSafe = (value: string): string => { try { return decodeURIComponent(value); } catch { return value; } }; // fallback-ok: not percent-encoded: as written

/** Every string in a JSON value with its path (`data.access_token`, `items.0.key`), first occurrence of each value kept. */
export function stringLeaves(value: unknown, limit = 5_000): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (node: unknown, path: string, depth: number): void => {
    if (out.size >= limit || depth > 32) return;
    if (typeof node === 'string') { if (node.length >= 6 && !out.has(node)) out.set(node, path); return; }
    if (typeof node === 'number' && String(node).length >= 6) { const text = String(node); if (!out.has(text)) out.set(text, path); return; }
    if (Array.isArray(node)) { node.forEach((item, index) => walk(item, path ? `${path}.${index}` : String(index), depth + 1)); return; }
    if (node && typeof node === 'object') for (const [key, inner] of Object.entries(node as Record<string, unknown>)) walk(inner, path ? `${path}.${key}` : key, depth + 1);
  };
  walk(value, '', 0);
  return out;
}

// ── bodies ──

/** An answer cut to what a trace shows: arrays to their first `items` elements, nothing deeper than `depth`. */
export function trimJson(value: unknown, depth = RESPONSE_DEPTH, items = RESPONSE_ITEMS, maxString = 2_000): unknown {
  if (typeof value === 'string') return value.length > maxString ? `${value.slice(0, maxString)}…` : value;
  if (Array.isArray(value)) return depth <= 0 ? [] : value.slice(0, items).map(item => trimJson(item, depth - 1, items, maxString));
  if (value && typeof value === 'object') {
    if (depth <= 0) return {};
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, inner]) => [key, trimJson(inner, depth - 1, items, maxString)]));
  }
  return value;
}

/** Hides credentials in a JSON value: a secret-named field, a known credential value (or one containing it), and a secret-looking
 * string, each become "[secret]". */
export function scrubJson(value: unknown, known: ReadonlySet<string>, name = ''): unknown {
  const hidden = Boolean(name) && secretName(name);
  if (typeof value === 'string') return hidden ? SECRET : scrubText(value, known);
  if (typeof value === 'number') return hidden && secretNumber(name, value) ? SECRET : value;
  if (Array.isArray(value)) return value.map(item => scrubJson(item, known, name));
  if (value && typeof value === 'object') {
    // A named field's value is judged by the field's own name: {id: 'password', value: '…'} hides its value as a password field does.
    const field = fieldNameOf(value);
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, inner]) => [key, field !== undefined && key === 'value' ? scrubJson(inner, known, hidden ? name : field) : scrubKey(key, inner, known, hidden ? name : '')]));
  }
  return value;
}

/** A form sent as a list of named fields (SuperTokens' formFields: [{id: 'password', value}], digs 2026-12-01): an entry names
 * itself by id/name/key/field beside its value. */
export function fieldNameOf(item: unknown): string | undefined {
  if (!item || typeof item !== 'object' || Array.isArray(item) || !('value' in item)) return undefined;
  const record = item as Record<string, unknown>;
  const key = ['id', 'name', 'key', 'field'].find(k => typeof record[k] === 'string');
  return key ? record[key] as string : undefined;
}

/** Numeric credentials are PINs, codes and passwords. A signature, token or session is an opaque string, so a small integer under
 * such a name is a count or a version (a "Signature" table's row count), and hiding it made a login body look like it carried a
 * value a connection cannot supply. A long number under any secret name stays hidden. */
const NUMERIC_SECRET = /pass(?:word|wd|phrase)?$|^pwd$|^otp$|^code$|^pin$|secret/i;
const secretNumber = (name: string, value: number): boolean =>
  NUMERIC_SECRET.test(name) || NUMERIC_SECRET.test(leafName(name)) || !Number.isInteger(value) || Math.abs(value) >= 1000;

/** Names that say what a token is, not what it holds: their value stays even under a secret-named field. */
const DESCRIPTIVE = /^(?:token_type|expires_in|expires_at|expiry|scope|auth_type|authenticated|session_expires_at|has_password|password_set|created_at|updated_at)$/i;

/** A field under a secret-named one keeps its shape (an object of tokens is walked) but every value in it is hidden. */
function scrubKey(key: string, value: unknown, known: ReadonlySet<string>, secretParent: string): unknown {
  if (DESCRIPTIVE.test(key)) return scrubJson(value, known);
  return scrubJson(value, known, secretParent || key);
}

/** A string with known credentials (and their URL-encoded forms) hidden; a string that looks like a secret is hidden whole. */
export function scrubText(text: string, known: ReadonlySet<string>): string {
  if (secretLooking(text) && !idShaped(text)) return SECRET;
  let out = text;
  for (const value of [...known].sort((a, b) => b.length - a.length)) {
    for (const form of new Set([value, encodeURIComponent(value)])) if (form.length >= 6 && out.includes(form)) out = out.split(form).join(SECRET);
  }
  return out;
}

/** A body fitted under `bytes` of JSON: long strings shortened first, then depth taken off, then arrays cut further. */
export function fitJson(value: unknown, bytes: number): unknown {
  const size = (v: unknown): number => Buffer.byteLength(JSON.stringify(v) ?? 'null');
  if (size(value) <= bytes) return value;
  for (const maxString of [500, 120]) { const cut = trimJson(value, 64, 1_000, maxString); if (size(cut) <= bytes) return cut; }
  for (let depth = RESPONSE_DEPTH; depth >= 1; depth--) for (const items of [3, 1]) { const cut = trimJson(value, depth, items, 120); if (size(cut) <= bytes) return cut; }
  return typeof value === 'string' ? value.slice(0, Math.max(0, bytes - 3)) : null;
}

const contentTypeOf = (headers: Record<string, string>): string | null => {
  const raw = Object.entries(headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
  return raw ? raw.split(';')[0]!.trim().toLowerCase() || null : null;
};

/** The text fields of a multipart/form-data body, by the boundary its first line names; a file part is left out. Undefined when the body
 * is not one (no boundary line, or a part without a name). */
export function multipartFields(postData: string): Record<string, string | string[]> | undefined {
  const boundary = /^--([^\r\n]{1,200})\r?\n/.exec(postData)?.[1];
  if (!boundary) return undefined;
  const out: Record<string, string | string[]> = {};
  for (const part of postData.split(`--${boundary}`).slice(1)) {
    if (/^--\s*$/.test(part) || !part.trim()) continue;
    const split = /\r?\n\r?\n/.exec(part);
    if (!split) return undefined;
    const head = part.slice(0, split.index);
    const name = /\bname="([^"]*)"/i.exec(head)?.[1];
    if (name === undefined) return undefined;
    if (/\bfilename=/i.test(head)) continue;
    const value = part.slice(split.index + split[0].length).replace(/\r?\n$/, '');
    const had = out[name];
    out[name] = had === undefined ? value : Array.isArray(had) ? [...had, value] : [had, value];
  }
  return out;
}

/** The request body as a JSON value: parsed JSON, a form (a multipart one's text fields too) as an object, other text as a string;
 * binary as null. */
export function requestBodyValue(postData: string | undefined, contentType: string | null): unknown {
  if (!postData) return null;
  if (contentType?.includes('json') || (!contentType && /^\s*[{[]/.test(postData))) { try { return JSON.parse(postData) as unknown; } catch { /* fail-open-ok: shown as text */ } }
  if (contentType === 'application/x-www-form-urlencoded') {
    const out: Record<string, string | string[]> = {};
    for (const [key, value] of new URLSearchParams(postData)) { const had = out[key]; out[key] = had === undefined ? value : Array.isArray(had) ? [...had, value] : [had, value]; }
    return out;
  }
  if (contentType?.startsWith('multipart/')) return multipartFields(postData) ?? null;
  if (/[\u0000-\u0008\u000e-\u001f]/.test(postData.slice(0, 512))) return null;
  return postData;
}

/** Whether a request body carries a password-like field (a JSON key or form field at any depth). */
export function hasPasswordField(body: unknown): boolean {
  if (Array.isArray(body)) return body.some(hasPasswordField);
  if (body && typeof body === 'object') {
    const field = fieldNameOf(body);
    const value = (body as Record<string, unknown>).value;
    if (field !== undefined && PASSWORD_NAME.test(leafName(field)) && value !== '' && value !== null) return true;
    return Object.entries(body as Record<string, unknown>).some(([key, inner]) => (PASSWORD_NAME.test(leafName(key)) && inner !== '' && inner !== null) || hasPasswordField(inner));
  }
  return false;
}

/** The address with each query value kept, unless its name or shape says secret, or it is a known credential. A publishable key
 * (Firebase's ?key=AIza…) is public and kept as is: the app's login and reads need it. */
export function traceUrl(raw: string, known: ReadonlySet<string>): string {
  try {
    const u = new URL(raw);
    // Only a web address is rebuilt from its origin and path: data:, blob: and app schemes have the origin "null" or another
    // address's, and rebuilt they would no longer be one (ezycommunity's stop failed on "Invalid URL").
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return `${u.protocol}…`;
    u.username = ''; u.password = '';
    const pairs = [...u.searchParams].map(([name, value]) => [name, !publishableKey(value) && (secretName(name) || (secretLooking(value) && !idShaped(value)) || known.has(value)) ? SECRET : value] as const);
    const query = pairs.length ? `?${pairs.map(([name, value]) => `${encodeURIComponent(name)}=${value === SECRET ? SECRET : encodeURIComponent(value)}`).join('&')}` : '';
    // A credential in the path itself (a webhook token, /share/<token>) goes too.
    const pathname = u.pathname.split('/').map(part => { const plain = decodeSafe(part); return known.has(plain) || (secretLooking(plain) && !idShaped(plain)) ? SECRET : part; }).join('/');
    return `${u.origin}${pathname}${query}`;
  } catch { return raw.slice(0, 500); }
}

/** Every request header name, with its value only when it is plainly not a secret. */
export function traceHeaders(headers: Record<string, string>, known: ReadonlySet<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers).sort(([a], [b]) => a.localeCompare(b))) {
    const lower = name.toLowerCase();
    if (lower.startsWith(':')) continue;
    const plain = PLAIN_HEADER.test(lower) && lower !== 'referer';
    if (!plain && (secretName(lower) || (secretLooking(value) && !idShaped(value)))) { out[lower] = SECRET; continue; }
    out[lower] = lower === 'referer' ? traceUrl(value, known) : scrubText(value, known);
  }
  return out;
}

// ── the trace ──

export interface TraceInput {
  origin: string; startedAt: Date; stoppedAt: Date; calls: readonly RawCall[];
  /** Where each credential value was found in page storage, read by the recorder when the value was first seen. */
  storage: ReadonlyMap<string, StorageHit>;
  /** Keep calls to other sites too (the one-call `network` action shows everything the page did). */
  allParties?: boolean;
}

/** Builds the trace. Calls are expected in the order they were sent; third-party calls are dropped (unless allParties), then the
 * per-shape and total caps apply. Credential sources point at the index of a call in this trace. */
export function buildTrace(input: TraceInput): Trace {
  const counts = new Map<string, number>();
  const kept: RawCall[] = [];
  for (const call of input.calls) {
    if (!input.allParties && !isAppCall(input.origin, call)) continue;
    if (isStaticAsset(call.url, call.mimeType)) continue;
    const shape = callShape(call.method, call.url);
    const seen = counts.get(shape) ?? 0;
    if (seen >= MAX_SAME_CALL || kept.length >= MAX_TRACE_CALLS) continue;
    counts.set(shape, seen + 1);
    kept.push(call);
  }

  // Credentials first, with their sources: what they are decides what else must be hidden.
  const known = new Set<string>();
  const login = kept.map(() => false);
  const auths = kept.map((call, index) => credentialsOf(call).map(credential => {
    const publishable = credential.in !== 'cookie' && publishableKey(credential.value);
    // A plain word (SuperTokens' st-auth-mode: "cookie") names a mode, not a secret: hiding it everywhere hid real words too.
    // An id the app sends back (x-business-id: an ObjectId) is kept with its source, but not hidden: the same id names the reads' paths.
    const id = idShaped(credential.value) && !secretName(credential.name);
    if (!publishable && !id && !PLAIN_WORD.test(credential.value)) known.add(credential.value);
    if (credential.in === 'header' && credential.scheme === 'basic') { try { for (const part of Buffer.from(credential.value, 'base64').toString('utf8').split(':')) if (part.length >= 4) known.add(part); } catch { /* fail-open-ok: not base64 */ } }
    const from = sourceOf(credential, kept, index, input.storage);
    if (from && 'call' in from) login[from.call] = true;
    if (credential.in === 'cookie') {
      // The call whose answer set this very cookie value signed the session in.
      for (let j = index - 1; j >= 0; j--) if (kept[j]!.setCookies.some(set => set.name === credential.name && set.value === credential.value)) { login[j] = true; break; }
    }
    return { in: credential.in, name: credential.name, scheme: credential.scheme, from, ...(publishable ? { publishable: credential.value } : {}) } satisfies TraceAuth;
  }));
  for (const call of kept) for (const set of call.setCookies) if (set.value.length >= 6) known.add(set.value);

  const calls = kept.map((call, index): TraceCall => {
    const requestContentType = contentTypeOf(call.headers);
    const sent = requestBodyValue(call.postData, requestContentType);
    const responseContentType = call.mimeType ? call.mimeType.split(';')[0]!.trim().toLowerCase() || null : contentTypeOf(call.responseHeaders);
    return {
      method: call.method.toUpperCase(), url: traceUrl(call.url, known), status: call.status, resourceType: call.kind,
      firstParty: isFirstParty(input.origin, call.url),
      requestHeaders: traceHeaders(call.headers, known), requestContentType,
      requestBody: sent === null ? null : fitJson(scrubJson(sent, known), REQUEST_BODY_BYTES),
      responseContentType,
      responseBody: call.body === undefined || call.body === null ? null : fitJson(scrubJson(trimJson(call.body), known), RESPONSE_BODY_BYTES),
      setsCookies: [...new Set(call.setCookies.map(set => set.name))],
      auth: auths[index]!,
      login: login[index]! || hasPasswordField(sent),
    };
  });
  return { version: TRACE_VERSION, origin: input.origin, startedAt: input.startedAt.toISOString(), stoppedAt: input.stoppedAt.toISOString(), calls: calls.map(call => hideValues(call, known)) };
}

/** Where a credential came from: a path in an earlier kept answer (exact value first, then a string holding it), then page storage,
 * then a cookie (the credential is one, or its value is one the request also sent as a cookie or an earlier answer set). */
function sourceOf(credential: Credential, kept: readonly RawCall[], index: number, storage: ReadonlyMap<string, StorageHit>): AuthSource {
  const value = credential.value;
  for (let j = 0; j < index; j++) { const path = kept[j]!.leaves?.get(value); if (path !== undefined) return { call: j, path }; }
  if (value.length >= 12) {
    for (let j = 0; j < index; j++) for (const [leaf, path] of kept[j]!.leaves ?? []) if (leaf.length > value.length && leaf.includes(value)) return { call: j, path };
  }
  const stored = storage.get(value);
  if (stored) return { ...stored };
  if (credential.in === 'cookie') return { cookie: credential.name };
  const sentCookie = parseCookies(kept[index]!.headers['cookie']).find(cookie => cookie.value === value || decodeSafe(cookie.value) === value);
  if (sentCookie) return { cookie: sentCookie.name };
  for (let j = index - 1; j >= 0; j--) { const set = kept[j]!.setCookies.find(item => item.value === value || decodeSafe(item.value) === value); if (set) return { cookie: set.name }; }
  return null;
}

const PLAIN_WORD = /^[a-z]{1,15}$/i;

/** The last guard over each call's values (address, headers, bodies): its structure (a credential's in, name and source path, the
 * method, the cookie names) is not a value, and a credential that equals one of those words must not rewrite it (assignx, digs:
 * every auth `in: "cookie"` became "[secret]", 2026-11-30). */
const hideValues = (call: TraceCall, known: ReadonlySet<string>): TraceCall => ({
  ...call, url: hideKnown(call.url, known), requestHeaders: hideKnown(call.requestHeaders, known),
  requestBody: hideKnown(call.requestBody, known), responseBody: hideKnown(call.responseBody, known),
});

/** No known credential survives anywhere in a value's strings, whatever field it ended up in. */
function hideKnown<T>(value: T, known: ReadonlySet<string>): T {
  const long = new Set([...known].filter(item => item.length >= 6));
  if (!long.size) return value;
  const walk = (node: unknown): unknown => {
    if (typeof node === 'string') { let out = node; for (const item of long) for (const form of new Set([item, encodeURIComponent(item)])) if (out.includes(form)) out = out.split(form).join(SECRET); return out; }
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([key, inner]) => [key, walk(inner)]));
    return node;
  };
  return walk(value) as T;
}
