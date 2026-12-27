/**
 * Slim Gateway sign-in for ClikCode.
 *
 * Performs the same browser OAuth login as commands/auth.ts `login` with
 * `--google` / `--github`: the Gate PKCE device flow (init → open browser →
 * poll → verify the minted API key → persist it per API URL and in the
 * canonical auth file). It is reimplemented on `fetch` so the ClikCode bundle
 * does not drag in api/client.ts (axios, axios-retry), ui/prompts (inquirer),
 * utils/spinner (ora), or — through auth.ts's dynamic import — server-connect
 * and the whole self-host tree.
 *
 * Not supported here on purpose (deployment-CLI-only): email/password, pasted
 * API keys, `--return-url`, `--exchange`.
 */
import { createHash, randomBytes } from 'node:crypto';
import type Conf from 'conf';
import { isJsonDefaultMode } from '../../../cli/output-mode.js';
import { CLIKCODE_USER_AGENT } from '../../../version.js';
import { getApiUrl, saveGatewayAuth } from '../../../platform/gateway.js';
import { GATEWAY_LABEL } from '../../../session/route.js';
import { printLoginLink } from '../../../login/url.js';
import { sleep as sleepFor } from '../../../runtime/sleep.js';

type GatewayLoginProvider = 'google' | 'github';

interface GatewayLoginOptions {
  google?: boolean;
  github?: boolean;
}

interface GatewayLoginDeps {
  fetch?: typeof fetch;
  /** Puts the sign-in link in front of the person (a sign-in screen's show). Default: the plain terminal's (url.ts printLoginLink:
   * opened in the browser here when they are at this computer, else copied to the terminal's clipboard, and said which). */
  showLink?: (url: string) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  pollIntervalMs?: number;
  timeoutMs?: number;
}

const REQUEST_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 2_000;
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000;

class GatewayHttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
    this.name = 'GatewayHttpError';
  }
}

async function requestJson(
  fetchImpl: typeof fetch,
  url: string,
  init: { method: 'GET' | 'POST'; body?: unknown; bearer?: string }
): Promise<any> {
  const response = await fetchImpl(url, {
    method: init.method,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': CLIKCODE_USER_AGENT,
      ...(init.bearer ? { Authorization: `Bearer ${init.bearer}` } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let payload: any = null;
  try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
  if (!response.ok) {
    const detail = payload?.error?.message ?? payload?.error ?? payload?.message;
    throw new GatewayHttpError(
      typeof detail === 'string' && detail ? detail : `ClikDeploy Gateway request failed with HTTP ${response.status}`,
      response.status
    );
  }
  return payload;
}

/** Same unwrapping as ApiClient.extractUserFromAuthResponse. */
function extractUser(payload: any): { email?: string } | null {
  const data = payload?.data;
  if (data && typeof data === 'object' && 'user' in data && data.user) return data.user;
  return payload?.user ?? data ?? null;
}

/** A poll or verify that failed for a reason that may pass: no answer, a server error, or rate limiting.
 * Anything else (a 400, a 404: the flow is unknown, the Gateway has no such endpoint) never will, and
 * polling on would only wait out the five minutes before saying so. */
function retryable(error: unknown): boolean {
  if (!(error instanceof GatewayHttpError)) return true;
  return error.status >= 500 || error.status === 429 || error.status === 408;
}

/**
 * Run the OAuth device flow and store the resulting Gateway credential.
 * Resolves with the signed-in user; a failure throws, for the command's error
 * handler (JSON mode included) or the TUI that started it.
 */
export async function gatewayLogin(
  config: Conf,
  options: GatewayLoginOptions = {},
  deps: GatewayLoginDeps = {}
): Promise<{ email?: string }> {
  const provider: GatewayLoginProvider = options.github ? 'github' : 'google';
  const log = deps.log ?? ((line: string) => { if (!isJsonDefaultMode()) console.log(line); });
  try {
    const user = await runDeviceFlow(config, provider, { ...deps, log });
    log(`\nLogged in as ${user.email ?? 'unknown'}`);
    log('Authentication saved securely.\n');
    return user;
  } catch (error) {
    if (error instanceof GatewayHttpError && error.status === 401) {
      error.message += ' (CLIKCODE_GATEWAY_URL must point to the same platform you signed in to)';
    }
    throw error;
  }
}

async function runDeviceFlow(
  config: Conf,
  provider: GatewayLoginProvider,
  deps: GatewayLoginDeps & { log: (line: string) => void }
): Promise<{ email?: string }> {
  const fetchImpl = deps.fetch ?? fetch;
  const sleep = deps.sleep ?? sleepFor;
  const now = deps.now ?? Date.now;
  const baseUrl = getApiUrl(config).replace(/\/$/, '');

  // PKCE: the server only ever sees the SHA-256; the verifier stays in this
  // process and is what the poll must present, so a leaked flowId is worthless.
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  const initResponse = await requestJson(fetchImpl, `${baseUrl}/api/gate/auth/device/init`, {
    method: 'POST',
    body: { provider, codeChallenge, codeChallengeMethod: 'S256' },
  });
  const initPayload = initResponse?.data ?? initResponse;
  const flowId = String(initPayload?.flowId || '');
  const authUrl = String(initPayload?.authUrl || '');
  if (!flowId || !authUrl) throw new Error('Failed to start auth flow');

  // The link goes where the person is, as every sign-in's does. In JSON mode stdout is the result's: the link goes to stderr.
  (deps.showLink ?? ((url: string) => { void printLoginLink(GATEWAY_LABEL, { url }, (text) => (isJsonDefaultMode() ? process.stderr : process.stdout).write(text)); }))(authUrl);
  deps.log('Waiting for authentication...');

  const deadline = now() + (deps.timeoutMs ?? LOGIN_TIMEOUT_MS);
  while (now() < deadline) {
    await sleep(deps.pollIntervalMs ?? POLL_INTERVAL_MS);
    let poll: any;
    try {
      // A body, not a query string: the verifier must not land in access logs.
      poll = await requestJson(fetchImpl, `${baseUrl}/api/gate/auth/device/poll`, {
        method: 'POST',
        body: { flowId, codeVerifier },
      });
    } catch (error) {
      if (!retryable(error)) throw error;
      continue; // no answer, or the server is struggling: poll again
    }
    const status = String(poll?.status || 'pending');
    if (status === 'expired') {
      throw Object.assign(new Error('Authentication session expired. Run the login command again.'), { code: 'AUTH_EXPIRED' });
    }
    const apiKey = poll?.data?.apiKey ?? poll?.apiKey;
    if (status === 'complete' && apiKey) {
      let user: { email?: string } | null;
      try {
        user = extractUser(await requestJson(fetchImpl, `${baseUrl}/api/gate/auth/me`, { method: 'GET', bearer: String(apiKey) }));
      } catch (error) {
        if (!retryable(error)) throw error;
        continue; // the verify is tried again on the next poll
      }
      if (!user) throw new Error('Authentication verification returned no user');
      saveGatewayAuth(config, String(apiKey), user);
      return user;
    }
  }
  throw new Error('Authentication timed out. Run the login command again.');
}
