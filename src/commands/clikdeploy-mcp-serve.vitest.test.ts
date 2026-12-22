import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chatPermissionMode, createClikDeployProxy, SIGN_IN_AGAIN } from './clikdeploy-mcp-serve.js';
import type { ClikDeployConnection } from '../agent/mcp/clikdeploy-session.js';

type Json = Record<string, any>;

/** A local stand-in for ClikDeploy's search-mode MCP server. */
let server: Server;
let url: string;
let seen: { method: string; headers: IncomingHttpHeaders; params: Json }[];
let status = 200;
/** Keys the stand-in refuses (the others are accepted). */
let dead: Set<string>;
/** Answers a tools/call in place of the stand-in's own (undefined: its own). */
let answerCall: ((params: Json) => Json | undefined) | undefined;

beforeEach(async () => {
  seen = [];
  status = 200;
  dead = new Set();
  answerCall = undefined;
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      if (status !== 200 || dead.has(String(request.headers.authorization).replace(/^Bearer /, ''))) { response.writeHead(status !== 200 ? status : 401).end('{"error":"invalid api key"}'); return; }
      const message = JSON.parse(body || '{}') as Json;
      seen.push({ method: message.method, headers: request.headers, params: message.params ?? {} });
      if (message.id === undefined) { response.writeHead(202).end(); return; }
      const result = message.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake' } }
        : message.method === 'tools/list' ? { tools: [
          { name: 'list_apps', description: 'apps', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
          { name: 'search_tools', description: 'search', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
          { name: 'call_tool', description: 'call', inputSchema: { type: 'object' } },
          { name: 'some_pinned_extra', description: 'not core', inputSchema: { type: 'object' } },
        ] }
        : answerCall?.(message.params) ?? { content: [{ type: 'text', text: `ran ${message.params.name}` }] };
      response.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });

const connection = (key = 'k-1'): ClikDeployConnection => ({ url, key, config: { get: () => undefined } as never, codeConfig: {} as never });
const list = async (proxy: ReturnType<typeof createClikDeployProxy>): Promise<Json[]> => ((await proxy({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))!.result as Json).tools;
const call = async (proxy: ReturnType<typeof createClikDeployProxy>, name: string, args: Json = {}): Promise<Json> =>
  (await proxy({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } }))!.result as Json;

describe('the ClikDeploy proxy', () => {
  it('lists the core and search tools under stable clikdeploy_ names, with their annotations', async () => {
    const tools = await list(createClikDeployProxy({ connections: () => [connection()], permissionMode: async () => undefined }));
    expect(tools.map((tool) => tool.name)).toEqual(['clikdeploy_list_apps', 'clikdeploy_search_tools', 'clikdeploy_call_tool']);
    expect(tools[0]!.annotations).toEqual({ readOnlyHint: true });
    expect(seen.find((entry) => entry.method === 'tools/list')!.headers.authorization).toBe('Bearer k-1');
  });

  it('lists a lean chat all the platform chose for it, each loaded from the start', async () => {
    const tools = await list(createClikDeployProxy({ connections: () => [{ ...connection(), chat: true, lean: true }], permissionMode: async () => undefined }));
    expect(tools.map((tool) => tool.name)).toEqual(['clikdeploy_list_apps', 'clikdeploy_search_tools', 'clikdeploy_call_tool', 'clikdeploy_some_pinned_extra']);
    expect(tools.every((tool) => tool._meta?.['anthropic/alwaysLoad'] === true)).toBe(true);
  });

  it('runs a call upstream under its own name, telling the platform the chat\'s mode as it is at that call', async () => {
    let mode = 'bypass';
    const proxy = createClikDeployProxy({ connections: () => [connection()], permissionMode: async () => mode });
    expect(await call(proxy, 'clikdeploy_call_tool', { name: 'gmail_send', arguments: { to: 'a' } })).toEqual({ content: [{ type: 'text', text: 'ran call_tool' }] });
    const first = seen.filter((entry) => entry.method === 'tools/call');
    expect(first[0]!.params).toEqual({ name: 'call_tool', arguments: { name: 'gmail_send', arguments: { to: 'a' } } });
    expect(first[0]!.headers['x-clikdeploy-permission-mode']).toBe('bypass');
    mode = 'ask';
    await call(proxy, 'clikdeploy_list_apps');
    expect(seen.filter((entry) => entry.method === 'tools/call')[1]!.headers['x-clikdeploy-permission-mode']).toBe('ask');
  });

  it('leaves the mode header out when the chat has none', async () => {
    await call(createClikDeployProxy({ connections: () => [connection()], permissionMode: async () => undefined }), 'clikdeploy_list_apps');
    expect(seen.find((entry) => entry.method === 'tools/call')!.headers['x-clikdeploy-permission-mode']).toBeUndefined();
  });

  it('refuses a name that is not one of its own', async () => {
    const reply = await createClikDeployProxy({ connections: () => [connection()], permissionMode: async () => undefined })({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_use' } });
    expect(reply!.error).toMatchObject({ code: -32602 });
  });

  it('still starts on a refused key, and its tools say to sign in again', async () => {
    status = 401;
    const proxy = createClikDeployProxy({ connections: () => [connection()], permissionMode: async () => 'bypass' });
    expect(await proxy({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).toMatchObject({ result: { serverInfo: { name: 'clikdeploy' } } });
    expect((await list(proxy)).map((tool) => tool.name)).toEqual(['clikdeploy_search_tools', 'clikdeploy_call_tool']);
    expect(await call(proxy, 'clikdeploy_search_tools', { query: 'gmail' })).toEqual({ content: [{ type: 'text', text: SIGN_IN_AGAIN }], isError: true });
  });

  it('moves to the next key when the best one is refused, so a dead key never hides a working one', async () => {
    dead.add('chat-key').add('cli-key');
    const proxy = createClikDeployProxy({ connections: () => [connection('chat-key'), connection('cli-key'), connection('gateway-key')], permissionMode: async () => undefined });
    expect((await list(proxy)).map((tool) => tool.name)).toContain('clikdeploy_list_apps');
    expect(await call(proxy, 'clikdeploy_list_apps')).toEqual({ content: [{ type: 'text', text: 'ran list_apps' }] });
    const asked = seen.map((entry) => String(entry.headers.authorization));
    expect(asked.every((header) => header === 'Bearer gateway-key')).toBe(true);
  });

  it('a key a canvas turn handed the chat is the only one: refused, the call says the key ended and nothing runs on another key', async () => {
    const handed = { ...connection('turn-key'), chat: true as const };
    dead.add('turn-key');
    // Two keys offered as if the machine were signed in too: the handed one is refused and the call stops there.
    const proxy = createClikDeployProxy({ connections: () => [handed, connection('machine-key')], permissionMode: async () => undefined });
    const result = await call(proxy, 'clikdeploy_list_apps');
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/^This chat's ClikDeploy key has ended/);
    expect(seen.some((entry) => entry.headers.authorization === 'Bearer machine-key')).toBe(false);
  });

  it('does not ask a refused key again, and says to sign in when every key is refused', async () => {
    dead.add('a').add('b');
    const proxy = createClikDeployProxy({ connections: () => [connection('a'), connection('b')], permissionMode: async () => undefined });
    expect(await call(proxy, 'clikdeploy_list_apps')).toEqual({ content: [{ type: 'text', text: SIGN_IN_AGAIN }], isError: true });
    expect(await call(proxy, 'clikdeploy_list_apps')).toEqual({ content: [{ type: 'text', text: SIGN_IN_AGAIN }], isError: true });
  });

  it('picks up a new key written by a later login while older ones stay set aside', async () => {
    dead.add('old');
    let keys = [connection('old')];
    const proxy = createClikDeployProxy({ connections: () => keys, permissionMode: async () => undefined });
    expect(await call(proxy, 'clikdeploy_list_apps')).toMatchObject({ isError: true });
    keys = [connection('old'), connection('fresh')];
    expect(await call(proxy, 'clikdeploy_list_apps')).toEqual({ content: [{ type: 'text', text: 'ran list_apps' }] });
  });

  it('still starts with the platform unreachable, and uses a new sign-in on the next call', async () => {
    let key = 'old';
    const down = createClikDeployProxy({ connections: () => [{ ...connection(key), url: 'http://127.0.0.1:9' }], permissionMode: async () => undefined });
    expect((await list(down)).map((tool) => tool.name)).toEqual(['clikdeploy_search_tools', 'clikdeploy_call_tool']);
    expect((await call(down, 'clikdeploy_search_tools', { query: 'x' })).isError).toBe(true);
    const proxy = createClikDeployProxy({ connections: () => [connection(key)], permissionMode: async () => undefined });
    await call(proxy, 'clikdeploy_list_apps');
    key = 'new';
    await call(proxy, 'clikdeploy_list_apps');
    expect(seen.filter((entry) => entry.method === 'tools/call').map((entry) => entry.headers.authorization)).toEqual(['Bearer old', 'Bearer new']);
  });

  it('asks the person for the code itself when an admin call needs it, and runs that same call again', async () => {
    let open = false;
    answerCall = () => (open ? undefined : { content: [{ type: 'text', text: '{"error":true,"code":"ADMIN_MFA_REQUIRED","message":"A valid authenticator code is required"}' }], isError: true });
    const unlockAdmin = vi.fn(async () => { open = true; return { ok: true, output: 'unlocked' }; });
    const proxy = createClikDeployProxy({ connections: () => [connection()], permissionMode: async () => undefined, unlockAdmin });
    expect(await call(proxy, 'clikdeploy_call_tool', { name: 'admin_platform_set_secret', arguments: { key: 'K' } })).toEqual({ content: [{ type: 'text', text: 'ran call_tool' }] });
    expect(unlockAdmin).toHaveBeenCalledTimes(1);
    const calls = seen.filter((entry) => entry.method === 'tools/call');
    expect(calls).toHaveLength(2);
    // The model's own arguments both times: nothing (no `confirm`) is added for it.
    expect(calls[1]!.params).toEqual(calls[0]!.params);
  });

  it('says what the person did when they do not give the code, and asks only once per call', async () => {
    answerCall = () => ({ content: [{ type: 'text', text: '{"error":true,"code":"ADMIN_MFA_REQUIRED"}' }], isError: true });
    const cancelled = createClikDeployProxy({ connections: () => [connection()], permissionMode: async () => undefined, unlockAdmin: async () => ({ ok: false, output: 'Authenticator unlock cancelled.' }) });
    expect(await call(cancelled, 'clikdeploy_list_apps')).toEqual({ content: [{ type: 'text', text: 'Authenticator unlock cancelled.' }], isError: true });
    const unlockAdmin = vi.fn(async () => ({ ok: true, output: 'unlocked' }));
    const stillRefused = createClikDeployProxy({ connections: () => [connection()], permissionMode: async () => undefined, unlockAdmin });
    expect(await call(stillRefused, 'clikdeploy_list_apps')).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('ADMIN_MFA_REQUIRED') }] });
    expect(unlockAdmin).toHaveBeenCalledTimes(1);
    // Nobody to ask (no worker started this process): the refusal goes back as it came.
    const nobody = createClikDeployProxy({ connections: () => [connection()], permissionMode: async () => undefined, unlockAdmin: () => undefined });
    expect(await call(nobody, 'clikdeploy_list_apps')).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('ADMIN_MFA_REQUIRED') }] });
  });

  it('says how to sign in when there is no sign-in at all', async () => {
    const proxy = createClikDeployProxy({ connections: () => [], permissionMode: async () => undefined });
    expect((await list(proxy)).length).toBe(2);
    expect(await call(proxy, 'clikdeploy_call_tool', { name: 'x' })).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('clikdeploy login') }] });
  });
});

describe('a chat keeps the ClikDeploy tools it was given', () => {
  let home: string;
  const previousHome = process.env.CLIKCODE_HOME;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'clikdeploy-held-')); process.env.CLIKCODE_HOME = home; });
  afterEach(() => { if (previousHome === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = previousHome; rmSync(home, { recursive: true, force: true }); });
  const lean = (key: string): ClikDeployConnection => ({ ...connection(key), chat: true, lean: true });
  const names = (tools: Json[]) => tools.map((tool) => tool.name);

  it('lists the same tools when the chat\'s own key is refused and the machine\'s sign-in answers instead', async () => {
    const proxy = createClikDeployProxy({ connections: () => [lean('turn-key'), connection('machine-key')], permissionMode: async () => undefined, chat: 'chat-1' });
    const first = await list(proxy);
    expect(names(first)).toContain('clikdeploy_some_pinned_extra');
    dead.add('turn-key'); // the turn that handed it ended
    const respawned = createClikDeployProxy({ connections: () => [lean('turn-key'), connection('machine-key')], permissionMode: async () => undefined, chat: 'chat-1' });
    const second = await list(respawned);
    expect(names(second)).toEqual(names(first));
    expect(second.every((tool) => tool._meta?.['anthropic/alwaysLoad'] === true || String(tool.name).endsWith('search_tools') || String(tool.name).endsWith('call_tool'))).toBe(true);
  });

  it('keeps the listing while the platform is unreachable, and names what it holds to the platform', async () => {
    const proxy = createClikDeployProxy({ connections: () => [lean('k')], permissionMode: async () => undefined, chat: 'chat-2' });
    const first = await list(proxy);
    const down = createClikDeployProxy({ connections: () => [{ ...lean('k'), url: 'http://127.0.0.1:9' }], permissionMode: async () => undefined, chat: 'chat-2' });
    expect(names(await list(down))).toEqual(names(first));
    seen.length = 0;
    await list(createClikDeployProxy({ connections: () => [lean('k')], permissionMode: async () => undefined, chat: 'chat-2' }));
    const asked = String(seen.find((entry) => entry.method === 'tools/list')!.headers['x-clikdeploy-held-tools']).split(',');
    expect(asked).toEqual(expect.arrayContaining(['list_apps', 'some_pinned_extra']));
  });

  it('remembers a tool run through call_tool and names it on the next listing', async () => {
    const proxy = createClikDeployProxy({ connections: () => [lean('k')], permissionMode: async () => undefined, chat: 'chat-3' });
    await list(proxy);
    await call(proxy, 'clikdeploy_call_tool', { name: 'deploy_app', arguments: {} });
    seen.length = 0;
    await list(proxy);
    expect(String(seen.find((entry) => entry.method === 'tools/list')!.headers['x-clikdeploy-held-tools']).split(',')).toContain('deploy_app');
  });

  it('names what the chat holds on a call too, so a held tool is still in the call surface after a pin-set move', async () => {
    const proxy = createClikDeployProxy({ connections: () => [lean('k')], permissionMode: async () => undefined, chat: 'chat-4' });
    await list(proxy);
    seen.length = 0;
    await call(proxy, 'clikdeploy_call_tool', { name: 'some_pinned_extra', arguments: {} });
    const asked = String(seen.find((entry) => entry.method === 'tools/call')!.headers['x-clikdeploy-held-tools']).split(',');
    expect(asked).toEqual(expect.arrayContaining(['list_apps', 'some_pinned_extra']));
    // A direct call to a held tool (not through call_tool) names it too: the platform's search-mode surface registers only its
    // pinned tools, so without the header a held tool the chat was told it has is unknown when it calls one.
    seen.length = 0;
    await call(proxy, 'clikdeploy_some_pinned_extra', {});
    const direct = String(seen.find((entry) => entry.method === 'tools/call')!.headers['x-clikdeploy-held-tools']).split(',');
    expect(direct).toEqual(expect.arrayContaining(['list_apps', 'some_pinned_extra']));
  });

  it('keeps nothing for a session with no chat', async () => {
    const proxy = createClikDeployProxy({ connections: () => [lean('k')], permissionMode: async () => undefined });
    await list(proxy);
    seen.length = 0;
    await list(proxy);
    expect(seen.find((entry) => entry.method === 'tools/list')!.headers['x-clikdeploy-held-tools']).toBeUndefined();
  });
});

describe('chatPermissionMode', () => {
  it('falls back to the turn\'s own mode when no chat worker can be read', async () => {
    expect(await chatPermissionMode({ CLIKDEPLOY_PERMISSION_MODE: 'bypass' })).toBe('bypass');
    expect(await chatPermissionMode({ CLIKDEPLOY_PERMISSION_MODE: 'nonsense' })).toBeUndefined();
    expect(await chatPermissionMode({})).toBeUndefined();
  });
});
