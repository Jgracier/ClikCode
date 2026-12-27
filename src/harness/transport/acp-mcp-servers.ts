/** The global MCP servers (`<state dir>/mcp.json`, `clikcode mcp add`) handed to
 * every harness that can take them per run, so they work in any harness through
 * ClikCode: as the `mcpServers` of an ACP session, as `-c mcp_servers.*`
 * overrides on the Codex app-server launch, and as Amp's `--mcp-config`.
 *
 * A harness keeps the servers it has of its own: one named in its own config
 * is left out here, so it never runs twice (an imported server is in both
 * files). ClikCode still writes nothing into a vendor's config -- the servers
 * travel with the session or the launch, not in a vendor file.
 *
 * A remote server ClikCode holds an OAuth sign-in for goes with its bearer
 * (read and refreshed by agent/mcp/oauth.ts, the same code ClikCode's own agent
 * uses); one recorded as needing a sign-in is left out, since a vendor handed
 * it would start a browser sign-in of its own on every session. */
import { quiet } from '../../runtime/lifecycle-log.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { homedir } from 'node:os';
import { DEFER_COMPUTER_TOOLS_ENV, loadMcpServers, type McpServerSpec } from '../../agent/mcp/config.js';
import { vendorMcpServerNames } from '../../agent/mcp/import.js';
import { mcpOAuthProvider, mcpOAuthState } from '../../agent/mcp/oauth.js';
import { stateDirectory } from '../../session/store/paths.js';
import { clikDeploySessionServer } from '../../integrations/clikdeploy/session.js';

type Json = Record<string, any>;
type HttpSpec = Extract<McpServerSpec, { transport: 'http' | 'sse' }>;

const pairs = (record: Readonly<Record<string, string>>): Json[] => Object.entries(record).map(([name, value]) => ({ name, value }));

/** The stdio bridge that carries a legacy SSE server to every harness: mcp-remote
 * tries streamable HTTP first, falls back to the SSE pairing, and speaks stdio
 * locally -- so a server only Codex's streamable-only client could not reach
 * (its POST /sse gets "Cannot POST /sse") goes everywhere as stdio, headers
 * attached by the bridge on its own requests. Command name only, resolved on
 * PATH (the `mcp-remote` an `npx -y mcp-remote …` install already provides);
 * `--allow-http` because the relayed mc-brain endpoint is plain http on
 * localhost. */
export function mcpRemoteBridge(spec: HttpSpec): Extract<McpServerSpec, { transport: 'stdio' }> {
  return {
    name: spec.name,
    transport: 'stdio',
    command: 'mcp-remote',
    args: [
      spec.url,
      '--allow-http',
      ...Object.entries(spec.headers).flatMap(([name, value]) => ['--header', `${name}:${value}`]),
    ],
    env: {},
  };
}

/** One server in ACP's spelling; undefined when the harness cannot take its transport. */
export function acpMcpServer(spec: McpServerSpec, capabilities: Json | undefined): Json | undefined {
  if (spec.transport === 'stdio') return { name: spec.name, command: spec.command, args: [...spec.args], env: pairs(spec.env) };
  // mc-brain is SSE-only, but not every harness takes SSE: one that takes only
  // http would POST to /sse and fail with a malformed response. Those harnesses
  // get the same server over stdio through mcp-remote instead (all 74 tools,
  // verified live on SER8) -- the header travels in the bridge's own args, never
  // on the harness's launch line.
  if (spec.transport === 'sse' && !capabilities?.mcpCapabilities?.sse) {
    const bridge = mcpRemoteBridge(spec);
    return { name: bridge.name, command: bridge.command, args: [...bridge.args], env: pairs(bridge.env) };
  }
  if (!capabilities?.mcpCapabilities?.[spec.transport]) return undefined;
  return { type: spec.transport, name: spec.name, url: spec.url, headers: pairs(spec.headers) };
}

/** ClikCode's own server, in every harness session: the conversation tools
 * (hindsight among them), and computer use and secret capture while computer
 * use is on, work the same in any harness. Nothing is installed or recorded; it
 * is the clikcode that is running now, told which worker (so which chat) it
 * answers for. */
export const BUILT_IN_MCP_NAME = 'clikcode';
/** Harnesses that re-read a server's tools on `notifications/tools/list_changed` (verified live):
 * their sessions get the computer tools behind one small loader (commands/mcp-serve.ts), not
 * about 7k tokens of schemas in every request of every session. */
const REFRESHES_TOOL_LIST = new Set(['claude']);
function builtInMcpServer(command?: string): McpServerSpec | undefined {
  const entry = process.env.CLIKCODE_MCP_ENTRY || process.argv[1];
  if (!entry) return undefined;
  const defer: Record<string, string> = command && REFRESHES_TOOL_LIST.has(command) ? { [DEFER_COMPUTER_TOOLS_ENV]: '1' } : {};
  return { name: BUILT_IN_MCP_NAME, transport: 'stdio', command: process.execPath, args: [entry, 'mcp-serve'], env: { CLIKCODE_WORKER_PID: String(process.pid), ...defer } };
}

/** Whether a turn on `transport` reaches ClikCode's own server, so its
 * conversation tools (hindsight) can be named to the model: ACP and Codex's
 * app-server take it with the session or launch, a one-shot CLI only through
 * a per-run MCP flag (`turn.mcpConfigArgv`), and a turn given its own servers
 * (withTurnMcpServers) only when they include it. */
export function reachesBuiltInMcp(harness: { turn?: { mcpConfigArgv?: readonly string[] } }, transport: 'acp' | 'codex-app-server' | 'structured-cli' | 'text-cli'): boolean {
  const given = turnServers.getStore();
  if (given) return given.some((server) => server.name === BUILT_IN_MCP_NAME);
  if (!builtInMcpServer()) return false;
  return transport === 'acp' || transport === 'codex-app-server' || Boolean(harness.turn?.mcpConfigArgv?.length);
}

/** `spec` with the bearer of ClikCode's stored sign-in, refreshed when it is
 * about to expire; undefined when it needs a sign-in ClikCode does not hold. An
 * Authorization header the user wrote on the entry is theirs and wins. */
async function withSignIn(stateDir: string, spec: HttpSpec): Promise<HttpSpec | undefined> {
  if (Object.keys(spec.headers).some((name) => name.toLowerCase() === 'authorization')) return spec;
  const state = await mcpOAuthState(stateDir, spec);
  if (state === 'none') return spec;
  if (state === 'needs-sign-in') return undefined;
  try {
    const authorization = await mcpOAuthProvider(stateDir, spec).authorization();
    return authorization ? { ...spec, headers: { ...spec.headers, Authorization: authorization } } : undefined;
  } catch { /* fallback-ok: recorded as needing a sign-in; the server is left out of this turn */
    // Refused at refresh: now recorded as needing a sign-in (`clikcode mcp login`).
    return undefined;
  }
}

/** The global servers a harness (`command`, reading its own config from `profile`
 * or `home`) does not already have: ClikCode's built-in one unless the user
 * recorded a server under its name, then the recorded ones, each remote one with
 * its sign-in. Never throws: MCP must never be the reason a turn did not run. */
/** The servers of a turn the caller gave its own (the accounts service's
 * `mcp`), in place of the global ones -- the recorded servers, ClikCode's
 * built-in one and ClikDeploy's -- for every harness launch inside `work`. */
const turnServers = new AsyncLocalStorage<readonly McpServerSpec[]>();

export function withTurnMcpServers<T>(servers: readonly McpServerSpec[], work: () => Promise<T>): Promise<T> {
  return turnServers.run(servers, work);
}

export async function globalMcpServers(
  command: string, profile?: { env: string; path: string }, home: string = homedir(),
  /** False for a harness that takes its servers only in a file or on its command line:
   * a server that needs ClikCode's stored sign-in is left out, since its token is never
   * written anywhere new. */
  signIns = true,
  workspace?: string,
): Promise<McpServerSpec[]> {
  const given = turnServers.getStore();
  if (given) return [...given];
  try {
    const stateDir = stateDirectory();
    const { servers: recorded } = await loadMcpServers(stateDir);
    // A server the user recorded under its name wins; a built-in one steps aside. ClikDeploy's
    // tools come while this machine is signed in to ClikDeploy (agent/mcp/clikdeploy-session.ts).
    const builtIns = [builtInMcpServer(command), clikDeploySessionServer()].filter((server): server is McpServerSpec => server !== undefined);
    const servers = [...builtIns.filter((builtIn) => !recorded.some((server) => server.name === builtIn.name)), ...recorded];
    if (!servers.length) return [];
    const { names } = await vendorMcpServerNames(command, home, profile, workspace);
    const wanted = servers.filter((server) => !names.has(server.name));
    const resolved = await Promise.all(wanted.map(async (server) => {
      if (server.transport === 'stdio') return server;
      if (!signIns) return await mcpOAuthState(stateDir, server) === 'none' ? server : undefined;
      return withSignIn(stateDir, server);
    }).map((pending) => pending.catch(quiet('harness/transport/acp-mcp-servers'))));
    return resolved.filter((server): server is McpServerSpec => server !== undefined);
  } catch { /* fallback-ok: MCP must never be the reason a turn did not run */
    return [];
  }
}

export async function globalMcpServersForAcp(
  command: string, capabilities: Json | undefined, profile?: { env: string; path: string }, home: string = homedir(), workspace?: string,
): Promise<Json[]> {
  return (await globalMcpServers(command, profile, home, true, workspace)).flatMap((server) => acpMcpServer(server, capabilities) ?? []);
}

/** A TOML key: bare when it may be, else quoted. */
const tomlKey = (key: string): string => (/^[A-Za-z0-9_-]+$/.test(key) ? key : JSON.stringify(key));

/** The servers for Codex's app-server, which takes them as `-c` config overrides
 * on its launch line (verified against codex-cli 0.162: a server given this way
 * shows up in mcpServerStatus/list; its config schema has `command`/`args`/`env`
 * for a local server and `url`/`env_http_headers` for a streamable-HTTP one).
 * Nothing is written to Codex's config.
 *
 * Header values (an API key, a bearer) are never on the command line: each goes
 * in an environment variable of the app-server (`env`), which the override names
 * through `env_http_headers`. The variable names hold SECRET, which Codex's
 * default shell environment policy leaves out of the commands it runs. Codex
 * has no legacy SSE transport and takes only names of letters, digits, `_` and
 * `-`: those servers are left out.
 *
 * A local server's environment is the same: a variable whose name says it is a secret
 * (a key, a token, a password) is set in the app-server's own environment and named in
 * `env_vars` (Codex forwards it to that server by name), so it is not on the command line
 * either, where any `ps` reads it. Two cases stay in the `env` table instead: a name the
 * app-server already inherits with another value (forwarding would change Codex's own
 * environment), and a name another server needs with a different value. `inherited` is
 * the environment the app-server is started with.
 *
 * A legacy-SSE server (mc-brain: `type: "sse"`, `GET /sse` only) cannot be a
 * Codex `url` server at all -- Codex has no SSE transport, so it POSTs and the
 * server answers "Cannot POST /sse". Those go as the stdio `mcp-remote` bridge
 * (`mcpRemoteBridge`), which falls back to SSE itself; the header value then
 * sits in that bridge's args -- the same exposure as the user's own recorded
 * `npx -y mcp-remote …` line, and only for SSE servers Codex could not take
 * any other way. */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH/i;
export function codexMcpLaunch(servers: readonly McpServerSpec[], inherited: NodeJS.ProcessEnv = {}): { args: string[]; env: Record<string, string> } {
  const args: string[] = [];
  const env: Record<string, string> = {};
  for (const server of servers) {
    if (!/^[A-Za-z0-9_-]+$/.test(server.name)) continue;
    const prefix = `mcp_servers.${server.name}`;
    if (server.transport === 'stdio') {
      const plain: string[] = [];
      const forwarded: string[] = [];
      for (const [key, value] of Object.entries(server.env)) {
        const forwardable = SECRET_NAME.test(key) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
          && (env[key] === undefined || env[key] === value) && (inherited[key] === undefined || inherited[key] === value);
        if (forwardable) { env[key] = value; forwarded.push(JSON.stringify(key)); }
        else plain.push(`${tomlKey(key)}=${JSON.stringify(value)}`);
      }
      args.push('-c', `${prefix}.command=${JSON.stringify(server.command)}`, '-c', `${prefix}.args=${JSON.stringify(server.args)}`,
        ...(plain.length ? ['-c', `${prefix}.env={${plain.join(',')}}`] : []),
        ...(forwarded.length ? ['-c', `${prefix}.env_vars=[${forwarded.join(',')}]`] : []));
      continue;
    }
    if (server.transport === 'sse') {
      const bridge = mcpRemoteBridge(server);
      args.push('-c', `${prefix}.command=${JSON.stringify(bridge.command)}`, '-c', `${prefix}.args=${JSON.stringify(bridge.args)}`);
      continue;
    }
    if (server.transport !== 'http') continue;
    args.push('-c', `${prefix}.url=${JSON.stringify(server.url)}`);
    const headers = Object.entries(server.headers).map(([header, value]) => {
      const variable = `CLIKCODE_MCP_SECRET_${Object.keys(env).length}`;
      env[variable] = value;
      return `${tomlKey(header)}=${JSON.stringify(variable)}`;
    });
    if (headers.length) args.push('-c', `${prefix}.env_http_headers={${headers.join(',')}}`);
  }
  return { args, env };
}

/** The servers in Amp's `--mcp-config` shape (its `amp.mcpServers` setting:
 * `{name: {command, args, env}}` or `{name: {url, headers}}`), which Amp merges
 * over its own settings for the one run. */
export function ampMcpConfig(servers: readonly McpServerSpec[]): Record<string, Json> {
  return Object.fromEntries(servers.map((server): [string, Json] => {
    // SSE-only servers reach Amp the same stdio way: its {url, headers} shape is
    // streamable HTTP, which mc-brain does not speak.
    if (server.transport === 'sse') {
      const bridge = mcpRemoteBridge(server);
      return [server.name, { command: bridge.command, args: [...bridge.args] }];
    }
    return [server.name, server.transport === 'stdio'
      ? { command: server.command, args: [...server.args], ...(Object.keys(server.env).length ? { env: { ...server.env } } : {}) }
      : { url: server.url, ...(Object.keys(server.headers).length ? { headers: { ...server.headers } } : {}) }];
  }));
}
