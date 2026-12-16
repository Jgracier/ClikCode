/** The account vault: this machine's secrets, kept on the person's ClikDeploy account, one way.
 *
 * The machine PUSHES entries up (`clikcode computer secrets --push`) and READS them back when a name is missing here (credential-vault.ts
 * readNamedSecret falls through to `readAccountSecret`). ClikDeploy never reads a machine: nothing here listens, and the platform has no way to
 * call in. Values go straight from the vault file to the platform over HTTPS and back into a caller's memory: never printed, never in a tool's
 * output, never written to a file (a read is held in memory for a minute so a run that injects one key several times asks once).
 *
 * Whose sign-in: this MACHINE's (`clikdeploy login`, whose key reaches the person's own vault; else ClikCode's Gateway sign-in if the platform
 * lets it), never the key a canvas turn handed a chat: that one belongs to a model's turn, and the platform refuses it the vault anyway. */
import { CLIKDEPLOY_CHAT_ENV, clikDeployConnectionCandidates, type ClikDeployConnection } from '../mcp/clikdeploy-session.js';
import { namedSecretInfo, readNamedSecret } from './credential-vault.js';
import { swallowed } from '../../runtime/lifecycle-log.js';

/** Entries sent per request: the platform takes 500, and a few hundred keep one request small. */
const BATCH = 200;
const REQUEST_MS = 15_000;
/** A read-through is on the path of whatever asked for a key: a slow account must not hold it. */
const READ_MS = 4_000;
/** A value read from the account is kept this long in memory only. */
const HELD_MS = 60_000;

export interface AccountEntry {
  name: string; owner?: string; vendor?: string; env?: string; url?: string; page?: string; aliases?: string[]; createdAt: string; rotatedAt?: string; pushedAt: string;
}
export interface PushResult { sent: number; added: number; updated: number; same: number; older: string[]; account: string }

/** Why the account could not be used, in words for the person (never a key or a value). */
export class AccountVaultError extends Error {
  constructor(message: string, readonly status?: number) { super(message); this.name = 'AccountVaultError'; }
}

/** This machine's sign-ins, best first. A chat's own key is never one. */
export function machineSignIns(env: NodeJS.ProcessEnv = process.env): ClikDeployConnection[] {
  return clikDeployConnectionCandidates({ ...env, [CLIKDEPLOY_CHAT_ENV]: undefined });
}

async function call(connection: ClikDeployConnection, method: string, path: string, body: unknown, timeoutMs: number): Promise<{ status: number; json: unknown }> {
  const response = await fetch(`${connection.url}${path}`, {
    method,
    headers: { authorization: `Bearer ${connection.key}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { status: response.status, json: await response.json().catch(() => null) };
}

const refusedWords = (status: number): string =>
  status === 401 ? 'ClikDeploy refused this computer\'s saved sign-in (it expired or was revoked). Sign in again with `clikdeploy login`.'
    : status === 403 ? 'This computer\'s sign-in does not reach the account vault. Sign in with `clikdeploy login`, or use a personal API key that holds vault:read and vault:write.'
      : `ClikDeploy answered ${status}.`;

/** Run one request with the first sign-in the platform accepts: a refused one (401 or 403) moves on to the next, anything else is the answer. */
async function withSignIn(method: string, path: string, body?: unknown, timeoutMs = REQUEST_MS): Promise<{ status: number; json: unknown; account: string }> {
  const candidates = machineSignIns();
  if (candidates.length === 0) throw new AccountVaultError('This computer is not signed in to ClikDeploy. Run `clikdeploy login`.');
  let refused = 0;
  for (const connection of candidates) {
    let answer: { status: number; json: unknown };
    try { answer = await call(connection, method, path, body, timeoutMs); }
    catch (error) { throw new AccountVaultError(`ClikDeploy could not be reached (${error instanceof Error ? error.name : 'error'}).`); }
    if (answer.status === 401 || answer.status === 403) { refused = answer.status; continue; }
    return { ...answer, account: new URL(connection.url).host };
  }
  throw new AccountVaultError(refusedWords(refused), refused);
}

const dataOf = <T>(answer: { status: number; json: unknown }): T => {
  if (answer.status < 200 || answer.status >= 300) {
    const message = (answer.json as { error?: { message?: unknown }; message?: unknown } | null);
    const why = typeof message?.error?.message === 'string' ? message.error.message : typeof message?.message === 'string' ? message.message : '';
    throw new AccountVaultError(`ClikDeploy refused the request (${answer.status})${why ? `: ${why.slice(0, 200)}` : ''}.`, answer.status);
  }
  return (answer.json as { data: T }).data;
};

/** Push this computer's secrets to the account. `only` narrows to those names (any spelling that means one); `force` replaces a newer account value. */
export async function pushSecrets(stateDir: string, options: { only?: readonly string[]; force?: boolean } = {}): Promise<PushResult> {
  const info = await namedSecretInfo(stateDir);
  const wanted = options.only?.length ? new Set(options.only.map(name => name.trim().toLowerCase())) : undefined;
  const chosen = wanted ? info.filter(({ name, meta }) => wanted.has(name.toLowerCase()) || meta?.aliases?.some(alias => wanted.has(alias))) : info;
  if (wanted) {
    const found = new Set(chosen.flatMap(({ name, meta }) => [name.toLowerCase(), ...(meta?.aliases ?? [])]));
    const missing = [...wanted].filter(name => !found.has(name));
    if (missing.length) throw new AccountVaultError(`No secret named ${missing.map(name => `"${name}"`).join(', ')} is saved on this computer.`);
  }
  const result: PushResult = { sent: 0, added: 0, updated: 0, same: 0, older: [], account: '' };
  for (let start = 0; start < chosen.length; start += BATCH) {
    const entries: unknown[] = [];
    for (const { name, meta } of chosen.slice(start, start + BATCH)) {
      // The value is read here, put in the request, and goes no further: not into a variable that outlives this loop, a log or a message.
      entries.push({ name, value: await readNamedSecret(stateDir, name, { local: true }), ...(meta ? { owner: meta.owner, vendor: meta.vendor, env: meta.env, url: meta.url, page: meta.page, aliases: meta.aliases, createdAt: meta.createdAt, rotatedAt: meta.rotatedAt } : {}) });
    }
    const answer = await withSignIn('PUT', '/api/user/vault', { entries, ...(options.force ? { force: true } : {}) });
    const data = dataOf<{ added: number; updated: number; same: number; older: string[] }>(answer);
    result.account = answer.account;
    result.sent += entries.length; result.added += data.added; result.updated += data.updated; result.same += data.same; result.older.push(...data.older);
  }
  return result;
}

/** The account's entries, by name and facts only. */
export async function listAccountSecrets(): Promise<AccountEntry[]> {
  return dataOf<{ entries: AccountEntry[] }>(await withSignIn('GET', '/api/user/vault')).entries;
}

/** Remove one entry from the account (this computer's own copy is untouched). */
export async function removeAccountSecret(name: string): Promise<boolean> {
  return dataOf<{ removed: boolean }>(await withSignIn('DELETE', `/api/user/vault?name=${encodeURIComponent(name)}`)).removed;
}

/** What the account said for a name, a miss included, so a key that is not there is asked for once a minute and not on every look. */
const held = new Map<string, { value: string | undefined; until: number }>();
/** Turned off for a computer that must never ask the account (a test, an offline machine): CLIKCODE_NO_ACCOUNT_VAULT=1. */
const off = (): boolean => process.env.CLIKCODE_NO_ACCOUNT_VAULT === '1';

/** One value from the account, or undefined when the account has no entry by that name, this computer is not signed in, or the account cannot
 * be reached (said once in the lifecycle log, never as a value). The read-through of credential-vault.ts readNamedSecret. */
export async function readAccountSecret(name: string): Promise<string | undefined> {
  if (off()) return undefined;
  const key = name.trim().toLowerCase();
  const kept = held.get(key);
  if (kept && kept.until > Date.now()) return kept.value;
  if (machineSignIns().length === 0) return undefined;
  const remember = (value: string | undefined): undefined | string => { held.set(key, { value, until: Date.now() + HELD_MS }); return value; };
  try {
    const answer = await withSignIn('GET', `/api/user/vault/value?name=${encodeURIComponent(name)}`, undefined, READ_MS);
    if (answer.status === 404) return remember(undefined);
    return remember(dataOf<{ value: string }>(answer).value);
  } catch (error) {
    swallowed('agent/computer/account-vault', error);
    return remember(undefined);
  }
}

/** For a test: forget what was held. */
export function forgetHeldAccountSecrets(): void { held.clear(); }
