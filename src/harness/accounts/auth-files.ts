/** Sign-in state for vendors that publish no status or logout command.
 *
 * Gemini, Droid, Qwen, Continue, Vibe and others sign in only from inside
 * their own session and never say from the command line whether they are
 * signed in. Each catalog entry names where its vendor keeps the credential
 * (`authFiles`) and which environment variables sign it in by themselves
 * (`authEnv`); this reads those, so ClikCode knows before a turn fails. */

import { copyFile, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import type { AiLocalHarnessDefinition } from '../definition.js';
import { captureNativeHarnessOutput } from '../transport/native/command.js';
import { check, fallback } from '../../runtime/lifecycle-log.js';

type AuthFile = NonNullable<AiLocalHarnessDefinition['authFiles']>[number];
type Environment = Readonly<Record<string, string | undefined>>;

/** Antigravity's session marker selects the unified file, even if a legacy credential is still on disk. */
export async function antigravityCredentialPath(home = homedir()): Promise<string> {
  const legacy = join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  try {
    await stat(`${legacy}-unified-session`);
    return `${legacy}-unified`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return legacy;
  }
}

/** `~` and `${VAR:-default}` against the profile's environment over the
 * process's own, the same environment the vendor itself will run under. */
export function expandAuthPath(path: string, environment: Environment, home = homedir()): string {
  const expanded = path.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_, name: string, fallback: string | undefined) => {
    const value = environment[name]?.trim();
    return value || (fallback ?? '');
  });
  const profileHome = environment.HOME?.trim() || home;
  return expanded.startsWith('~') ? `${profileHome}${expanded.slice(1)}` : expanded;
}

/** The files an entry names. A `*` path segment matches every entry of that
 * directory: MiniMax Code keeps its record under a region and an OAuth client
 * id (`~/.minimax/auth/prod/<region>/<client>/auth.json`). A path with no `*`
 * is itself, whether or not it exists. */
export async function expandAuthPaths(path: string, environment: Environment, home = homedir()): Promise<string[]> {
  const expanded = expandAuthPath(path, environment, home);
  if (!expanded.includes('*')) return [expanded];
  const trailing = expanded.endsWith('/') ? '/' : '';
  const segments = expanded.replace(/\/$/, '').split('/');
  let found = [segments[0] ?? ''];
  for (const segment of segments.slice(1)) {
    if (segment !== '*') { found = found.map((base) => `${base}/${segment}`); continue; }
    found = (await Promise.all(found.map(async (base) => (await readdir(base || '/').catch(fallback('harness/accounts/auth-files', [] as string[]))).sort().map((name) => `${base}/${name}`)))).flat();
  }
  return found.map((item) => `${item}${trailing}`);
}

async function present(entry: AuthFile, environment: Environment): Promise<boolean> {
  for (const path of await expandAuthPaths(entry.path, environment)) if (await presentAt(path, entry)) return true;
  return false;
}

/** The values of an entry's `jsonFields` in `data`, in order. */
function jsonFieldValues(data: unknown, fields: readonly string[]): unknown[] {
  return fields.map((field) => field.split('.').reduce<unknown>((value, key) =>
    value !== null && typeof value === 'object' ? (value as Record<string, unknown>)[key] : undefined, data));
}

type Db = { prepare(sql: string): { all(...values: unknown[]): unknown[]; run(...values: unknown[]): unknown }; exec(sql: string): void; close(): void };

type Sqlite = { DatabaseSync: new (file: string, options?: { readOnly: boolean }) => Db };

/** node:sqlite, or undefined on a runtime that only has it behind
 * --experimental-sqlite (Node 22 before 22.13, inside this package's floor). */
async function loadSqlite(): Promise<Sqlite | undefined> {
  try { return await import('node:sqlite') as unknown as Sqlite; } catch { /* fallback-ok: no node:sqlite in this runtime: no rows to read */ return undefined; }
}

/** The first column of each row `query` returns from the database at
 * `path`, opened read-only; undefined when this runtime cannot read SQLite.
 * Throws when the database cannot be read. */
async function sqliteValues(path: string, query: string): Promise<string[] | undefined> {
  await stat(path);
  const sqlite = await loadSqlite();
  if (!sqlite) return undefined;
  const db = new sqlite.DatabaseSync(path, { readOnly: true });
  try {
    return db.prepare(query).all().map((row) => {
      const value = Object.values(row as Record<string, unknown>)[0];
      return value === null || value === undefined ? '' : String(value);
    });
  } finally {
    db.close();
  }
}

/** Run `carry` in the database at `target` with `source` attached as
 * `source`, in one transaction: the credential rows move, the rest of the
 * file (the vendor's chats) stays. */
async function carrySqlite(source: string, target: string, carry: string): Promise<boolean> {
  const sqlite = await loadSqlite();
  if (!sqlite) return false;
  const db = new sqlite.DatabaseSync(target);
  try {
    db.prepare('attach database ? as source').run(source);
    db.exec(`begin; ${carry}; commit`);
    return true;
  } catch (error) {
    try { db.exec('rollback'); } catch { /* fail-open-ok: nothing was begun */ }
    throw error;
  } finally {
    db.close();
  }
}

async function presentAt(path: string, entry: AuthFile): Promise<boolean> {
  try {
    if (entry.companionSuffix) await stat(`${path}${entry.companionSuffix}`);
    if (path.endsWith('/')) return (await readdir(path)).length > 0;
    // A runtime that cannot read the database has no evidence either way:
    // taken as signed in, like a vendor that declares nothing; its turn says.
    if (entry.sqliteQuery) return (await sqliteValues(path, entry.sqliteQuery))?.some((value) => value.trim().length > 0) ?? true;
    if (entry.jsonFields) {
      const data: unknown = JSON.parse(await readFile(path, 'utf8'));
      return jsonFieldValues(data, entry.jsonFields).every((value) => typeof value === 'string' && value.trim().length > 0);
    }
    if (entry.contains === undefined) return (await stat(path)).size > 0;
    return (await readFile(path, 'utf8')).includes(entry.contains);
  } catch { /* fallback-ok: not present: nothing is copied from it (the conservative answer for a carry) */
    return false;
  }
}

function parsesAsJson(text: string): boolean {
  try { JSON.parse(text); return true; } catch { return false; }
}

/** Only during an explicitly requested sign-in: let the vendor start even
 * when an old JSON credential is corrupt (does not parse). Preserve it for
 * recovery instead of deleting it or guessing which trailing bytes were
 * intended. A file that parses but holds no credential is the vendor's own
 * (Claude's keeps MCP servers' OAuth beside its own) and is left alone. */
export async function prepareAuthFilesForLogin(
  harness: Pick<AiLocalHarnessDefinition, 'authFiles'>,
  profileEnvironment: Readonly<Record<string, string>>,
  processEnvironment: Environment = process.env,
): Promise<void> {
  const environment = { ...processEnvironment, ...profileEnvironment };
  for (const entry of harness.authFiles ?? []) {
    if (!entry.jsonFields) continue;
    for (const path of await expandAuthPaths(entry.path, environment)) {
      let text: string;
      try { text = await readFile(path, 'utf8'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      if (parsesAsJson(text)) continue;
      await rename(path, `${path}.invalid-${randomUUID()}.bak`);
    }
  }
}

/** What a credential file holds, by content: an entry's `jsonFields` values
 * where it names them (Claude's file is rewritten for every MCP server's
 * OAuth refresh too), else the file's bytes, or a directory's files'. Never
 * size or time: a file rewritten with the same credential is not a new one. */
async function credentialDigest(path: string, entry: AuthFile): Promise<string> {
  const hash = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');
  if (path.endsWith('/')) {
    const names = (await readdir(path)).sort();
    return hash((await Promise.all(names.map(async (name) => `${name}:${hash(await readFile(`${path}${name}`).catch(fallback('harness/accounts/auth-files', '')))}`))).join('\n'));
  }
  const values = entry.sqliteQuery ? await sqliteValues(path, entry.sqliteQuery) : undefined;
  if (values) return hash(values.join('\n'));
  const text = await readFile(path);
  if (!entry.jsonFields) return hash(text);
  try { return hash(JSON.stringify(jsonFieldValues(JSON.parse(text.toString('utf8')), entry.jsonFields))); } catch { /* fallback-ok: a damaged credential has its own digest, so a change to it is still seen */ return 'invalid'; }
}

/** What the credentials on disk are now -- which exist, whether each holds
 * one, and what it holds -- to tell a sign-in that wrote a credential from
 * a file that was only rewritten. */
export async function authFilesStamp(
  harness: Pick<AiLocalHarnessDefinition, 'authFiles'>,
  profileEnvironment: Readonly<Record<string, string>>,
  processEnvironment: Environment = process.env,
): Promise<string> {
  const environment = { ...processEnvironment, ...profileEnvironment };
  const parts = await Promise.all((harness.authFiles ?? []).map(async (entry) => {
    const paths = await expandAuthPaths(entry.path, environment);
    if (!paths.length) return `${entry.path}:-`;
    return (await Promise.all(paths.map(async (path) => {
      try {
        return `${path}:${await presentAt(path, entry)}:${await credentialDigest(path, entry)}`;
      } catch { /* fallback-ok: a credential that cannot be read is its own digest, so a change to it is still seen */ return `${path}:-`; }
    }))).join('|');
  }));
  return parts.join('|');
}

/** The files say signed in: one of them is there, and so is every one the
 * vendor itself cannot do without (`required`). OpenHands' local agent counts
 * as signed in only once its agent settings exist; its cloud key alone read
 * as ready here while every session it was asked for was refused. */
async function filesSignIn(entries: readonly AuthFile[], environment: Environment): Promise<boolean> {
  let any = false;
  for (const entry of entries) {
    const there = await present(entry, environment);
    if (entry.required && !there) return false;
    any ||= there;
  }
  return any;
}

/** Signed in by a stored credential (not an API-key variable): a file on
 * disk or, on a Mac, the Keychain item the catalog names. Claude Code on a
 * Mac writes no .credentials.json at all; checking files alone rejected
 * every successful Claude sign-in there as "ended without signing in". */
export async function authFilePresent(
  harness: Pick<AiLocalHarnessDefinition, 'authFiles'> & Partial<Pick<AiLocalHarnessDefinition, 'authKeychain' | 'profileEnv'>>,
  profileEnvironment: Readonly<Record<string, string>>,
  processEnvironment: Environment = process.env,
): Promise<boolean> {
  const environment = { ...processEnvironment, ...profileEnvironment };
  return await filesSignIn(harness.authFiles ?? [], environment) || keychainSignIn(harness, environment);
}

/** A profile of one harness: its directory and the environment the vendor
 * runs under there. */
export interface AuthProfile { root: string; environment: Readonly<Record<string, string>> }

/** Carry a sign-in from one profile of a harness into another, credential
 * only. A re-authentication runs in a fresh profile (who signed in is not
 * known until it has), but the account it turns out to be may keep its own
 * profile, where its vendor chats live: the credential goes to the account,
 * not the account to the credential.
 *
 * Each catalog `authFiles` entry is carried the way it is declared: a
 * `removeLine` file gives up only its credential lines, a `jsonFields` file
 * only the top-level keys holding them (Claude keeps MCP servers' OAuth
 * beside its own), anything else whole. Returns whether a credential was
 * carried; false leaves the target exactly as it was. */
export async function adoptAuthFiles(
  harness: Pick<AiLocalHarnessDefinition, 'authFiles'>, from: AuthProfile, to: AuthProfile,
  processEnvironment: Environment = process.env,
): Promise<boolean> {
  const environment = { ...processEnvironment, ...from.environment };
  const fromRoot = resolve(from.root);
  let carried = false;
  for (const entry of harness.authFiles ?? []) {
    for (const source of await expandAuthPaths(entry.path, environment)) {
      if (!await presentAt(source, entry)) continue;
      const inside = relative(fromRoot, resolve(source));
      // Outside the profile (a variable the profile does not set): there is
      // no matching place in the other one.
      if (!inside || inside.startsWith('..')) continue;
      const target = join(resolve(to.root), inside);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      if (source.endsWith('/')) {
        await cp(source, target, { recursive: true, force: true });
      } else if (entry.sqliteCarry && await stat(target).then(() => true, fallback('harness/accounts/auth-files', false))) {
        // Never copied over: the target's chats live in that file.
        if (!await carrySqlite(source, target, entry.sqliteCarry)) continue;
      } else if (entry.removeLine && entry.contains !== undefined) {
        const holds = (line: string): boolean => line.includes(entry.contains!);
        // A target that cannot be read is not an empty one: rewriting it would drop every other line in it.
        const existing = await check('harness/accounts/auth-files', readFile(target, 'utf8'), { absentAs: '' });
        if (!existing.known) continue;
        const kept = existing.value.split('\n').filter((line) => line && !holds(line));
        const fresh = (await readFile(source, 'utf8')).split('\n').filter(holds);
        await writeFile(target, `${[...kept, ...fresh].join('\n')}\n`, { mode: 0o600 });
      } else if (entry.jsonFields) {
        if (entry.companionSuffix) {
          await copyFile(source, target);
          await copyFile(`${source}${entry.companionSuffix}`, `${target}${entry.companionSuffix}`);
          carried = true;
          continue;
        }
        const fresh = JSON.parse(await readFile(source, 'utf8')) as Record<string, unknown>;
        let merged: Record<string, unknown> = {};
        try {
          const existing: unknown = JSON.parse(await readFile(target, 'utf8'));
          if (existing && typeof existing === 'object' && !Array.isArray(existing)) merged = existing as Record<string, unknown>;
        } catch { /* fail-open-ok: no readable file there is the signed-out case this repairs */ }
        for (const key of new Set(entry.jsonFields.map((field) => field.split('.')[0]!))) merged[key] = fresh[key];
        await writeFile(target, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
      } else {
        await copyFile(source, target);
      }
      carried = true;
    }
  }
  return carried;
}

/** Whether ClikCode can tell this vendor's sign-in state without asking it. */
export function hasAuthEvidence(harness: Pick<AiLocalHarnessDefinition, 'authFiles' | 'authEnv'> & { authKeychain?: AiLocalHarnessDefinition['authKeychain'] }): boolean {
  return Boolean(harness.authFiles?.length || harness.authEnv?.length || (process.platform === 'darwin' && harness.authKeychain?.length));
}

/** Signed in: an API-key variable is set, or a credential is on disk (or,
 * on a Mac, in the Keychain item the catalog names). */
export async function authEvidencePresent(
  harness: Pick<AiLocalHarnessDefinition, 'authFiles' | 'authEnv'> & Partial<Pick<AiLocalHarnessDefinition, 'authKeychain' | 'profileEnv'>>,
  profileEnvironment: Readonly<Record<string, string>>,
  processEnvironment: Environment = process.env,
): Promise<boolean> {
  const environment = { ...processEnvironment, ...profileEnvironment };
  if (harness.authEnv?.some((name) => environment[name]?.trim())) return true;
  if (await filesSignIn(harness.authFiles ?? [], environment)) return true;
  return keychainSignIn(harness, environment);
}

/** A vendor's sign-in that ended well and left nothing stored for the account: ClikCode does not call it signed in. `reason` says why
 * where it is known (`keychain-unavailable`: this process has no way to the login Keychain -- a plain SSH session, not the user's own
 * login session -- so the vendor could not save its credential there). */
export class SignedInButNotStored extends Error {
  readonly code = 'signed-in-but-not-stored';
  constructor(readonly harness: string, readonly reason: 'keychain-unavailable' | 'nothing-stored') {
    super(`signed-in-but-not-stored (${reason === 'keychain-unavailable' ? 'keychain unavailable: this process cannot reach the login Keychain' : 'no credential found for this account afterwards'}): ${harness} login ended before ClikCode could verify this account`);
    this.name = 'SignedInButNotStored';
  }
}

/** True when the login Keychain refuses without a person (`User interaction is not allowed`): read-only, attributes only. */
export async function keychainUnavailable(): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  return new Promise<boolean>((resolve) => {
    execFile('/usr/bin/security', ['show-keychain-info'], { timeout: 5_000, windowsHide: true }, (error, _out, stderr) => {
      resolve(Boolean(error) && /user interaction is not allowed/i.test(`${stderr}${error?.message ?? ''}`));
    });
  });
}

/** Require a stored credential or affirmative vendor status for the profile that just ran login. */
export async function assertNativeSignIn(
  harness: Pick<AiLocalHarnessDefinition, 'command' | 'authFiles'> & Partial<Pick<AiLocalHarnessDefinition, 'authKeychain' | 'profileEnv'>>,
  profileEnvironment: Readonly<Record<string, string>>,
  probes: { present?: typeof authFilePresent; unavailable?: typeof keychainUnavailable; status?: () => Promise<boolean> } = {},
): Promise<void> {
  const readable = harness.authFiles?.length || (process.platform === 'darwin' && harness.authKeychain?.length);
  if (readable ? await (probes.present ?? authFilePresent)(harness, profileEnvironment) : await probes.status?.()) return;
  const unavailable = harness.authKeychain?.length && await (probes.unavailable ?? keychainUnavailable)();
  throw new SignedInButNotStored(harness.command, unavailable ? 'keychain-unavailable' : 'nothing-stored');
}

/** The Keychain service a catalog entry names, for this profile. */
export function keychainService(template: string, profileValue: string | undefined): string {
  const hash = profileValue?.trim() ? `-${createHash('sha256').update(profileValue.trim()).digest('hex').slice(0, 8)}` : '';
  return template.replace('{profileHash}', hash);
}

/** Whether one of the Keychain items the catalog names exists (macOS). Only
 * `security find-generic-password -s` without `-w`/`-g`: the item's
 * attributes, never its secret, so the Keychain never asks to unlock it. */
async function keychainSignIn(
  harness: Partial<Pick<AiLocalHarnessDefinition, 'authKeychain' | 'profileEnv'>>, environment: Environment,
): Promise<boolean> {
  if (process.platform !== 'darwin' || !harness.authKeychain?.length) return false;
  const profileValue = harness.profileEnv ? environment[harness.profileEnv] : undefined;
  for (const template of harness.authKeychain) {
    const service = keychainService(template, profileValue);
    const found = await new Promise<boolean>((resolve) => {
      execFile('/usr/bin/security', ['find-generic-password', '-s', service], { timeout: 5_000, windowsHide: true }, (error) => resolve(!error));
    });
    if (found) return true;
  }
  return false;
}

/** What logout may remove: whole files holding nothing but the credential,
 * and `removeLine` lines. A shared config is never deleted for the key
 * inside it. */
export function removableAuthFiles(harness: Pick<AiLocalHarnessDefinition, 'authFiles'>): AuthFile[] {
  return (harness.authFiles ?? []).filter((entry) => !entry.sqliteQuery && (entry.contains === undefined || entry.removeLine));
}

/** Sign out a vendor with no logout command by removing its credential
 * files. Returns the paths that existed and were removed. */
export async function removeAuthFiles(
  harness: Pick<AiLocalHarnessDefinition, 'authFiles'>,
  profileEnvironment: Readonly<Record<string, string>>,
  processEnvironment: Environment = process.env,
): Promise<string[]> {
  const environment = { ...processEnvironment, ...profileEnvironment };
  const removed: string[] = [];
  for (const entry of removableAuthFiles(harness)) {
    for (const path of await expandAuthPaths(entry.path, environment)) {
      if (!await presentAt(path, entry)) continue;
      if (entry.removeLine && entry.contains !== undefined) {
        const text = await readFile(path, 'utf8');
        await writeFile(path, text.split('\n').filter((line) => !line.includes(entry.contains!)).join('\n'), 'utf8');
      } else {
        await rm(path, { recursive: path.endsWith('/'), force: true });
        if (entry.companionSuffix) await rm(`${path}${entry.companionSuffix}`, { force: true });
      }
      removed.push(path);
    }
  }
  return removed;
}

/** Whether ClikCode can sign this vendor out: its own logout command, or
 * credential files it owns outright. */
export function harnessCanLogout(harness: AiLocalHarnessDefinition): boolean {
  return Boolean(harness.logoutArgv) || removableAuthFiles(harness).length > 0;
}

/** Sign the vendor out: its logout command where it has one, else its
 * credential files. Ends when the vendor does; a caller that must bound it passes `timeoutMs`. */
export async function logoutNativeHarness(
  harness: AiLocalHarnessDefinition, profileEnvironment: Readonly<Record<string, string>>, timeoutMs?: number,
): Promise<void> {
  if (harness.logoutArgv) {
    await captureNativeHarnessOutput(harness, harness.logoutArgv, profileEnvironment, timeoutMs);
    return;
  }
  if (!removableAuthFiles(harness).length) throw new Error(`${harness.displayName} has no logout command and keeps no credential file ClikCode can remove`);
  await removeAuthFiles(harness, profileEnvironment);
}
