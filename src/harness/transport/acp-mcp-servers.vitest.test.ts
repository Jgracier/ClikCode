import { describe, expect, it } from 'vitest';
import { acpMcpServer, ampMcpConfig, codexMcpLaunch, globalMcpServers, globalMcpServersForAcp, mcpRemoteBridge, reachesBuiltInMcp, withTurnMcpServers } from './acp-mcp-servers.js';
import { mcpOAuthFile } from '../../agent/mcp/oauth.js';

describe('acpMcpServer', () => {
  it('spells a local server with env pairs', () => {
    expect(acpMcpServer({ name: 'a', transport: 'stdio', command: 'npx', args: ['-y', 'x'], env: { K: 'v' } }, {}))
      .toEqual({ name: 'a', command: 'npx', args: ['-y', 'x'], env: [{ name: 'K', value: 'v' }] });
  });
  it('sends a remote server only to a harness that takes its transport', () => {
    const spec = { name: 'r', transport: 'http', url: 'https://x/mcp', headers: { A: 'b' } } as const;
    expect(acpMcpServer(spec, {})).toBeUndefined();
    expect(acpMcpServer(spec, { mcpCapabilities: { http: true } }))
      .toEqual({ type: 'http', name: 'r', url: 'https://x/mcp', headers: [{ name: 'A', value: 'b' }] });
  });
  it('carries a legacy-SSE server (mc-brain) over the stdio mcp-remote bridge to a harness without SSE', () => {
    const spec = { name: 'mc-brain', transport: 'sse', url: 'http://localhost:4021/sse', headers: { 'X-Brain-Key': 'k' } } as const;
    // A harness that takes SSE gets it natively, header and all.
    expect(acpMcpServer(spec, { mcpCapabilities: { sse: true } }))
      .toEqual({ type: 'sse', name: 'mc-brain', url: 'http://localhost:4021/sse', headers: [{ name: 'X-Brain-Key', value: 'k' }] });
    // One that takes only streamable http gets the bridge: mcp-remote falls back
    // to SSE itself, so the POST /sse "Cannot POST /sse" failure never happens.
    const bridged = { name: 'mc-brain', command: 'mcp-remote', args: ['http://localhost:4021/sse', '--allow-http', '--header', 'X-Brain-Key:k'], env: [] };
    expect(acpMcpServer(spec, { mcpCapabilities: { http: true } })).toEqual(bridged);
    expect(acpMcpServer(spec, {})).toEqual(bridged);
    expect(mcpRemoteBridge(spec)).toEqual({ name: 'mc-brain', transport: 'stdio', command: 'mcp-remote', args: bridged.args, env: {} });
  });
});

describe('the built-in ClikCode server', () => {
  async function inHome<T>(run: (home: string) => Promise<T>, setup?: (home: string) => Promise<void>): Promise<T> {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'clikcode-builtin-'));
    const saved = { home: process.env.CLIKCODE_HOME, entry: process.env.CLIKCODE_MCP_ENTRY };
    process.env.CLIKCODE_HOME = home;
    process.env.CLIKCODE_MCP_ENTRY = '/opt/clikcode/index.js';
    try { await setup?.(home); return await run(home); }
    finally {
      if (saved.home === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = saved.home;
      if (saved.entry === undefined) delete process.env.CLIKCODE_MCP_ENTRY; else process.env.CLIKCODE_MCP_ENTRY = saved.entry;
      await fs.rm(home, { recursive: true, force: true });
    }
  }

  it('goes to every harness session without being recorded, naming the worker to call back', async () => {
    const servers = await inHome(() => globalMcpServersForAcp('some-harness', {}, undefined, '/nonexistent-home'));
    expect(servers).toEqual([{ name: 'clikcode', command: process.execPath, args: ['/opt/clikcode/index.js', 'mcp-serve'], env: [{ name: 'CLIKCODE_WORKER_PID', value: String(process.pid) }] }]);
  });

  it('still goes while computer use is off: the conversation tools are always served', async () => {
    const servers = await inHome(() => globalMcpServersForAcp('some-harness', {}, undefined, '/nonexistent-home'),
      async home => { const fs = await import('node:fs/promises'); await fs.mkdir(`${home}/computer`, { recursive: true }); await fs.writeFile(`${home}/computer/settings.json`, '{"enabled":false}'); });
    expect(servers.map((server) => server.name)).toEqual(['clikcode']);
  });

  it('steps aside for a server the user recorded under the same name', async () => {
    const servers = await inHome(() => globalMcpServersForAcp('some-harness', {}, undefined, '/nonexistent-home'),
      async home => { const fs = await import('node:fs/promises'); await fs.writeFile(`${home}/mcp.json`, JSON.stringify({ mcpServers: { clikcode: { command: 'mine', args: [] } } })); });
    expect(servers).toEqual([{ name: 'clikcode', command: 'mine', args: [], env: [] }]);
  });
});

describe('whether a turn reaches the built-in server (so the model can be told of hindsight)', () => {
  it('does over ACP, the Codex app-server and a per-run MCP flag; not over a plain one-shot CLI', async () => {
    expect(reachesBuiltInMcp({}, 'acp')).toBe(true);
    expect(reachesBuiltInMcp({}, 'codex-app-server')).toBe(true);
    expect(reachesBuiltInMcp({ turn: { mcpConfigArgv: ['--mcp-config'] } }, 'structured-cli')).toBe(true);
    expect(reachesBuiltInMcp({ turn: {} }, 'structured-cli')).toBe(false);
    expect(reachesBuiltInMcp({}, 'text-cli')).toBe(false);
    // A turn given its own servers reaches it only if they include it.
    expect(await withTurnMcpServers([], async () => reachesBuiltInMcp({}, 'acp'))).toBe(false);
    const builtIn = { name: 'clikcode', transport: 'stdio', command: 'node', args: ['x', 'mcp-serve'], env: {} } as const;
    expect(await withTurnMcpServers([builtIn], async () => reachesBuiltInMcp({}, 'acp'))).toBe(true);
  });
});

describe('the global servers for Codex', () => {
  async function inHome<T>(run: (state: string, home: string) => Promise<T>): Promise<T> {
    const fs = await import('node:fs/promises');
    const os = await import('node:os');
    const path = await import('node:path');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'clikcode-codex-mcp-'));
    const state = path.join(root, 'state');
    const home = path.join(root, 'home');
    await fs.mkdir(state, { recursive: true });
    await fs.mkdir(home, { recursive: true });
    const saved = { home: process.env.CLIKCODE_HOME, entry: process.env.CLIKCODE_MCP_ENTRY };
    process.env.CLIKCODE_HOME = state;
    process.env.CLIKCODE_MCP_ENTRY = '/opt/clikcode/index.js';
    try { return await run(state, home); }
    finally {
      if (saved.home === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = saved.home;
      if (saved.entry === undefined) delete process.env.CLIKCODE_MCP_ENTRY; else process.env.CLIKCODE_MCP_ENTRY = saved.entry;
      await fs.rm(root, { recursive: true, force: true });
    }
  }

  it('spells the built-in server as -c config overrides on the app-server launch', () => {
    const builtIn = { name: 'clikcode', transport: 'stdio', command: '/usr/bin/node', args: ['/opt/clikcode/index.js', 'mcp-serve'], env: { CLIKCODE_WORKER_PID: '42' } } as const;
    expect(codexMcpLaunch([builtIn])).toEqual({ args: [
      '-c', 'mcp_servers.clikcode.command="/usr/bin/node"',
      '-c', 'mcp_servers.clikcode.args=["/opt/clikcode/index.js","mcp-serve"]',
      '-c', 'mcp_servers.clikcode.env={CLIKCODE_WORKER_PID="42"}',
    ], env: {} });
  });

  it('keeps header values off the command line, and leaves out what Codex cannot take', () => {
    const launch = codexMcpLaunch([
      { name: 'remote', transport: 'http', url: 'https://x.dev/mcp', headers: { Authorization: 'Bearer s3cret', 'X-Team': 't' } },
      { name: 'has.dot', transport: 'stdio', command: 'x', args: [], env: {} },
    ]);
    expect(launch.args).toEqual([
      '-c', 'mcp_servers.remote.url="https://x.dev/mcp"',
      '-c', 'mcp_servers.remote.env_http_headers={Authorization="CLIKCODE_MCP_SECRET_0",X-Team="CLIKCODE_MCP_SECRET_1"}',
    ]);
    expect(launch.env).toEqual({ CLIKCODE_MCP_SECRET_0: 'Bearer s3cret', CLIKCODE_MCP_SECRET_1: 't' });
    expect(launch.args.join(' ')).not.toContain('s3cret');
  });

  it('carries a legacy-SSE server to Codex as the stdio mcp-remote bridge, never as a url', () => {
    const launch = codexMcpLaunch([
      { name: 'mc-brain', transport: 'sse', url: 'http://localhost:4021/sse', headers: { 'X-Brain-Key': 'k-9' } },
    ]);
    expect(launch.args).toEqual([
      '-c', 'mcp_servers.mc-brain.command="mcp-remote"',
      '-c', 'mcp_servers.mc-brain.args=["http://localhost:4021/sse","--allow-http","--header","X-Brain-Key:k-9"]',
    ]);
    expect(launch.env).toEqual({});
    expect(launch.args.join(' ')).not.toContain('mcp_servers.mc-brain.url');
  });

  it('keeps a local server\'s secret variables off the command line: forwarded by name, unless that would clash', () => {
    const servers = [
      { name: 'docs', transport: 'stdio', command: 'docs-mcp', args: [], env: { DOCS_API_KEY: 'k-1', DOCS_REGION: 'eu' } },
      { name: 'other', transport: 'stdio', command: 'other-mcp', args: [], env: { DOCS_API_KEY: 'k-2', OTHER_TOKEN: 't-2' } },
      { name: 'proxy', transport: 'stdio', command: 'proxy-mcp', args: [], env: { OPENAI_API_KEY: 'sk-mcp' } },
    ] as const;
    const launch = codexMcpLaunch(servers, { OPENAI_API_KEY: 'sk-codex-own' });
    // docs: the secret is forwarded, the plain value stays a table entry.
    expect(launch.args).toContain('mcp_servers.docs.env={DOCS_REGION="eu"}');
    expect(launch.args).toContain('mcp_servers.docs.env_vars=["DOCS_API_KEY"]');
    // other: DOCS_API_KEY has another value already forwarded, so it stays in its table; its own token is forwarded.
    expect(launch.args).toContain('mcp_servers.other.env={DOCS_API_KEY="k-2"}');
    expect(launch.args).toContain('mcp_servers.other.env_vars=["OTHER_TOKEN"]');
    // proxy: Codex already runs with its own OPENAI_API_KEY; forwarding would replace it.
    expect(launch.args).toContain('mcp_servers.proxy.env={OPENAI_API_KEY="sk-mcp"}');
    expect(launch.env).toEqual({ DOCS_API_KEY: 'k-1', OTHER_TOKEN: 't-2' });
    expect(launch.args.join(' ')).not.toContain('k-1');
    expect(launch.args.join(' ')).not.toContain('t-2');
  });

  it('hands Codex the recorded servers it does not already have, with a stored sign-in as the bearer', async () => {
    await inHome(async (state, home) => {
      const fs = await import('node:fs/promises');
      const path = await import('node:path');
      await fs.writeFile(path.join(state, 'mcp.json'), JSON.stringify({ mcpServers: {
        mine: { command: 'mine-mcp', args: ['--x'] },
        shared: { command: 'shared-mcp' },
        signed: { url: 'https://signed.dev/mcp' },
        unsigned: { url: 'https://unsigned.dev/mcp' },
        refused: { url: 'https://refused.dev/mcp' },
      } }));
      // Codex already has `shared` of its own: it is not given twice.
      await fs.mkdir(path.join(home, '.codex'), { recursive: true });
      await fs.writeFile(path.join(home, '.codex', 'config.toml'), '[mcp_servers.shared]\ncommand = "shared-mcp"\n');
      const record = (url: string, extra: object) => JSON.stringify({ server: url, ...extra });
      await fs.mkdir(path.join(state, 'mcp-oauth'), { recursive: true });
      await fs.writeFile(mcpOAuthFile(state, 'signed'), record('https://signed.dev/mcp', { tokens: { accessToken: 'tok-1' } }));
      await fs.writeFile(mcpOAuthFile(state, 'refused'), record('https://refused.dev/mcp', { needsSignIn: true }));
      const servers = await globalMcpServers('codex', undefined, home);
      expect(servers.map((server) => server.name)).toEqual(['clikcode', 'mine', 'signed', 'unsigned']);
      const launch = codexMcpLaunch(servers);
      expect(launch.args).toContain('mcp_servers.mine.command="mine-mcp"');
      expect(launch.args.some((arg) => arg.includes('shared'))).toBe(false);
      expect(launch.args).toContain('mcp_servers.signed.env_http_headers={Authorization="CLIKCODE_MCP_SECRET_0"}');
      expect(launch.env).toEqual({ CLIKCODE_MCP_SECRET_0: 'Bearer tok-1' });
      expect(launch.args.join(' ')).not.toContain('tok-1');
      // The same bearer reaches an ACP agent that takes remote servers, as a header.
      const acp = await globalMcpServersForAcp('some-harness', { mcpCapabilities: { http: true } }, undefined, home);
      expect(acp.find((server) => server.name === 'signed')?.headers).toEqual([{ name: 'Authorization', value: 'Bearer tok-1' }]);
      expect(acp.find((server) => server.name === 'unsigned')?.headers).toEqual([]);
    });
  });
});

describe('the global servers for Amp', () => {
  it('spells them as Amp\'s mcpServers setting', () => {
    expect(ampMcpConfig([
      { name: 'a', transport: 'stdio', command: 'npx', args: ['-y', 'x'], env: { K: 'v' } },
      { name: 'r', transport: 'http', url: 'https://x/mcp', headers: { Authorization: 'Bearer t' } },
    ])).toEqual({ a: { command: 'npx', args: ['-y', 'x'], env: { K: 'v' } }, r: { url: 'https://x/mcp', headers: { Authorization: 'Bearer t' } } });
  });
  it('carries a legacy-SSE server as the stdio bridge, never as a url', () => {
    expect(ampMcpConfig([
      { name: 'mc-brain', transport: 'sse', url: 'http://localhost:4021/sse', headers: { 'X-Brain-Key': 'k' } },
    ])).toEqual({ 'mc-brain': { command: 'mcp-remote', args: ['http://localhost:4021/sse', '--allow-http', '--header', 'X-Brain-Key:k'] } });
  });
});
