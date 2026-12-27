/** Where a captured key can go: a name for a command, nothing more.
 *
 * A destination is a command line with slots: `{{secret}}` is where the key goes,
 * `{{anything-else}}` is filled by the agent (`send_to: [{ to: "clikdeploy-secret",
 * with: { key: "SALAD_API_KEY" } }]`). The key is put in by the worker at the
 * moment of capture, so it is in nothing the agent writes or reads.
 *
 * A handful of defaults ship as plain data below (ClikDeploy and GitHub CLIs, the
 * ClikCode account store); no other code path runs a command. The user adds their own
 * with one line (`clikcode computer destination add`), kept in `computer/destinations.json`. The agent cannot add or change one, so what can ever
 * run is decided by the user, not by a page the agent happens to be reading. */
import { check, quiet, swallowed } from '../../runtime/lifecycle-log.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runCli } from './run-cli.js';
import { cliStdinSupport, type CliStdinSupport } from './cli-stdin-support.js';
import { namedSecretNames, readNamedSecret } from './credential-vault.js';
import { scrubSecrets } from './secret-scrubber.js';
import { tokenRequest } from './token-request.js';
import { sleep } from '../../runtime/sleep.js';
import { objectOrEmpty, updateJsonFile } from '../../session/store/json-file.js';

/** `connectionValues`: for the two ClikDeploy connection destinations, the per-account values a connector's base URL needs
 * ({app_id: "WJUQDEJ3SG"}); sent to ClikDeploy's connect route as `baseUrlVariables`. Not secrets. */
export type Destination = { to: string; with?: Record<string, string>; connectionValues?: Record<string, string> | string; /** The plain name of `connectionValues`. */ values?: Record<string, string> | string };
/** `vaultSlots`: slots whose value may be `secret:<saved name>`, read from the vault when it is sent, so the agent
 * never sees it. For a value that is not a secret but looks like one to every filter (an OAuth client id). */
type Template = { run: string[]; stdin?: string; about?: string; vaultSlots?: string[];
  /** Slots that may be left out (they are then empty), such as the blank password of a basic login whose key is the username. */
  optionalSlots?: string[];
  /** `connection`: success is not the command's word for it. After it runs, ClikDeploy is asked whether `integration` now has an active connection. */
  verify?: 'connection';
  /** Deliver as ONE HTTPS request instead of a command: the filled stdin is the body, sent to `path` on the site the vault token
   * `token` was made for (\`clikcode computer token generate\`), with that token as its Bearer credential (token-request.ts). The key
   * reaches the service under the service's own credential for this computer, not the signed-in person's. `{{values}}` in the stdin is
   * the connection values given at send time, as a JSON object. The answer is read as JSON, or as an MCP tools/call result. */
  request?: { token: string; path: string; method?: string; headers?: Record<string, string> } };

/** The destination that hands an authenticator seed to ClikDeploy, which then is its only home. */
export const VENDOR_MFA_DESTINATION = 'clikdeploy-vendor-mfa';
/** The destination that adds an AI provider key to ClikDeploy's AI Gateway. */
export const AI_KEY_DESTINATION = 'clikdeploy-ai-account';
/** `{{secret|json}}` is the key as it must sit inside a JSON string. */
const JSON_ARGS = (fields: string): string => `{${fields}}`;

const DEFAULT_DESTINATIONS: Readonly<Record<string, Template>> = {
  'clikdeploy-secret': { about: 'a ClikDeploy platform secret (key)',
    run: ['clikdeploy', 'tools', 'run', 'admin_platform_set_secret', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"key":"{{key}}","value":"{{secret|json}}"') },
  'clikdeploy-app-secret': { about: 'a ClikDeploy app secret (app, key)',
    run: ['clikdeploy', 'tools', 'run', 'set_secret', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"appId":"{{app}}","key":"{{key}}","value":"{{secret|json}}"') },
  'clikdeploy-compute': { about: 'one field of a ClikDeploy compute provider card (provider, field)',
    run: ['clikdeploy', 'tools', 'run', 'admin_compute_save_credentials', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"provider":"{{provider}}","credentials":{"{{field}}":"{{secret|json}}"}') },
  // The secret is the OAuth client secret; the client id is not one and is a slot. Adding needs only the admin's
  // API key (the CLI's own sign-in): no code and no password, as long as the connector has no client stored.
  'clikdeploy-connector': { about: "a ClikDeploy connector's OAuth app (integration, client_id); the key is its client secret; client_id may be secret:<saved name>", vaultSlots: ['client_id'],
    run: ['clikdeploy', 'tools', 'run', 'admin_platform_save_connector_credentials', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"integrationId":"{{integration}}","clientId":"{{client_id}}","clientSecret":"{{secret|json}}"') },
  // A provider organization's usage key (an Anthropic Admin key). It never serves a call; ClikDeploy tests it with the vendor
  // before saving and refuses it with the vendor's reason. The admin's own API key is enough: no password.
  'clikdeploy-usage-reader': { about: 'file the usage key of an AI provider organization in ClikDeploy (provider, e.g. anthropic; label optional); ClikDeploy tests it with the vendor and saves nothing if the vendor refuses it', optionalSlots: ['label'],
    run: ['clikdeploy', 'tools', 'run', 'admin_ai_manage', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"action":"add_usage_reader","provider":"{{provider}}","secret":"{{secret|json}}","label":"{{label}}"') },
  // Add a serving credential to the AI Gateway account vault (unlike clikdeploy-secret, which only
  // writes a process secret). The server performs the provider's first credential check and creates
  // the account's default resale allocation. API key and TOTP proof travel through the CLI's stdin/
  // authenticated step-up path; neither is placed in argv or returned to the agent.
  // `owner` is the vendor login the key belongs to: left out, it is the owner saved with the key (capture_secret's owner).
  // ClikDeploy updates that owner's account of the provider, or adds one named by it; it never adds a numbered duplicate.
  [AI_KEY_DESTINATION]: { about: 'add an AI provider API key as a ClikDeploy AI Gateway account (provider, e.g. cartesia; owner optional: the vendor login email, default the one saved with the key; label optional); tested by the provider and saved to the account vault. The owner\'s existing account for that provider is updated, never duplicated', optionalSlots: ['owner', 'label'],
    run: ['clikdeploy', 'tools', 'run', 'admin_ai_add_api_key', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"provider":"{{provider}}","apiKey":"{{secret|json}}","owner":"{{owner}}","label":"{{label}}"') },
  'clikdeploy-connection': { about: 'connect an API key to a ClikDeploy connector (integration) for the signed-in account; the result is `connected` or `NOT connected: <reason>`, read back from ClikDeploy', verify: 'connection',
    run: ['clikdeploy', 'tools', 'run', 'connect_connector', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"integrationId":"{{integration}}","apiKey":"{{secret|json}}"') },
  // Some vendors expose a token id as the basic-auth username. It can be read from the vault at send time.
  'clikdeploy-connection-basic': { about: 'connect a username and password to a ClikDeploy connector (integration, username; username may be secret:<saved name>); the result is `connected` or `NOT connected: <reason>`', vaultSlots: ['username'], verify: 'connection',
    run: ['clikdeploy', 'tools', 'run', 'connect_connector', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"integrationId":"{{integration}}","username":"{{username}}","password":"{{secret|json}}"') },
  // The vendor gives one key and it is the basic-auth username (BugHerd, HTML/CSS to Image): the password is blank unless one is given.
  'clikdeploy-connection-basic-key': { about: 'connect a key that is the basic-auth USERNAME to a ClikDeploy connector (integration; password optional, blank by default); the result is `connected` or `NOT connected: <reason>`', optionalSlots: ['password'], verify: 'connection',
    run: ['clikdeploy', 'tools', 'run', 'connect_connector', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"integrationId":"{{integration}}","username":"{{secret|json}}","password":"{{password}}"') },
  // The captured value is a TOTP authenticator seed (a base32 key or an otpauth:// URI) for one of the
  // owner's vendor accounts (account, e.g. "aws/root"). ClikDeploy stores it encrypted and hands out
  // only the rolling code (auth_code / admin_vendor_mfa_code), never the seed. The admin's own API key
  // is enough to store it during an account setup.
  'clikdeploy-vendor-mfa': { about: 'store a vendor authenticator seed in ClikDeploy (account, e.g. "aws/root"; label optional, no spaces); only the rolling code is ever handed out, never the seed', optionalSlots: ['label'],
    run: ['clikdeploy', 'tools', 'run', 'admin_vendor_mfa_store', '--args-json', '-', '--confirm'], stdin: JSON_ARGS('"account":"{{account}}","seed":"{{secret|json}}","label":"{{label}}"') },
  'github-secret': { about: 'a GitHub repository secret (repo, key)', run: ['gh', 'secret', 'set', '{{key}}', '--repo', '{{repo}}'], stdin: '{{secret}}' },
  // A harness's own API key (OpenCode's, from opencode.ai/auth) signed into a ClikCode account on this machine: the sign-in reads it
  // from stdin as a pasted key, so it is never on screen. `label`: the account to sign in again (left out: the harness's only one
  // that needs a sign-in, else a new account).
  'clikcode-account': { about: 'sign a ClikCode harness account in with this key (harness, e.g. opencode; label optional: the account to sign in again)', optionalSlots: ['label'],
    run: ['clikcode', 'accounts', 'login', '{{harness}}', '--label', '{{label}}'], stdin: '{{secret}}\n' },
};

const CONNECTION_TO = new Set(['clikdeploy-connection', 'clikdeploy-connection-basic', 'clikdeploy-connection-basic-key']);
const CONNECTION_SLOTS = new Set(['integration', 'username', 'password']);

/** A plan in whatever honest shape the agent gave it: a list, one {to, with}, or just a name. */
export function normalizeSendTo(value: unknown): Destination[] | undefined {
  const plain = (item: Destination): Destination => {
    if (!item || typeof item !== 'object') return item;
    const { values, ...first } = item;
    let rest: Destination = first;
    let connectionValues = rest.connectionValues ?? values;
    // `with` of a connection destination holds only integration, username and password; any other name there is a connection value
    // (`--with org_api_key=...` on the command line has no other place to go).
    if (CONNECTION_TO.has(rest.to) && rest.with && typeof rest.with === 'object') {
      const slots: Record<string, string> = {}; const extra: Record<string, string> = {};
      for (const [name, v] of Object.entries(rest.with)) (CONNECTION_SLOTS.has(name) ? slots : extra)[name] = v;
      if (Object.keys(extra).length) {
        const given = typeof connectionValues === 'string' ? (() => { try { return JSON.parse(connectionValues as string) as Record<string, string>; } catch { return undefined; } })() : connectionValues;
        if (given && typeof given === 'object') { connectionValues = { ...extra, ...given }; rest = { ...rest, with: slots }; }
        else if (connectionValues === undefined) { connectionValues = extra; rest = { ...rest, with: slots }; }
      }
    }
    return connectionValues === undefined ? rest : { ...rest, connectionValues };
  };
  if (Array.isArray(value)) return (value as Destination[]).map(plain);
  // A harness whose cached schema lacks a nested argument can hand it over as JSON text.
  if (typeof value === 'string' && /^\s*[[{]/.test(value)) { try { return normalizeSendTo(JSON.parse(value)); } catch { /* fallback-ok: text that is not JSON is no plan */ return undefined; } }
  if (typeof value === 'string' && value) return [{ to: value }];
  if (value && typeof value === 'object') return [plain(value as Destination)];
  return undefined;
}

const EXAMPLE = 'Example: {"to":"clikdeploy-secret","with":{"key":"SALAD_API_KEY"}}';

const NAME = /^[a-z][a-z0-9-]{1,40}$/;
/** A slot value goes into a command line: no quotes, no leading dash that a program could read as a flag. */
export const SAFE_VALUE = /^[A-Za-z0-9_][\w.@:/ -]{0,119}$/;
const VAULT_REF = /^secret:([A-Za-z0-9][\w./-]{0,80})$/;
const VALUE_NAME = /^[A-Za-z_][\w-]{0,40}$/;
/** A connection value as ClikDeploy's connect route takes it (short plain text: an id, a region, an account email for a header), and never
 * a web address pasted where an id belongs. The narrower old rule (letters, digits, dot, dash, underscore) refused account emails, which
 * vendors such as ZoomConnect send in a header; a value that fills the API host is checked again by ClikDeploy against its host rule. */
const VALUE_TEXT = /^(?!https?:\/\/)[^\s\u0000-\u001f\u007f]{1,256}$/i;
const VALUE_FORMAT = 'short plain text with no spaces (an id, a region, an account email), not a web address';

/** The connection values as a plain map, or the problem with them. A harness may hand the map over as JSON text. */
function readConnectionValues(raw: unknown): { values?: Record<string, string>; problem?: string } {
  if (raw === undefined || raw === null || raw === '') return {};
  let map: unknown = raw;
  if (typeof map === 'string') { try { map = JSON.parse(map) as unknown; } catch { return { problem: 'connectionValues must be a map such as {"app_id":"WJUQDEJ3SG"}.' }; } }
  if (!map || typeof map !== 'object' || Array.isArray(map)) return { problem: 'connectionValues must be a map such as {"app_id":"WJUQDEJ3SG"}.' };
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(map as Record<string, unknown>)) {
    if (!VALUE_NAME.test(name)) return { problem: `connectionValues has a name "${name.slice(0, 41)}" that is not a plain identifier.` };
    if (typeof value === 'string' && VAULT_REF.test(value.trim())) { values[name] = value.trim(); continue; } // read from the vault when sent
    if (typeof value !== 'string' || !VALUE_TEXT.test(value.trim())) return { problem: `connectionValues.${name} must be ${VALUE_FORMAT}, or secret:<saved name> for a value saved earlier (read_value, capture_secret).` };
    values[name] = value.trim();
  }
  return { values };
}
const takesConnectionValues = (template: Template): boolean => template.verify === 'connection' || (!!template.request && (template.stdin ?? '').includes('{{values}}'));

const SLOT = /\{\{([a-z][a-z0-9_]*)(\|json)?\}\}/g;

const destinationsFile = (stateDir: string): string => path.join(stateDir, 'computer', 'destinations.json');

export async function loadDestinations(stateDir: string): Promise<Record<string, Template>> {
  let own: Record<string, Template> = {};
  try { own = JSON.parse(await fs.readFile(destinationsFile(stateDir), 'utf8')) as Record<string, Template>; } catch (error) { /* none added yet */ swallowed('agent/computer/secret-destinations', error); }
  // A saved destination that connects a key through connect_connector is read back from ClikDeploy like the built-in ones: an older
  // saved copy of a built-in (written before `verify` existed) or a hand-made one must not fall through to a bare "delivered".
  const merged: Record<string, Template> = { ...DEFAULT_DESTINATIONS, ...own };
  for (const [name, template] of Object.entries(merged)) {
    if (template.verify || !template.run.includes('connect_connector') || !slotsOf(template).includes('integration')) continue;
    merged[name] = { ...template, verify: 'connection' };
  }
  return merged;
}

/** The slots a template asks the agent to fill (everything but the key). */
export function slotsOf(template: Template): string[] {
  const text = [...template.run, template.stdin ?? ''].join('\n');
  return [...new Set([...text.matchAll(SLOT)].map(match => match[1]!))].filter(slot => slot !== 'secret' && !(template.request && slot === 'values'));
}
const carriesSecret = (template: Template): boolean => [...template.run, template.stdin ?? ''].some(part => part.includes('{{secret}}') || part.includes('{{secret|json}}'));

export async function addDestination(stateDir: string, name: string, template: Template): Promise<void> {
  if (!NAME.test(name)) throw new Error('A destination name is lower-case letters, digits and dashes, such as my-vault.');
  if (template.request) {
    if (template.run.length) throw new Error('A destination is a command or a request with a token, not both.');
    if (!/^[A-Za-z0-9][\w./-]{0,95}$/.test(template.request.token)) throw new Error('A request destination names the saved token it is sent with (--token).');
    if (!template.request.path.startsWith('/') || template.request.path.startsWith('//')) throw new Error('A request destination needs --path, a path on the token\'s own site starting with one /.');
  } else if (!template.run.length || !template.run[0]) throw new Error('A destination needs a command to run.');
  if (!carriesSecret(template)) throw new Error('A destination needs {{secret}} in its command (or its stdin), or the key is never sent.');
  await updateJsonFile(destinationsFile(stateDir), (raw) => objectOrEmpty(raw) as Record<string, Template>, (own) => ({ ...own, [name]: template }));
}

export async function removeDestination(stateDir: string, name: string): Promise<boolean> {
  let removed = false;
  await updateJsonFile(destinationsFile(stateDir), (raw) => objectOrEmpty(raw) as Record<string, Template>, (own) => {
    if (!(name in own)) return undefined;
    removed = true;
    const { [name]: _gone, ...rest } = own;
    return rest;
  });
  return removed;
}

export const describeKnown = (all: Readonly<Record<string, Template>>): string =>
  Object.entries(all).map(([name, template]) => `${name}${slotsOf(template).length ? `(${slotsOf(template).join(', ')})` : ''}${template.about ? ` - ${template.about}` : ''}`).join('; ');

/** `required`: false for a value the connect call does not need (not in the base URL, or has a default, or the spec says optional). */
export type DeclaredValues = Record<string, { label?: string; description?: string; required?: boolean; optional?: boolean; default?: string }>;
/** The plain per-account values a connector's base URL declares (Knack app_id, Kommo subdomain), or undefined when that cannot be told. */
export async function declaredConnectionValues(integration: string, signal?: AbortSignal): Promise<DeclaredValues | undefined> {
  const shown = await runCli('clikdeploy', ['integrations', 'show', integration], { signal, timeoutMs: 30_000, maxChars: 4_000_000 });
  if (shown.missing) return undefined;
  const parsed = firstJsonObject<{ status?: string; data?: { proxy?: { base_url?: string; variables?: DeclaredValues } } }>(shown.text);
  const proxy = parsed?.status === 'error' ? undefined : parsed?.data?.proxy;
  if (!proxy || typeof proxy !== 'object') return undefined;
  const variables = proxy.variables && typeof proxy.variables === 'object' ? proxy.variables : {};
  // ClikDeploy's connect route demands a value only for a variable in the base URL that has no default; any other declared value is optional.
  const template = typeof proxy.base_url === 'string' ? proxy.base_url : '';
  return Object.fromEntries(Object.entries(variables).map(([name, v]) => [name, { ...v, required: !v.optional && v.default === undefined && template.includes(`{${name}}`) }]));
}

/**
 * The current rolling authenticator code for a vendor account whose seed is stored in ClikDeploy.
 * The seed never leaves ClikDeploy; this returns only the six-digit code and how long it stays valid.
 * Returns { error } with a plain reason when the code cannot be fetched (CLI missing, no such account, etc.).
 */
type MfaNode = { status?: string; reason?: string; error?: string | { code?: string; message?: string }; message?: string; data?: MfaNode };
/** The CLI reports a refusal as `error: { code, message }`; a route body reports it as `error: "..."`. */
const mfaReason = (node: MfaNode): string | undefined => node.reason || (typeof node.error === 'string' ? node.error : node.error?.message) || node.message;
export async function vendorMfaCode(account: string, signal?: AbortSignal): Promise<{ code: string; secondsRemaining: number } | { error: string }> {
  if (!account.trim()) return { error: 'no account given' };
  const shown = await runCli('clikdeploy', ['tools', 'run', 'admin_vendor_mfa_code', '--args-json', JSON.stringify({ account: account.trim() })], { signal, timeoutMs: 30_000, maxChars: 1_000_000 });
  if (shown.missing) return { error: 'the clikdeploy CLI is not installed on this machine' };
  const parsed = firstJsonObject<MfaNode>(shown.text);
  if (!parsed) return { error: 'ClikDeploy returned nothing readable' };
  // `tools run` wraps the route body once, and the route wraps the code payload in its own `data`: two levels.
  const envelope: MfaNode = (parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed);
  const inner = (envelope.data && typeof envelope.data === 'object' ? envelope.data : envelope) as { code?: unknown; secondsRemaining?: unknown };
  if (parsed.status === 'error' || envelope.status === 'error' || typeof inner.code !== 'string') {
    return { error: mfaReason(envelope) || mfaReason(parsed) || 'no code was returned (is the account stored, and does this key own it?)' };
  }
  return { code: inner.code, secondsRemaining: typeof inner.secondsRemaining === 'number' ? inner.secondsRemaining : 30 };
}

/** The account keys of the authenticator seeds ClikDeploy holds for this owner (no seeds, no codes). Empty when it cannot be asked. */
export async function vendorMfaAccounts(signal?: AbortSignal): Promise<string[]> {
  const shown = await runCli('clikdeploy', ['tools', 'run', 'admin_vendor_mfa_list'], { signal, timeoutMs: 30_000, maxChars: 1_000_000 });
  if (shown.missing) return [];
  const parsed = firstJsonObject<{ status?: string; data?: { data?: { accounts?: Array<{ account?: unknown }> } } }>(shown.text);
  if (!parsed || parsed.status === 'error') return [];
  return (parsed.data?.data?.accounts ?? []).map(row => row.account).filter((account): account is string => typeof account === 'string');
}

/**
 * The stored authenticator account that belongs to a site: the one whose first part ("bamboohr" of "bamboohr/developer-portal")
 * is a label of the site's host (developers.bamboohr.com). Undefined when none or several match: guessing between two accounts
 * would type a wrong code, and a site locks an account after a few of those.
 */
export function vendorMfaAccountFor(siteUrl: string, accounts: readonly string[]): string | undefined {
  let labels: string[];
  try { labels = new URL(siteUrl).hostname.toLowerCase().split('.'); } catch { /* fallback-ok: not a URL matches no account */ return undefined; }
  const matches = accounts.filter(account => { const vendor = account.split('/')[0]!.toLowerCase(); return vendor.length >= 3 && labels.includes(vendor); });
  return matches.length === 1 ? matches[0] : undefined;
}

/** The connection destinations that fit each auth kind a connector declares. Every kind but basic sends one value; the delivery
 * shapes it into what the connector's own spec declares (declaredCustomProps / customAuthBody), so no kind is refused before sending. */
// Basic connectors may declare one-key auth (basic.keyAs). The connect route
// owns that check; the broad auth kind alone cannot reject an API-key delivery.
/** declaredAuthKind's answer for a connector the AI Gateway serves with an API key: its key goes to the AI account destination only. */
export const AI_GATEWAY_KIND = 'ai-gateway';
const ACCEPTS: Record<string, string[]> = { [AI_GATEWAY_KIND]: [AI_KEY_DESTINATION], 'api-key': ['clikdeploy-connection'], basic: ['clikdeploy-connection', 'clikdeploy-connection-basic', 'clikdeploy-connection-basic-key'], custom: ['clikdeploy-connection'], jwt: ['clikdeploy-connection'], 'aws-sigv4': ['clikdeploy-connection'], oauth: ['clikdeploy-connection'] };

/** A connector's named credential fields, when its auth is custom, jwt, oauth1 or mtls (ClikDeploy's connect takes { props }). */
export interface CustomProps { kind: string; props: Record<string, { required?: boolean; secret?: boolean; type?: string; label?: string }> }

type StoredSpec = { auth?: { kind?: string; custom?: { props?: CustomProps['props'] }; signing?: { scheme?: string } } };
/** The CLI can print a raw tool result or wrap it for JSON output; the API adds its own data envelope. */
function storedSpec(text: string): StoredSpec | undefined {
  type Reply = { status?: string; success?: boolean; spec?: StoredSpec; data?: Reply };
  let reply = firstJsonObject<Reply>(text);
  for (let depth = 0; reply && depth < 4; depth++, reply = reply.data) {
    if (reply.status === 'error' || reply.status === 'failed' || reply.success === false) return undefined;
    if (reply.spec?.auth) return reply.spec;
  }
  return undefined;
}
const isSecretProp = (field: CustomProps['props'][string]): boolean => field.secret === true || field.type === 'secret' || field.type === 'secret_text';
export async function declaredCustomProps(integration: string, signal?: AbortSignal): Promise<CustomProps | undefined> {
  const stored = await runCli('clikdeploy', ['tools', 'run', 'connector_spec_get', '--args-json', JSON.stringify({ id: integration })], { signal, timeoutMs: 20_000, maxChars: 4_000_000 });
  if (stored.missing || stored.code !== 0) return undefined;
  const auth = storedSpec(stored.text)?.auth;
  if (!auth?.kind || !['custom', 'jwt', 'oauth1', 'mtls'].includes(auth.kind) || !auth.custom?.props || !Object.keys(auth.custom.props).length) return undefined;
  return { kind: auth.kind, props: auth.custom.props };
}

/** The { props } a custom-auth connect takes: the captured key in its secret prop (named by `prop`, else the only secret one, else the
 * only one), the declared props given as values beside it; values that are not props stay base-URL values. */
export function customAuthBody(custom: CustomProps, key: string, values: Record<string, string>, prop?: string): { props: Record<string, string>; rest: Record<string, string> } | { problem: string } {
  const names = Object.keys(custom.props);
  const secrets = names.filter(n => isSecretProp(custom.props[n]!));
  const target = prop ?? (secrets.length === 1 ? secrets[0] : names.length === 1 ? names[0] : undefined);
  const describe = names.map(n => `${n}${isSecretProp(custom.props[n]!) ? ' (secret)' : ''}${custom.props[n]!.required ? '' : ' (optional)'}`).join(', ');
  if (!target || !names.includes(target)) return { problem: `declares ${custom.kind} auth with props ${describe}: say which one the captured key is with with.prop, and give the others as values ({"name": "text" or "secret:<saved name>"}).` };
  const props: Record<string, string> = { [target]: key };
  const rest: Record<string, string> = {};
  for (const [name, v] of Object.entries(values)) (names.includes(name) ? props : rest)[name] = v;
  const missing = names.filter(n => custom.props[n]!.required && !props[n]);
  if (missing.length) return { problem: `declares ${custom.kind} auth with props ${describe}; the captured key went to ${target}, and ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} still needed: give ${missing.length === 1 ? 'it' : 'them'} as values ({"${missing[0]}": "text" or "secret:<saved name>"}).` };
  return { props, rest };
}

function describeShapes(integration: string, kind: string): string {
  const shapes: Record<string, string> = {
    'api-key': `{"to":"clikdeploy-connection","with":{"integration":"${integration}"}} (the captured key is the API key)`,
    oauth: `{"to":"clikdeploy-connection","with":{"integration":"${integration}"}} (the captured key is a token; the connector may prefer oauth_connect)`,
    basic: `{"to":"clikdeploy-connection-basic","with":{"integration":"${integration}","username":"<name or secret:<saved name>>"}} (the captured key is the PASSWORD), or {"to":"clikdeploy-connection-basic-key","with":{"integration":"${integration}"}} (the captured key is the USERNAME; add "password" for a fixed one, else blank)`,
    'aws-sigv4': `a saved accessKeyId/secretAccessKey pair, optionally sessionToken, packed as JSON and sent through clikdeploy-connection for ${integration}`,
    custom: `named props: the captured key fills the secret prop (with.prop names it when there are several), and the other props go as values, e.g. {"to":"clikdeploy-connection","with":{"integration":"${integration}","prop":"app_secret"},"connectionValues":{"app_id":"secret:<saved name>"}}`,
    jwt: `named props, like custom auth: the captured key fills the secret prop, the public one goes as a value`,
    [AI_GATEWAY_KIND]: `{"to":"${AI_KEY_DESTINATION}","with":{"provider":"${integration}"}} (an AI Gateway provider: the key becomes the Gateway account of its owner, the email saved with the key, not a separate connection)`,
  };
  if (kind === AI_GATEWAY_KIND) return `${integration} is an AI Gateway provider. Accepted: ${shapes[kind]}.`;
  return `${integration} declares ${kind} auth. Accepted: ${shapes[kind] ?? `none of the known shapes (auth kind "${kind}")`}.`;
}

/** The auth kind a connector declares (api-key, basic, custom, oauth), or undefined when it cannot be told. */
export async function declaredAuthKind(integration: string, signal?: AbortSignal): Promise<string | undefined> {
  const shown = await runCli('clikdeploy', ['integrations', 'show', integration], { signal, timeoutMs: 30_000, maxChars: 4_000_000 });
  if (shown.missing) return undefined;
  const parsed = firstJsonObject<{ status?: string; data?: { auth?: { kind?: string }; wiring?: { ai?: { options?: { envKey?: unknown } } } } }>(shown.text);
  // A connector the AI Gateway serves with an API key (its wiring names the env key) takes its key as a Gateway account, not as a
  // connection: connected here it became a second, ownerless home for the same key (Nebius, 2026-12-10).
  if (parsed?.status !== 'error' && typeof parsed?.data?.wiring?.ai?.options?.envKey === 'string') return AI_GATEWAY_KIND;
  const kind = parsed?.status === 'error' ? undefined : parsed?.data?.auth?.kind;
  if (kind !== 'custom' || !integration.startsWith('amazonaws-')) return kind;
  // The public catalogue omits signing metadata: read the stored definition for this special shape.
  const stored = await runCli('clikdeploy', ['tools', 'run', 'connector_spec_get', '--args-json', JSON.stringify({ id: integration })], { signal, timeoutMs: 20_000, maxChars: 4_000_000 });
  const spec = stored.code === 0 ? storedSpec(stored.text) : undefined;
  return spec?.auth?.signing?.scheme === 'aws-sigv4' ? 'aws-sigv4' : kind;
}

/** What `values` may hold for a connector, in words: the names, what each is, and the format. */
function describeDeclared(integration: string, declared: DeclaredValues): string {
  const names = Object.entries(declared).map(([name, info]) => `${name}${info.label ? ` (${info.label}${info.description ? `: ${info.description}` : ''})` : ''}`);
  return names.length ? `${integration} takes these values: ${names.join('; ')}. Each is ${VALUE_FORMAT}.` : `${integration} takes no values.`;
}

/** The first problem with the plan, in words the agent can act on; undefined when it is sound.
 * With `declared`, the connection values are checked against the connector's own list. */
export async function destinationProblem(stateDir: string, list: readonly unknown[], declared?: (integration: string) => Promise<DeclaredValues | undefined>, authKind?: (integration: string) => Promise<string | undefined>): Promise<string | undefined> {
  const all = await loadDestinations(stateDir);
  for (const [index, item] of list.entries()) {
    const at = `send_to[${index}]`;
    const d = item as Destination | null;
    if (!d || typeof d !== 'object' || typeof d.to !== 'string') return `${at} needs {to: "<destination>", with: {...}}. ${EXAMPLE}`;
    const template = all[d.to];
    if (!template) return `${at}: no destination named "${d.to}". Known: ${describeKnown(all)}. The user adds more with \`clikcode computer destination add\`. ${EXAMPLE}`;
    if (d.connectionValues !== undefined) {
      if (!takesConnectionValues(template)) return `${at}: connectionValues only goes with clikdeploy-connection or clikdeploy-connection-basic, not "${d.to}".`;
      const read = readConnectionValues(d.connectionValues);
      if (read.problem) return `${at}: ${read.problem}`;
      const refs = Object.entries(read.values ?? {}).flatMap(([name, v]) => { const m = VAULT_REF.exec(v); return m ? [[name, m[1]!] as const] : []; });
      if (refs.length) {
        // A list that cannot be read is not "not there": the plan waits for one that can.
        const names = await check('agent/computer/secret-destinations', namedSecretNames(stateDir));
        if (!names.known) return `${at}: the Secrets Manager could not be read to check the saved secrets named (${names.reason}).`;
        const have = names.value;
        const lost = refs.find(([, saved]) => !have.includes(saved));
        if (lost) return `${at}: values.${lost[0]} names a saved secret "${lost[1]}" that is not in the Secrets Manager.`;
      }
    }
    if (authKind && CONNECTION_TO.has(d.to) && takesConnectionValues(template) && typeof d.with?.integration === 'string' && SAFE_VALUE.test(d.with.integration)) {
      const kind = await authKind(d.with.integration).catch(quiet('agent/computer/secret-destinations'));
      if (kind && kind in ACCEPTS && !ACCEPTS[kind]!.includes(d.to)) return `${at}: ${d.to} does not fit ${d.with.integration}. ${describeShapes(d.with.integration, kind)}`;
    }
    if (declared && takesConnectionValues(template) && typeof d.with?.integration === 'string' && SAFE_VALUE.test(d.with.integration)) {
      const known = await declared(d.with.integration).catch(quiet('agent/computer/secret-destinations'));
      if (known) {
        const given = Object.keys(readConnectionValues(d.connectionValues).values ?? {});
        const unknown = given.filter(name => !(name in known));
        const missing = Object.entries(known).filter(([name, info]) => info.required !== false && !given.includes(name)).map(([name]) => name);
        if (unknown.length || missing.length) return `${at}: ${unknown.length ? `values has ${unknown.join(', ')}, which ${d.with.integration} does not take` : `${d.with.integration} needs a value for ${missing.join(', ')}`}. ${describeDeclared(d.with.integration, known)} Example: {"to":"${d.to}","with":{"integration":"${d.with.integration}"},"values":{${Object.keys(known).map(name => `"${name}":"..."`).join(',')}}}`;
      }
    }
    const names = template.vaultSlots?.length ? await check('agent/computer/secret-destinations', namedSecretNames(stateDir)) : { known: true as const, value: [] as string[] };
    // Unread: a saved secret's name could pass as a plain value, and a named one could not be found.
    if (!names.known) return `${at}: the Secrets Manager could not be read to check the saved secrets this needs (${names.reason}).`;
    const saved = names.value;
    for (const slot of slotsOf(template)) {
      const value = d.with?.[slot];
      const ref = typeof value === 'string' && template.vaultSlots?.includes(slot) ? VAULT_REF.exec(value) : null;
      // A saved secret's name without the prefix would be sent as the value itself: YouTube's OAuth app was saved with the client id
      // "google/connectors-client-id", and Google refused every sign-in.
      if (!ref && typeof value === 'string' && template.vaultSlots?.includes(slot) && saved.includes(value)) return `${at}: with.${slot} is the name of a saved secret. Pass it as "secret:${value}" so its value is sent.`;
      if (ref) {
        if (!saved.includes(ref[1]!)) return `${at}: with.${slot} names a saved secret "${ref[1]}" that is not in the Secrets Manager.`;
        continue;
      }
      if (template.optionalSlots?.includes(slot) && (value === undefined || value === '')) continue;
      if (typeof value === 'string' && value && template.optionalSlots?.includes(slot) && !SAFE_VALUE.test(value)) return `${at}: "${d.to}" takes with.${slot} only as letters, digits, dot, dash, underscore and slash, with no spaces (it is optional: leave it out, or write it like "acme-console").`;
      if (typeof value !== 'string' || !SAFE_VALUE.test(value)) return `${at}: "${d.to}" needs with.${slot} (letters, digits, dot, dash, underscore, slash; not starting with a dash). ${EXAMPLE}`;
    }
  }
  return undefined;
}

/** One pass, so a key that happens to contain {{...}} text is never read as a slot. */
function fill(text: string, params: Record<string, string>, secret: string, raw: Record<string, string> = {}): string {
  return text.replace(SLOT, (_all, slot: string, json?: string) => slot === 'secret' ? (json ? JSON.stringify(secret).slice(1, -1) : secret) : slot in raw ? raw[slot]! : params[slot] ?? '');
}

export type Delivery = { label: string; ok: boolean; message: string; cause?: string };

const say = (text: string): string => {
  const start = text.indexOf('{');
  if (start >= 0) {
    try {
      const parsed = JSON.parse(text.slice(start)) as { message?: string; error?: string | { message?: string; code?: string }; data?: { message?: string; error?: string | { message?: string }; appliedToWebProcess?: boolean; reloadReason?: string } };
      const failure = typeof parsed.error === 'object' ? parsed.error.message ?? parsed.error.code : parsed.error;
      const inner = typeof parsed.data?.error === 'object' ? parsed.data.error.message : parsed.data?.error;
      const line = [parsed.message ?? failure ?? parsed.data?.message ?? inner, parsed.data?.appliedToWebProcess !== undefined ? `appliedToWebProcess=${parsed.data.appliedToWebProcess}` : '', parsed.data?.reloadReason].filter(Boolean).join(' · ');
      return line; // valid JSON that says nothing: nothing, not the last lines of the object (`} } }`)
    } catch { /* fail-open-ok: not JSON: use the last lines */ }
  }
  return text.trim().split('\n').slice(-3).join(' ').slice(0, 300);
};

/** The first JSON object in a command's output, whatever the command printed around it (a warning before it, a hint after it). */
export function firstJsonObject<T>(text: string): T | undefined {
  for (let at = text.indexOf('{'); at >= 0; at = text.indexOf('{', at + 1)) {
    if (at > 0 && text[at - 1] !== '\n') continue; // a real object starts a line; braces inside a sentence do not
    try { const value = JSON.parse(text.slice(at)) as unknown; if (value && typeof value === 'object') return value as T; } catch { /* fail-open-ok: try the next line start */ }
    // Output followed by more text: take up to the last closing brace.
    const end = text.lastIndexOf('}');
    if (end > at) { try { const value = JSON.parse(text.slice(at, end + 1)) as unknown; if (value && typeof value === 'object') return value as T; } catch { /* fail-open-ok: keep looking */ } }
  }
  return undefined;
}

type Shown = { status?: string; message?: string; data?: { connection?: { status?: string } | null; accounts?: { status?: string }[] } };
/** Whether ClikDeploy now holds an active connection for the connector: asked of ClikDeploy, not read from the connect command's output. */
export async function connectionState(integration: string, signal?: AbortSignal): Promise<{ connected: boolean; reason?: string }> {
  const shown = await runCli('clikdeploy', ['integrations', 'show', integration], { signal, timeoutMs: 60_000, maxChars: 4_000_000 });
  if (shown.missing) return { connected: false, reason: 'the clikdeploy command is not installed on this computer' };
  const parsed = firstJsonObject<Shown>(shown.text);
  if (!parsed) return { connected: false, reason: `could not read the connection back (${say(shown.text) || 'no answer'})` };
  if (parsed.status === 'error') return { connected: false, reason: `could not read the connection back (${(parsed.message ?? 'error').split('\n')[0]})` };
  const statuses = [parsed.data?.connection?.status, ...(parsed.data?.accounts ?? []).map(account => account.status)].filter(Boolean);
  if (statuses.includes('active')) return { connected: true };
  return { connected: false, reason: statuses.length ? `${integration} shows a connection with status "${statuses[0]}", not active` : `ClikDeploy shows no connection for ${integration}` };
}

type Answer = { jsonrpc?: unknown; error?: unknown; result?: { isError?: boolean; content?: Array<{ type?: string; text?: string }> }; status?: unknown; success?: unknown; message?: unknown; detail?: unknown; code?: unknown; approvalRequired?: unknown; data?: Answer };
/** A request destination's answer as one delivery: HTTP status, then the body as JSON (an SSE stream: its last data line), an MCP
 * tools/call result read through to the tool's own text. `ok` only when nothing in it says otherwise; the words are the service's. */
export function requestDelivery(label: string, answer: { status: number; body: string }): Delivery {
  const parse = (text: string): Answer | undefined => { try { const v = JSON.parse(text) as unknown; return v && typeof v === 'object' ? v as Answer : undefined; } catch { return undefined; } };
  const lines = answer.body.split('\n').map(line => line.trim());
  const sse = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).reverse().map(parse).find(Boolean);
  let node = sse ?? parse(answer.body.trim());
  let failed = answer.status >= 400;
  let said = '';
  let cause: string | undefined;
  if (node?.jsonrpc !== undefined) {
    const rpcError = node.error as { message?: string; code?: unknown } | undefined;
    if (rpcError) { failed = true; said = rpcError.message ?? 'the service answered with an error'; node = undefined; }
    else {
      const text = (node.result?.content ?? []).filter(part => part.type === 'text').map(part => part.text ?? '').join('\n');
      if (node.result?.isError) failed = true;
      node = parse(text) ?? undefined;
      if (!node) said = text;
    }
  }
  const words = (n: Answer | undefined): string | undefined => {
    for (let at = n, depth = 0; at && depth < 4; at = at.data, depth++) {
      const error = typeof at.error === 'string' ? at.error : typeof at.error === 'object' && at.error ? (at.error as { message?: string }).message : undefined;
      const text = (typeof at.detail === 'string' && at.detail) || error || (typeof at.message === 'string' && at.message);
      if (text) return text;
    }
    return undefined;
  };
  for (let at = node, depth = 0; at && depth < 4; at = at.data, depth++) {
    if (at.approvalRequired === true) return { label, ok: false, cause: 'approval-required', message: `NOT delivered: ${HELD_FOR_APPROVAL}. The key is still saved; send it again once the write is approved.` };
    if (at.error === true || (typeof at.error === 'string' && at.error) || (at.error && typeof at.error === 'object') || at.status === 'error' || at.success === false) failed = true;
    const code = typeof at.code === 'string' ? at.code : typeof at.error === 'object' && at.error ? (at.error as { code?: unknown }).code : undefined;
    if (typeof code === 'string' && !cause) cause = code;
  }
  said = scrubSecrets(words(node) ?? said).replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!failed) return { label, ok: true, message: said || `delivered (HTTP ${answer.status})` };
  const message = said || `the service answered HTTP ${answer.status}`;
  return { label, ok: false, message: /^NOT\b/.test(message) ? message : `NOT delivered: ${message}`, ...(cause ? { cause } : {}) };
}

/** What a connect ClikDeploy held for approval says, word for word (ClikDeploy's connector worker reads it: credential-reuse.ts reuseCause). */
export const HELD_FOR_APPROVAL = "held for a person's approval - ClikDeploy did not run the connect";

/** Wait before the one retry of an empty reply. */
const SEND_RETRY_DELAY_MS = 1_500;

const JSON_FAILURE = /Unexpected end of JSON input|Unexpected token[^\n]*JSON|is not valid JSON|JSON\.parse|non-JSON/i;
/** The HTTP status the clikdeploy CLI put in its JSON error (`httpStatus`, its --json error shape); undefined when it printed none. */
function replyStatus(text: string): number | undefined {
  const parsed = firstJsonObject<{ status?: string; httpStatus?: unknown }>(text);
  return parsed?.status === 'error' && typeof parsed.httpStatus === 'number' ? parsed.httpStatus : undefined;
}
/** The connect call gave back nothing usable: a bad-gateway family status, or -- from a CLI that printed no JSON error -- no words at
 * all with a failing exit, a JSON parse failure, or a bad-gateway status in its words. */
function emptyReply(result: { code: number | null; text: string }): boolean {
  const status = replyStatus(result.text);
  if (status !== undefined) return status >= 500 && status <= 504;
  const text = result.text.trim();
  if (!text) return result.code !== 0;
  if (result.code === 0 && !JSON_FAILURE.test(text)) return false;
  return JSON_FAILURE.test(text) || /\b(?:HTTP\s*)?50[0-4]\b|bad gateway|service unavailable|gateway time-?out/i.test(text) && !/"status"\s*:\s*"error"/.test(text);
}
function describeEmptyReply(result: { code: number | null; text: string }): string {
  const text = result.text.replace(/\s+/g, ' ').trim();
  const status = replyStatus(result.text) ?? /\b(?:HTTP\s*)?([45]\d\d)\b/.exec(text)?.[1];
  return `ClikDeploy's connect call returned an empty or non-JSON reply (${status ? `HTTP ${status}` : 'HTTP status not shown by the command'}, exit ${result.code ?? 'none'}${text ? `, it said: "${text.slice(0, 160)}"` : ', it printed nothing'})`;
}

/** Why a key was not sent: the CLI could not take it on stdin, and the command line is no place for it. */
function noStdinMessage(program: string, support: Exclude<CliStdinSupport, 'yes'>): string {
  if (support === 'missing') return `The ${program} command is not installed on this computer.`;
  const why = support === 'old'
    ? `the installed ${program} is older than 1.0.35 and cannot read --args-json from stdin`
    : `\`${program} --version\` did not answer (timed out, failed, or printed no version), so it is not known to read --args-json from stdin`;
  return `${why}; the key is never put on the command line, where other processes can read it. Update ${program} (or retry once it answers), then send it again with send_secret. The key is still saved.`;
}

/** `hidden`: slot values the worker itself supplies (a saved login's username, for send_login). They fill a slot the agent left out,
 * and are not part of the delivery's label, so they are in nothing the agent reads back.
 * `owner`: the login recorded with the saved key (its meta.owner). It fills an `owner` slot the plan left empty, and joins the JSON of an
 * admin_ai_add_api_key command that has no owner field (a destination saved before it had one), so ClikDeploy names and updates the
 * owner's account instead of adding a numbered one. */
/** The environment for a `clikdeploy` call made for this chat: the chat's permission mode, when it can be read (clikdeploy-mcp-serve.ts), else none. */
async function sessionModeEnv(): Promise<NodeJS.ProcessEnv | undefined> {
  const { chatPermissionMode } = await import('../../integrations/clikdeploy/mcp-serve.js');
  const mode = await chatPermissionMode().catch(quiet('agent/computer/secret-destinations'));
  return mode ? { ...process.env, CLIKDEPLOY_PERMISSION_MODE: mode } : undefined;
}

export async function sendToDestinations(stateDir: string, list: readonly Destination[], value: string, signal?: AbortSignal, options: { retryDelayMs?: number; hidden?: Record<string, string>; owner?: string } = {}): Promise<Delivery[]> {
  const all = await loadDestinations(stateDir);
  const out: Delivery[] = [];
  for (const d of list) {
    const template = all[d.to]!;
    const given = d.with ?? {};
    const label = `${d.to}${Object.keys(given).length ? ` (${Object.values(given).join(', ')})` : ''}`;
    // A vault slot is read here, at the last moment: the agent only ever named the secret.
    const params: Record<string, string> = {};
    let unreadable: string | undefined;
    for (const [slot, raw] of Object.entries(given)) {
      const ref = template.vaultSlots?.includes(slot) ? VAULT_REF.exec(raw) : null;
      if (!ref) { params[slot] = raw; continue; }
      const read = await check('agent/computer/secret-destinations', readNamedSecret(stateDir, ref[1]!));
      if (!read.known) { unreadable = `The saved secret "${ref[1]}" could not be read (${read.reason}), so ${slot} could not be filled.`; break; }
      const stored = (read.value ?? '').trim();
      if (!stored || !SAFE_VALUE.test(stored)) { unreadable = `The saved secret "${ref[1]}" is missing or is not a plain id, so ${slot} could not be filled.`; break; }
      params[slot] = stored;
    }
    if (unreadable) { out.push({ label, ok: false, message: unreadable }); continue; }
    for (const [slot, hidden] of Object.entries(options.hidden ?? {})) if (!(slot in given)) params[slot] = hidden;
    const owner = options.owner?.trim();
    if (owner && SAFE_VALUE.test(owner) && !params.owner && slotsOf(template).includes('owner')) params.owner = owner;
    const [program, ...args] = template.run.map(part => fill(part, params, value));
    // Base-URL values (Algolia's app_id) ride in the same JSON as the key, under the name ClikDeploy's connect route reads.
    let stdin = template.stdin !== undefined ? fill(template.stdin, params, value) : undefined;
    const extra = takesConnectionValues(template) ? readConnectionValues(d.connectionValues) : {};
    if (extra.problem) { out.push({ label, ok: false, message: `NOT connected: ${extra.problem}` }); continue; }
    // A value given as secret:<name> is read from the vault now, so the agent never has to see it.
    if (extra.values) {
      let bad: string | undefined;
      for (const [name, v] of Object.entries(extra.values)) {
        const ref = VAULT_REF.exec(v);
        if (!ref) continue;
        const read = await check('agent/computer/secret-destinations', readNamedSecret(stateDir, ref[1]!));
        if (!read.known) { bad = `The saved secret "${ref[1]}" could not be read (${read.reason}), so ${name} could not be filled.`; break; }
        const stored = (read.value ?? '').trim();
        if (!VALUE_TEXT.test(stored)) { bad = `The saved secret "${ref[1]}" is missing or is not a plain value, so ${name} could not be filled (${VALUE_FORMAT}).`; break; }
        extra.values[name] = stored;
      }
      if (bad) { out.push({ label, ok: false, message: `NOT connected: ${bad}` }); continue; }
    }
    if (template.request) {
      // The values go in as one JSON object; every other slot as filled above (one pass, so a key holding {{...}} stays text).
      const body = template.stdin !== undefined ? fill(template.stdin, params, value, { values: JSON.stringify(extra.values ?? {}) }) : undefined;
      try {
        const answer = await tokenRequest(stateDir, template.request.token, { path: template.request.path, ...(template.request.method ? { method: template.request.method } : {}), headers: template.request.headers ?? {}, ...(body !== undefined ? { body } : {}), timeoutMs: 120_000, ...(signal ? { signal } : {}) });
        out.push(requestDelivery(label, answer));
      } catch (error) {
        out.push({ label, ok: false, cause: 'tool-unavailable', message: `NOT delivered: ${scrubSecrets(error instanceof Error ? error.message : String(error)).slice(0, 300)}` });
      }
      continue;
    }
    // The connect request is one JSON object, wherever the template keeps it: on stdin (`--args-json -`) or inline in the flag.
    // The connection values join it as `baseUrlVariables`, the name the connect tool reads; it is then sent on stdin when the
    // installed CLI reads it there; a CLI that cannot is refused, since the key never goes on the command line.
    const dash = args.indexOf('--args-json');
    if (template.verify === 'connection' && dash >= 0 && args[dash + 1] !== undefined) {
      const inStdin = args[dash + 1] === '-';
      const text = inStdin ? stdin ?? '' : args[dash + 1]!;
      let body: Record<string, unknown>;
      try { body = JSON.parse(text) as Record<string, unknown>; } catch { out.push({ label, ok: false, message: `NOT connected: the destination "${d.to}" has no JSON in its --args-json (saved destinations: \`clikcode computer destination list\`).` }); continue; }
      if (extra.values && Object.keys(extra.values).length) body = { ...body, baseUrlVariables: extra.values };
      const json = JSON.stringify(body);
      const support = await cliStdinSupport(program!, signal);
      if (support !== 'yes') { out.push({ label, ok: false, cause: 'tool-unavailable', message: `NOT connected: ${noStdinMessage(program!, support)}` }); continue; }
      args[dash + 1] = '-'; stdin = json;
    } else if (stdin !== undefined && extra.values && Object.keys(extra.values).length) {
      out.push({ label, ok: false, message: `NOT connected: the destination "${d.to}" has no --args-json to carry the values.` }); continue;
    }
    if (owner && SAFE_VALUE.test(owner) && args.includes('admin_ai_add_api_key') && stdin && dash >= 0 && args[dash + 1] === '-') {
      try { const body = JSON.parse(stdin) as Record<string, unknown>; if (!body.owner) stdin = JSON.stringify({ ...body, owner }); } catch { /* fail-open-ok: not JSON; ClikDeploy refuses it in its own words */ }
    }
    if (stdin === '') stdin = undefined;
    // Any other template: \`--args-json -\` is read from stdin on clikdeploy 1.0.35 and later. The JSON carries the key, so it
    // never goes inline on argv (every process on the computer can read that): an older or unanswering CLI is a failed delivery.
    if (stdin !== undefined && dash >= 0 && args[dash + 1] === '-') {
      const support = await cliStdinSupport(program!, signal);
      if (support !== 'yes') { out.push({ label, ok: false, cause: 'tool-unavailable', message: `NOT delivered: ${noStdinMessage(program!, support)}` }); continue; }
    }
    // The chat's permission mode rides with the ClikDeploy call (the CLI sends it as x-clikdeploy-permission-mode), so the platform leaves asking to the chat, as it does for the tools a turn reaches.
    const env = program === 'clikdeploy' ? await sessionModeEnv() : undefined;
    const cli = { ...(stdin !== undefined ? { stdin } : {}), ...(env ? { env } : {}), signal, timeoutMs: 90_000 };
    let result = await runCli(program!, args, cli);
    // An empty or non-JSON reply (a 502 while the proxy restarts) is retried once; the CLI cannot say more than its own words.
    if (!result.missing && template.verify === 'connection' && emptyReply(result)) {
      await sleep(options.retryDelayMs ?? SEND_RETRY_DELAY_MS);
      result = await runCli(program!, args, cli);
    }
    if (result.missing) { out.push({ label, ok: false, cause: 'tool-unavailable', message: `The ${program} command is not installed on this computer.` }); continue; }
    // Custom, JWT, OAuth1 and mTLS connectors take their credential as named props (auth.custom.props), and ClikDeploy says so
    // ("Provide { props: … }"). Then, and only then, the declared props are read: the captured key fills its secret prop, declared
    // props given as values (plain, or secret:<saved name>) join it, and the call is made once more. Sent as { apiKey } these were
    // refused every time (Lark, iLovePDF, PixelBin), and our own message said they could not be sent at all.
    if (template.verify === 'connection' && params.integration && dash >= 0 && /Provide \{ props/.test(result.text)) {
      const custom = await declaredCustomProps(params.integration, signal).catch(quiet('agent/computer/secret-destinations'));
      const shaped = custom ? customAuthBody(custom, value, extra.values ?? {}, given.prop) : { problem: 'asks for named props, and its declared props could not be read' };
      if ('problem' in shaped) { out.push({ label, ok: false, message: `NOT connected: ${params.integration} ${shaped.problem}` }); continue; }
      const sent = JSON.parse(args[dash + 1] === '-' ? stdin ?? '{}' : args[dash + 1]!) as Record<string, unknown>;
      const { apiKey: _key, baseUrlVariables: _values, ...keep } = sent;
      const reshaped = JSON.stringify({ ...keep, props: shaped.props, ...(Object.keys(shaped.rest).length ? { baseUrlVariables: shaped.rest } : {}) });
      if (args[dash + 1] === '-') stdin = reshaped; else args[dash + 1] = reshaped;
      result = await runCli(program!, args, { ...cli, ...(stdin !== undefined ? { stdin } : {}) });
    }
    if (template.verify === 'connection' && params.integration) {
      // One line, whatever the command printed: `connected` only when ClikDeploy itself lists an active connection.
      const said = scrubSecrets(say(result.text)).replace(/\s+/g, ' ').slice(0, 160);
      const state = await connectionState(params.integration, signal);
      if (emptyReply(result)) {
        // The reply was empty or not JSON: what happened is asked of ClikDeploy, and the status and a short excerpt are shown.
        if (state.connected) { out.push({ label, ok: true, message: 'connected (the connect call\'s reply was empty or not JSON, but ClikDeploy lists an active connection)' }); continue; }
        out.push({ label, ok: false, message: `NOT connected: ${scrubSecrets(describeEmptyReply(result))}${state.reason ? `; ${state.reason}` : ''}. The key is still saved; send it again with send_secret.` });
        continue;
      }
      // ClikDeploy did not run the connect: it holds a person's scoped key's writes for their approval (no live authenticator unlock).
      // Said in fixed words, so a caller can tell it from anything the vendor said about the key: nothing was learned about the key.
      const held = firstJsonObject<{ data?: { approvalRequired?: unknown; message?: unknown } }>(result.text)?.data;
      if (held?.approvalRequired === true) {
        out.push({ label, ok: false, cause: 'approval-required', message: `NOT connected: ${HELD_FOR_APPROVAL}${typeof held.message === 'string' && held.message ? ` (${scrubSecrets(held.message).replace(/\s+/g, ' ').slice(0, 160)})` : ''}. The key is still saved; send it again once the write is approved.` });
        continue;
      }
      const failed = result.code !== 0 || /"status"\s*:\s*"error"/.test(result.text) || /"success"\s*:\s*false/.test(result.text);
      if (failed && /Provide \{/.test(result.text)) {
        const kind = await declaredAuthKind(params.integration, signal).catch(quiet('agent/computer/secret-destinations'));
        out.push({ label, ok: false, message: `NOT connected: ${d.to} sent the wrong shape. ${kind ? describeShapes(params.integration, kind) : `Basic auth takes username and password: use clikdeploy-connection-basic (key = password) or clikdeploy-connection-basic-key (key = username).`}` });
        continue;
      }
      const reason = failed ? said || `the connect command failed (exit ${result.code})` : state.reason ? `${state.reason}${said ? `; the command said: ${said}` : ''}` : '';
      const answer = firstJsonObject<{ error?: { code?: string }; data?: { error?: { code?: string }; code?: string } }>(result.text);
      const cause = answer?.error?.code ?? answer?.data?.error?.code ?? answer?.data?.code;
      out.push(state.connected && !failed ? { label, ok: true, message: 'connected' } : { label, ok: false, message: `NOT connected: ${scrubSecrets(reason || 'no active connection found after connecting')}`, ...(typeof cause === 'string' ? { cause } : {}) });
      continue;
    }
    const ok = result.code === 0;
    // Never an empty tail: a delivery always says something a person can act on.
    out.push({ label, ok, message: scrubSecrets(say(result.text)).trim() || (ok ? 'delivered (the command succeeded and printed nothing)' : `failed (exit ${result.code ?? 'none'}, the command printed nothing)`) });
  }
  return out.map(delivery => delivery.message.trim() ? delivery : { ...delivery, message: delivery.ok ? 'delivered' : 'NOT delivered: no reason was given' });
}
