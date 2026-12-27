/** Where a captured key can go: a name for a command, nothing more.
 *
 * A destination is a command line with slots: `{{secret}}` is where the key goes,
 * `{{anything-else}}` is filled by the agent (`send_to: [{ to: "github-secret",
 * with: { repo: "owner/name", key: "API_KEY" } }]`). The key is put in by the worker at the
 * moment of capture, so it is in nothing the agent writes or reads.
 *
 * A few defaults ship as plain data below (the GitHub CLI, the ClikCode account store), and a signed-in platform adds its own
 * (platform/platform.ts `secrets`); no other code path runs a command. The user adds their own
 * with one line (`clikcode computer destination add`), kept in `computer/destinations.json`. The agent cannot add or change one, so what can ever
 * run is decided by the user, not by a page the agent happens to be reading. */
import { check, swallowed } from '../../runtime/lifecycle-log.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runCli } from './run-cli.js';
import { SAFE_VALUE, VALUE_FORMAT, VALUE_TEXT, VAULT_REF, SLOT, fill, plainDelivery, readConnectionValues, takesConnectionValues, type Delivery } from './delivery-support.js';
import { platforms } from '../../platform/index.js';
import type { ConnectorLookups } from '../../platform/platform.js';
import { namedSecretNames, readNamedSecret } from './credential-vault.js';
import { scrubSecrets } from './secret-scrubber.js';
import { tokenRequest } from './token-request.js';
import { objectOrEmpty, updateJsonFile } from '../../session/store/json-file.js';

/** `connectionValues`: for a destination that connects a key to a service, the per-account values its address needs
 * ({app_id: "WJUQDEJ3SG"}); sent along with the key by the platform that delivers it. Not secrets. */
export type Destination = { to: string; with?: Record<string, string>; connectionValues?: Record<string, string> | string; /** The plain name of `connectionValues`. */ values?: Record<string, string> | string };
/** `vaultSlots`: slots whose value may be `secret:<saved name>`, read from the vault when it is sent, so the agent
 * never sees it. For a value that is not a secret but looks like one to every filter (an OAuth client id). */
export type Template = { run: string[]; stdin?: string; about?: string; vaultSlots?: string[];
  /** Slots that may be left out (they are then empty), such as the blank password of a basic login whose key is the username. */
  optionalSlots?: string[];
  /** `connection`: success is not the command's word for it. After it runs, ClikDeploy is asked whether `integration` now has an active connection. */
  verify?: 'connection';
  /** Deliver as ONE HTTPS request instead of a command: the filled stdin is the body, sent to `path` on the site the vault token
   * `token` was made for (\`clikcode computer token generate\`), with that token as its Bearer credential (token-request.ts). The key
   * reaches the service under the service's own credential for this computer, not the signed-in person's. `{{values}}` in the stdin is
   * the connection values given at send time, as a JSON object. The answer is read as JSON, or as an MCP tools/call result. */
  request?: { token: string; path: string; method?: string; headers?: Record<string, string> } };

const DEFAULT_DESTINATIONS: Readonly<Record<string, Template>> = {
  'github-secret': { about: 'a GitHub repository secret (repo, key)', run: ['gh', 'secret', 'set', '{{key}}', '--repo', '{{repo}}'], stdin: '{{secret}}' },
  // A harness's own API key (OpenCode's, from opencode.ai/auth) signed into a ClikCode account on this machine: the sign-in reads it
  // from stdin as a pasted key, so it is never on screen. `label`: the account to sign in again (left out: the harness's only one
  // that needs a sign-in, else a new account).
  'clikcode-account': { about: 'sign a ClikCode harness account in with this key (harness, e.g. opencode; label optional: the account to sign in again)', optionalSlots: ['label'],
    run: ['clikcode', 'accounts', 'login', '{{harness}}', '--label', '{{label}}'], stdin: '{{secret}}\n' },
};

/** A plan in whatever honest shape the agent gave it: a list, one {to, with}, or just a name. */
export function normalizeSendTo(value: unknown): Destination[] | undefined {
  const plain = (item: Destination): Destination => {
    if (!item || typeof item !== 'object') return item;
    const { values, ...first } = item;
    const named: Destination = first.connectionValues === undefined && values !== undefined ? { ...first, connectionValues: values } : first;
    // A platform that delivers destinations of its own may keep some of their parts out of `with` (secret-routes `reshape`).
    return platforms.with('secrets').reduce((item, platform) => platform.secrets.reshape(item), named);
  };
  if (Array.isArray(value)) return (value as Destination[]).map(plain);
  // A harness whose cached schema lacks a nested argument can hand it over as JSON text.
  if (typeof value === 'string' && /^\s*[[{]/.test(value)) { try { return normalizeSendTo(JSON.parse(value)); } catch { /* fallback-ok: text that is not JSON is no plan */ return undefined; } }
  if (typeof value === 'string' && value) return [{ to: value }];
  if (value && typeof value === 'object') return [plain(value as Destination)];
  return undefined;
}

/** A correction's working example, made from the first destination that exists, so it is never one this computer does not have. */
const exampleOf = (all: Readonly<Record<string, Template>>): string => {
  const [name, template] = Object.entries(all)[0] ?? ['github-secret', DEFAULT_DESTINATIONS['github-secret']!];
  const slots = Object.fromEntries(slotsOf(template).map((slot) => [slot, slot === 'key' ? 'API_KEY' : `<${slot}>`]));
  return `Example: ${JSON.stringify({ to: name, with: slots })}`;
};

const NAME = /^[a-z][a-z0-9-]{1,40}$/;
const destinationsFile = (stateDir: string): string => path.join(stateDir, 'computer', 'destinations.json');

export async function loadDestinations(stateDir: string): Promise<Record<string, Template>> {
  let own: Record<string, Template> = {};
  try { own = JSON.parse(await fs.readFile(destinationsFile(stateDir), 'utf8')) as Record<string, Template>; } catch (error) { /* none added yet */ swallowed('agent/computer/secret-destinations', error); }
  // The destinations a signed-in platform adds, the built-in ones, then the user's own, which win by name. A platform recognizes a saved copy of one of its
  // own (an older one, or one made by hand) and completes it.
  const routes = platforms.with('secrets').map((platform) => platform.secrets);
  const merged: Record<string, Template> = { ...Object.assign({}, ...routes.map((route) => route.destinations)), ...DEFAULT_DESTINATIONS, ...own };
  for (const [name, template] of Object.entries(merged)) for (const route of routes) merged[name] = route.adopt(merged[name] ?? template, slotsOf(merged[name] ?? template));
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

/** The first problem with the plan, in words the agent can act on; undefined when it is sound. With `lookups`, a platform that
 * delivers some destinations checks them against what it declares (liveLookups). */
export async function destinationProblem(stateDir: string, list: readonly unknown[], options: { lookups?: ConnectorLookups; signal?: AbortSignal } = {}): Promise<string | undefined> {
  const all = await loadDestinations(stateDir);
  for (const [index, item] of list.entries()) {
    const at = `send_to[${index}]`;
    const d = item as Destination | null;
    if (!d || typeof d !== 'object' || typeof d.to !== 'string') return `${at} needs {to: "<destination>", with: {...}}. ${exampleOf(all)}`;
    const template = all[d.to];
    if (!template) return `${at}: no destination named "${d.to}". Known: ${describeKnown(all)}. The user adds more with \`clikcode computer destination add\`. ${exampleOf(all)}`;
    if (d.connectionValues !== undefined) {
      if (!takesConnectionValues(template)) return `${at}: connectionValues only goes with a destination that connects a key to a service, not "${d.to}".`;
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
    for (const route of platforms.with('secrets').map((platform) => platform.secrets)) {
      const found = await route.problem(d, template, at, options.lookups);
      if (found) return found;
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
      if (typeof value !== 'string' || !SAFE_VALUE.test(value)) return `${at}: "${d.to}" needs with.${slot} (letters, digits, dot, dash, underscore, slash; not starting with a dash). ${exampleOf(all)}`;
    }
  }
  return undefined;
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
    if (at.approvalRequired === true) return { label, ok: false, cause: 'approval-required', message: `NOT delivered: held for a person's approval. The key is still saved; send it again once the write is approved.` };
    if (at.error === true || (typeof at.error === 'string' && at.error) || (at.error && typeof at.error === 'object') || at.status === 'error' || at.success === false) failed = true;
    const code = typeof at.code === 'string' ? at.code : typeof at.error === 'object' && at.error ? (at.error as { code?: unknown }).code : undefined;
    if (typeof code === 'string' && !cause) cause = code;
  }
  said = scrubSecrets(words(node) ?? said).replace(/\s+/g, ' ').trim().slice(0, 400);
  if (!failed) return { label, ok: true, message: said || `delivered (HTTP ${answer.status})` };
  const message = said || `the service answered HTTP ${answer.status}`;
  return { label, ok: false, message: /^NOT\b/.test(message) ? message : `NOT delivered: ${message}`, ...(cause ? { cause } : {}) };
}

/** `hidden`: slot values the worker itself supplies (a saved login's username, for send_login). They fill a slot the agent left out,
 * and are not part of the delivery's label, so they are in nothing the agent reads back.
 * `owner`: the login recorded with the saved key (its meta.owner). It fills an `owner` slot the plan left empty, and joins the JSON of an
 * admin_ai_add_api_key command that has no owner field (a destination saved before it had one), so ClikDeploy names and updates the
 * owner's account instead of adding a numbered one. */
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
    // A destination a platform delivers is delivered by it: its own command and its own proof that it arrived.
    const route = platforms.with('secrets').map((platform) => platform.secrets).find((candidate) => candidate.owns(template));
    if (route) {
      out.push(await route.send({ stateDir, destination: d, template, label, program: program!, args, ...(stdin !== undefined ? { stdin } : {}), params, given, secret: value, ...(extra.values ? { connectionValues: extra.values } : {}), ...(owner ? { owner } : {}), ...(options.retryDelayMs !== undefined ? { retryDelayMs: options.retryDelayMs } : {}), ...(signal ? { signal } : {}) }));
      continue;
    }
    if (extra.values && Object.keys(extra.values).length) { out.push({ label, ok: false, message: `NOT delivered: the destination "${d.to}" takes no connection values.` }); continue; }
    const result = await runCli(program!, args, { ...(stdin ? { stdin } : {}), signal, timeoutMs: 90_000 });
    if (result.missing) { out.push({ label, ok: false, cause: 'tool-unavailable', message: `The ${program} command is not installed on this computer.` }); continue; }
    out.push(plainDelivery(label, result));
  }
  return out.map(delivery => delivery.message.trim() ? delivery : { ...delivery, message: delivery.ok ? 'delivered' : 'NOT delivered: no reason was given' });
}

/** The lookups a platform that delivers destinations answers from what it declares (which auth a connector takes, which values it needs). */
export function liveLookups(signal?: AbortSignal): ConnectorLookups {
  const route = platforms.first('secrets');
  return route ? { declared: (id) => route.declaredValues(id, signal), authKind: (id) => route.authKind(id, signal) } : {};
}
