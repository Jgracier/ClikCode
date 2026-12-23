/** Local encrypted login vault. Only opaque item ids cross the model boundary. */
import { fallback, quiet, swallowed } from '../../runtime/lifecycle-log.js';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from '../../session/store/files.js';
import { withFileLock } from '../../session/store/locks.js';

const SESSION_MS = 10 * 60_000;
const sessions = new Map<string, { key: Buffer; expires: number }>();
export class CredentialError extends Error {}
/** A secret whose file is there but cannot be read or opened: never 'not saved'. */
export class UnreadableSecretError extends CredentialError {}
/** A saved sign-in: the site's base URL (`origin`), a name for it, how it signs in (`method`: `password`, or the provider an OAuth sign-in
 * went through, such as `google`), and the account's fields. `name` and `method` are worked out when an older record has none. */
type Item = { origin: string; name?: string; method?: string; fields?: Record<string, string>; rejected?: true };

function vaultDir(stateDir: string): string { return path.join(stateDir, 'computer', 'vault'); }
function keyFile(stateDir: string): string { return path.join(vaultDir(stateDir), 'vault.key'); }
function siteOrigin(url: string): string {
  try { const value = new URL(url); if (value.protocol === 'https:' && !value.username && !value.password) return value.origin; }
  catch { /* fail-open-ok: invalid URL */ }
  throw new CredentialError('Private credentials require an HTTPS website.');
}
/** Cloud providers sign users in on a regional host (us-east-2.signin.aws.amazon.com).
 * Only that leading region label is ignored when matching a saved login, so the
 * same account works whichever region the redirect picks. Nothing else is loosened. */
const REGION_LABEL = /^[a-z]{2}(?:-[a-z]+)+-\d+\./;
/** `www.` is the same site as the bare host: a login saved at example.com is found at www.example.com and back. */
const WWW_LABEL = /^www\./;
export function siteKey(url: string): string {
  const { protocol, hostname, port } = new URL(siteOrigin(url));
  return `${protocol}//${hostname.replace(REGION_LABEL, '').replace(WWW_LABEL, '')}${port ? `:${port}` : ''}`;
}
export function sameSite(a: string, b: string): boolean {
  try { return siteKey(a) === siteKey(b); } catch { return false; } // fallback-ok: an address that does not parse is no site, so never the same one
}
/** Every read-modify-write of the vault holds this lock, so two processes (a worker, the CLI, a sync's remote end) never lose
 * each other's change. Not re-entrant: the public writers take it, the `...Held` helpers they share assume it. */
async function withVaultLock<T>(stateDir: string, run: () => Promise<T>): Promise<T> {
  await fs.mkdir(vaultDir(stateDir), { recursive: true, mode: 0o700 });
  return withFileLock(path.join(vaultDir(stateDir), 'write.lock'), run);
}
/** A sealed file written whole or not at all (temp file, fsync, rename): a crash or a reader mid-write never sees half of one.
 * `exclusive`: refuse (EEXIST) when the file is already there -- checked under the vault lock, so it cannot race another writer. */
async function writeSealed(file: string, data: string, options: { exclusive?: boolean } = {}): Promise<void> {
  // Not there: written. One whose presence cannot be read is not 'not there' (the rename would replace it).
  if (options.exclusive && await fs.lstat(file).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return false; throw error; })) throw Object.assign(new Error(`${path.basename(file)} exists`), { code: 'EEXIST' });
  await atomicWriteFile(file, data, { mode: 0o600 });
}
/** A vault file that is a record, not a temporary of an atomic write or the lock. */
const isRecordFile = (file: string): boolean => file.endsWith('.json');

function seal(key: Buffer, aad: string, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  return Buffer.concat([iv, cipher.update(plain, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString('base64url');
}
function open(key: Buffer, aad: string, packet: string): string {
  try {
    const bytes = Buffer.from(packet, 'base64url');
    if (bytes.length < 29) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(bytes.subarray(-16));
    return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString('utf8');
  } catch { throw new CredentialError('The saved login could not be decrypted.'); }
}
function cache(stateDir: string, key: Buffer): void {
  lockCredentialVault(stateDir);
  sessions.set(stateDir, { key, expires: Date.now() + SESSION_MS });
}
function currentKey(stateDir: string): Buffer | undefined {
  const session = sessions.get(stateDir);
  if (!session) return undefined;
  if (session.expires <= Date.now()) { lockCredentialVault(stateDir); return undefined; }
  return session.key;
}
export function lockCredentialVault(stateDir: string): void {
  sessions.get(stateDir)?.key.fill(0);
  sessions.delete(stateDir);
}
async function vaultKey(stateDir: string, create: boolean): Promise<Buffer> {
  const cached = currentKey(stateDir);
  if (cached) return cached;
  const dir = vaultDir(stateDir);
  if (create) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const generated = randomBytes(32);
    try { await fs.writeFile(keyFile(stateDir), generated, { mode: 0o600, flag: 'wx' }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new CredentialError('The local login vault could not be opened.'); }
    finally { generated.fill(0); }
  }
  let key: Buffer;
  try {
    const info = await fs.lstat(keyFile(stateDir));
    // Windows reports no POSIX bits (files look 0o666), so the owner-only check is POSIX-only.
    if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077) !== 0)) throw new Error();
    key = await fs.readFile(keyFile(stateDir));
  } catch { throw new CredentialError('The local login vault key is missing or not private.'); }
  if (key.length !== 32) throw new CredentialError('The local login vault key is invalid.');
  cache(stateDir, key);
  return key;
}
/** Incremental login steps, such as Gmail's email page followed by its
 * password page, use the same encrypted item. Only the local worker reads it. */
function itemFields(item: Item): Record<string, string> {
  return { ...item.fields };
}

const TWO_PART_TLD = /^(?:co|com|org|net|gov|ac|edu)\.[a-z]{2}$/;
/** What to call a site: its own name, not the part of the address around it (login.wordnik.com is Wordnik, app.kit.com is Kit). */
export function siteName(urlOrOrigin: string): string {
  let host = '';
  try { host = new URL(urlOrOrigin).hostname.replace(/^www\./, ''); } catch { return urlOrOrigin; } // fallback-ok: display: shown as given
  const labels = host.split('.');
  const tail = labels.slice(-2).join('.');
  const own = labels.length >= 3 && TWO_PART_TLD.test(tail) ? labels.at(-3)! : labels.length >= 2 ? labels.at(-2)! : labels[0]!;
  return own.charAt(0).toUpperCase() + own.slice(1);
}

interface LoginRecord { id: string; name: string; site: string; method: string; account: string; complete: boolean; rejected: boolean }
function loginRecord(id: string, item: Item): LoginRecord {
  const fields = itemFields(item);
  const method = item.method ?? (fields.password ? 'password' : 'unknown');
  const identified = Boolean(fields.email || fields.username || fields.accountId);
  return { id, name: item.name ?? siteName(item.origin), site: item.origin, method, account: loginLabel(fields), complete: identified && (method !== 'password' || Boolean(fields.password)), rejected: item.rejected === true };
}

export async function savedLoginFields(stateDir: string, url: string, id: string): Promise<Record<string, string>> {
  return itemFields(await readCredential(stateDir, url, id));
}

/** The username a sign-up's login carries until its email is seen. Every such entry is its own account: never matched to another. */
export const UNKNOWN_ACCOUNT = '(email not captured)';

export async function saveLoginFields(stateDir: string, url: string, fields: Record<string, string>, id?: string, extra: { name?: string; method?: string } = {}): Promise<string> {
  const origin = siteOrigin(url);
  if (!Object.keys(fields).length || Object.values(fields).some(value => !value)) throw new CredentialError('Complete the visible login fields.');
  return withVaultLock(stateDir, () => saveLoginFieldsHeld(stateDir, url, origin, fields, id, extra));
}
/** The account an entry is for: its username, else its email (lower case). A sign-up placeholder names no account. */
const accountOf = (fields: Readonly<Record<string, string>> | undefined): string | undefined => {
  const who = (fields?.username ?? fields?.email)?.trim().toLowerCase();
  return who && who !== UNKNOWN_ACCOUNT ? who : undefined;
};
async function saveLoginFieldsHeld(stateDir: string, url: string, origin: string, fields: Record<string, string>, id: string | undefined, extra: { name?: string; method?: string }): Promise<string> {
  const key = await vaultKey(stateDir, true);
  // One entry per account per site. The same account saved again (a new password after a reset) replaces the old entry, and
  // a sign-up placeholder that learns its email takes over any other entry for that email: two entries for one account left
  // the sign-in to pick one by label order, which sent a stale password. A sign-up whose email is not known yet is not "the
  // same account" as another one: each keeps its own entry until its email is seen.
  const items = await readItems(stateDir);
  const ofAccount = (who: string | undefined) => (entry: { id: string; item: Item }): boolean => !!who && entry.id !== id && sameSite(entry.item.origin, url) && accountOf(entry.item.fields) === who;
  if (!id) id = items.filter(ofAccount(accountOf(fields))).sort((a, b) => Number(a.item.rejected === true) - Number(b.item.rejected === true))[0]?.id;
  const item: Item = id ? await readCredential(stateDir, url, id) : { origin };
  const twins = items.filter(ofAccount(accountOf({ ...item.fields, ...fields })));
  const merged: Record<string, string> = Object.assign({}, ...twins.map(twin => twin.item.fields ?? {}), item.fields, fields);
  // A twin's other password is the one the account may still have: kept as `previous_password` unless the caller named one.
  const older = [item.fields?.password, ...twins.map(twin => twin.item.fields?.password)].find(value => value && value !== merged.password);
  if (!fields.previous_password && older) merged.previous_password = older;
  const method = extra.method ?? item.method ?? (merged.password ? 'password' : undefined);
  const itemId = id ?? randomUUID();
  const dir = path.join(vaultDir(stateDir), 'items');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const { rejected: _worked, ...kept } = item;
  await writeSealed(path.join(dir, `${itemId}.json`), seal(key, `item:${itemId}`, JSON.stringify({ ...kept, name: extra.name ?? kept.name ?? siteName(origin), ...(method ? { method } : {}), fields: merged })), { exclusive: !id });
  for (const twin of twins) await fs.unlink(path.join(dir, `${twin.id}.json`)).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  return itemId;
}

/** The site refused this saved password. Remembered so the next sign-in asks
 * which account to use (and can take a new password) instead of resending it. */
export async function setLoginRejected(stateDir: string, url: string, id: string, rejected: boolean): Promise<void> {
  await withVaultLock(stateDir, async () => {
    const key = await vaultKey(stateDir, false);
    const { rejected: _was, ...item } = await readCredential(stateDir, url, id);
    await writeSealed(path.join(vaultDir(stateDir), 'items', `${id}.json`), seal(key, `item:${id}`, JSON.stringify(rejected ? { ...item, rejected: true } : item)));
  });
}

async function readCredential(stateDir: string, url: string, id: string): Promise<Item> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new CredentialError('Invalid saved login reference.');
  const key = await vaultKey(stateDir, false);
  let item: Item;
  try { item = JSON.parse(open(key, `item:${id}`, await fs.readFile(path.join(vaultDir(stateDir), 'items', `${id}.json`), 'utf8'))) as Item; }
  catch { throw new CredentialError('That saved login could not be opened.'); }
  if (!sameSite(item.origin, url)) throw new CredentialError('That saved login does not match this website.');
  return item;
}

type SavedLogin = { id: string; label: string; rejected: boolean; usable: boolean };

/** What a person recognises a login by: its non-secret fields, never the
 * password. Shown only in the user's own picker, never to the model. */
export function loginLabel(fields: Readonly<Record<string, string>>): string {
  const order = ['accountId', 'email', 'username'];
  const keys = [...order.filter(key => fields[key]), ...Object.keys(fields).filter(key => !order.includes(key) && !/password/i.test(key) && fields[key])];
  const values = [...new Set(keys.map(key => fields[key]!))];
  return values.join(' · ') || 'Saved login';
}

const keyFingerprint = (key: Buffer): string => createHash('sha256').update(key).digest('hex').slice(0, 16);
/** Decrypted records of one vault directory, kept per process and re-read only for a file whose stat (mtime, size, inode) changed, so a
 * listing of thousands of entries stats them and opens nothing it already holds. The vault key is part of the entry: a new key re-opens all. */
const recordCache = new Map<string, Map<string, { sig: string; keyId: string; value: unknown }>>();
async function cachedRecords<T>(dir: string, keyId: string, files: string[], parse: (file: string, text: string) => T): Promise<Map<string, T | undefined>> {
  const held = recordCache.get(dir) ?? new Map();
  const next = new Map<string, { sig: string; keyId: string; value: unknown }>();
  const out = new Map<string, T | undefined>();
  for (const file of files) {
    // Gone since the listing (benign), or unreadable (written down): either way not listed.
    const stat = await fs.stat(path.join(dir, file)).catch(quiet('agent/computer/credential-vault'));
    if (!stat) continue;
    const sig = `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
    const was = held.get(file);
    if (was && was.sig === sig && was.keyId === keyId) { next.set(file, was); out.set(file, was.value as T | undefined); continue; }
    let value: T | undefined;
    try { value = parse(file, await fs.readFile(path.join(dir, file), 'utf8')); } catch (error) { swallowed('agent/computer/credential-vault', error); }
    next.set(file, { sig, keyId, value });
    out.set(file, value);
  }
  recordCache.set(dir, next);
  return out;
}

/** Saved logins that could not be opened on the last read (a damaged or foreign file), by id: skipped, never fatal, and said in the audit. */
const unreadableItems = new Map<string, Set<string>>();
export const unreadableLoginIds = (stateDir: string): string[] => [...(unreadableItems.get(stateDir) ?? [])].sort();

async function readItems(stateDir: string): Promise<{ id: string; item: Item }[]> {
  const dir = path.join(vaultDir(stateDir), 'items');
  let files: string[];
  try { files = await fs.readdir(dir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new CredentialError('Saved logins could not be read.');
  }
  if (files.length === 0) return [];
  const key = await vaultKey(stateDir, false);
  const items: { id: string; item: Item }[] = [];
  const unreadable = new Set<string>();
  const valid = files.filter(file => { const id = file.replace(/\.json$/, ''); return /^[0-9a-f-]{36}$/i.test(id) && file === `${id}.json`; });
  // One damaged entry must not hide every other login: it is skipped and reported (auditVault), never shown.
  const opened = await cachedRecords(dir, keyFingerprint(key), valid, (file, text) => JSON.parse(open(key, `item:${file.replace(/\.json$/, '')}`, text)) as Item);
  for (const file of valid) {
    const id = file.replace(/\.json$/, '');
    const item = opened.get(file);
    if (item) items.push({ id, item }); else unreadable.add(id);
  }
  if (unreadable.size) unreadableItems.set(stateDir, unreadable); else unreadableItems.delete(stateDir);
  return items;
}

const byLabel = <T extends { label: string; id: string }>(a: T, b: T): number => a.label.localeCompare(b.label) || a.id.localeCompare(b.id);

/** Every login saved for this site, in a stable order. */
export async function savedLoginsForSite(stateDir: string, url: string): Promise<SavedLogin[]> {
  siteOrigin(url);
  return (await readItems(stateDir))
    .filter(({ item }) => sameSite(item.origin, url))
    .map(({ id, item }) => ({ id, label: loginLabel(itemFields(item)), rejected: item.rejected === true, usable: Boolean(itemFields(item).password) }))
    .sort(byLabel);
}

/** Every saved login on every site, for the user's own review (and for an agent to see which accounts exist: never a password). */
export async function allSavedLogins(stateDir: string): Promise<{ id: string; site: string; label: string; name: string; baseUrl: string; method: string; complete: boolean }[]> {
  return (await readItems(stateDir))
    .map(({ id, item }) => { const record = loginRecord(id, item); return { id, site: new URL(item.origin).hostname, label: record.account, name: record.name, baseUrl: record.site, method: record.method, complete: record.complete }; })
    .sort((a, b) => a.site.localeCompare(b.site) || byLabel(a, b));
}

/** Records that a site was signed in to through a provider (`google`, `github`, ...) as this account, so the way in is known the next time.
 * The password, if any, is the provider's own saved login. */
export async function saveSignInMethod(stateDir: string, url: string, method: string, account: string, name?: string): Promise<string> {
  if (!/^[a-z][a-z0-9-]{1,30}$/.test(method) || method === 'password') throw new CredentialError('Name the provider the sign-in went through, such as google or github.');
  if (!account.trim()) throw new CredentialError('Say which account was used.');
  return saveLoginFields(stateDir, url, { email: account.trim() }, undefined, { method, ...(name ? { name } : {}) });
}

/** A site given as a host ("wordnik.com") or a URL. */
function siteUrl(site: string): string {
  const value = site.trim();
  if (!value) throw new CredentialError('Name the site whose saved login to remove.');
  return /^https?:\/\//i.test(value) ? value : `https://${value}`;
}

/** Remove the saved logins for one site, or only the one account whose label (username or email) matches.
 * Returns how many were removed; the labels stay out of the result. */
export async function forgetSavedLogins(stateDir: string, site: string, label?: string): Promise<number> {
  const url = siteUrl(site);
  siteOrigin(url);
  const wanted = label?.trim().toLowerCase();
  let removed = 0;
  for (const login of await savedLoginsForSite(stateDir, url)) {
    if (wanted && login.label.toLowerCase() !== wanted && !login.label.toLowerCase().split(' · ').includes(wanted)) continue;
    if (await removeSavedLogin(stateDir, login.id)) removed++;
  }
  return removed;
}

export async function removeSavedLogin(stateDir: string, id: string): Promise<boolean> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new CredentialError('Invalid saved login reference.');
  try { await fs.unlink(path.join(vaultDir(stateDir), 'items', `${id}.json`)); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw new CredentialError('The saved login could not be removed.'); }
}

/** Named secrets (API keys) captured from a page or pasted by the user. They
 * live beside the saved logins under the same key, and only the worker reads
 * them back: the agent works with the name alone. */
const SECRET_NAME = /^[a-z0-9+][a-z0-9._/@+-]{0,127}$/i;
/** A secret's name is an identity and a kind (`user@example.com/api-key`, `+15555550102/auth-token`):
 * an address or a number keeps its own characters, so the name says who it belongs to. */
function secretFile(stateDir: string, name: string): { file: string; aad: string } {
  if (!SECRET_NAME.test(name)) throw new CredentialError('A secret name uses letters, digits, dot, dash, underscore, slash, @, + or - (an email address or phone number can be the identity), up to 128 characters.');
  const hash = createHash('sha256').update(name.toLowerCase()).digest('hex').slice(0, 32);
  return { file: path.join(vaultDir(stateDir), 'secrets', `${hash}.json`), aad: `secret:${hash}` };
}
/** The same key written the ways agents write it ("acme/api-key", "www.acme.com/key", "Acme/secret-key") has one canonical form, so a name that
 * differs only by spelling still finds the secret, and a second save updates it instead of leaving a twin. `admin-key` and `sandbox-key` stay themselves. */
const KIND_ALIASES: Record<string, string> = {
  'api-key': 'key', apikey: 'key', 'api_key': 'key', 'secret-key': 'key', 'secret': 'key',
  'api-token': 'token', 'access-token': 'token', 'auth-token': 'token',
  clientid: 'client-id', 'client_id': 'client-id', clientsecret: 'client-secret', 'client_secret': 'client-secret',
};
export function canonicalSecretName(name: string): string {
  const lower = name.trim().toLowerCase();
  const slash = lower.indexOf('/');
  if (slash < 0) return lower;
  const vendor = lower.slice(0, slash).replace(/^www\./, '');
  const kind = lower.slice(slash + 1);
  return `${vendor}/${KIND_ALIASES[kind] ?? kind}`;
}
/** The saved name a given name means: itself when it exists, else the one saved secret with the same canonical form. */
async function savedNameFor(stateDir: string, name: string): Promise<string | undefined> {
  // Names that cannot be read stand as the error: not 'none saved', which would save a second spelling or report no secret.
  const names = await namedSecretNames(stateDir);
  const exact = names.find(saved => saved.toLowerCase() === name.trim().toLowerCase());
  if (exact) return exact;
  const alias = await aliasTarget(stateDir, name);
  if (alias) return alias;
  const same = names.filter(saved => canonicalSecretName(saved) === canonicalSecretName(name));
  return same.length === 1 ? same[0] : undefined;
}
/** Names that share a vendor with a missing one, for the error: names only, never values. */
async function nearNames(stateDir: string, name: string): Promise<string[]> {
  const vendor = canonicalSecretName(name).split('/')[0];
  return (await namedSecretNames(stateDir).catch(fallback('agent/computer/credential-vault', [] as string[]))).filter(saved => canonicalSecretName(saved).split('/')[0] === vendor).slice(0, 8);
}

/** What a secret is for and who owns it, kept beside the value so a long list of credentials can be audited and rotated. */
type SecretMeta = { vendor?: string; owner?: string; env?: string; url?: string; /** The page a captured key was taken from (no query): where such a key is made. */ page?: string; /** Old vendor names this entry replaced, newest first; reading one still finds this value. */ aliases?: string[]; createdAt: string; rotatedAt?: string;
  /** When its vendor refused this value (401, invalid or revoked): a capture that finds the same value again is told to make a new key. */
  refusedAt?: string };
/** A website's base URL (https, or http for a local test page); nothing else, and never with a login in it. */
function webOrigin(value: string | undefined): string | undefined {
  try { const url = new URL(value ?? ''); return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password ? url.origin : undefined; } catch { return undefined; } // fallback-ok: not an address, so no website
}
/** Secrets the program keeps for itself (profile answers, the mailbox) have no website. Every other key must say which site it is for. */
const INTERNAL_SECRET = /^(?:profile|email)\//i;
/** The base URL a key is for: given, else the one it had, else the host in its name (app.mailgun.com/key), else the site of the one saved login for its vendor. */
async function baseUrlFor(stateDir: string, name: string, given: string | undefined, before: string | undefined): Promise<string | undefined> {
  for (const candidate of [given, before]) { const origin = webOrigin(candidate); if (origin) return origin; }
  const first = name.split('/')[0]!;
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(first)) return `https://${first.toLowerCase()}`;
  const vendor = first.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (vendor.length < 3) return undefined;
  const sites = new Set((await readItems(stateDir).catch(fallback('agent/computer/credential-vault', []))).map(({ item }) => item.origin).filter(origin => new URL(origin).hostname.toLowerCase().replace(/[^a-z0-9]/g, '').includes(vendor)));
  return sites.size === 1 ? [...sites][0] : undefined;
}
type SecretInput = { vendor?: string; owner?: string; env?: string; url?: string; page?: string; aliases?: string[]; refusedAt?: string };
export async function saveNamedSecret(stateDir: string, name: string, value: string, meta: SecretInput = {}, options: { legacy?: boolean } = {}): Promise<void> {
  if (!value) throw new CredentialError('The secret is empty.');
  await withVaultLock(stateDir, () => saveNamedSecretHeld(stateDir, name, value, meta, options));
}
async function saveNamedSecretHeld(stateDir: string, name: string, value: string, meta: SecretInput, options: { legacy?: boolean; pin?: TokenPin }): Promise<void> {
  // A recorded alias, else a spelling variant, is that secret, rotated: no twin is made.
  name = await aliasTarget(stateDir, name) ?? await savedNameFor(stateDir, name) ?? name;
  const { file, aad } = secretFile(stateDir, name);
  const key = await vaultKey(stateDir, true);
  // A second save of the same name is a rotation: the first date stays, and what was given before stays unless given again.
  let before: { name?: string; value?: string; meta?: SecretMeta; pin?: TokenPin } = {};
  try { before = JSON.parse(open(key, aad, await fs.readFile(file, 'utf8'))) as typeof before; } catch { /* fail-open-ok: a new secret */ }
  // A secret saved before records existed was made when its file was.
  if (before.value !== undefined && !before.meta) { const made = await fs.stat(file).then(info => info.mtime.toISOString(), fallback('agent/computer/credential-vault', undefined)); if (made) before.meta = { createdAt: made }; }
  const now = new Date().toISOString();
  const kept = (field: 'vendor' | 'owner' | 'env' | 'page'): Partial<SecretMeta> => { const v = meta[field]?.trim() || before.meta?.[field]; return v ? { [field]: v } : {}; };
  const identityNamed = parseIdentitySecretName(name) !== undefined;
  const url = INTERNAL_SECRET.test(name) || identityNamed ? (webOrigin(meta.url) ?? webOrigin(before.meta?.url)) : await baseUrlFor(stateDir, name, meta.url, before.meta?.url);
  if (!url && !INTERNAL_SECRET.test(name) && !identityNamed && !options.legacy) throw new CredentialError(`A saved key must say which site it is for: give its base URL (https://example.com) when saving "${name}".`);
  const aliases = [...new Set([...(meta.aliases ?? []), ...(before.meta?.aliases ?? [])].map((alias) => alias.trim().toLowerCase()).filter((alias) => alias && alias !== name.toLowerCase()))];
  const saved: SecretMeta = { ...kept('vendor'), ...kept('owner'), ...kept('env'), ...kept('page'), ...(aliases.length ? { aliases } : {}), ...(url ? { url } : {}), createdAt: before.meta?.createdAt ?? now, ...(before.value !== undefined && before.value !== value ? { rotatedAt: now } : before.meta?.rotatedAt ? { rotatedAt: before.meta.rotatedAt } : {}) ,
    // A refusal belongs to the value: a rotation clears it, a save that keeps the value keeps it.
    ...(meta.refusedAt ? { refusedAt: meta.refusedAt } : before.value === value && before.meta?.refusedAt ? { refusedAt: before.meta.refusedAt } : {}) };
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  // The origin pin of a generated token survives a save that keeps its value (a filled-in owner); a new value is a new token, unpinned.
  const pin = options.pin ?? (before.pin && before.value === value ? before.pin : undefined);
  await writeSealed(file, seal(key, aad, JSON.stringify({ name, value, meta: saved, ...(pin ? { pin } : {}) })));
}
/** Records that the secret's vendor refused its value. Returns false when there is no such secret. */
export async function markSecretRefused(stateDir: string, name: string): Promise<boolean> {
  return withVaultLock(stateDir, async () => {
    const saved = await savedNameFor(stateDir, name);
    // Not listed: none, unless its file is there but cannot be opened (lists skip those): that stands as the error.
    if (!saved) { await readNamedSecret(stateDir, name).catch((error: unknown) => { if (error instanceof UnreadableSecretError) throw error; }); return false; }
    // One that cannot be read stands as the error: not 'no such secret'.
    const value = await readNamedSecret(stateDir, saved);
    if (!value) return false;
    await saveNamedSecretHeld(stateDir, saved, value, { refusedAt: new Date().toISOString() }, { legacy: true });
    return true;
  });
}
/** The one site a token `secrets generate` made may be sent to, fixed when it was made. Not the record's `url` (which a later
 * setSecretUrl, merge or backfill may change) and not its vendor tag (anything that saves a secret can write that): an HMAC under
 * this vault's key over the name, the origin and the token, which only saveGeneratedToken writes. */
type TokenPin = { origin: string; mac: string };
const pinMac = (key: Buffer, name: string, origin: string, value: string): string =>
  createHmac('sha256', key).update(`token-pin:v1\0${name.toLowerCase()}\0${origin}\0${createHash('sha256').update(value).digest('hex')}`).digest('base64url');

/** Saves a token made here for exactly one https origin, pinned (see TokenPin). */
export async function saveGeneratedToken(stateDir: string, name: string, value: string, origin: string, meta: { vendor: string }): Promise<void> {
  const url = webOrigin(origin);
  if (!value || !url || !url.startsWith('https://')) throw new CredentialError('A generated token needs an https origin.');
  await withVaultLock(stateDir, async () => {
    const key = await vaultKey(stateDir, true);
    const saved = await savedNameFor(stateDir, name) ?? name;
    await saveNamedSecretHeld(stateDir, saved, value, { url, vendor: meta.vendor }, { pin: { origin: url, mac: pinMac(key, saved, url, value) } });
  });
}
/** Pins a token `secrets generate` made before tokens were pinned: the person names the origin it is for, and it must be the
 * site already recorded with it and the record must still carry the generate tag. A token with a genuine pin is left as it is.
 * Answers the pinned origin. */
export async function pinEarlierToken(stateDir: string, name: string, origin: string, generatedVendor: string): Promise<string> {
  const url = webOrigin(origin);
  if (!url || !url.startsWith('https://')) throw new CredentialError('Pin a token to an https origin.');
  return withVaultLock(stateDir, async () => {
    const key = await vaultKey(stateDir, false);
    const { file, aad } = secretFile(stateDir, name);
    let record: { name?: string; value?: string; meta?: SecretMeta; pin?: TokenPin };
    try { record = JSON.parse(open(key, aad, await fs.readFile(file, 'utf8'))) as typeof record; } catch { throw new CredentialError(`No saved token is called "${name}".`); }
    const value = record.value;
    if (typeof value !== 'string' || !value) throw new CredentialError(`"${name}" holds no token.`);
    const current = await pinnedToken(stateDir, name);
    if (current) { if (current.origin !== url) throw new CredentialError(`"${name}" is already pinned to ${current.origin}.`); return current.origin; }
    if (record.meta?.vendor !== generatedVendor) throw new CredentialError(`"${name}" was not made by \`clikcode computer secrets generate\`, so it is not pinned.`);
    if (webOrigin(record.meta?.url ?? '') !== url) throw new CredentialError(`"${name}" is recorded for ${record.meta?.url ?? 'no site'}, not ${url}; it is not pinned.`);
    const saved = record.name ?? name;
    await writeSealed(file, seal(key, aad, JSON.stringify({ ...record, pin: { origin: url, mac: pinMac(key, saved, url, value) } })));
    return url;
  });
}
/** The origin a generated token is pinned to, with the token, when the pin is genuine and still matches the saved value; else undefined. */
export async function pinnedToken(stateDir: string, name: string): Promise<{ origin: string; value: string } | undefined> {
  const { file, aad } = secretFile(stateDir, name);
  const key = await vaultKey(stateDir, false);
  let record: { name?: string; value?: string; pin?: TokenPin };
  // None saved: no pin. One that cannot be read or opened is not 'not pinned' (pinning would then move it to another site).
  const text = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw new CredentialError(`"${name}" could not be read (${error.code ?? error.message}).`); });
  if (text === undefined) return undefined;
  try { record = JSON.parse(open(key, aad, text)) as typeof record; } catch { throw new CredentialError(`"${name}" could not be opened.`); }
  const { pin, value } = record;
  if (!pin || typeof pin.origin !== 'string' || typeof pin.mac !== 'string' || typeof value !== 'string' || !value) return undefined;
  const want = Buffer.from(pinMac(key, record.name ?? name, pin.origin, value));
  const have = Buffer.from(pin.mac);
  return want.length === have.length && timingSafeEqual(want, have) ? { origin: pin.origin, value } : undefined;
}

/** Names with their records, never the values. */
export async function namedSecretInfo(stateDir: string): Promise<{ name: string; meta?: SecretMeta }[]> {
  const dir = path.join(vaultDir(stateDir), 'secrets');
  let files: string[];
  try { files = await fs.readdir(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw new CredentialError(`The vault's ${path.basename(dir)} could not be read.`); }
  const key = await vaultKey(stateDir, false);
  const records = files.filter(isRecordFile);
  // An unreadable file is skipped, never shown.
  const opened = await cachedRecords(dir, keyFingerprint(key), records, (file, text) => JSON.parse(open(key, `secret:${file.replace(/\.json$/, '')}`, text)) as { name: string; meta?: SecretMeta });
  const out: { name: string; meta?: SecretMeta }[] = [];
  for (const record of opened.values()) if (record) out.push({ name: record.name, ...(record.meta ? { meta: record.meta } : {}) });
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
/** One saved secret's name and record, reading only its own file (never the value out of this module); undefined when none is saved under exactly that name. */
export async function namedSecretRecord(stateDir: string, name: string): Promise<{ name: string; meta?: SecretMeta } | undefined> {
  let target: { file: string; aad: string };
  try { target = secretFile(stateDir, name); } catch { return undefined; } // fallback-ok: a name no file can have is not saved
  const text = await fs.readFile(target.file, 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return undefined; throw new CredentialError(`"${name}" could not be read (${error.code ?? error.message}).`); });
  if (text === undefined) return undefined;
  try {
    const { name: saved, meta } = JSON.parse(open(await vaultKey(stateDir, false), target.aad, text)) as { name: string; meta?: SecretMeta };
    return saved === name ? { name: saved, ...(meta ? { meta } : {}) } : undefined;
  } catch (error) { swallowed('agent/computer/credential-vault', error); return undefined; }
}
/** The value saved under a name, here first and, when it is not saved on this computer, in the person's account vault (account-vault.ts: this
 * computer asks, the platform never reads a computer). `local: true` reads this computer's file only (what a push sends up). */
export async function readNamedSecret(stateDir: string, name: string, options: { local?: boolean } = {}): Promise<string> {
  // Only a file that is not there means 'not under that spelling'; one there that cannot be read or opened is never 'not saved'.
  const read = async (wanted: string): Promise<string | undefined> => {
    let target: { file: string; aad: string };
    try { target = secretFile(stateDir, wanted); } catch { return undefined; } // fallback-ok: a name no file can have is not saved under that spelling
    const text = await fs.readFile(target.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw new UnreadableSecretError(`The secret "${wanted}" is saved but could not be read (${error.code ?? 'read failed'}).`);
    });
    if (text === undefined) return undefined;
    const key = await vaultKey(stateDir, false);
    try { return (JSON.parse(open(key, target.aad, text)) as { value: string }).value; } catch { throw new UnreadableSecretError(`The secret "${wanted}" is saved but could not be opened.`); }
  };
  const first = await read(name);
  if (first !== undefined) return first;
  const saved = await savedNameFor(stateDir, name);
  if (saved) { const again = await read(saved); if (again !== undefined) return again; }
  if (!options.local) {
    const { readAccountSecret } = await import('./account-vault.js');
    const remote = await readAccountSecret(name);
    if (remote !== undefined) return remote;
  }
  const near = await nearNames(stateDir, name);
  throw new CredentialError(`No secret named "${name}" is saved.${near.length ? ` Saved for that vendor: ${near.join(', ')}.` : ''}`);
}
export async function namedSecretNames(stateDir: string): Promise<string[]> {
  const dir = path.join(vaultDir(stateDir), 'secrets');
  let files: string[];
  try { files = await fs.readdir(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw new CredentialError(`The vault's ${path.basename(dir)} could not be read.`); }
  const key = await vaultKey(stateDir, false);
  const names: string[] = [];
  for (const file of files.filter(isRecordFile)) {
    try { names.push((JSON.parse(open(key, `secret:${file.replace(/\.json$/, '')}`, await fs.readFile(path.join(dir, file), 'utf8'))) as { name: string }).name); }
    catch (error) { /* an unreadable file is skipped, never shown */ swallowed('agent/computer/credential-vault', error); }
  }
  return names.sort();
}

/** Every readable secret record by its stored name, with aliases. Values are never returned. */
async function secretRecords(stateDir: string): Promise<{ name: string; meta?: SecretMeta }[]> {
  return namedSecretInfo(stateDir);
}
/** The saved entry an alias means, when exactly one entry records it. Alias names are the recorded old spellings, not guesses. */
async function aliasTarget(stateDir: string, name: string): Promise<string | undefined> {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return undefined;
  const hits = (await secretRecords(stateDir).catch(fallback('agent/computer/credential-vault', [] as { name: string; meta?: SecretMeta }[])))
    .filter((entry) => (entry.meta?.aliases ?? []).some((alias) => alias.toLowerCase() === wanted));
  return hits.length === 1 ? hits[0]!.name : undefined;
}

/** Removes the secret `name` means, read the way readNamedSecret reads it: the exact name, else the one saved secret with the same
 * canonical form ("acme/api-key" for a saved "acme/key"). Two or more candidates is no answer, and nothing is removed. */
export async function deleteNamedSecret(stateDir: string, name: string): Promise<boolean> {
  secretFile(stateDir, name);
  return withVaultLock(stateDir, async () => {
    const saved = await savedNameFor(stateDir, name);
    if (!saved) return false;
    try { await fs.unlink(secretFile(stateDir, saved).file); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw new CredentialError('The secret could not be removed.'); }
  });
}

/** Other sealed records that live in the vault (autofill profiles): one encrypted file each, under the same key. */
const RECORD_FOLDER = /^[a-z][a-z-]{1,30}$/;
export async function writeVaultRecord(stateDir: string, folder: string, id: string, value: object): Promise<void> {
  if (!RECORD_FOLDER.test(folder) || !/^[0-9a-f-]{36}$/i.test(id)) throw new CredentialError('Invalid vault record.');
  const key = await vaultKey(stateDir, true);
  const dir = path.join(vaultDir(stateDir), folder);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  await withVaultLock(stateDir, () => writeSealed(path.join(dir, `${id}.json`), seal(key, `${folder}:${id}`, JSON.stringify(value))));
}
export async function readVaultRecords<T>(stateDir: string, folder: string): Promise<{ id: string; value: T }[]> {
  if (!RECORD_FOLDER.test(folder)) throw new CredentialError('Invalid vault record.');
  const dir = path.join(vaultDir(stateDir), folder);
  let files: string[];
  try { files = await fs.readdir(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw new CredentialError(`The vault's ${path.basename(dir)} could not be read.`); }
  if (!files.length) return [];
  const key = await vaultKey(stateDir, false);
  const out: { id: string; value: T }[] = [];
  for (const file of files) {
    const id = file.replace(/\.json$/, '');
    if (!/^[0-9a-f-]{36}$/i.test(id) || file !== `${id}.json`) continue;
    try { out.push({ id, value: JSON.parse(open(key, `${folder}:${id}`, await fs.readFile(path.join(dir, file), 'utf8'))) as T }); }
    catch (error) { /* an unreadable record is skipped, never shown */ swallowed('agent/computer/credential-vault', error); }
  }
  return out;
}
export async function removeVaultRecord(stateDir: string, folder: string, id: string): Promise<boolean> {
  if (!RECORD_FOLDER.test(folder) || !/^[0-9a-f-]{36}$/i.test(id)) throw new CredentialError('Invalid vault record.');
  try { await fs.unlink(path.join(vaultDir(stateDir), folder, `${id}.json`)); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw new CredentialError('The record could not be removed.'); }
}

/** Gives every secret saved before records existed a vendor (the first part of its name, "netlify/client-id" is netlify) and, where it can be told, its site's base URL. The value is untouched and never leaves this file. */
export async function backfillSecretMeta(stateDir: string, owner?: string): Promise<string[]> {
  return withVaultLock(stateDir, () => backfillSecretMetaHeld(stateDir, owner));
}
async function backfillSecretMetaHeld(stateDir: string, owner?: string): Promise<string[]> {
  const done: string[] = [];
  for (const { name, meta } of await namedSecretInfo(stateDir)) {
    const vendor = name.includes('/') ? name.split('/')[0] : undefined;
    const url = INTERNAL_SECRET.test(name) || meta?.url ? undefined : await baseUrlFor(stateDir, name, undefined, undefined);
    if ((meta?.vendor || !vendor) && (meta?.owner || !owner) && !url) continue;
    await saveNamedSecretHeld(stateDir, name, await readNamedSecret(stateDir, name), { ...(vendor && !meta?.vendor ? { vendor } : {}), ...(owner && !meta?.owner ? { owner } : {}), ...(url ? { url } : {}) }, { legacy: true });
    done.push(name);
  }
  return done;
}

/** What is untidy in the vault, by name only. Nothing here changes anything. */
interface VaultAudit { /** Saved logins that could not be opened, by id: skipped by every lookup. */ unreadableLogins: string[]; twins: string[][]; oddNames: string[]; noOwner: string[]; noUrl: string[]; incompleteLogins: { site: string; label: string; method: string }[]; rejectedLogins: { site: string; label: string }[] }
export async function auditVault(stateDir: string): Promise<VaultAudit> {
  const info = await namedSecretInfo(stateDir);
  const groups = new Map<string, string[]>();
  for (const { name } of info) groups.set(canonicalSecretName(name), [...(groups.get(canonicalSecretName(name)) ?? []), name]);
  const odd = /\d{4}-\d{2}-\d{2}|-m\d+$|\btry-|-\d$/;
  const items = await readItems(stateDir);
  return {
    unreadableLogins: unreadableLoginIds(stateDir),
    twins: [...groups.values()].filter(names => names.length > 1),
    oddNames: info.map(({ name }) => name).filter(name => !name.includes('/') || odd.test(name)),
    noOwner: info.filter(({ meta }) => !meta?.owner).map(({ name }) => name),
    noUrl: info.filter(({ name, meta }) => !meta?.url && !INTERNAL_SECRET.test(name)).map(({ name }) => name),
    incompleteLogins: items.map(({ id, item }) => loginRecord(id, item)).filter(record => !record.complete).map(record => ({ site: new URL(record.site).hostname, label: record.account, method: record.method })),
    rejectedLogins: items.filter(({ item }) => item.rejected).map(({ item }) => ({ site: new URL(item.origin).hostname, label: loginLabel(itemFields(item)) })),
  };
}

/** Brings another computer's vault into this one: what is missing is added, a secret both have is the newer one, and nothing is ever removed.
 * Logins and profiles are added when missing and never replaced. Safe to run in both directions, in any order, any number of times. */
export async function mergeVault(stateDir: string, snapshot: VaultSnapshot): Promise<{ added: number; updated: number; same: number }> {
  if (snapshot?.v !== 1 || !Array.isArray(snapshot.items) || !Array.isArray(snapshot.secrets) || !Array.isArray(snapshot.records)) throw new CredentialError('That is not a ClikCode vault snapshot.');
  return withVaultLock(stateDir, () => mergeVaultHeld(stateDir, snapshot));
}
async function mergeVaultHeld(stateDir: string, snapshot: VaultSnapshot): Promise<{ added: number; updated: number; same: number }> {
  const mineEntries = await namedSecretInfo(stateDir);
  const mine = new Map(mineEntries.map(entry => [canonicalSecretName(entry.name), entry]));
  const mineByName = new Map(mineEntries.map(entry => [entry.name.toLowerCase(), entry]));
  const stamp = (meta?: SecretMeta): string => meta?.rotatedAt ?? meta?.createdAt ?? '';
  let updated = 0, same = 0;
  const forLogins: VaultSnapshot = { v: 1, items: snapshot.items, secrets: [], records: snapshot.records };
  const logins = await restoreVaultHeld(stateDir, forLogins, {});
  let added = logins.added;
  same += logins.skipped;
  for (const secret of snapshot.secrets) {
    const identityName = parseIdentitySecretName(secret.name) ? secret.name.trim().toLowerCase() : undefined;
    const have = (identityName ? mineByName.get(identityName) : undefined) ?? mine.get(canonicalSecretName(secret.name)) ?? (secret.meta?.aliases?.length ? mineByName.get((await aliasTarget(stateDir, secret.meta.aliases[0]!))?.toLowerCase() ?? '') : undefined);
    if (!have) { await saveNamedSecretHeld(stateDir, secret.name, secret.value, secret.meta ?? {}, { legacy: true }); await stampMeta(stateDir, secret.name, secret.meta); added++; continue; }
    // The names the other computer knows this key by, that this one does not yet record: only those are a change. Counting the ones
    // already recorded rewrote a key both sides name differently on every sync, so a sync never came to rest.
    const known = new Set([have.name, ...(have.meta?.aliases ?? [])].map((alias) => alias.toLowerCase()));
    const newAliases = [...new Set([...(secret.meta?.aliases ?? []), secret.name].filter((alias) => !known.has(alias.toLowerCase())))];
    const aliasFill = newAliases.length ? [...(have.meta?.aliases ?? []), ...newAliases] : [];
    if (stamp(secret.meta) > stamp(have.meta) && await readNamedSecret(stateDir, have.name) !== secret.value) {
      // The newer value, and in the same write the names it came under: left for a later sync, they made that one a change too.
      const names = aliasFill.length ? { aliases: aliasFill } : {};
      await saveNamedSecretHeld(stateDir, have.name, secret.value, { ...(secret.meta ?? {}), ...names }, { legacy: true });
      await stampMeta(stateDir, have.name, secret.meta && { ...secret.meta, ...names }); updated++; continue;
    }
    // The same key with a site, owner or vendor the other computer was missing: the record is filled in, the key is untouched.
    const fill = (['url', 'owner', 'vendor'] as const).filter(field => secret.meta?.[field] && !have.meta?.[field]);
    if (fill.length || aliasFill.length) { await saveNamedSecretHeld(stateDir, have.name, await readNamedSecret(stateDir, have.name), { ...Object.fromEntries(fill.map(field => [field, secret.meta![field]])), ...(aliasFill.length ? { aliases: aliasFill } : {}) }, { legacy: true }); updated++; continue; }
    same++;
  }
  return { added, updated, same };
}
/** A merged-in secret keeps the dates it had where it was made. */
async function stampMeta(stateDir: string, name: string, meta: SecretMeta | undefined): Promise<void> {
  if (!meta?.createdAt) return;
  const { file, aad } = secretFile(stateDir, name);
  const key = await vaultKey(stateDir, false);
  const record = JSON.parse(open(key, aad, await fs.readFile(file, 'utf8'))) as { meta?: SecretMeta };
  record.meta = { ...record.meta, ...meta, ...((meta.aliases || record.meta?.aliases) ? { aliases: [...new Set([...(meta.aliases ?? []), ...(record.meta?.aliases ?? [])])] } : {}) };
  await writeSealed(file, seal(key, aad, JSON.stringify(record)));
}

/** Everything in the vault in the clear, for an encrypted backup (see vault-backup.ts). Never leaves this process unencrypted. */
export type VaultSnapshot = {
  v: 1;
  items: { id: string; item: Item }[];
  secrets: { name: string; value: string; meta?: SecretMeta }[];
  records: { folder: string; id: string; value: unknown }[];
};

export async function snapshotVault(stateDir: string): Promise<VaultSnapshot> {
  const items = await readItems(stateDir);
  const key = await vaultKey(stateDir, false).catch(quiet('agent/computer/credential-vault'));
  const secrets: VaultSnapshot['secrets'] = [];
  const dir = path.join(vaultDir(stateDir), 'secrets');
  // A backup with no secrets in it because their folder could not be listed would look whole: the error stands.
  for (const file of key ? (await fs.readdir(dir).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return [] as string[]; throw error; })).filter(isRecordFile) : []) {
    try { secrets.push(JSON.parse(open(key!, `secret:${file.replace(/\.json$/, '')}`, await fs.readFile(path.join(dir, file), 'utf8'))) as VaultSnapshot['secrets'][number]); }
    catch (error) { /* an unreadable file is left out of the backup, as it is out of every list */ swallowed('agent/computer/credential-vault', error); }
  }
  const records: VaultSnapshot['records'] = [];
  for (const entry of await fs.readdir(vaultDir(stateDir), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; })) {
    if (!entry.isDirectory() || entry.name === 'items' || entry.name === 'secrets' || !RECORD_FOLDER.test(entry.name)) continue;
    for (const { id, value } of await readVaultRecords<unknown>(stateDir, entry.name)) records.push({ folder: entry.name, id, value });
  }
  return { v: 1, items, secrets, records };
}

/** Puts a snapshot into this vault (making its key if there is none). What is already here is kept unless `overwrite`. */
export async function restoreVault(stateDir: string, snapshot: VaultSnapshot, options: { overwrite?: boolean } = {}): Promise<{ added: number; skipped: number }> {
  if (snapshot?.v !== 1 || !Array.isArray(snapshot.items) || !Array.isArray(snapshot.secrets) || !Array.isArray(snapshot.records)) throw new CredentialError('That is not a ClikCode vault backup.');
  return withVaultLock(stateDir, () => restoreVaultHeld(stateDir, snapshot, options));
}
async function restoreVaultHeld(stateDir: string, snapshot: VaultSnapshot, options: { overwrite?: boolean }): Promise<{ added: number; skipped: number }> {
  const key = await vaultKey(stateDir, true);
  let added = 0; let skipped = 0;
  const put = async (file: string, aad: string, value: unknown): Promise<void> => {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try { await writeSealed(file, seal(key, aad, JSON.stringify(value)), { exclusive: !options.overwrite }); added++; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') skipped++; else throw error; }
  };
  for (const { id, item } of snapshot.items) {
    if (!/^[0-9a-f-]{36}$/i.test(id)) continue;
    await put(path.join(vaultDir(stateDir), 'items', `${id}.json`), `item:${id}`, item);
  }
  for (const secret of snapshot.secrets) {
    const { file, aad } = secretFile(stateDir, secret.name);
    await put(file, aad, secret);
  }
  for (const { folder, id, value } of snapshot.records) {
    if (!RECORD_FOLDER.test(folder) || folder === 'items' || folder === 'secrets' || !/^[0-9a-f-]{36}$/i.test(id)) continue;
    await put(path.join(vaultDir(stateDir), folder, `${id}.json`), `${folder}:${id}`, value);
  }
  return { added, skipped };
}

/** Records the base URL a saved key is for. */
export async function setSecretUrl(stateDir: string, name: string, url: string): Promise<void> {
  const origin = webOrigin(url);
  if (!origin) throw new CredentialError('Give the site\'s base URL, such as https://example.com.');
  await withVaultLock(stateDir, async () => {
    const saved = await savedNameFor(stateDir, name);
    if (!saved) throw new CredentialError(`No secret named "${name}" is saved.`);
    await saveNamedSecretHeld(stateDir, saved, await readNamedSecret(stateDir, saved), { url: origin }, { legacy: true });
  });
}

// ── identity-named secrets ───────────────────────────────────────────────────
/** What a credential is, as the second half of its name (`user@example.com/api-key`). */
export const SECRET_KINDS = ['api-key', 'client-id', 'client-secret', 'access-token', 'refresh-token', 'password', 'signing-secret'] as const;
export type SecretKind = typeof SECRET_KINDS[number];
/** The explicit kind a legacy name's suffix means, when it means one. */
export function secretKindOfName(name: string): SecretKind | undefined {
  const lower = name.trim().toLowerCase();
  const suffix = lower.split('/').slice(1).join('/');
  const hay = suffix || lower;
  if (lower === 'sms-twilio/sid') return 'client-id';
  if (/(client[-_ ]?secret|api[-_ ]?secret|app[-_ ]?secret|connectors-client-secret)/.test(hay)) return 'client-secret';
  if (/(client[-_ ]?id|api[-_ ]?key[-_ ]?id|app[-_ ]?id|application[-_ ]?id)/.test(hay)) return 'client-id';
  if (/signing/.test(hay)) return 'signing-secret';
  if (/refresh/.test(hay)) return 'refresh-token';
  if (/password|passwd/.test(hay)) return 'password';
  if (/(access[-_ ]?token|auth[-_ ]?token|bearer|session[-_ ]?token)/.test(hay)) return 'access-token';
  if (/(^|[-_])token($|[-_])/.test(hay)) return 'access-token';
  if (/(api[-_ ]?key|secret[-_ ]?key|access[-_ ]?key|private[-_ ]?key|service[-_ ]?key|personal[-_ ]?api[-_ ]?key|webmaster[-_ ]?api[-_ ]?key|(^|[-_])key($|[-_]))/.test(hay)) return 'api-key';
  if (hay === 'key' || hay === 'secret' || hay.endsWith('/key') || hay.endsWith('/secret')) return 'api-key';
  if (/(^|[-_])secret($|[-_])/.test(hay)) return 'client-secret';
  return undefined;
}
/** The name one credential has: the identity it belongs to, then its kind. Lowercased, as the file name is. */
export function identitySecretName(identity: string, kind: SecretKind): string {
  const who = identity.trim().toLowerCase().replace(/\s+/g, '');
  if (!who || who.includes('/')) throw new CredentialError('An identity is an email address, a phone number or a handle: no slash, not empty.');
  return `${who}/${kind}`;
}
/** An identity-named secret's identity and kind, or undefined for any other name (a vendor's `twilio/key`). */
export function parseIdentitySecretName(name: string): { identity: string; kind: SecretKind } | undefined {
  const slash = name.lastIndexOf('/');
  if (slash < 0) return undefined;
  const kind = name.slice(slash + 1).toLowerCase() as SecretKind;
  if (!SECRET_KINDS.includes(kind)) return undefined;
  return { identity: name.slice(0, slash).toLowerCase(), kind };
}
/** The account identity a vendor-scoped credential belongs to: owner at that vendor/site (`user@example.com@twilio.com`). */
export function scopedIdentity(owner: string, meta?: { vendor?: string; url?: string }, name?: string): string | undefined {
  const who = owner.trim().toLowerCase();
  if (!who) return undefined;
  let scope = (meta?.vendor ?? '').trim().toLowerCase();
  if (!scope && meta?.url) {
    try { scope = new URL(meta.url).hostname.replace(/^www\./, '').toLowerCase(); } catch { /* fail-open-ok: a url that does not parse names no scope; the name does */ }
  }
  if (!scope && name) {
    const first = name.split('/')[0]?.trim().toLowerCase() ?? '';
    scope = first.replace(/^www\./, '');
    // Strip connector prefixes repeatedly: twilio-twilio-voice-v1 -> twilio; app.netlify.com stays the host scope.
    while (scope.includes('-') && !scope.includes('.')) {
      const parts = scope.split('-');
      if (parts.length > 1 && parts[0] === parts[1]) { scope = parts.slice(1).join('-'); continue; }
      break;
    }
    scope = scope.replace(/-v\d+.*$/, '');
  }
  scope = scope.trim().toLowerCase();
  if (!scope) return undefined;
  if (/^[a-z0-9+._-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(who)) return `${who}@${scope}`;
  return who;
}
/** The scoped canonical name for one credential (`owner@vendor/kind`), or undefined without an owner. */
export function scopedSecretName(owner: string, meta: { vendor?: string; url?: string } | undefined, name: string | undefined, kind: SecretKind): string | undefined {
  const identity = scopedIdentity(owner, meta, name);
  return identity ? identitySecretName(identity, kind) : undefined;
}
/** One credential, asked for by who it belongs to and what it is -- never by the vendor that saved it. */
export async function readIdentitySecret(stateDir: string, identity: string, kind: SecretKind): Promise<string> {
  return readNamedSecret(stateDir, identitySecretName(identity, kind));
}
export async function saveIdentitySecret(stateDir: string, identity: string, kind: SecretKind, value: string, meta: SecretInput = {}): Promise<string> {
  const name = identitySecretName(identity, kind);
  await saveNamedSecret(stateDir, name, value, meta);
  return name;
}
/** One vendor-scoped credential, asked for by owner, vendor/site and kind -- never by a connector name. */
export async function readScopedSecret(stateDir: string, owner: string, meta: { vendor?: string; url?: string } | undefined, name: string | undefined, kind: SecretKind): Promise<string> {
  const scoped = scopedSecretName(owner, meta, name, kind);
  if (!scoped) throw new CredentialError('No owner is known for that credential.');
  return readNamedSecret(stateDir, scoped);
}
export async function saveScopedSecret(stateDir: string, owner: string, meta: SecretInput, name: string | undefined, kind: SecretKind, value: string): Promise<string> {
  const scoped = scopedSecretName(owner, meta, name, kind);
  if (!scoped) throw new CredentialError('No owner is known for that credential.');
  await saveNamedSecret(stateDir, scoped, value, { ...meta, owner, ...(name && name.toLowerCase() !== scoped ? { aliases: [name] } : {}) });
  return scoped;
}

/** Who a legacy entry belongs to, for the default migration: its recorded owner, else the one profile email, else its Twilio number. */
export async function defaultSecretIdentity(stateDir: string, entry: { name: string; meta?: SecretMeta }): Promise<string | undefined> {
  if (entry.meta?.owner?.trim()) return entry.meta.owner.trim();
  const lower = entry.name.toLowerCase();
  if (lower.startsWith('sms-twilio/')) {
    try {
      const settings = JSON.parse(await fs.readFile(path.join(stateDir, 'computer', 'settings.json'), 'utf8').catch(fallback('agent/computer/credential-vault', '{}'))) as { smsTwilio?: { number?: string; account?: string } };
      const twilio = settings.smsTwilio;
      if (twilio?.number) return lower.endsWith('/sid') ? twilio.account : twilio.number;
    } catch (error) { swallowed('agent/computer/credential-vault', error); }
  }
  if (lower.startsWith('email/')) {
    // Legacy mailbox/client entries: identity is resolved by their consumers; the migration leaves them for alias resolution.
    return undefined;
  }
  return undefined;
}

/** Runs the default identity migration: recorded owner wins, then a supplied fallback owner, then the Twilio number. */
export async function migrateVaultToIdentityNames(stateDir: string, options: { dryRun?: boolean; fallbackOwner?: string } = {}): Promise<SecretMigration> {
  let twilio: { number?: string; account?: string } | undefined;
  try {
    const settings = JSON.parse(await fs.readFile(path.join(stateDir, 'computer', 'settings.json'), 'utf8')) as { smsTwilio?: { number?: string; account?: string } };
    twilio = settings.smsTwilio;
  } catch (error) { /* no Twilio setting: those entries keep their names */ swallowed('agent/computer/credential-vault', error); }
  let profileOwner: string | undefined;
  try {
    const profiles = await readVaultRecords<{ label?: string; fields?: Record<string, string> }>(stateDir, 'profile');
    const standard = (fields: Record<string, string> | undefined): number => fields ? Object.keys(fields).length : 0;
    const ordered = [...profiles].sort((a, b) => Number((b.value.label ?? '').toLowerCase() === 'personal') - Number((a.value.label ?? '').toLowerCase() === 'personal') || standard(b.value.fields) - standard(a.value.fields));
    profileOwner = ordered.map(({ value }) => value.fields?.sso_email || value.fields?.email).find(Boolean);
  } catch (error) { /* profiles unreadable: recorded owners and the fallback still apply */ swallowed('agent/computer/credential-vault', error); }
  return migrateIdentitySecrets(stateDir, {
    identityOf: (entry) => {
      if (entry.meta?.owner?.trim()) return scopedIdentity(entry.meta.owner, entry.meta, entry.name);
      const lower = entry.name.toLowerCase();
      if (lower.startsWith('sms-twilio/') && twilio?.number) return lower.endsWith('/sid') ? twilio.account : twilio.number;
      if (lower.startsWith('sms-twilio/') && twilio?.account && lower.endsWith('/sid')) return twilio.account;
      if (lower.startsWith('profile/') || lower.startsWith('email/')) return undefined;
      const owner = profileOwner ?? options.fallbackOwner;
      return owner ? scopedIdentity(owner, entry.meta, entry.name) : undefined;
    },
    kindOf: (entry) => entry.name.toLowerCase() === 'sms-twilio/sid' ? 'client-id' : secretKindOfName(entry.name),
  }, options);
}

/** One credential under several vendor names, migrated. */
export interface SecretAlias { alias: string; canonical: string }
/** What a migration did, for the record: aliases only, never a value. */
export interface SecretMigration { kept: SecretAlias[]; conflicting: SecretAlias[]; renamed: SecretAlias[] }

/**
 * Gives every vendor-named copy of a credential its identity name, keeping one entry per identity+kind.
 *
 * `identityOf` says who an entry belongs to (from its name or its saved metadata) and `kindOf` what it is.
 * Copies whose values are equal -- compared INSIDE the vault, decrypted there, never returned -- become one
 * entry under the identity name, and the copies are kept under `aliases` in the record so an old name still
 * resolves. Copies that disagree are NOT retired: the identity keeps the newest (the metadata's date), and
 * each other copy is reported as a conflict for a person to settle. A dry run changes nothing.
 */
export async function migrateIdentitySecrets(
  stateDir: string,
  say: { identityOf: (entry: { name: string; meta?: SecretMeta }) => string | undefined; kindOf: (entry: { name: string; meta?: SecretMeta }) => SecretKind | undefined },
  options: { dryRun?: boolean } = {},
): Promise<SecretMigration> {
  const result: SecretMigration = { kept: [], conflicting: [], renamed: [] };
  await withVaultLock(stateDir, async () => {
    const entries = await namedSecretInfo(stateDir);
    const byCanonical = new Map<string, { name: string; meta?: SecretMeta }>();
    for (const entry of entries) {
      const parsed = parseIdentitySecretName(entry.name);
      if (parsed) byCanonical.set(entry.name.toLowerCase(), entry);
    }
    const groups = new Map<string, { name: string; meta?: SecretMeta; value: string }[]>();
    for (const entry of entries) {
      if (parseIdentitySecretName(entry.name)) continue;
      const identity = say.identityOf(entry);
      const kind = say.kindOf(entry);
      if (!identity || !kind) continue;
      let key: string;
      try { key = identitySecretName(identity, kind); } catch (error) { swallowed('agent/computer/credential-vault', error); continue; }
      let value: string;
      try { value = await readNamedSecret(stateDir, entry.name); } catch (error) { swallowed('agent/computer/credential-vault', error); continue; }
      const list = groups.get(key) ?? [];
      list.push({ ...entry, value });
      groups.set(key, list);
    }
    const stampOf = (meta?: SecretMeta): string => meta?.rotatedAt ?? meta?.createdAt ?? '';
    for (const [canonical, copies] of groups) {
      const newest = [...copies].sort((a, b) => stampOf(b.meta).localeCompare(stampOf(a.meta)) || b.name.localeCompare(a.name))[0]!;
      const existing = byCanonical.get(canonical);
      let have: string | undefined;
      if (existing) { try { have = await readNamedSecret(stateDir, existing.name); } catch (error) { have = swallowed('agent/computer/credential-vault', error); } }
      // An existing canonical entry is the target: copies matching it retire, copies differing conflict and stay.
      // Without one, the newest copy becomes it. This keeps a re-run a no-op instead of re-renaming leftovers.
      const target = existing && have !== undefined ? have : newest.value;
      const same = copies.filter((copy) => copy.value === target);
      const differ = copies.filter((copy) => copy.value !== target);
      for (const copy of same) result.kept.push({ alias: copy.name, canonical });
      for (const copy of differ) result.conflicting.push({ alias: copy.name, canonical });
      if (!existing) {
        result.renamed.push({ alias: newest.name, canonical });
        if (!options.dryRun) await saveNamedSecretHeld(stateDir, canonical, target, {
          ...(newest.meta?.vendor ? { vendor: newest.meta.vendor } : {}),
          ...(newest.meta?.url ? { url: newest.meta.url } : {}),
          ...(newest.meta?.owner ? { owner: newest.meta.owner } : {}),
          ...(newest.meta?.env ? { env: newest.meta.env } : {}),
          ...(newest.meta?.page ? { page: newest.meta.page } : {}),
          aliases: same.map((copy) => copy.name),
        }, { legacy: true });
      } else if (!options.dryRun && have !== undefined) {
        const wanted = [...new Set([...same.map((copy) => copy.name), ...(existing.meta?.aliases ?? [])].map((alias) => alias.toLowerCase()).filter((alias) => alias !== canonical))];
        const current = (existing.meta?.aliases ?? []).map((alias) => alias.toLowerCase());
        if (wanted.some((alias) => !current.includes(alias))) await saveNamedSecretHeld(stateDir, existing.name, target, { aliases: wanted }, { legacy: true });
      }
      if (!options.dryRun) for (const copy of same) await fs.unlink(secretFile(stateDir, copy.name).file).catch(quiet('agent/computer/credential-vault'));
    }
  });
  return result;
}
