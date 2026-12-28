import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addDestination, destinationProblem, loadDestinations, normalizeSendTo, removeDestination, sendToDestinations, slotsOf } from './secret-destinations.js';
import { declaredCustomProps, declaredAuthKind, declaredConnectionValues } from '../../integrations/clikdeploy/secrets.js';
import type { DeclaredValues } from '../../platform/platform.js';
import { forgetSecrets, registerSecret } from './secret-scrubber.js';
import { forgetCliStdinSupport, versionAtLeast } from './cli-stdin-support.js';
import { lockCredentialVault, saveNamedSecret } from './credential-vault.js';

const VALUE = 'salad_live_9f8e7d6c5b4a39281706';
let dir = '';
let bin = '';
const oldPath = process.env.PATH;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'clikcode-dest-')); bin = join(dir, 'bin'); await mkdir(bin); process.env.PATH = `${bin}:${oldPath}`; registerSecret(VALUE); });
afterEach(async () => { forgetCliStdinSupport(); process.env.PATH = oldPath; forgetSecrets(); lockCredentialVault(dir); await rm(dir, { recursive: true, force: true }); });
/** The fake records what arrived on stdin, where the --args-json JSON (and so the key) is sent. */
const recordArgsJson = (): string => `cat > "${dir}/stdin"`;
/** A fake clikdeploy answers `--version` as a current CLI (one that reads --args-json from stdin) unless its script answers it. */
const fake = async (name: string, script: string): Promise<void> => {
  const version = name === 'clikdeploy' && !script.includes('--version') ? 'if [ "$1" = --version ]; then echo 1.0.36; exit 0; fi\n' : '';
  await writeFile(join(bin, name), `#!/bin/sh\n${version}${script}\n`); await chmod(join(bin, name), 0o755);
};

it('ships a few destinations as plain data, each naming the slots the agent fills', async () => {
  const all = await loadDestinations(dir);
  expect(Object.keys(all)).toEqual(['clikdeploy-secret', 'clikdeploy-app-secret', 'clikdeploy-compute', 'clikdeploy-connector', 'clikdeploy-usage-reader', 'clikdeploy-ai-account', 'clikdeploy-connection', 'clikdeploy-connection-basic', 'clikdeploy-connection-basic-key', 'clikdeploy-vendor-mfa', 'github-secret', 'clikcode-account']);
  expect(slotsOf(all['clikdeploy-secret']!)).toEqual(['key']);
  expect(slotsOf(all['clikdeploy-compute']!)).toEqual(['provider', 'field']);
  expect(slotsOf(all['clikdeploy-connector']!)).toEqual(['integration', 'client_id']);
  expect(slotsOf(all['clikdeploy-ai-account']!)).toEqual(['provider', 'owner', 'label']);
  expect(slotsOf(all['clikdeploy-connection']!)).toEqual(['integration']);
  expect(slotsOf(all['clikdeploy-connection-basic']!)).toEqual(['integration', 'username']);
  expect(slotsOf(all['github-secret']!)).toEqual(['key', 'repo']);
  expect(slotsOf(all['clikcode-account']!)).toEqual(['harness', 'label']);
});

it('a saved destination that connects a key through connect_connector is read back from ClikDeploy, never answered with a bare "delivered"', async () => {
  const run = ['clikdeploy', 'tools', 'run', 'connect_connector', '--args-json', '-', '--confirm'];
  await addDestination(dir, 'clikdeploy-connection', { run, stdin: '{"integrationId":"{{integration}}","apiKey":"{{secret|json}}"}' });
  await addDestination(dir, 'my-connect', { run, stdin: '{"integrationId":"{{integration}}","apiKey":"{{secret|json}}"}' });
  await addDestination(dir, 'other-tool', { run: ['clikdeploy', 'tools', 'run', 'something_else'], stdin: '{{secret}}' });
  const all = await loadDestinations(dir);
  expect(all['clikdeploy-connection']!.verify).toBe('connection');
  expect(all['my-connect']!.verify).toBe('connection');
  expect(all['other-tool']!.verify).toBeUndefined();
});

it('answers a bad plan with what to fix, including the list of destinations', async () => {
  expect(await destinationProblem(dir, [{ to: 'clikdeploy-secret', with: { key: 'SALAD_API_KEY' } }])).toBeUndefined();
  expect(await destinationProblem(dir, [{ to: 'nope' }])).toContain('Known: clikdeploy-secret(key)');
  expect(await destinationProblem(dir, [{ to: 'clikdeploy-secret' }])).toContain('needs with.key');
  expect(await destinationProblem(dir, [{ to: 'clikdeploy-secret', with: { key: '--evil' } }])).toContain('needs with.key');
  expect(await destinationProblem(dir, [{ to: 'github-secret', with: { repo: 'a/b', key: 'K"; rm' } }])).toContain('needs with.key');
  expect(await destinationProblem(dir, ['x'])).toContain('needs {to:');
});

it('fills the key in JSON-escaped, and the slots from the agent, then relays the answer without the key', async () => {
  await fake('clikdeploy', `printf '%s\\n' "$@" > "${dir}/argv"; ${recordArgsJson()}; echo '{"status":"success","message":"saved ${VALUE}","data":{"appliedToWebProcess":true}}'`);
  const json = '{"type":"service_account","private_key":"-----BEGIN KEY-----\\nabc\\n-----END KEY-----"}';
  const [result] = await sendToDestinations(dir, [{ to: 'clikdeploy-compute', with: { provider: 'GCP', field: 'serviceAccountJson' } }], json);
  expect(result).toMatchObject({ ok: true, label: 'clikdeploy-compute (GCP, serviceAccountJson)' });
  expect(result!.message).toContain('appliedToWebProcess=true');
  expect(result!.message).not.toContain(VALUE);
  const argv = (await readFile(join(dir, 'argv'), 'utf8')).split('\n');
  expect(argv.slice(0, 3)).toEqual(['tools', 'run', 'admin_compute_save_credentials']);
  expect(argv[argv.indexOf('--args-json') + 1]).toBe('-');
  expect(argv.join(' ')).not.toContain(json);
  const sent = JSON.parse(await readFile(join(dir, 'stdin'), 'utf8')) as { provider: string; credentials: Record<string, string> };
  expect(sent).toEqual({ provider: 'GCP', credentials: { serviceAccountJson: json } });
});

it('files a usage key under its provider: the key JSON-escaped in the tool arguments, the label optional', async () => {
  await fake('clikdeploy', `printf '%s\\n' "$@" > "${dir}/argv"; ${recordArgsJson()}; echo '{"status":"success","data":{"success":true}}'`);
  const secret = 'sk-ant-admin01-a"b\\c_d-0123456789';
  const [result] = await sendToDestinations(dir, [{ to: 'clikdeploy-usage-reader', with: { provider: 'anthropic' } }], secret);
  expect(result).toMatchObject({ ok: true });
  const argv = (await readFile(join(dir, 'argv'), 'utf8')).split('\n');
  expect(argv.slice(0, 3)).toEqual(['tools', 'run', 'admin_ai_manage']);
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ action: 'add_usage_reader', provider: 'anthropic', secret, label: '' });
});

it('adds a provider API key to the Gateway account vault, not just the platform environment', async () => {
  await fake('clikdeploy', `printf '%s\\n' "$@" > "${dir}/argv"; ${recordArgsJson()}; echo '{"status":"success","data":{"account":{"provider":"cartesia","label":"Cartesia 1"}}}'`);
  const secret = 'cartesia-key-a"b\\c-0123456789';
  const [result] = await sendToDestinations(dir, [{ to: 'clikdeploy-ai-account', with: { provider: 'cartesia' } }], secret);
  expect(result).toMatchObject({ ok: true });
  expect(result!.message).not.toContain(secret);
  const argv = (await readFile(join(dir, 'argv'), 'utf8')).split('\n');
  expect(argv.slice(0, 3)).toEqual(['tools', 'run', 'admin_ai_add_api_key']);
  expect(argv).toContain('--confirm');
  expect(argv[argv.indexOf('--args-json') + 1]).toBe('-');
  expect(argv.join(' ')).not.toContain(secret);
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ provider: 'cartesia', apiKey: secret, owner: '', label: '' });
});

it('registers a connector\'s OAuth app: the client id from the agent, the secret JSON-escaped, no code or password asked', async () => {
  await fake('clikdeploy', `printf '%s\\n' "$@" > "${dir}/argv"; ${recordArgsJson()}; echo '{"status":"success","data":{"success":true,"data":{"applied":true}}}'`);
  const secret = 'GOCSPX-a"b\\c_d-0123456789';
  const [result] = await sendToDestinations(dir, [{ to: 'clikdeploy-connector', with: { integration: 'googlesheets', client_id: '1234-abc.apps.googleusercontent.com' } }], secret);
  expect(result).toMatchObject({ ok: true, label: 'clikdeploy-connector (googlesheets, 1234-abc.apps.googleusercontent.com)' });
  const argv = (await readFile(join(dir, 'argv'), 'utf8')).split('\n');
  expect(argv.slice(0, 3)).toEqual(['tools', 'run', 'admin_platform_save_connector_credentials']);
  expect(argv).toContain('--confirm');
  expect(argv.some(arg => /password|totp/i.test(arg))).toBe(false);
  expect(argv[argv.indexOf('--args-json') + 1]).toBe('-');
  expect(argv.join(' ')).not.toContain(secret);
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ integrationId: 'googlesheets', clientId: '1234-abc.apps.googleusercontent.com', clientSecret: secret });
  // A slot that is not a plain id is refused before anything runs.
  expect(await destinationProblem(dir, [{ to: 'clikdeploy-connector', with: { integration: 'googlesheets', client_id: '--evil' } }])).toContain('needs with.client_id');
  expect(await destinationProblem(dir, [{ to: 'clikdeploy-connector', with: { integration: 'googlesheets' } }])).toContain('needs with.client_id');
});

it('a client id the agent never saw: client_id may name a saved secret, read from the vault only when it is sent', async () => {
  await saveNamedSecret(dir, 'google/connectors-client-id', '1234567890-abcdefghij.apps.googleusercontent.com', { url: 'https://example.com' });
  await fake('clikdeploy', `printf '%s\\n' "$@" > "${dir}/argv"; ${recordArgsJson()}; echo '{}'`);
  const plan = [{ to: 'clikdeploy-connector', with: { integration: 'googlesheets', client_id: 'secret:google/connectors-client-id' } }];
  expect(await destinationProblem(dir, plan)).toBeUndefined();
  const [result] = await sendToDestinations(dir, plan, 'GOCSPX-clientsecret0123456789abcd');
  expect(result).toMatchObject({ ok: true, label: 'clikdeploy-connector (googlesheets, secret:google/connectors-client-id)' });
  const argv = (await readFile(join(dir, 'argv'), 'utf8')).split('\n');
  expect(argv[argv.indexOf('--args-json') + 1]).toBe('-');
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ integrationId: 'googlesheets', clientId: '1234567890-abcdefghij.apps.googleusercontent.com', clientSecret: 'GOCSPX-clientsecret0123456789abcd' });
  // A name that is not saved is refused before anything runs, and a slot that is not a vault slot never reads one.
  expect(await destinationProblem(dir, [{ to: 'clikdeploy-connector', with: { integration: 'googlesheets', client_id: 'secret:no/such' } }])).toContain('not in the Secrets Manager');
  expect(await destinationProblem(dir, [{ to: 'clikdeploy-connector', with: { integration: 'googlesheets', client_id: 'google/connectors-client-id' } }])).toContain('Pass it as "secret:google/connectors-client-id"');
  // Any other slot takes "secret:..." as the plain text it is: the vault is never read for it.
  await sendToDestinations(dir, [{ to: 'clikdeploy-secret', with: { key: 'secret:google/connectors-client-id' } }], 'a-value');
  const other = (await readFile(join(dir, 'argv'), 'utf8')).split('\n');
  expect(other[other.indexOf('--args-json') + 1]).toBe('-');
  const sent = JSON.parse(await readFile(join(dir, 'stdin'), 'utf8')) as { key: string; value: string };
  expect(sent).toEqual({ key: 'secret:google/connectors-client-id', value: 'a-value' });
  expect(JSON.stringify(sent)).not.toContain('apps.googleusercontent.com');
});

it('reads a key containing {{...}} text as plain text, not as a slot', async () => {
  await fake('clikdeploy', `printf '%s\\n' "$@" > "${dir}/argv"; ${recordArgsJson()}; echo '{}'`);
  await sendToDestinations(dir, [{ to: 'clikdeploy-secret', with: { key: 'MY_KEY' } }], 'abc{{key}}def');
  const argv = (await readFile(join(dir, 'argv'), 'utf8')).split('\n');
  expect(argv[argv.indexOf('--args-json') + 1]).toBe('-');
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ key: 'MY_KEY', value: 'abc{{key}}def' });
});

it('connects a vendor key through ClikDeploy without putting it in process arguments', async () => {
  await fake('clikdeploy', `case "$1" in integrations) echo '{"status":"success","data":{"connection":{"status":"active"}}}';; *) printf '%s\\n' "$@" > "${dir}/argv"; ${recordArgsJson()}; echo '{}';; esac`);
  const [result] = await sendToDestinations(dir, [{ to: 'clikdeploy-connection', with: { integration: 'acme' } }], VALUE);
  expect(result).toMatchObject({ ok: true });
  const argv = await readFile(join(dir, 'argv'), 'utf8');
  expect(argv).toContain('connect_connector');
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ integrationId: 'acme', apiKey: VALUE });
});

it('sends on stdin when the destination says so, so the key is in no command line', async () => {
  await fake('gh', `printf '%s\\n' "$@" > "${dir}/gh-argv"; cat > "${dir}/gh-stdin"`);
  const [result] = await sendToDestinations(dir, [{ to: 'github-secret', with: { repo: 'owner/app', key: 'SALAD_API_KEY' } }], VALUE);
  expect(result!.ok).toBe(true);
  expect(await readFile(join(dir, 'gh-stdin'), 'utf8')).toBe(VALUE);
  expect(await readFile(join(dir, 'gh-argv'), 'utf8')).not.toContain(VALUE);
});

it('lets the user add a destination in one line, and the agent can then use it by name', async () => {
  await addDestination(dir, 'my-vault', { run: ['vaultcli', 'put', '{{path}}'], stdin: '{{secret}}', about: 'my vault' });
  await fake('vaultcli', `printf '%s\\n' "$@" > "${dir}/v-argv"; cat > "${dir}/v-stdin"; echo ok`);
  expect(await destinationProblem(dir, [{ to: 'my-vault', with: { path: 'kv/salad' } }])).toBeUndefined();
  const [result] = await sendToDestinations(dir, [{ to: 'my-vault', with: { path: 'kv/salad' } }], VALUE);
  expect(result).toMatchObject({ ok: true, label: 'my-vault (kv/salad)' });
  expect(await readFile(join(dir, 'v-stdin'), 'utf8')).toBe(VALUE);
  expect(await readFile(join(dir, 'v-argv'), 'utf8')).toContain('kv/salad');
  expect(await removeDestination(dir, 'my-vault')).toBe(true);
  expect(await removeDestination(dir, 'my-vault')).toBe(false);
  expect(await destinationProblem(dir, [{ to: 'my-vault', with: { path: 'x' } }])).toContain('no destination named');
});

it('refuses to add a destination that would never carry the key, or has a bad name', async () => {
  await expect(addDestination(dir, 'no-key', { run: ['echo', 'hi'] })).rejects.toThrow('{{secret}}');
  await expect(addDestination(dir, 'Bad Name', { run: ['echo', '{{secret}}'] })).rejects.toThrow('lower-case');
  await expect(addDestination(dir, 'empty', { run: [] })).rejects.toThrow('command');
});

it('keeps going after a destination fails, says which failed and why, and says when the program is missing', async () => {
  await fake('clikdeploy', `echo '{"status":"error","message":"step-up required"}'; exit 2`);
  process.env.PATH = bin; // only the fake: no gh on this path
  const results = await sendToDestinations(dir, [{ to: 'clikdeploy-secret', with: { key: 'K_KEY' } }, { to: 'github-secret', with: { repo: 'a/b', key: 'X_KEY' } }], VALUE);
  expect(results[0]).toMatchObject({ ok: false });
  expect(results[0]!.message).toContain('step-up required');
  expect(results[1]!.message).toContain('not installed');
});

it('reads a plan a harness handed over as JSON text, because its cached schema did not know the argument', () => {
  expect(normalizeSendTo('{"to":"clikdeploy-compute","with":{"provider":"GCP","field":"serviceAccountJson"}}')).toEqual([{ to: 'clikdeploy-compute', with: { provider: 'GCP', field: 'serviceAccountJson' } }]);
  expect(normalizeSendTo('[{"to":"github-secret","with":{"repo":"a/b","key":"K_KEY"}}]')).toHaveLength(1);
  expect(normalizeSendTo('clikdeploy-secret')).toEqual([{ to: 'clikdeploy-secret' }]);
  expect(normalizeSendTo('{broken')).toBeUndefined();
});

it('connects a vendor key as a ClikDeploy connection through the product\'s own connect capability, the key JSON-escaped and never in a flag', async () => {
  await fake('clikdeploy', `case "$1" in integrations) echo '{"status":"success","data":{"connection":{"status":"active"}}}';; *) printf '%s\\n' "$@" > "${dir}/argv"; ${recordArgsJson()}; echo '{"status":"success","data":{"success":true,"data":{"status":"active"}}}';; esac`);
  const secret = 'ab"c\\d_0123456789';
  const [result] = await sendToDestinations(dir, [{ to: 'clikdeploy-connection', with: { integration: 'ipinfo' } }], secret);
  expect(result).toMatchObject({ ok: true, label: 'clikdeploy-connection (ipinfo)' });
  const argv = (await readFile(join(dir, 'argv'), 'utf8')).split('\n');
  expect(argv.slice(0, 3)).toEqual(['tools', 'run', 'connect_connector']);
  expect(argv[argv.indexOf('--args-json') + 1]).toBe('-');
  expect(argv.join(' ')).not.toContain(secret);
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ integrationId: 'ipinfo', apiKey: secret });
});

it('a username the vendor hides from the browser (Mux\'s token id): the basic-auth username may name a saved secret, read from the vault only when sent', async () => {
  await saveNamedSecret(dir, 'mux/token-id', '3f2a9c1e-token-id-uuid', { url: 'https://example.com' });
  await fake('clikdeploy', `case "$1" in integrations) echo '{"status":"success","data":{"connection":{"status":"active"}}}';; *) printf '%s\\n' "$@" > "${dir}/argv"; ${recordArgsJson()}; echo '{}';; esac`);
  const plan = [{ to: 'clikdeploy-connection-basic', with: { integration: 'mux', username: 'secret:mux/token-id' } }];
  expect(await destinationProblem(dir, plan)).toBeUndefined();
  const [result] = await sendToDestinations(dir, plan, 'the-token-secret-0123456789');
  expect(result).toMatchObject({ ok: true });
  const argv = (await readFile(join(dir, 'argv'), 'utf8')).split('\n');
  expect(argv[argv.indexOf('--args-json') + 1]).toBe('-');
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ integrationId: 'mux', username: '3f2a9c1e-token-id-uuid', password: 'the-token-secret-0123456789' });
  // A plain username still goes through as written, and a name that is not saved is refused before anything runs.
  await sendToDestinations(dir, [{ to: 'clikdeploy-connection-basic', with: { integration: 'upstash', username: 'me@example.com' } }], 'k-0123456789abcdef');
  const plain = (await readFile(join(dir, 'argv'), 'utf8')).split('\n');
  expect(plain[plain.indexOf('--args-json') + 1]).toBe('-');
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toMatchObject({ username: 'me@example.com' });
  expect(await destinationProblem(dir, [{ to: 'clikdeploy-connection-basic', with: { integration: 'mux', username: 'secret:no/such' } }])).toContain('not in the Secrets Manager');
});

/** A fake clikdeploy: `tools run connect_connector` prints connect.out and records its stdin; `integrations show <id>` prints show.out. */
const fakeConnect = async (connectOut: string, showOut: string): Promise<void> => {
  await writeFile(join(dir, 'connect.out'), connectOut);
  await writeFile(join(dir, 'show.out'), showOut);
  await fake('clikdeploy', `case "$1" in tools) ${recordArgsJson()}; cat "${dir}/connect.out";; integrations) printf '%s\\n' "$@" > "${dir}/show-argv"; cat "${dir}/show.out";; esac`);
};
const pretty = (value: unknown): string => JSON.stringify(value, null, 2);
const shown = (connection: unknown): string => pretty({ status: 'success', command: 'integrations show', data: { id: 'cloudmersive-ocr', connection, accounts: connection ? [connection] : [] } });
const sendKey = (): ReturnType<typeof sendToDestinations> => sendToDestinations(dir, [{ to: 'clikdeploy-connection', with: { integration: 'cloudmersive-ocr' } }], VALUE, undefined, { retryDelayMs: 0 });

it('clikdeploy-connection says `connected` only when ClikDeploy lists an active connection, not from the command\'s output', async () => {
  // The real command prints a nested object with no message: it used to be reported as its last lines, `} } }`.
  await fakeConnect(pretty({ status: 'success', command: 'tools run', tool: 'connect_connector', data: { success: true, data: { connected: { a: { b: 1 } } } } }), shown({ id: 'c1', status: 'active' }));
  const [result] = await sendKey();
  expect(result).toMatchObject({ ok: true, message: 'connected' });
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ integrationId: 'cloudmersive-ocr', apiKey: VALUE });
  expect((await readFile(join(dir, 'show-argv'), 'utf8')).split('\n').slice(0, 3)).toEqual(['integrations', 'show', 'cloudmersive-ocr']);
});

it('clikdeploy-connection reports NOT connected when the command printed success but nothing was stored', async () => {
  await fakeConnect(pretty({ status: 'success', message: 'Connected cloudmersive-ocr', data: { success: true } }), shown(null));
  const [result] = await sendKey();
  expect(result!.ok).toBe(false);
  expect(result!.message).toBe('NOT connected: ClikDeploy shows no connection for cloudmersive-ocr; the command said: Connected cloudmersive-ocr');
});

it('clikdeploy-connection reports the reason when the connect call fails, and a connection that is not active', async () => {
  await fakeConnect(pretty({ status: 'error', error: { code: 'BAD_KEY', message: `The key ${VALUE} was rejected by the vendor` } }), shown(null));
  const [failed] = await sendKey();
  expect(failed).toMatchObject({ ok: false });
  expect(failed!.message).toMatch(/^NOT connected: The key \[secret hidden\] was rejected by the vendor$/);
  expect(failed!.message).not.toContain(VALUE);
  await fakeConnect(pretty({ status: 'success' }), shown({ id: 'c1', status: 'expired' }));
  const [stale] = await sendKey();
  expect(stale!.message).toBe('NOT connected: cloudmersive-ocr shows a connection with status "expired", not active');
});

it('clikdeploy-connection says NOT connected when the read-back itself fails', async () => {
  await fakeConnect(pretty({ status: 'success' }), pretty({ status: 'error', message: 'The requested resource was not found.\nVerify the identifier.' }));
  const [result] = await sendKey();
  expect(result!.message).toBe('NOT connected: could not read the connection back (The requested resource was not found.)');
});

it('the basic-auth connection destination is verified the same way, with the username from the agent', async () => {
  await fakeConnect(pretty({ status: 'success' }), shown({ id: 'c2', status: 'active' }));
  const [result] = await sendToDestinations(dir, [{ to: 'clikdeploy-connection-basic', with: { integration: 'cloudmersive-ocr', username: 'ada' } }], VALUE);
  expect(result).toMatchObject({ ok: true, message: 'connected' });
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ integrationId: 'cloudmersive-ocr', username: 'ada', password: VALUE });
});

it('reads the real `integrations show` shape (a long document) even with a warning before it and a hint after it', async () => {
  const real = pretty({ status: 'success', command: 'integrations show', data: { id: 'ipinfo', auth: { kind: 'api-key', apiKey: { placement: 'header' } }, consumes: [{ event: 'x', schema: { ip: { type: 'string' } }, tests: [{ input: { ip: '8.8.8.8' } }] }], trust: { level: 'reachable' },
    connection: { id: 'c9', accountKey: '', accountLabel: null, status: 'active', scope: null }, accounts: [{ id: 'c9', status: 'active' }] } });
  await fakeConnect(pretty({ status: 'success' }), `warning: update available {run npm i}\n${real}\nTip: run clikdeploy --help\n`);
  expect(await sendKey()).toEqual([{ label: 'clikdeploy-connection (cloudmersive-ocr)', ok: true, message: 'connected' }]);
});

it('a delivery never ends in an empty tail, whichever way the command ends', async () => {
  await fake('clikdeploy', 'cat >/dev/null; exit 0');
  const [quiet] = await sendToDestinations(dir, [{ to: 'clikdeploy-secret', with: { key: 'K' } }], VALUE);
  expect(quiet).toMatchObject({ ok: true });
  expect(quiet!.message).not.toBe('');
  await fake('clikdeploy', 'cat >/dev/null; exit 3');
  const [failed] = await sendToDestinations(dir, [{ to: 'clikdeploy-secret', with: { key: 'K' } }], VALUE);
  expect(failed).toMatchObject({ ok: false, message: 'failed (exit 3, the command printed nothing)' });
  // The connection destinations too: a silent connect and a silent read-back still say why.
  await fake('clikdeploy', 'cat >/dev/null; exit 0');
  const [basic] = await sendToDestinations(dir, [{ to: 'clikdeploy-connection-basic', with: { integration: 'mux', username: 'ada' } }], VALUE);
  expect(basic).toMatchObject({ ok: false });
  expect(basic!.message).toMatch(/^NOT connected: could not read the connection back/);
});

it('connectionValues rides to connect_connector as baseUrlVariables, for key and basic connections, and is never mixed up with the secret', async () => {
  await fakeConnect(pretty({ status: 'success', data: { success: true } }), shown({ id: 'c1', status: 'active' }));
  const plan = [{ to: 'clikdeploy-connection', with: { integration: 'algolia' }, connectionValues: { app_id: 'WJUQDEJ3SG' } }];
  expect(await destinationProblem(dir, plan)).toBeUndefined();
  const [result] = await sendToDestinations(dir, plan, VALUE);
  expect(result).toMatchObject({ ok: true, message: 'connected' });
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ integrationId: 'algolia', apiKey: VALUE, baseUrlVariables: { app_id: 'WJUQDEJ3SG' } });
  expect(JSON.stringify(result)).not.toContain(VALUE);
  // As JSON text (a harness with a cached schema), and on the basic-auth destination.
  await sendToDestinations(dir, [{ to: 'clikdeploy-connection-basic', with: { integration: 'weaviate', username: 'me' }, connectionValues: '{"cluster":"abc-123"}' }], VALUE);
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ integrationId: 'weaviate', username: 'me', password: VALUE, baseUrlVariables: { cluster: 'abc-123' } });
  // Without values nothing extra is sent.
  await sendKey();
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ integrationId: 'cloudmersive-ocr', apiKey: VALUE });
});

it('connectionValues keeps the read-back: NOT connected when nothing is stored, and bad values are refused before anything runs', async () => {
  await fakeConnect(pretty({ status: 'error', message: 'The base URL needs a value for app_id' }), shown(null));
  const [result] = await sendToDestinations(dir, [{ to: 'clikdeploy-connection', with: { integration: 'algolia' }, connectionValues: { app_id: 'X' } }], VALUE);
  expect(result!.ok).toBe(false);
  expect(result!.message).toMatch(/^NOT connected: /);
  expect(result!.message).not.toContain(VALUE);
  const problem = (connectionValues: unknown, to = 'clikdeploy-connection') => destinationProblem(dir, [{ to, with: { integration: 'a' }, connectionValues } as never]);
  expect(await problem({ app_id: 'a b/c' })).toContain('connectionValues.app_id');
  expect(await problem({ 'x y': 'a' })).toContain('not a plain identifier');
  expect(await problem([1])).toContain('must be a map');
  expect(await problem({ a: 'b' }, 'clikdeploy-secret')).toContain('only goes with a destination that connects a key to a service');
});

it('a connection value may be an account email or carry a plus sign, but never a web address or text with spaces', async () => {
  const declared = async (): Promise<DeclaredValues | undefined> => ({ email: { label: 'Account email' } });
  const plan = (value: string) => normalizeSendTo({ to: 'clikdeploy-connection', with: { integration: 'zoomconnect' }, values: { email: value } })!;
  expect(await destinationProblem(dir, plan('ops+connectors@example.com'), { lookups: { declared } })).toBeUndefined();
  expect(await destinationProblem(dir, plan('https://api.example.com'), { lookups: { declared } })).toContain('not a web address');
  expect(await destinationProblem(dir, plan('two words'), { lookups: { declared } })).toContain('no spaces');
});

it('values is the plain name for connectionValues, checked against the connector\'s declared values, with the allowed names and format in the error', async () => {
  const declared = async (id: string): Promise<DeclaredValues | undefined> => id === 'knack' ? { app_id: { label: 'Application ID', description: 'Settings, API & Code' } } : id === 'plain' ? {} : undefined;
  const plan = normalizeSendTo({ to: 'clikdeploy-connection', with: { integration: 'knack' }, values: { app_id: ' 5f1c2d3e4a ' } })!;
  expect(plan[0]).toMatchObject({ connectionValues: { app_id: ' 5f1c2d3e4a ' } });
  expect(plan[0]).not.toHaveProperty('values');
  expect(await destinationProblem(dir, plan, { lookups: { declared } })).toBeUndefined();
  await fakeConnect(pretty({ status: 'success', data: { success: true } }), shown({ id: 'c1', status: 'active' }));
  await sendToDestinations(dir, plan, VALUE);
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8')).baseUrlVariables).toEqual({ app_id: '5f1c2d3e4a' });
  const missing = await destinationProblem(dir, normalizeSendTo({ to: 'clikdeploy-connection', with: { integration: 'knack' } })!, { lookups: { declared } });
  expect(missing).toContain('needs a value for app_id');
  expect(missing).toContain('Application ID');
  expect(missing).toContain('short plain text with no spaces');
  const wrong = await destinationProblem(dir, normalizeSendTo({ to: 'clikdeploy-connection', with: { integration: 'knack' }, values: { subdomain: 'x' } })!, { lookups: { declared } });
  expect(wrong).toContain('does not take');
  expect(wrong).toContain('app_id');
  expect(await destinationProblem(dir, normalizeSendTo({ to: 'clikdeploy-connection', with: { integration: 'plain' }, values: { a: 'b' } })!, { lookups: { declared } })).toContain('takes no values');
  // A connector that cannot be looked up is not blocked.
  expect(await destinationProblem(dir, normalizeSendTo({ to: 'clikdeploy-connection', with: { integration: 'other' } })!, { lookups: { declared } })).toBeUndefined();
});

it('declaredConnectionValues reads the proxy variables of integrations show', async () => {
  await fake('clikdeploy', `echo '{"status":"success","data":{"id":"kommo","proxy":{"base_url":"https://{subdomain}.kommo.com","variables":{"subdomain":{"label":"Subdomain"}}}}}'`);
  expect(await declaredConnectionValues('kommo')).toEqual({ subdomain: { label: 'Subdomain', required: true } });
  await fake('clikdeploy', `echo '{"status":"success","data":{"id":"x"}}'`);
  expect(await declaredConnectionValues('x')).toBeUndefined();
});

it('versionAtLeast ignores the build hash and compares numerically', () => {
  expect(versionAtLeast('1.0.34')).toBe(false);
  expect(versionAtLeast('1.0.34-g0123456789ab')).toBe(false);
  expect(versionAtLeast('1.0.35')).toBe(true);
  expect(versionAtLeast('1.0.35-g0123456789ab\n')).toBe(true);
  expect(versionAtLeast('1.1.0')).toBe(true);
  expect(versionAtLeast('1.0.100')).toBe(true);
  expect(versionAtLeast('')).toBe(false);
});

it('a CLI that reports 1.0.35 or later gets the key on stdin and never on argv', async () => {
  await fake('clikdeploy', `if [ "$1" = --version ]; then echo 1.0.35-gabcdef012345; exit 0; fi; printf '%s\\n' "$@" > "${dir}/argv"; cat > "${dir}/stdin"; echo '{"status":"success","message":"saved"}'`);
  const [result] = await sendToDestinations(dir, [{ to: 'clikdeploy-secret', with: { key: 'SALAD_API_KEY' } }], VALUE);
  expect(result).toMatchObject({ ok: true });
  const argv = await readFile(join(dir, 'argv'), 'utf8');
  expect(argv.split('\n')[argv.split('\n').indexOf('--args-json') + 1]).toBe('-');
  expect(argv).not.toContain(VALUE);
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ key: 'SALAD_API_KEY', value: VALUE });
});

it('an old CLI (1.0.34) is refused: the JSON carrying the key never goes inline on the command line', async () => {
  await fake('clikdeploy', `if [ "$1" = --version ]; then echo 1.0.34; exit 0; fi; printf '%s\\n' "$@" > "${dir}/argv"; echo '{"status":"success","message":"saved"}'`);
  const [result] = await sendToDestinations(dir, [{ to: 'clikdeploy-secret', with: { key: 'SALAD_API_KEY' } }], VALUE);
  expect(result).toMatchObject({ ok: false });
  expect(result!.message).toContain('older than 1.0.35');
  await expect(readFile(join(dir, 'argv'), 'utf8')).rejects.toThrow();
});

it('a version check that fails or times out is not cached as "old", and never sends the key on argv', async () => {
  // The first --version fails (a cold start that was killed); the second answers. Nothing is ever run with the key inline.
  await fake('clikdeploy', `if [ "$1" = --version ]; then if [ -f "${dir}/warm" ]; then echo 1.0.36; exit 0; fi; touch "${dir}/warm"; exit 1; fi; printf '%s\\n' "$@" >> "${dir}/argv"; cat > "${dir}/stdin"; echo '{"status":"success","message":"saved"}'`);
  const plan = [{ to: 'clikdeploy-secret', with: { key: 'SALAD_API_KEY' } }];
  const [first] = await sendToDestinations(dir, plan, VALUE);
  expect(first).toMatchObject({ ok: false });
  expect(first!.message).toContain('did not answer');
  await expect(readFile(join(dir, 'argv'), 'utf8')).rejects.toThrow();
  const [second] = await sendToDestinations(dir, plan, VALUE);
  expect(second).toMatchObject({ ok: true });
  const argv = await readFile(join(dir, 'argv'), 'utf8');
  expect(argv).not.toContain(VALUE);
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ key: 'SALAD_API_KEY', value: VALUE });
});

it('a value may be secret:<saved name>, read from the vault when sent; a missing one is refused before anything runs', async () => {
  await fakeConnect(pretty({ status: 'success', data: { success: true } }), shown({ id: 'c1', status: 'active' }));
  await saveNamedSecret(dir, 'knack/app-id', '5f1c2d3e4a', { url: 'https://example.com' });
  const plan = normalizeSendTo({ to: 'clikdeploy-connection', with: { integration: 'knack' }, values: { app_id: 'secret:knack/app-id' } })!;
  expect(await destinationProblem(dir, plan)).toBeUndefined();
  const [result] = await sendToDestinations(dir, plan, VALUE);
  expect(result).toMatchObject({ ok: true });
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8')).baseUrlVariables).toEqual({ app_id: '5f1c2d3e4a' });
  const missing = normalizeSendTo({ to: 'clikdeploy-connection', with: { integration: 'knack' }, values: { app_id: 'secret:nope' } })!;
  expect(await destinationProblem(dir, missing)).toContain('not in the Secrets Manager');
});

it('reads a reference to a secret saved under its owner\'s address, and never sends an unreadable reference as text', async () => {
  await fakeConnect(pretty({ status: 'success', data: { success: true } }), shown({ id: 'c1', status: 'active' }));
  await saveNamedSecret(dir, 'person+tag@example.com@acme/app-id', '5f1c2d3e4a', { url: 'https://example.com' });
  const plan = normalizeSendTo({ to: 'clikdeploy-connection', with: { integration: 'acme' }, values: { app_id: 'secret:person+tag@example.com@acme/app-id' } })!;
  expect(await destinationProblem(dir, plan)).toBeUndefined();
  const [result] = await sendToDestinations(dir, plan, VALUE);
  expect(result).toMatchObject({ ok: true });
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8')).baseUrlVariables).toEqual({ app_id: '5f1c2d3e4a' });
  const bad = normalizeSendTo({ to: 'clikdeploy-connection', with: { integration: 'acme' }, values: { app_id: 'secret:has space' } })!;
  expect(await destinationProblem(dir, bad)).toContain('is not a saved-secret name');
  const [refused] = await sendToDestinations(dir, bad, VALUE);
  expect(refused).toMatchObject({ ok: false });
});

it('a vault slot may name a secret saved under its owner\'s address', async () => {
  await saveNamedSecret(dir, 'person+tag@example.com@acme/token-id', '3f2a9c1e-token-id', { url: 'https://example.com' });
  await fake('clikdeploy', `case "$1" in integrations) echo '{"status":"success","data":{"connection":{"status":"active"}}}';; *) printf '%s\\n' "$@" > "${dir}/argv"; ${recordArgsJson()}; echo '{}';; esac`);
  const plan = [{ to: 'clikdeploy-connection-basic', with: { integration: 'acme', username: 'secret:person+tag@example.com@acme/token-id' } }];
  expect(await destinationProblem(dir, plan)).toBeUndefined();
  await sendToDestinations(dir, plan, 'the-token-secret-0123456789');
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toMatchObject({ username: '3f2a9c1e-token-id' });
});

it('basic auth with the key as the username and a blank password, and one error listing the shapes of the declared auth', async () => {
  await fakeConnect(pretty({ status: 'success', data: { success: true } }), shown({ id: 'c1', status: 'active' }));
  const plan = [{ to: 'clikdeploy-connection-basic-key', with: { integration: 'bugherd' } }];
  expect(await destinationProblem(dir, plan)).toBeUndefined();
  const [result] = await sendToDestinations(dir, plan, VALUE);
  expect(result).toMatchObject({ ok: true });
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ integrationId: 'bugherd', username: VALUE, password: '' });
  await sendToDestinations(dir, [{ to: 'clikdeploy-connection-basic-key', with: { integration: 'bugherd', password: 'x' } }], VALUE);
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8')).password).toBe('x');
  // Basic.keyAs belongs to the connect route, so a coarse auth-kind lookup
  // must not reject one-key auth before that route validates the credential.
  expect(await destinationProblem(dir, [{ to: 'clikdeploy-connection', with: { integration: 'bugherd' } }], { lookups: { authKind: async () => 'basic' } })).toBeUndefined();
  // The server's own vague answer is replaced by the same list.
  await fakeConnect(pretty({ status: 'error', message: 'Provide { username, password }' }), shown(null));
  await fake('clikdeploy', `case "$1" in tools) cat "${dir}/connect.out"; exit 1;; integrations) printf '%s' '{"status":"success","data":{"auth":{"kind":"basic"}}}';; esac`);
  const [failed] = await sendToDestinations(dir, [{ to: 'clikdeploy-connection', with: { integration: 'bugherd' } }], VALUE);
  expect(failed!.message).toContain('declares basic auth');
  expect(await declaredAuthKind('bugherd')).toBe('basic');
});

it('clikdeploy-connection with an empty reply from the connect route is retried once, then reports status and a short excerpt instead of a JSON parse error', async () => {
  await fake('clikdeploy', `case "$1" in tools) echo x >> "${dir}/calls"; echo 'Error: 502 Bad Gateway: Unexpected end of JSON input' >&2; exit 1;; integrations) cat "${dir}/show.out";; esac`);
  await writeFile(join(dir, 'show.out'), shown(null));
  const [result] = await sendKey();
  expect(result!.ok).toBe(false);
  expect(result!.message).toContain('empty or non-JSON reply');
  expect(result!.message).toContain('HTTP 502');
  expect(result!.message).toContain('Bad Gateway');
  expect(result!.message).not.toContain(VALUE);
  expect((await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n')).toHaveLength(2);
});

it('clikdeploy-connection reads the HTTP status from the CLI\'s JSON error: a 503 is retried once and said, a 400 is not retried', async () => {
  await fake('clikdeploy', `case "$1" in tools) echo x >> "${dir}/calls"; echo '{"status":"error","message":"Request failed","httpStatus":'"$(cat "${dir}/status")"'}'; exit 1;; integrations) cat "${dir}/show.out";; esac`);
  await writeFile(join(dir, 'show.out'), shown(null));
  await writeFile(join(dir, 'status'), '503');
  const [unavailable] = await sendKey();
  expect(unavailable!.message).toContain('HTTP 503');
  expect((await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n')).toHaveLength(2);
  await writeFile(join(dir, 'calls'), '');
  await writeFile(join(dir, 'status'), '400');
  const [refused] = await sendKey();
  expect(refused!.ok).toBe(false);
  expect(refused!.message).not.toContain('empty or non-JSON');
  expect((await readFile(join(dir, 'calls'), 'utf8')).trim().split('\n')).toHaveLength(1);
});

it('clikdeploy-connection treats a silent failing connect call as a connection when ClikDeploy lists one', async () => {
  await fake('clikdeploy', `case "$1" in tools) exit 1;; integrations) cat "${dir}/show.out";; esac`);
  await writeFile(join(dir, 'show.out'), shown({ id: 'c1', status: 'active' }));
  const [result] = await sendKey();
  expect(result!.ok).toBe(true);
  expect(result!.message).toContain('connected');
});

/** A clikdeploy 1.0.36 that records its exact argv and whatever arrives on stdin, then answers like connect_connector. */
const fakeNewCli = async (): Promise<void> => {
  await writeFile(join(dir, 'show.out'), shown({ id: 'c1', status: 'active' }));
  await fake('clikdeploy', `if [ "$1" = --version ]; then echo 1.0.36; exit 0; fi; case "$1" in tools) printf '%s\\n' "$@" > "${dir}/argv"; cat > "${dir}/stdin"; echo '{"status":"success","data":{"success":true}}';; integrations) cat "${dir}/show.out";; esac`);
};

it('the connect request for a key plus connection values is exactly: argv without secrets, one JSON object on stdin with apiKey and baseUrlVariables (plain, vault ref, several, JSON-escaped key)', async () => {
  await fakeNewCli();
  await saveNamedSecret(dir, 'onesignal/org-key', 'org_9f8e7d', { url: 'https://onesignal.com' });
  const key = 'k"ey\\with\nodd"chars';
  const plan = normalizeSendTo([{ to: 'clikdeploy-connection', with: { integration: 'onesignal' }, values: { org_api_key: 'secret:onesignal/org-key', region: 'eu-1', app_id: 'WJUQDEJ3SG' } }])!;
  expect(await destinationProblem(dir, plan)).toBeUndefined();
  const [result] = await sendToDestinations(dir, plan, key);
  expect(result).toMatchObject({ ok: true, message: 'connected' });
  const argv = (await readFile(join(dir, 'argv'), 'utf8')).split('\n').filter(Boolean);
  expect(argv).toEqual(['tools', 'run', 'connect_connector', '--args-json', '-', '--confirm']);
  const raw = await readFile(join(dir, 'stdin'), 'utf8');
  expect(raw).toBe(JSON.stringify({ integrationId: 'onesignal', apiKey: key, baseUrlVariables: { org_api_key: 'org_9f8e7d', region: 'eu-1', app_id: 'WJUQDEJ3SG' } }));
});

it('send_secret / `computer store` forms: a value named in `with` (--with org_api_key=...) or in `values` both reach baseUrlVariables', () => {
  const want = { to: 'clikdeploy-connection', with: { integration: 'onesignal' }, connectionValues: { org_api_key: 'abc' } };
  expect(normalizeSendTo([{ to: 'clikdeploy-connection', with: { integration: 'onesignal', org_api_key: 'abc' } }])).toEqual([want]);
  expect(normalizeSendTo({ to: 'clikdeploy-connection', with: { integration: 'onesignal' }, values: '{"org_api_key":"abc"}' })).toEqual([{ ...want, connectionValues: '{"org_api_key":"abc"}' }]);
  expect(normalizeSendTo(JSON.stringify([{ to: 'clikdeploy-connection', with: { integration: 'onesignal' }, values: { org_api_key: 'abc' } }]))).toEqual([want]);
  // Basic auth keeps its own slots; other destinations are untouched.
  expect(normalizeSendTo({ to: 'clikdeploy-connection-basic', with: { integration: 'a', username: 'u', cluster: 'c' } })).toEqual([{ to: 'clikdeploy-connection-basic', with: { integration: 'a', username: 'u' }, connectionValues: { cluster: 'c' } }]);
  expect(normalizeSendTo({ to: 'clikdeploy-secret', with: { key: 'K' } })).toEqual([{ to: 'clikdeploy-secret', with: { key: 'K' } }]);
});

it('a saved clikdeploy-connection with the JSON inline and an empty stdin (older ClikCode wrote it) still carries the values; it used to die with "Unexpected end of JSON input"', async () => {
  await fakeNewCli();
  await addDestination(dir, 'clikdeploy-connection', { run: ['clikdeploy', 'tools', 'run', 'connect_connector', '--args-json', '{"integrationId":"{{integration}}","apiKey":"{{secret|json}}"}', '--confirm'], stdin: '' });
  await addDestination(dir, 'clikdeploy-connection-basic', { run: ['clikdeploy', 'tools', 'run', 'connect_connector', '--args-json', '{"integrationId":"{{integration}}","username":"{{username}}","password":"{{secret|json}}"}', '--confirm'] });
  const [one] = await sendToDestinations(dir, [{ to: 'clikdeploy-connection', with: { integration: 'onesignal' }, connectionValues: { org_api_key: 'abc' } }], VALUE);
  expect(one).toMatchObject({ ok: true, message: 'connected' });
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ integrationId: 'onesignal', apiKey: VALUE, baseUrlVariables: { org_api_key: 'abc' } });
  expect((await readFile(join(dir, 'argv'), 'utf8'))).not.toContain(VALUE); // moved to stdin, off the command line
  const [two] = await sendToDestinations(dir, [{ to: 'clikdeploy-connection-basic', with: { integration: 'weaviate', username: 'me' }, connectionValues: { cluster: 'abc-1' } }], VALUE);
  expect(two).toMatchObject({ ok: true });
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ integrationId: 'weaviate', username: 'me', password: VALUE, baseUrlVariables: { cluster: 'abc-1' } });
});

it('a connection value the connect route does not demand (not in the base URL, or has a default, or optional) is not demanded here either', async () => {
  const show = (proxy: unknown) => pretty({ status: 'success', data: { id: 'x', proxy } });
  const withShow = async (proxy: unknown) => { await fake('clikdeploy', `cat <<'EOF2'\n${show(proxy)}\nEOF2`); return declaredConnectionValues('x'); };
  const onesignal = await withShow({ base_url: 'https://api.onesignal.com', variables: { org_api_key: { label: 'Organization API key' } } });
  expect(onesignal!.org_api_key!.required).toBe(false);
  expect(await destinationProblem(dir, normalizeSendTo({ to: 'clikdeploy-connection', with: { integration: 'onesignal' } })!, { lookups: { declared: async () => onesignal } })).toBeUndefined();
  expect(await destinationProblem(dir, normalizeSendTo({ to: 'clikdeploy-connection', with: { integration: 'onesignal' }, values: { org_api_key: 'abc' } })!, { lookups: { declared: async () => onesignal } })).toBeUndefined();
  const knack = await withShow({ base_url: 'https://api.knack.com/{app_id}', variables: { app_id: { label: 'App' }, region: { default: 'us' }, opt: { optional: true } } });
  expect(Object.fromEntries(Object.entries(knack!).map(([k, v]) => [k, v.required]))).toEqual({ app_id: true, region: false, opt: false });
  expect(await destinationProblem(dir, normalizeSendTo({ to: 'clikdeploy-connection', with: { integration: 'knack' } })!, { lookups: { declared: async () => knack } })).toContain('needs a value for app_id');
});

it('keeps a damaged destinations file aside instead of overwriting every saved destination with the new one', async () => {
  await mkdir(join(dir, 'computer'), { recursive: true });
  await writeFile(join(dir, 'computer', 'destinations.json'), '{"my-vault": {"run": ["vault"', 'utf8');
  await addDestination(dir, 'other', { run: ['store', '{{secret}}'] });
  const kept = (await readdir(join(dir, 'computer'))).filter((name) => name.startsWith('destinations.json.damaged-'));
  expect(kept).toHaveLength(1);
  expect(await readFile(join(dir, 'computer', kept[0]!), 'utf8')).toContain('my-vault');
  expect(Object.keys(JSON.parse(await readFile(join(dir, 'computer', 'destinations.json'), 'utf8')) as object)).toEqual(['other']);
});

it('says an optional value is malformed instead of claiming it is needed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dest-'));
  const problem = await destinationProblem(dir, [{ to: 'clikdeploy-vendor-mfa', with: { account: 'acme/console', label: 'Acme console (me@example.com)' } }]);
  expect(problem).toContain('takes with.label only as');
  expect(problem).not.toContain('needs with.label');
  expect(await destinationProblem(dir, [{ to: 'clikdeploy-vendor-mfa', with: { account: 'acme/console' } }])).toBeUndefined();
});

describe('a custom-auth connector (named props)', () => {
  it('puts the captured key in its secret prop and the declared values beside it; says exactly what is missing', async () => {
    const { customAuthBody } = await import('../../integrations/clikdeploy/secrets.js');
    const lark = { kind: 'custom', props: { app_id: { type: 'string', required: true }, app_secret: { type: 'string', required: true, secret: true } } };
    expect(customAuthBody(lark, 'S3CR3T', { app_id: 'cli_a1' })).toEqual({ props: { app_secret: 'S3CR3T', app_id: 'cli_a1' }, rest: {} });
    expect(customAuthBody(lark, 'S3CR3T', {})).toEqual({ problem: expect.stringContaining('app_id is still needed') });
    const pixelbin = { kind: 'custom', props: { token: { type: 'secret', required: true } } };
    expect(customAuthBody(pixelbin, 'tok', { region: 'eu' })).toEqual({ props: { token: 'tok' }, rest: { region: 'eu' } });
    const ilovepdf = { kind: 'jwt', props: { secret_key: { required: true, secret: true }, public_key: { required: true, secret: false } } };
    expect(customAuthBody(ilovepdf, 'secret_key_x', { public_key: 'project_public_y' })).toEqual({ props: { secret_key: 'secret_key_x', public_key: 'project_public_y' }, rest: {} });
    const two = { kind: 'custom', props: { a: { secret: true, required: true }, b: { secret: true, required: true } } };
    expect(customAuthBody(two, 'k', {})).toEqual({ problem: expect.stringContaining('with.prop') });
    expect(customAuthBody(two, 'k', { b: 'v' }, 'a')).toEqual({ props: { a: 'k', b: 'v' }, rest: {} });
  });
});

it.each([0, 1, 2])('reads named credential fields through %i tool-result envelopes', async (depth) => {
  let reply: unknown = { spec: { auth: { kind: 'custom', custom: { props: { app_id: { required: true }, app_secret: { type: 'secret_text', required: true } } } } } };
  for (let i = 0; i < depth; i++) reply = { status: 'success', data: reply };
  await fake('clikdeploy', `printf '%s' '${JSON.stringify(reply)}'`);
  const fields = await declaredCustomProps('acme');
  expect(fields).toMatchObject({ kind: 'custom', props: { app_secret: { type: 'secret_text' } } });
  const { customAuthBody } = await import('../../integrations/clikdeploy/secrets.js');
  expect(customAuthBody(fields!, VALUE, { app_id: 'client1' })).toEqual({ props: { app_secret: VALUE, app_id: 'client1' }, rest: {} });
});

it('does not read credential declarations from an error envelope', async () => {
  await fake('clikdeploy', `printf '%s' '{"status":"error","data":{"data":{"spec":{"auth":{"kind":"custom","custom":{"props":{"key":{"type":"secret_text"}}}}}}}}'`);
  expect(await declaredCustomProps('acme')).toBeUndefined();
});

it('clikdeploy-connection resends a custom-auth connector as its declared props when ClikDeploy asks for props', async () => {
  // First call refused for the shape; connector_spec_get answers the declared props; the reshaped call connects.
  await writeFile(join(dir, 'show.out'), shown({ id: 'c1', status: 'active' }));
  await fake('clikdeploy', `case "$1" in tools)
    if [ "$3" = "connector_spec_get" ]; then printf '%s' '{"status":"success","data":{"data":{"spec":{"auth":{"kind":"custom","custom":{"props":{"app_id":{"required":true},"app_secret":{"required":true,"secret":true}}}}}}}}'; exit 0; fi
    ${recordArgsJson()}; n=$(cat "${dir}/n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "${dir}/n"; cp "${dir}/stdin" "${dir}/body$n"
    if [ $n = 1 ]; then printf '%s' '{"status":"error","message":"Provide { props: { … } } matching the integration'"'"'s auth.custom.props"}'; exit 1; fi
    printf '%s' '{"status":"success","data":{"success":true}}';;
  integrations) cat "${dir}/show.out";; esac`);
  const [result] = await sendToDestinations(dir, [{ to: 'clikdeploy-connection', with: { integration: 'cloudmersive-ocr' }, connectionValues: { app_id: 'cli_a1' } }], VALUE, undefined, { retryDelayMs: 0 });
  expect(result).toMatchObject({ ok: true, message: 'connected' });
  expect(JSON.parse(await readFile(join(dir, 'body2'), 'utf8'))).toEqual({ integrationId: 'cloudmersive-ocr', props: { app_secret: VALUE, app_id: 'cli_a1' } });
});

it('clikdeploy-connection says a held connect was held, in fixed words, even when an older connection is still active', async () => {
  // ClikDeploy holds a person's scoped key's writes without a live authenticator unlock: the connect never ran, so nothing was learned
  // about the key, and an earlier active connection must not be read as this key connecting.
  await fakeConnect(pretty({ status: 'success', command: 'tools run', tool: 'connect_connector', data: { approvalRequired: true, message: 'This write needs your approval.' } }), shown({ id: 'c1', status: 'active' }));
  const [held] = await sendKey();
  expect(held).toMatchObject({ ok: false, cause: 'approval-required' });
  expect(held!.message).toBe("NOT connected: held for a person's approval - ClikDeploy did not run the connect (This write needs your approval.). The key is still saved; send it again once the write is approved.");
});

it('a custom-auth connector is sent through clikdeploy-connection (its key becomes the declared props), not refused as a misfit', async () => {
  const plan = [{ to: 'clikdeploy-connection', with: { integration: 'smsglobal' } }];
  expect(await destinationProblem(dir, plan, { lookups: { authKind: async () => 'custom' } })).toBeUndefined();
  expect(await destinationProblem(dir, plan, { lookups: { authKind: async () => 'jwt' } })).toBeUndefined();
  expect(await destinationProblem(dir, [{ to: 'clikdeploy-connection-basic', with: { integration: 'smsglobal', username: 'me' } }], { lookups: { authKind: async () => 'custom' } })).toContain('does not fit');
});

it('preserves the platform error code independently of delivery text', async () => {
  await fakeConnect(pretty({ status: 'error', error: { code: 'session-answer-invalid', message: 'Localized failure' } }), shown(undefined));
  expect((await sendKey())[0]).toMatchObject({ ok: false, cause: 'session-answer-invalid' });
});

it('clikdeploy-ai-account carries the owner saved with the key, and a saved copy without an owner field gets it too', async () => {
  await fake('clikdeploy', recordArgsJson());
  const [sent] = await sendToDestinations(dir, [{ to: 'clikdeploy-ai-account', with: { provider: 'nebius' } }], VALUE, undefined, { owner: 'me@example.com' });
  expect(sent).toMatchObject({ ok: true });
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ provider: 'nebius', apiKey: VALUE, owner: 'me@example.com', label: '' });
  // An owner the plan names wins over the saved one.
  await sendToDestinations(dir, [{ to: 'clikdeploy-ai-account', with: { provider: 'nebius', owner: 'other@example.com' } }], VALUE, undefined, { owner: 'me@example.com' });
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8')).owner).toBe('other@example.com');
  // A destination saved before the built-in had an owner (the same name, so it wins): the owner joins its JSON.
  await addDestination(dir, 'clikdeploy-ai-key', { run: ['clikdeploy', 'tools', 'run', 'admin_ai_add_api_key', '--args-json', '-', '--confirm'], stdin: '{"provider":"{{provider}}","apiKey":"{{secret|json}}","label":"{{label}}"}' });
  await sendToDestinations(dir, [{ to: 'clikdeploy-ai-key', with: { provider: 'nebius', label: 'x' } }], VALUE, undefined, { owner: 'me@example.com' });
  expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({ provider: 'nebius', apiKey: VALUE, label: 'x', owner: 'me@example.com' });
});

it('an AI Gateway provider key sent to clikdeploy-connection is refused and pointed at clikdeploy-ai-account', async () => {
  await fake('clikdeploy', `printf '%s' '{"status":"success","data":{"auth":{"kind":"api-key"},"wiring":{"ai":{"options":{"envKey":"NEBIUS_API_KEY"}}}}}'`);
  expect(await declaredAuthKind('nebius')).toBe('ai-gateway');
  const problem = await destinationProblem(dir, [{ to: 'clikdeploy-connection', with: { integration: 'nebius' } }], { lookups: { authKind: (id) => declaredAuthKind(id) } });
  expect(problem).toContain('AI Gateway provider');
  expect(problem).toContain('{"to":"clikdeploy-ai-account","with":{"provider":"nebius"}}');
  expect(await destinationProblem(dir, [{ to: 'clikdeploy-ai-account', with: { provider: 'nebius' } }], { lookups: { authKind: (id) => declaredAuthKind(id) } })).toBeUndefined();
});
