import { mkdtemp, readFile, rm, writeFile, mkdir, readdir, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLIKDEPLOY_CHAT_ENV, CLIKDEPLOY_CONFIG_DIR_ENV, clikDeployConnection, clikDeployConnectionCandidates, clikDeploySessionServer, clikDeployToolsAtOpen } from './session.js';
import { holdChatTurnKey } from './turn-key.js';
import { stateDirectory } from '../../session/store/paths.js';
import { forgetChatClikDeployKey, readChatClikDeployKey, saveChatClikDeployKey, validChatClikDeployKey } from './chat-key.js';
import { ampMcpConfig, BUILT_IN_MCP_NAME, codexMcpLaunch, globalMcpServers } from '../../harness/transport/acp-mcp-servers.js';
import { nativeMcpConfig } from '../../harness/transport/native/mcp-config.js';

const URL_ = 'http://127.0.0.1:9';
const KEY = 'cdk_test_secret_key_123';
let root: string;
const saved: Record<string, string | undefined> = {};
const names = ['XDG_CONFIG_HOME', 'CLIKDEPLOY_API_URL_OVERRIDE', 'CLIKCODE_HOME', 'CLIKCODE_MCP_ENTRY', 'CLIKCODE_SESSION_ID'];

/** The servers besides ClikCode's own (acp-mcp-servers.ts), which goes to every harness. */
async function others(): Promise<Awaited<ReturnType<typeof globalMcpServers>>> {
  return (await globalMcpServers('some-harness', undefined, '/nonexistent-home')).filter((server) => server.name !== BUILT_IN_MCP_NAME);
}

async function signIn(): Promise<void> {
  await mkdir(join(root, 'config', 'clikdeploy-nodejs'), { recursive: true });
  await writeFile(join(root, 'config', 'clikdeploy-nodejs', 'config.json'), JSON.stringify({ authByUrl: { [URL_]: { apiKey: KEY } } }));
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'cd-session-'));
  for (const name of names) saved[name] = process.env[name];
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.CLIKDEPLOY_API_URL_OVERRIDE = URL_;
  process.env.CLIKCODE_HOME = join(root, 'state');
  process.env.CLIKCODE_MCP_ENTRY = '/opt/clikcode/index.js';
});
afterEach(async () => {
  for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
  await rm(root, { recursive: true, force: true });
});

describe('the ClikDeploy session server', () => {
  it('is left out while this machine is not signed in to ClikDeploy, without an error', async () => {
    expect(clikDeploySessionServer()).toBeUndefined();
    expect(await others()).toEqual([]);
  });

  it('goes to every harness while signed in, as a stdio proxy that names where the sign-in is, not the key', async () => {
    await signIn();
    const servers = await others();
    expect(servers).toEqual([{ name: 'clikdeploy', transport: 'stdio', command: process.execPath, args: ['/opt/clikcode/index.js', 'clikdeploy-mcp-serve'], env: expect.objectContaining({
      CLIKCODE_WORKER_PID: String(process.pid), [CLIKDEPLOY_CONFIG_DIR_ENV]: join(root, 'config', 'clikdeploy-nodejs'),
    }) }]);
    expect(JSON.stringify(servers)).not.toContain(KEY);
  });

  it('never puts the key in a vendor file, launch line or environment', async () => {
    await signIn();
    const servers = await globalMcpServers('some-harness', undefined, '/nonexistent-home');
    expect(JSON.stringify(ampMcpConfig(servers))).not.toContain(KEY);
    expect(JSON.stringify(codexMcpLaunch(servers))).not.toContain(KEY);
    const native = await nativeMcpConfig({ command: 'amp', turn: { mcpConfigArgv: ['--mcp-config'] } } as never);
    try {
      expect(native.argv[0]).toBe('--mcp-config');
      const written = await readFile(native.argv[1]!, 'utf8');
      expect(written).toContain('clikdeploy-mcp-serve');
      expect(written).not.toContain(KEY);
    } finally { await native.dispose(); }
  });

  it('steps aside for a server the user recorded under the same name', async () => {
    await signIn();
    await mkdir(join(root, 'state'), { recursive: true });
    await writeFile(join(root, 'state', 'mcp.json'), JSON.stringify({ mcpServers: { clikdeploy: { command: 'mine', args: [] } } }));
    expect(await others()).toEqual([{ name: 'clikdeploy', transport: 'stdio', command: 'mine', args: [], env: {} }]);
  });
});

describe('a ClikDeploy key handed to one chat (the canvas turn running on this machine)', () => {
  const HANDED = { url: 'https://clikdeploy.example', key: 'cdk_canvas_turn_key' };

  it('only keeps an https (or loopback) URL and a key, and refuses a chat id that is not one', () => {
    expect(validChatClikDeployKey({ url: 'https://a.example/', key: ' k ' })).toEqual({ url: 'https://a.example', key: 'k' });
    expect(validChatClikDeployKey({ url: 'http://a.example', key: 'k' })).toBeUndefined();
    expect(validChatClikDeployKey({ url: 'http://127.0.0.1:3000', key: 'k' })).toBeDefined();
    expect(validChatClikDeployKey({ url: 'https://a.example', key: '' })).toBeUndefined();
    expect(() => saveChatClikDeployKey('../escape', HANDED)).toThrow();
    expect(validChatClikDeployKey({ ...HANDED, lean: true })).toEqual({ ...HANDED, lean: true });
    expect(validChatClikDeployKey({ ...HANDED, lean: 'yes' })).toEqual(HANDED);
    // The platform's own check: its turns tell no Orchestrator they finished (worker/chat-finished.ts).
    expect(validChatClikDeployKey({ ...HANDED, quiet: true })).toEqual({ ...HANDED, quiet: true });
    expect(validChatClikDeployKey({ ...HANDED, quiet: 1 })).toEqual(HANDED);
  });

  it('is on disk only sealed, for its own chat, and the text files of older versions go', async () => {
    const directory = join(stateDirectory(), 'clikdeploy-chat');
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'chat-s.json'), JSON.stringify(HANDED));
    await writeFile(join(directory, 'dead.json'), JSON.stringify(HANDED));
    await utimes(join(directory, 'dead.json'), 1, 1);
    saveChatClikDeployKey('chat-s', HANDED);
    const names = await readdir(directory);
    expect(names.sort()).toEqual(['chat-s.sealed', 'seal']);
    for (const name of names) expect((await readFile(join(directory, name))).includes(HANDED.key)).toBe(false);
    expect(readChatClikDeployKey('chat-s')).toEqual(HANDED);
    await writeFile(join(directory, 'chat-t.sealed'), await readFile(join(directory, 'chat-s.sealed')));
    expect(readChatClikDeployKey('chat-t')).toBeUndefined();
  });

  it('gives a chat ClikDeploy tools on a machine never signed in, running as the handed key', async () => {
    saveChatClikDeployKey('chat-1', HANDED);
    process.env.CLIKCODE_SESSION_ID = 'chat-1';
    const spec = clikDeploySessionServer();
    expect((spec as { env?: Record<string, string> } | undefined)?.env?.[CLIKDEPLOY_CHAT_ENV]).toBe('chat-1');
    // The key never goes in the spec (it is copied into vendor command lines).
    expect(JSON.stringify(spec)).not.toContain(HANDED.key);
    const connection = clikDeployConnection({ ...process.env, [CLIKDEPLOY_CHAT_ENV]: 'chat-1' });
    expect(connection).toMatchObject({ url: HANDED.url, key: HANDED.key, chat: true });
    expect(connection.lean).toBeUndefined();
    saveChatClikDeployKey('chat-1', { ...HANDED, lean: true });
    expect(clikDeployConnection({ ...process.env, [CLIKDEPLOY_CHAT_ENV]: 'chat-1' }).lean).toBe(true);
  });

  it('wins over the machine sign-in for that chat only; other chats keep the machine sign-in', async () => {
    await signIn();
    saveChatClikDeployKey('chat-2', HANDED);
    expect(clikDeployConnection({ ...process.env, [CLIKDEPLOY_CHAT_ENV]: 'chat-2' }).key).toBe(HANDED.key);
    const machine = clikDeployConnection({ ...process.env, [CLIKDEPLOY_CHAT_ENV]: 'other-chat' });
    expect(machine.key).toBe(KEY);
    expect(machine.chat).toBeUndefined();
    forgetChatClikDeployKey('chat-2');
    expect(readChatClikDeployKey('chat-2')).toBeUndefined();
  });

  it('a chat handed a key has that key alone: the machine sign-in is no candidate to fall back to', async () => {
    await signIn();
    saveChatClikDeployKey('chat-h', HANDED);
    expect(clikDeployConnectionCandidates({ ...process.env, [CLIKDEPLOY_CHAT_ENV]: 'chat-h' }).map((c) => c.key)).toEqual([HANDED.key]);
    expect(clikDeployConnectionCandidates({ ...process.env, [CLIKDEPLOY_CHAT_ENV]: 'other' }).map((c) => c.key)).toEqual([KEY]);
  });

  it('the turn holds the handed key: renewed while it runs, ended and forgotten when it ends; a newer key is the next turn\'s', async () => {
    saveChatClikDeployKey('chat-t', HANDED);
    const asked: string[] = [];
    const fetch = (async (url: string, init: RequestInit) => { asked.push(`${init.method} ${url} ${(init.headers as Record<string, string>).authorization}`); return new Response('{}', { status: 200 }); }) as unknown as typeof globalThis.fetch;
    const held = holdChatTurnKey('chat-t', { fetch, everyMs: 10 });
    await new Promise((resolve) => setTimeout(resolve, 35));
    await held.release();
    expect(asked.filter((line) => line.startsWith('POST')).length).toBeGreaterThanOrEqual(2);
    expect(asked.at(-1)).toBe(`DELETE ${HANDED.url}/api/assistant/turn-key Bearer ${HANDED.key}`);
    expect(readChatClikDeployKey('chat-t')).toBeUndefined();

    saveChatClikDeployKey('chat-t', HANDED);
    const again = holdChatTurnKey('chat-t', { fetch, everyMs: 60_000 });
    saveChatClikDeployKey('chat-t', { ...HANDED, key: 'cdk_next_turn' });
    await again.release();
    expect(readChatClikDeployKey('chat-t')?.key).toBe('cdk_next_turn');
    expect(holdChatTurnKey('no-key-chat', { fetch }).release()).resolves.toBeUndefined();

    // A key left from before turns held them (or from a crash), older than any live one can be: forgotten, not held.
    saveChatClikDeployKey('chat-t', HANDED);
    const old = new Date(Date.now() - 31 * 60_000);
    await utimes(join(process.env.CLIKCODE_HOME!, 'clikdeploy-chat', 'chat-t.sealed'), old, old);
    const stale = holdChatTurnKey('chat-t', { fetch, everyMs: 60_000 });
    expect(readChatClikDeployKey('chat-t')).toBeUndefined();
    asked.length = 0;
    await stale.release();
    expect(asked).toEqual([]);
  });

  it('reaches a chat whose session was opened before the key came: the spec names the chat, and the key is read when a tool is called', async () => {
    await signIn();
    process.env.CLIKCODE_SESSION_ID = 'chat-warm';
    const env = { ...process.env, ...(clikDeploySessionServer() as { env: Record<string, string> }).env };
    expect(clikDeployConnection(env).key).toBe(KEY);
    saveChatClikDeployKey('chat-warm', HANDED);
    expect(clikDeployConnection(env)).toMatchObject({ key: HANDED.key, chat: true });
  });

  it('opens a new session only for what is settled when one opens: having the tools at all, and lean', async () => {
    process.env.CLIKCODE_SESSION_ID = 'chat-open';
    expect(clikDeployToolsAtOpen()).toBe('none');
    saveChatClikDeployKey('chat-open', HANDED);
    expect(clikDeployToolsAtOpen()).toBe('tools');
    forgetChatClikDeployKey('chat-open');
    await signIn();
    expect(clikDeployToolsAtOpen()).toBe('tools');
    saveChatClikDeployKey('chat-open', { ...HANDED, key: 'cdk_next_turn' });
    expect(clikDeployToolsAtOpen()).toBe('tools');
    saveChatClikDeployKey('chat-open', { ...HANDED, lean: true });
    expect(clikDeployToolsAtOpen()).toBe('lean');
  });
});
