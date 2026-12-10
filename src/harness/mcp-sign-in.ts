/** Whether a remote MCP server needs a browser sign-in before it answers,
 * shown beside the servers recorded for ClikCode's own agent.
 *
 * The answer comes from the server itself: an unauthenticated MCP request
 * (POST initialize) answered 401/403 with a `WWW-Authenticate` challenge is
 * the MCP authorization spec's "sign in first". A 200 that merely ADVERTISES
 * optional OAuth is not -- Context7 does exactly that, answering 200 with a
 * WWW-Authenticate header and a published protected-resource document.
 *
 * A server that cannot be reached is 'unknown', not 'open'.
 *
 * Cached by URL (the server's identity) with a clock, since it is a remote
 * server's answer and nothing local changes when it does. An unknown is never
 * cached: the next turn asks again. */
import { quiet } from '../runtime/lifecycle-log.js';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFile } from '../session/store/files.js';
import { isRemoteTarget, type McpServerEntry } from './mcp-registry.js';

type McpSignInAnswer = 'sign-in' | 'open' | 'unknown';

const CACHE_FILE = 'mcp-sign-in.json';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const PROBE_TIMEOUT_MS = 4_000;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** A header that carries the caller's own credential. An entry sending one is
 * signed in already, as far as a browser is concerned. */
export function carriesCredentials(headers: Readonly<Record<string, string>> | undefined): boolean {
  return Object.entries(headers ?? {}).some(([name, value]) =>
    value.trim() !== '' && /^(authorization|proxy-authorization|cookie)$|api[-_]?key|token|secret|auth/i.test(name));
}

/** The answer one HTTP response gives. Pure, so the rule is testable without
 * a server. */
export function signInFromResponse(status: number, wwwAuthenticate: string | null): Exclude<McpSignInAnswer, 'unknown'> {
  return (status === 401 || status === 403) && !!wwwAuthenticate?.trim() ? 'sign-in' : 'open';
}

/** The server's answer to the first thing every MCP client asks, sent without a credential: its
 * status and its `WWW-Authenticate` challenge. The one probe for "does this server want a
 * sign-in" -- provisioning (probeRemoteMcp) and the sign-in itself (agent/mcp/oauth.ts) both ask
 * it. `headers` are the entry's own (an API key it already sends). */
export async function mcpChallenge(url: string, options: {
  headers?: Readonly<Record<string, string>>; fetchImpl?: Fetch; timeoutMs?: number; clientName?: string;
} = {}): Promise<{ status: number; challenge: string | null }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const ask = async (init: RequestInit): Promise<{ status: number; challenge: string | null }> => {
    const response = await fetchImpl(url, { ...init, redirect: 'follow', signal: AbortSignal.timeout(options.timeoutMs ?? PROBE_TIMEOUT_MS) });
    const result = { status: response.status, challenge: response.headers.get('www-authenticate') };
    await response.body?.cancel().catch(quiet('harness/mcp-sign-in'));
    return result;
  };
  const posted = await ask({
    method: 'POST',
    headers: { ...options.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: options.clientName ?? 'clikcode-sign-in-check', version: '1' } },
    }),
  });
  // An SSE-only server refuses a POST to its stream URL; its GET is the
  // request a client would make first.
  if (posted.status === 404 || posted.status === 405) return ask({ method: 'GET', headers: { ...options.headers, accept: 'text/event-stream' } });
  return posted;
}

/** Asks the server, unauthenticated, the first thing every MCP client asks. */
export async function probeRemoteMcp(url: string, fetchImpl: Fetch = fetch, timeoutMs = PROBE_TIMEOUT_MS): Promise<McpSignInAnswer> {
  try {
    const { status, challenge } = await mcpChallenge(url, { fetchImpl, timeoutMs });
    return signInFromResponse(status, challenge);
  } catch { /* fallback-ok: answers unknown, as it says */
    return 'unknown';
  }
}

type CacheRecord = Record<string, { answer: Exclude<McpSignInAnswer, 'unknown'>; at: number }>;

async function readCache(stateDir: string): Promise<CacheRecord> {
  try {
    const parsed: unknown = JSON.parse(await readFile(join(stateDir, 'cache', CACHE_FILE), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as CacheRecord : {};
  } catch { /* fallback-ok: a cache that cannot be read is empty: each server is asked */ return {}; }
}

interface SignInCheckOptions {
  stateDir: string;
  /** False when this vendor is given the server WITHOUT its headers (its
   * `mcp add` has no header flag), so the credential the entry carries never
   * reaches it. */
  headersReach?: boolean;
  probe?: (url: string) => Promise<McpSignInAnswer>;
  now?: number;
}

/** Whether `entry`, as this vendor would receive it, would ask for a sign-in.
 * A local (stdio) server never does. */
export async function mcpServerNeedsSignIn(entry: McpServerEntry, options: SignInCheckOptions): Promise<McpSignInAnswer> {
  if (!isRemoteTarget(entry.target)) return 'open';
  if (options.headersReach !== false && carriesCredentials(entry.headers)) return 'open';
  const now = options.now ?? Date.now();
  const cache = await readCache(options.stateDir);
  const hit = cache[entry.target];
  if (hit && now - hit.at < CACHE_TTL_MS && now >= hit.at) return hit.answer;
  const answer = await (options.probe ?? probeRemoteMcp)(entry.target);
  if (answer !== 'unknown') {
    const fresh = await readCache(options.stateDir);
    fresh[entry.target] = { answer, at: now };
    await mkdir(join(options.stateDir, 'cache'), { recursive: true });
    await atomicWriteFile(join(options.stateDir, 'cache', CACHE_FILE), `${JSON.stringify(fresh, null, 2)}\n`).catch(quiet('harness/mcp-sign-in'));
  }
  return answer;
}
