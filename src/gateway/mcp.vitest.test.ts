import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clikDeploySessionServer } from '../integrations/clikdeploy/session.js';
import { CLIKDEPLOY_CORE_TOOLS, CLIKDEPLOY_MCP_TURN_WAIT_MS, routeMcpServers } from './mcp.js';

const KEY = 'cdk_gateway_route_key';
const names = ['XDG_CONFIG_HOME', 'CLIKDEPLOY_API_URL_OVERRIDE', 'CLIKCODE_HOME', 'CLIKCODE_MCP_ENTRY', 'CLIKCODE_SESSION_ID'];
const saved: Record<string, string | undefined> = {};
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'gateway-mcp-'));
  for (const name of names) saved[name] = process.env[name];
  process.env.XDG_CONFIG_HOME = join(root, 'config');
  process.env.CLIKDEPLOY_API_URL_OVERRIDE = 'http://127.0.0.1:9';
  process.env.CLIKCODE_HOME = join(root, 'state');
  process.env.CLIKCODE_MCP_ENTRY = '/opt/clikcode/index.js';
  delete process.env.CLIKCODE_SESSION_ID;
  await mkdir(join(root, 'config', 'clikdeploy-nodejs'), { recursive: true });
  await writeFile(join(root, 'config', 'clikdeploy-nodejs', 'config.json'), JSON.stringify({ authByUrl: { 'http://127.0.0.1:9': { apiKey: KEY } } }));
});
afterEach(async () => {
  for (const name of names) { if (saved[name] === undefined) delete process.env[name]; else process.env[name] = saved[name]; }
  await rm(root, { recursive: true, force: true });
});

describe('ClikDeploy’s own MCP server on the Gateway', () => {
  it('is the same proxy a harness session gets, so admin calls go through its step-up and its one key choice', () => {
    const [server] = routeMcpServers({ route: 'gateway' } as never, undefined);
    const proxy = clikDeploySessionServer();
    expect(server).toMatchObject({ name: 'clikdeploy', transport: 'stdio', command: proxy?.command, args: ['/opt/clikcode/index.js', 'clikdeploy-mcp-serve'], env: proxy?.env });
    // Never the platform directly with a key: that skipped the private authenticator prompt on ADMIN_MFA_REQUIRED.
    expect(JSON.stringify(server)).not.toContain(KEY);
    expect(JSON.stringify(server)).not.toContain('/mcp?toolmode=search');
  });

  it('offers the CLI-like core under the proxy names, with a short turn wait', () => {
    const [server] = routeMcpServers({ route: 'gateway' } as never);
    expect(server?.core).toEqual(CLIKDEPLOY_CORE_TOOLS.map((tool) => `clikdeploy_${tool}`));
    expect(server?.turnWaitMs).toBe(CLIKDEPLOY_MCP_TURN_WAIT_MS);
    expect(CLIKDEPLOY_MCP_TURN_WAIT_MS).toBeLessThanOrEqual(5000);
  });

  it("tells the proxy the conversation's permission mode; the saved one by default, none while unset", () => {
    const mode = (server: ReturnType<typeof routeMcpServers>[number] | undefined) => server?.transport === 'stdio' ? server.env.CLIKDEPLOY_PERMISSION_MODE : 'not stdio';
    expect(mode(routeMcpServers({ route: 'gateway' } as never, 'bypass')[0])).toBe('bypass');
    expect(mode(routeMcpServers({ route: 'gateway', permissionMode: 'ask' } as never)[0])).toBe('ask');
    expect(mode(routeMcpServers({ route: 'gateway' } as never)[0])).toBeUndefined();
  });

  it('comes with no other route, and not while nothing is signed in', async () => {
    expect(routeMcpServers({ route: 'local' } as never)).toEqual([]);
    expect(routeMcpServers({ route: 'clikcode-local' } as never)).toEqual([]);
    await rm(join(root, 'config'), { recursive: true, force: true });
    expect(routeMcpServers({ route: 'gateway' } as never)).toEqual([]);
  });
});
