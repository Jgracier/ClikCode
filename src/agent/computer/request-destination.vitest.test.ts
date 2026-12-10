// A destination delivered as one HTTPS request made with a vault token: the key reaches the token's own site under the token, with
// vault slots and connection values filled at send time, and the answer (JSON or MCP) is read into one delivery.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { lockCredentialVault, saveNamedSecret } from './credential-vault.js';
import { addDestination, destinationProblem, requestDelivery, sendToDestinations, slotsOf } from './secret-destinations.js';
import { computerSecretGenerate } from '../../commands/computer-ops.js';

let dir = '';
const oldHome = process.env.CLIKCODE_HOME;
const sent: Array<{ url: string; auth: string; body: string; headers: Record<string, string> }> = [];
let reply: () => Response = () => Response.json({ success: true, data: { connected: true, message: 'connected' } });
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'cc-request-dest-'));
  process.env.CLIKCODE_HOME = dir;
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  vi.stubGlobal('fetch', async (target: URL, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    sent.push({ url: String(target), auth: headers.authorization ?? '', body: String(init.body ?? ''), headers });
    return reply();
  });
  await computerSecretGenerate('svc/token', { url: 'https://svc.example.com' });
  await addDestination(dir, 'svc-connection', {
    run: [],
    request: { token: 'svc/token', path: '/mcp', headers: { 'content-type': 'application/json' } },
    stdin: '{"id":"{{integration}}","username":"{{username}}","apiKey":"{{secret|json}}","values":{{values}}}',
    vaultSlots: ['username'], optionalSlots: ['username'],
  });
});
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); sent.length = 0;
  reply = () => Response.json({ success: true, data: { connected: true, message: 'connected' } });
  if (oldHome === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = oldHome;
  lockCredentialVault(dir); await rm(dir, { recursive: true, force: true });
});

it('sends the key in the body to the token\'s own site, with the token as Bearer and the values as a JSON object', async () => {
  await saveNamedSecret(dir, 'acme/login', 'user-7', { url: 'https://acme.example.com' });
  await saveNamedSecret(dir, 'acme/app', 'APP1', { url: 'https://acme.example.com' });
  const out = await sendToDestinations(dir, [{ to: 'svc-connection', with: { integration: 'acme', username: 'secret:acme/login' }, connectionValues: { app_id: 'secret:acme/app', region: 'eu' } }], 'k"ey');
  expect(out).toEqual([{ label: 'svc-connection (acme, secret:acme/login)', ok: true, message: 'connected' }]);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.url).toBe('https://svc.example.com/mcp');
  expect(sent[0]!.auth).toMatch(/^Bearer /);
  expect(JSON.parse(sent[0]!.body)).toEqual({ id: 'acme', username: 'user-7', apiKey: 'k"ey', values: { app_id: 'APP1', region: 'eu' } });
});

it('the agent fills only the plain slots; values and the key are not slots', async () => {
  expect(slotsOf({ run: [], request: { token: 't', path: '/x' }, stdin: '{"a":"{{integration}}","k":"{{secret|json}}","v":{{values}}}' })).toEqual(['integration']);
  expect(await destinationProblem(dir, [{ to: 'svc-connection', with: { integration: 'acme' }, connectionValues: { app_id: 'A' } }])).toBeUndefined();
});

it('reads an MCP tools/call answer through to the tool\'s words: a refusal is NOT delivered with its code, a hold is approval-required', () => {
  const rpc = (text: string, isError = false) => ({ status: 200, body: `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError, content: [{ type: 'text', text }] } })}\n` });
  expect(requestDelivery('d', rpc(JSON.stringify({ success: true, data: { connected: true, message: 'connected' } })))).toEqual({ label: 'd', ok: true, message: 'connected' });
  expect(requestDelivery('d', rpc(JSON.stringify({ error: true, code: 'VALIDATION', message: 'NOT connected: Acme rejected this key (HTTP 401)' }), true)))
    .toEqual({ label: 'd', ok: false, cause: 'VALIDATION', message: 'NOT connected: Acme rejected this key (HTTP 401)' });
  expect(requestDelivery('d', rpc(JSON.stringify({ approvalRequired: true, message: 'held' })))).toMatchObject({ ok: false, cause: 'approval-required' });
  expect(requestDelivery('d', { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Unknown tool' } }) })).toEqual({ label: 'd', ok: false, message: 'NOT delivered: Unknown tool' });
  expect(requestDelivery('d', { status: 403, body: '' })).toEqual({ label: 'd', ok: false, message: 'NOT delivered: the service answered HTTP 403' });
});

it('a token that was not made here for one site is never sent, and the key stays saved', async () => {
  await saveNamedSecret(dir, 'plain/token', 'x'.repeat(40), { url: 'https://svc.example.com' });
  await addDestination(dir, 'bad-dest', { run: [], request: { token: 'plain/token', path: '/mcp' }, stdin: '{"k":"{{secret|json}}"}' });
  const out = await sendToDestinations(dir, [{ to: 'bad-dest' }], 'key');
  expect(out[0]).toMatchObject({ ok: false, cause: 'tool-unavailable', message: expect.stringMatching(/^NOT delivered: .*was not made by/) });
  expect(sent).toHaveLength(0);
});

it('a request destination is a token and a path on its site, never a command too', async () => {
  await expect(addDestination(dir, 'x-dest', { run: ['sh'], request: { token: 'svc/token', path: '/a' }, stdin: '{{secret}}' })).rejects.toThrow('not both');
  await expect(addDestination(dir, 'x-dest', { run: [], request: { token: 'svc/token', path: 'https://evil.example/a' }, stdin: '{{secret}}' })).rejects.toThrow('--path');
  await expect(addDestination(dir, 'x-dest', { run: [], request: { token: 'svc/token', path: '/a' }, stdin: 'no key' })).rejects.toThrow('{{secret}}');
});
