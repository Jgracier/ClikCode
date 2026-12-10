/** One HTTPS request with a vault token as its Bearer credential, to the one site the token was made for.
 *
 * A token made by `clikcode computer token generate` is pinned to its https origin when it is made; it is sent nowhere else, and never
 * shown. Used by `clikcode computer token call` and by a destination that delivers a captured key as a request made with such a token
 * (secret-destinations.ts `request`), so a key can reach a service under the service's own credential for this computer rather than
 * the signed-in person's. */
import { namedSecretInfo, pinnedToken } from './credential-vault.js';
import { registerSecret, scrubSecrets } from './secret-scrubber.js';

export type TokenRequest = { path: string; method?: string; headers?: readonly string[] | Readonly<Record<string, string>>; body?: string; timeoutMs?: number; signal?: AbortSignal };
export type TokenAnswer = { status: number; contentType: string; body: string };

const METHODS = /^(GET|POST|PUT|PATCH|DELETE)$/;

/** Throws, in words, when the token is not one made here for one https site, or the request would leave that site. */
export async function tokenRequest(stateDir: string, name: string, request: TokenRequest): Promise<TokenAnswer> {
  const info = (await namedSecretInfo(stateDir)).find(item => item.name === name);
  if (!info) throw new Error(`No saved token named "${name}".`);
  // Only a token made here for one site, sent only to the origin pinned when it was made. The record's url and vendor tag are not
  // trusted: a later setSecretUrl, a merge from another computer or any save of a secret can change them.
  const pinned = await pinnedToken(stateDir, name);
  if (!pinned) throw new Error(`"${name}" was not made by \`clikcode computer secrets generate\` on this computer (or was changed since); only such a token can be used this way.`);
  if (info.meta?.url && info.meta.url !== pinned.origin) throw new Error(`The site recorded for "${name}" (${info.meta.url}) is not the one it was made for (${pinned.origin}); it is not sent.`);
  let base: URL;
  try { base = new URL(pinned.origin); } catch { throw new Error(`The site recorded for "${name}" is not an address.`); }
  if (base.protocol !== 'https:') throw new Error(`The site recorded for "${name}" is not https.`);
  if (!request.path.startsWith('/') || request.path.startsWith('//')) throw new Error('The path is a path on that site, starting with one /.');
  const target = new URL(request.path, base.origin);
  if (target.origin !== base.origin) throw new Error('The path must stay on the site the token belongs to.');
  const token = pinned.value;
  registerSecret(token);
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  const lines = Array.isArray(request.headers) ? request.headers as readonly string[] : Object.entries(request.headers ?? {}).map(([k, v]) => `${k}: ${v}`);
  for (const line of lines) {
    const at = line.indexOf(':');
    if (at < 1) throw new Error('A header is name: value');
    const key = line.slice(0, at).trim().toLowerCase();
    if (key === 'authorization' || key === 'host' || key === 'cookie') throw new Error(`A header may not set ${key}.`);
    headers[key] = line.slice(at + 1).trim();
  }
  const method = (request.method ?? (request.body !== undefined ? 'POST' : 'GET')).toUpperCase();
  if (!METHODS.test(method)) throw new Error('The method is GET, POST, PUT, PATCH or DELETE.');
  const timeout = AbortSignal.timeout(request.timeoutMs ?? 90_000);
  const response = await fetch(target, { method, headers, ...(request.body !== undefined ? { body: request.body } : {}), signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout });
  return { status: response.status, contentType: response.headers.get('content-type') ?? '', body: scrubSecrets(await response.text()) };
}
