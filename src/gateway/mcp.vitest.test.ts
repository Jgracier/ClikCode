import { describe, expect, it, vi } from 'vitest';

vi.mock('../agent/models/for-session.js', () => ({
  gatewayConnection: () => ({ baseUrl: 'https://clikdeploy.com/', apiKey: 'cd_live_key' }),
}));

const { clikDeployMcpServer, CLIKDEPLOY_CORE_META, CLIKDEPLOY_MCP_TURN_WAIT_MS, routeMcpServers } = await import('./mcp.js');

describe('ClikDeploy’s own MCP server', () => {
  it('comes with a Gateway conversation: search mode, the Gateway key, the core the platform marks, a short turn wait', () => {
    const [server] = routeMcpServers({ route: 'gateway' } as never, {} as never);
    expect(server).toEqual({
      name: 'clikdeploy', transport: 'http', url: 'https://clikdeploy.com/mcp?toolmode=search',
      headers: { authorization: 'Bearer cd_live_key' }, coreMeta: CLIKDEPLOY_CORE_META, turnWaitMs: CLIKDEPLOY_MCP_TURN_WAIT_MS,
    });
    // A coding turn never waits the 30 s connect timeout on it.
    expect(CLIKDEPLOY_MCP_TURN_WAIT_MS).toBeLessThanOrEqual(5000);
    // The platform's key (clikdeploy tool-search/pinned.ts CLI_CORE_META): the core is what it marks, not a list kept here.
    expect(CLIKDEPLOY_CORE_META).toBe('clikdeploy/core');
  });

  it('comes with no other route', () => {
    expect(routeMcpServers({ route: 'local' } as never, {} as never)).toEqual([]);
    expect(routeMcpServers({ route: 'clikcode-local' } as never, {} as never)).toEqual([]);
  });

  it('trims a trailing slash from the Gateway address', () => {
    expect(clikDeployMcpServer({ baseUrl: 'https://g.example/', apiKey: 'k' })).toMatchObject({ url: 'https://g.example/mcp?toolmode=search' });
  });

  it('sends a previously verified admin unlock with later MCP calls', () => {
    const [server] = routeMcpServers({ route: 'gateway' } as never, { get: () => 'verified-token' } as never);
    expect(server?.transport === 'http' && server.headers['x-admin-mfa']).toBe('verified-token');
  });

  it("tells the platform the conversation's permission mode, so it does not ask a second time; nothing while no mode is set", () => {
    const header = (mode: 'ask' | 'auto' | 'bypass' | undefined) => {
      const [server] = routeMcpServers({ route: 'gateway' } as never, {} as never, mode);
      return server?.transport === 'http' ? server.headers['x-clikdeploy-permission-mode'] : 'not http';
    };
    expect(header('bypass')).toBe('bypass');
    expect(header('ask')).toBe('ask');
    expect(header('auto')).toBe('auto');
    expect(header(undefined)).toBeUndefined();
    // By default the conversation's own saved mode.
    const [saved] = routeMcpServers({ route: 'gateway', permissionMode: 'bypass' } as never, {} as never);
    expect(saved?.transport === 'http' && saved.headers['x-clikdeploy-permission-mode']).toBe('bypass');
  });

  it('is a different spec when the mode changes, so the connection is made again with the new header', () => {
    const [ask] = routeMcpServers({ route: 'gateway' } as never, {} as never, 'ask');
    const [bypass] = routeMcpServers({ route: 'gateway' } as never, {} as never, 'bypass');
    expect(JSON.stringify(ask)).not.toBe(JSON.stringify(bypass));
  });
});

describe('which of a server\'s tools are core', () => {
  it('is what the server marks, by the key its spec names, or what the spec names', async () => {
    const { isCoreTool } = await import('../agent/mcp/manager.js');
    const marked = { name: 'list_apps', _meta: { 'clikdeploy/core': true } };
    expect(isCoreTool({ coreMeta: CLIKDEPLOY_CORE_META }, marked)).toBe(true);
    expect(isCoreTool({ coreMeta: CLIKDEPLOY_CORE_META }, { name: 'list_apps' })).toBe(false);
    expect(isCoreTool({ coreMeta: CLIKDEPLOY_CORE_META }, { name: 'x', _meta: { 'clikdeploy/core': 'yes' } })).toBe(false);
    expect(isCoreTool({}, marked)).toBe(false);
    expect(isCoreTool({ core: ['list_apps'] }, { name: 'list_apps' })).toBe(true);
  });
});
