/** ClikDeploy's side of sending a captured key: the destinations that reach its CLI, the connectors it declares (what auth they take, which
 * values they need), the authenticator seeds it keeps, and the read-back that says a connection is active. The core delivers any other
 * destination itself (agent/computer/secret-destinations.ts); this is offered to it as `secrets` and `authenticator` (platform/platform.ts). */
import { runCli } from '../../agent/computer/run-cli.js';
import { cliStdinSupport } from '../../agent/computer/cli-stdin-support.js';
import { SAFE_VALUE, VALUE_FORMAT, firstJsonObject, noStdinMessage, plainDelivery, readConnectionValues, say, takesConnectionValues, type Delivery } from '../../agent/computer/delivery-support.js';
import { scrubSecrets } from '../../agent/computer/secret-scrubber.js';
import type { Destination, Template } from '../../agent/computer/secret-destinations.js';
import { handBrowserSession } from './browser-session.js';
import { connectionState } from './connection-state.js';
import { quiet } from '../../runtime/lifecycle-log.js';
import { sleep } from '../../runtime/sleep.js';
import type { Authenticator, ConnectorLookups, DeclaredValues, SecretRoutes, SecretSend } from '../../platform/platform.js';

/** The destination that hands an authenticator seed to ClikDeploy, which then is its only home. */
export const VENDOR_MFA_DESTINATION = 'clikdeploy-vendor-mfa';
/** The destination that adds an AI provider key to ClikDeploy's AI Gateway. */
export const AI_KEY_DESTINATION = 'clikdeploy-ai-account';
/** `{{secret|json}}` is the key as it must sit inside a JSON string. */
const JSON_ARGS = (fields: string): string => `{${fields}}`;

export const DESTINATIONS: Readonly<Record<string, Template>> = {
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
};

const CONNECTION_TO = new Set(['clikdeploy-connection', 'clikdeploy-connection-basic', 'clikdeploy-connection-basic-key']);
const CONNECTION_SLOTS = new Set(['integration', 'username', 'password']);


/** A connection destination holds only integration, username and password in `with`; any other name there is a connection value
 * (`--with org_api_key=...` on the command line has no other place to go). */
function reshape(item: Destination): Destination {
  let rest = item;
  let connectionValues = rest.connectionValues;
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
}

/** A saved destination that connects a key through connect_connector is read back like the built-in ones: an older saved copy of a
 * built-in (written before `verify` existed) or a hand-made one must not fall through to a bare "delivered". */
function adopt(template: Template, slots: readonly string[]): Template {
  if (template.verify || !template.run.includes('connect_connector') || !slots.includes('integration')) return template;
  return { ...template, verify: 'connection' };
}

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

/** The environment for a `clikdeploy` call made for this chat: the chat's permission mode, when it can be read (clikdeploy-mcp-serve.ts), else none. */
async function sessionModeEnv(): Promise<NodeJS.ProcessEnv | undefined> {
  const { chatPermissionMode } = await import('../../integrations/clikdeploy/mcp-serve.js');
  const mode = await chatPermissionMode().catch(quiet('agent/computer/secret-destinations'));
  return mode ? { ...process.env, CLIKDEPLOY_PERMISSION_MODE: mode } : undefined;
}


/** The first problem with one plan item that only ClikDeploy can see: a connector that takes another auth shape, or other values. */
async function problem(d: Destination, template: Template, at: string, lookups: ConnectorLookups = {}): Promise<string | undefined> {
  const { authKind, declared } = lookups;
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
  return undefined;
}

/** Whether ClikDeploy delivers this destination: its CLI, or a connection it reads back. */
const owns = (template: Template): boolean => template.verify === 'connection' || template.run[0] === 'clikdeploy';

/** One destination ClikDeploy delivers: the key goes on stdin to its CLI, and a connection is confirmed by asking it. */
async function send(request: SecretSend): Promise<Delivery> {
  const { destination: d, template, label, params, given, secret: value, owner, signal } = request;
  const program = request.program;
  const args = [...request.args];
  let stdin = request.stdin;
  const extra = { values: request.connectionValues };
  const options = { retryDelayMs: request.retryDelayMs };
    // The connect request is one JSON object, wherever the template keeps it: on stdin (`--args-json -`) or inline in the flag.
    // The connection values join it as `baseUrlVariables`, the name the connect tool reads; it is then sent on stdin when the
    // installed CLI reads it there; a CLI that cannot is refused, since the key never goes on the command line.
    const dash = args.indexOf('--args-json');
    if (template.verify === 'connection' && dash >= 0 && args[dash + 1] !== undefined) {
      const inStdin = args[dash + 1] === '-';
      const text = inStdin ? stdin ?? '' : args[dash + 1]!;
      let body: Record<string, unknown>;
      try { body = JSON.parse(text) as Record<string, unknown>; } catch { return ({ label, ok: false, message: `NOT connected: the destination "${d.to}" has no JSON in its --args-json (saved destinations: \`clikcode computer destination list\`).` }); }
      if (extra.values && Object.keys(extra.values).length) body = { ...body, baseUrlVariables: extra.values };
      const json = JSON.stringify(body);
      const support = await cliStdinSupport(program!, signal);
      if (support !== 'yes') { return ({ label, ok: false, cause: 'tool-unavailable', message: `NOT connected: ${noStdinMessage(program!, support)}` }); }
      args[dash + 1] = '-'; stdin = json;
    } else if (stdin !== undefined && extra.values && Object.keys(extra.values).length) {
      return ({ label, ok: false, message: `NOT connected: the destination "${d.to}" has no --args-json to carry the values.` });
    }
    if (owner && SAFE_VALUE.test(owner) && args.includes('admin_ai_add_api_key') && stdin && dash >= 0 && args[dash + 1] === '-') {
      try { const body = JSON.parse(stdin) as Record<string, unknown>; if (!body.owner) stdin = JSON.stringify({ ...body, owner }); } catch { /* fail-open-ok: not JSON; ClikDeploy refuses it in its own words */ }
    }
    if (stdin === '') stdin = undefined;
    // Any other template: \`--args-json -\` is read from stdin on clikdeploy 1.0.35 and later. The JSON carries the key, so it
    // never goes inline on argv (every process on the computer can read that): an older or unanswering CLI is a failed delivery.
    if (stdin !== undefined && dash >= 0 && args[dash + 1] === '-') {
      const support = await cliStdinSupport(program!, signal);
      if (support !== 'yes') { return ({ label, ok: false, cause: 'tool-unavailable', message: `NOT delivered: ${noStdinMessage(program!, support)}` }); }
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
    if (result.missing) { return ({ label, ok: false, cause: 'tool-unavailable', message: `The ${program} command is not installed on this computer.` }); }
    // Custom, JWT, OAuth1 and mTLS connectors take their credential as named props (auth.custom.props), and ClikDeploy says so
    // ("Provide { props: … }"). Then, and only then, the declared props are read: the captured key fills its secret prop, declared
    // props given as values (plain, or secret:<saved name>) join it, and the call is made once more. Sent as { apiKey } these were
    // refused every time (Lark, iLovePDF, PixelBin), and our own message said they could not be sent at all.
    if (template.verify === 'connection' && params.integration && dash >= 0 && /Provide \{ props/.test(result.text)) {
      const custom = await declaredCustomProps(params.integration, signal).catch(quiet('agent/computer/secret-destinations'));
      const shaped = custom ? customAuthBody(custom, value, extra.values ?? {}, given.prop) : { problem: 'asks for named props, and its declared props could not be read' };
      if ('problem' in shaped) { return ({ label, ok: false, message: `NOT connected: ${params.integration} ${shaped.problem}` }); }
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
        if (state.connected) { return ({ label, ok: true, message: 'connected (the connect call\'s reply was empty or not JSON, but ClikDeploy lists an active connection)' }); }
        return ({ label, ok: false, message: `NOT connected: ${scrubSecrets(describeEmptyReply(result))}${state.reason ? `; ${state.reason}` : ''}. The key is still saved; send it again with send_secret.` });
      }
      // ClikDeploy did not run the connect: it holds a person's scoped key's writes for their approval (no live authenticator unlock).
      // Said in fixed words, so a caller can tell it from anything the vendor said about the key: nothing was learned about the key.
      const held = firstJsonObject<{ data?: { approvalRequired?: unknown; message?: unknown } }>(result.text)?.data;
      if (held?.approvalRequired === true) {
        return ({ label, ok: false, cause: 'approval-required', message: `NOT connected: ${HELD_FOR_APPROVAL}${typeof held.message === 'string' && held.message ? ` (${scrubSecrets(held.message).replace(/\s+/g, ' ').slice(0, 160)})` : ''}. The key is still saved; send it again once the write is approved.` });
      }
      const failed = result.code !== 0 || /"status"\s*:\s*"error"/.test(result.text) || /"success"\s*:\s*false/.test(result.text);
      if (failed && /Provide \{/.test(result.text)) {
        const kind = await declaredAuthKind(params.integration, signal).catch(quiet('agent/computer/secret-destinations'));
        return ({ label, ok: false, message: `NOT connected: ${d.to} sent the wrong shape. ${kind ? describeShapes(params.integration, kind) : `Basic auth takes username and password: use clikdeploy-connection-basic (key = password) or clikdeploy-connection-basic-key (key = username).`}` });
      }
      const reason = failed ? said || `the connect command failed (exit ${result.code})` : state.reason ? `${state.reason}${said ? `; the command said: ${said}` : ''}` : '';
      const answer = firstJsonObject<{ error?: { code?: string }; data?: { error?: { code?: string }; code?: string } }>(result.text);
      const cause = answer?.error?.code ?? answer?.data?.error?.code ?? answer?.data?.code;
      return (state.connected && !failed ? { label, ok: true, message: 'connected' } : { label, ok: false, message: `NOT connected: ${scrubSecrets(reason || 'no active connection found after connecting')}`, ...(typeof cause === 'string' ? { cause } : {}) });
    }
  return plainDelivery(label, result);
}

export const clikDeploySecrets: SecretRoutes = {
  destinations: DESTINATIONS,
  adopt,
  reshape,
  owns,
  problem,
  send,
  state: connectionState,
  handBrowserSession,
  declaredValues: declaredConnectionValues,
  authKind: declaredAuthKind,
};

export const clikDeployAuthenticator: Authenticator = {
  destination: VENDOR_MFA_DESTINATION,
  code: vendorMfaCode,
  accounts: vendorMfaAccounts,
  accountFor: vendorMfaAccountFor,
};
