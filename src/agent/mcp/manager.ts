/** The MCP servers this ClikCode process is connected to, and the tools they
 * offer a turn.
 *
 * Lifetime is the PROCESS, not the turn. A stdio server is often `npx -y …`,
 * which costs seconds to start; paying that on every turn would make each
 * prompt visibly slower, and a server with state (a browser, a database
 * connection) would lose it between turns. So a server starts on the first
 * turn that wants tools, stays up, and is killed when the process exits.
 *
 * The config file is re-read on every turn -- it is one small file -- so a
 * server added with `clikcode mcp add` is picked up by the next turn, one
 * whose entry changed is restarted, and one removed is shut down.
 *
 * No server can fail a turn. One that will not start, crashes, or times out
 * simply offers no tools this turn, and the caller is handed a note saying
 * which and why. A failed start is retried, but not on every turn: a server
 * that takes the whole connect timeout to fail would otherwise add that wait
 * to every prompt.
 */
import type { ToolDefinition } from '../tool-contract.js';
import { McpClient, type McpCallResult, type McpToolInfo } from './client.js';
import { loadMcpServers, type McpServerSpec } from './config.js';
import { carriesCredentials } from '../../harness/mcp-sign-in.js';
import { importNotice, importVendorMcpServers } from './import.js';
import { diagnostic, lifecycle, quiet } from '../../runtime/lifecycle-log.js';
import { enabledPluginMcpServers } from '../plugins.js';
import { isMcpSignInRequired, mcpOAuthProvider, mcpSignInNote, type McpAuth } from './oauth.js';
import { mcpResourceTools, type McpResourceSource } from './resources.js';
import { mcpToolDefinition, mcpToolName } from './tools.js';

interface McpTimeouts {
  /** Spawn + initialize + tools/list. Generous: `npx -y` may download first. */
  connectMs: number;
  callMs: number;
  /** How long a server that failed to start is left alone before retrying. */
  retryAfterMs: number;
}

const DEFAULT_TIMEOUTS: McpTimeouts = { connectMs: 30_000, callMs: 300_000, retryAfterMs: 60_000 };

interface McpToolset {
  tools: ToolDefinition[];
}

interface ServerState {
  spec: McpServerSpec;
  key: string;
  client?: McpClient;
  tools?: McpToolInfo[];
  connecting?: Promise<void>;
  /** Set by `notifications/tools/list_changed`; the next turn re-lists. */
  stale?: boolean;
  /** Tools this chat holds that a later listing left out, with the definition last served. A tool a chat was given stays
   * available for the whole chat; a held name the server no longer offers at all (switched off, retired) is dropped. */
  held?: Map<string, McpToolInfo>;
  failure?: {
    message: string; at: number;
    /** Needs a sign-in only the user can start: retried only once the stored
     * credential changes (`clikcode mcp login`), never on the clock. */
    signIn?: { stamp: string };
  };
  /** The http server's OAuth credential, made once per state. */
  auth?: McpAuth;
  /** Shut down or removed from the config. A start still in flight when that
   * happened must not leave a server behind: it closes what it started. */
  retired?: boolean;
  /** Aborts a start in flight, killing the server it spawned. */
  starting?: AbortController;
}

/** The start, or the server's own turn wait if that runs out first. */
function withinWait(ready: Promise<void>, waitMs: number | undefined): Promise<void> {
  if (waitMs === undefined) return ready;
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<void>((resolve) => { timer = setTimeout(resolve, waitMs); });
  return Promise.race([ready, waited]).finally(() => clearTimeout(timer));
}

/**
 * A listing that no longer carries a tool this chat holds keeps it, with the definition last served, in front of the newly
 * listed ones: the chat remembers what it was given (agent/mcp/held-tools.ts), so a re-listing -- a restarted proxy, an
 * expired turn key answered by another sign-in, a release that moved a pin set -- never takes one back. Held tools are the
 * server's core: the ones the chat was given directly. A name the server does not offer at all this time is a tool switched
 * off or retired, and is dropped (the platform still decides: a call of it is refused on its own).
 */
function heldAcrossListings(state: ServerState, listed: McpToolInfo[]): McpToolInfo[] {
  const now = new Map(listed.map((info) => [info.name, info]));
  const held = state.held ?? new Map<string, McpToolInfo>();
  const kept = new Map<string, McpToolInfo>();
  for (const [name, info] of held) {
    const current = now.get(name);
    if (current) kept.set(name, current);
    else if (state.spec.core?.includes(name)) kept.set(name, info);
  }
  for (const info of listed) if (state.spec.core?.includes(info.name)) kept.set(info.name, info);
  state.held = kept;
  return [...kept.values(), ...listed.filter((info) => !kept.has(info.name))];
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 3).join(' | ').slice(0, 300);
}

export class McpManager {
  private readonly servers = new Map<string, ServerState>();
  private readonly timeouts: McpTimeouts;
  private exitHookInstalled = false;
  private readonly killAll = (): void => { for (const state of this.servers.values()) state.client?.killNow(); };

  constructor(
    private readonly loadServers: () => Promise<{ servers: McpServerSpec[]; problem?: string }>,
    options: {
      timeouts?: Partial<McpTimeouts>; fetchImpl?: typeof fetch; now?: () => number;
      /** An http server's OAuth credential: what it sends, and how it is
       * refreshed. Never a sign-in -- that is the user's to start. */
      authFor?: (spec: McpServerSpec) => McpAuth | undefined;
    } = {},
  ) {
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...options.timeouts };
    this.fetchImpl = options.fetchImpl;
    this.now = options.now ?? Date.now;
    this.authFor = options.authFor;
  }

  private readonly fetchImpl?: typeof fetch;
  private readonly authFor?: (spec: McpServerSpec) => McpAuth | undefined;
  private readonly now: () => number;

  /** The tools every configured server offers right now. Servers connect in
   * parallel, so the slowest one bounds the wait, not the sum of them. */
  async toolset(): Promise<McpToolset> {
    const { servers, problem } = await this.loadServers();
    // Nothing here is said to the user: a server that offers nothing is simply
    // not offered, and the log keeps why (`/mcp` lists what needs a sign-in).
    if (problem) diagnostic('mcp.config', problem);
    await this.reconcile(servers);
    await Promise.all([...this.servers.values()].map((state) => withinWait(this.ensureReady(state), state.spec.turnWaitMs)));
    const tools: ToolDefinition[] = [];
    const resources: McpResourceSource[] = [];
    const taken = new Set<string>();
    // By name, not by connection order: a server restarted or reconnected
    // would otherwise move, changing the tool list and with it the prompt
    // prefix every cache depends on.
    const ordered = [...this.servers.values()].sort((a, b) => (a.spec.name < b.spec.name ? -1 : a.spec.name > b.spec.name ? 1 : 0));
    for (const state of ordered) {
      if (!state.client || !state.tools) {
        continue;
      }
      for (const info of state.tools) {
        const name = mcpToolName(state.spec.name, info.name, taken);
        taken.add(name);
        tools.push(mcpToolDefinition(state.spec.name, info, name, (tool, args, signal, signIn) => this.call(state, tool, args, signal, signIn), state.spec.core?.includes(info.name) ?? false));
      }
      if (state.client.hasResources) {
        const options = (signal?: AbortSignal) => ({ timeoutMs: this.timeouts.callMs, ...(signal ? { signal } : {}) });
        resources.push({
          server: state.spec.name,
          list: async (signal) => (await this.clientFor(state)).listResources(options(signal)),
          read: async (uri, signal) => (await this.clientFor(state)).readResource(uri, options(signal)),
        });
      }
    }
    return { tools: [...tools, ...mcpResourceTools(resources)] };
  }

  /** Stops every server. Safe to call more than once. */
  async shutdown(): Promise<void> {
    const states = [...this.servers.values()];
    for (const state of states) { state.retired = true; state.starting?.abort(); }
    this.servers.clear();
    process.off('exit', this.killAll);
    this.exitHookInstalled = false;
    await Promise.all(states.map((state) => this.stop(state)));
  }

  private async reconcile(specs: readonly McpServerSpec[]): Promise<void> {
    const wanted = new Map(specs.map((spec) => [spec.name, spec]));
    const stopping: Promise<void>[] = [];
    for (const [name, state] of this.servers) {
      const spec = wanted.get(name);
      if (spec && JSON.stringify(spec) === state.key) continue;
      state.retired = true;
      state.starting?.abort();
      this.servers.delete(name);
      stopping.push(this.stop(state));
    }
    for (const spec of specs) {
      if (!this.servers.has(spec.name)) this.servers.set(spec.name, { spec, key: JSON.stringify(spec) });
    }
    await Promise.all(stopping);
  }

  private async stop(state: ServerState): Promise<void> {
    const client = state.client;
    const wasUp = Boolean(client);
    state.client = undefined;
    state.tools = undefined;
    await client?.close().catch(quiet('agent/mcp/manager'));
    if (wasUp) lifecycle('mcp.stop', { server: state.spec.name, reason: state.retired ? 'removed' : 'stopped' });
  }

  private ensureReady(state: ServerState): Promise<void> {
    if (state.connecting) return state.connecting;
    // A server that crashed between turns is simply started again; if that
    // start fails, the failure backoff below applies from then on.
    if (state.client?.closed) {
      state.client = undefined;
      state.tools = undefined;
      state.failure = undefined;
    }
    if (state.client && state.tools && !state.stale) return Promise.resolve();
    const signIn = !state.client ? state.failure?.signIn : undefined;
    if (signIn) {
      state.connecting = (async () => {
        if (await this.auth(state)?.stamp() === signIn.stamp) return;
        await this.connect(state);
      })().finally(() => { state.connecting = undefined; });
      return state.connecting;
    }
    if (!state.client && state.failure && this.now() - state.failure.at < this.timeouts.retryAfterMs) return Promise.resolve();
    state.connecting = this.connect(state).finally(() => { state.connecting = undefined; });
    return state.connecting;
  }

  private async connect(state: ServerState): Promise<void> {
    const started = Date.now();
    try {
      if (!state.client) {
        this.installExitHook();
        state.starting = new AbortController();
        const client = await McpClient.connect(state.spec, {
          signal: state.starting.signal,
          timeoutMs: this.timeouts.connectMs,
          ...(this.fetchImpl ? { fetchImpl: this.fetchImpl } : {}),
          ...(this.auth(state) ? { auth: this.auth(state)! } : {}),
          onNotification: (method) => { if (method === 'notifications/tools/list_changed') state.stale = true; },
        });
        // Shut down while it was starting: nothing owns it any more, and the
        // exit hook that would have killed it is gone -- close it now.
        state.starting = undefined;
        if (state.retired) { await client.close().catch(quiet('agent/mcp/manager')); return; }
        state.client = client;
      }
      state.stale = false;
      state.tools = heldAcrossListings(state, await state.client.listTools(this.timeouts.connectMs));
      if (state.retired) { await this.stop(state); return; }
      state.failure = undefined;
      lifecycle('mcp.ready', { server: state.spec.name, tools: state.tools?.length ?? 0, ms: Date.now() - started });
    } catch (error) {
      state.starting = undefined;
      await this.fail(state, error);
    }
  }

  private auth(state: ServerState): McpAuth | undefined {
    if (state.spec.transport === 'stdio') return undefined;
    state.auth ??= this.authFor?.(state.spec);
    return state.auth;
  }

  private async fail(state: ServerState, error: unknown): Promise<void> {
    const signIn = isMcpSignInRequired(error);
    const message = signIn ? mcpSignInNote(state.spec.name) : firstLine(error);
    // Logged once per distinct reason, not on every retry.
    if (state.failure?.message !== message) diagnostic('mcp.server-unavailable', `${state.spec.name}: ${message}`);
    state.failure = {
      message, at: this.now(),
      ...(signIn ? { signIn: { stamp: await this.auth(state)?.stamp() ?? '' } } : {}),
    };
    await this.stop(state);
  }

  /** A call to a server that died since its tools were listed gets one
   * reconnect before failing: the model already chose this tool, and a
   * restart is cheaper than a wasted step. */
  private async call(
    state: ServerState, tool: string, args: Record<string, unknown>, signal?: AbortSignal, signIn?: (server: string, signal?: AbortSignal) => Promise<boolean>,
  ): Promise<McpCallResult> {
    const started = Date.now();
    try {
      const result = await (await this.clientFor(state)).callTool(tool, args, { timeoutMs: this.timeouts.callMs, ...(signal ? { signal } : {}) });
      lifecycle('mcp.call', { server: state.spec.name, tool, ms: Date.now() - started, ok: !result.isError });
      return result;
    } catch (error) {
      lifecycle('mcp.call', { server: state.spec.name, tool, ms: Date.now() - started, ok: false });
      // Its sign-in ran out mid-conversation: the person is asked to sign in again where they are (as for a vendor's), and the call
      // runs once more on the new sign-in. With no one to ask, or not signed in, the next turn says so instead of offering tools that
      // will only be refused.
      if (isMcpSignInRequired(error)) {
        await this.fail(state, error);
        if (signIn && await signIn(state.spec.name, signal)) return this.call(state, tool, args, signal);
      }
      throw error;
    }
  }

  /** The server's live client, restarted once if it died since this turn's
   * listing. A server that failed to start is retried only once the failure
   * backoff has passed: a call to a dead one fails at once rather than each
   * waiting out the connect timeout again. */
  private async clientFor(state: ServerState): Promise<McpClient> {
    if (!state.client || state.client.closed) await this.ensureReady(state);
    const client = state.client;
    if (!client) throw new Error(`MCP server "${state.spec.name}" is not running: ${state.failure?.message ?? 'it could not be started'}`);
    return client;
  }

  /** Stdio servers are their own process group (see transport.ts), so
   * nothing else reaps them if ClikCode exits; `exit` handlers must be
   * synchronous, which is why this kills rather than shutting down politely. */
  private installExitHook(): void {
    if (this.exitHookInstalled) return;
    this.exitHookInstalled = true;
    process.once('exit', this.killAll);
  }
}

let shared: { stateDir: string; manager: McpManager } | undefined;
let imports: Promise<string | undefined> | undefined;
/** Servers the route brings with it (the Gateway's own ClikDeploy server),
 * beside the user's mcp.json. The latest caller's list: the config is re-read
 * every turn, so a route change adds or stops them like an edited file. */
let builtinServers: readonly McpServerSpec[] = [];

/** The servers the user can sign in to: mcp.json's and the enabled
 * plugins'. What `clikcode mcp login` and /mcp look among. */
export async function userMcpServers(stateDir: string): Promise<{ servers: McpServerSpec[]; problem?: string }> {
  const loaded = await loadMcpServers(stateDir);
  const names = new Set(loaded.servers.map((server) => server.name));
  return { ...loaded, servers: [...loaded.servers, ...enabledPluginMcpServers({ stateDir }).filter((server) => !names.has(server.name))] };
}

/** The user's servers and the route's built-ins; a server the user configured
 * under the same name wins. */
async function loadAllServers(stateDir: string): Promise<{ servers: McpServerSpec[]; problem?: string }> {
  const loaded = await loadMcpServers(stateDir);
  const names = new Set(loaded.servers.map((server) => server.name));
  const builtins = builtinServers.filter((server) => !names.has(server.name));
  builtins.forEach((server) => names.add(server.name));
  // The enabled plugins' servers (plugins.ts), named plugin:<plugin>:<server>
  // as Claude Code names them. Only this agent's: a vendor with plugins of
  // its own loads them itself, so they are not fanned out by provisioning.
  const plugins = enabledPluginMcpServers({ stateDir }).filter((server) => !names.has(server.name));
  return { ...loaded, servers: [...loaded.servers, ...builtins, ...plugins] };
}

/** The process-wide manager for one state directory: what a turn builder
 * (the gateway route today, the local route next) calls for its extraTools. */
export async function mcpToolsForTurn(stateDir: string, signal?: AbortSignal, builtins: readonly McpServerSpec[] = []): Promise<McpToolset> {
  builtinServers = builtins;
  if (!signal) return sharedToolset(stateDir);
  // A cancel while a slow server is still starting ends the wait at once;
  // the start carries on in the background and serves the next turn.
  return new Promise((resolve) => {
    const onAbort = (): void => resolve({ tools: [] });
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    void sharedToolset(stateDir).then(resolve).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function sharedToolset(stateDir: string): Promise<McpToolset> {
  if (shared?.stateDir !== stateDir) {
    await shared?.manager.shutdown();
    shared = {
      stateDir,
      manager: new McpManager(() => loadAllServers(stateDir), {
        // A server the user gave its own credential (an API key header) is
        // theirs to authorize; a 401 there is a wrong key, not a sign-in.
        authFor: (spec) => (spec.transport === 'stdio' || carriesCredentials(spec.headers) ? undefined : mcpOAuthProvider(stateDir, spec)),
      }),
    };
    imports = undefined;
  }
  // Before the first load, once per process and state directory: the servers
  // the user gave their vendor harnesses before mcp.json existed. Once it has
  // run anywhere, its marker file makes this a single read.
  imports ??= importVendorMcpServers(stateDir).then(importNotice, (error: unknown) => `MCP import from harness configs failed: ${firstLine(error)}`);
  const imported = await imports;
  imports = Promise.resolve(undefined); // logged once, not every turn
  if (imported) diagnostic('mcp.import', imported);
  try {
    return await shared.manager.toolset();
  } catch (error) {
    // Belt and braces: the manager catches per server, but MCP must never be
    // the reason a turn did not run.
    diagnostic('mcp.toolset', firstLine(error));
    return { tools: [] };
  }
}

/** Start this state directory's servers now, rather than on the first turn:
 * a conversation that has just chosen an agent route will want them, and
 * `npx -y` servers take seconds. Never throws; a server that will not start
 * is reported by the turn that wanted it, as before. */
export function prepareMcp(stateDir: string, builtins: readonly McpServerSpec[] = []): void {
  builtinServers = builtins;
  void sharedToolset(stateDir).catch(quiet('agent/mcp/manager'));
}

/** Stop every server this process started: the conversation left the agent
 * route, or nobody is attached to it any more. The next turn that wants
 * tools starts them again. */
export async function releaseMcp(): Promise<void> {
  builtinServers = [];
  const current = shared;
  shared = undefined;
  imports = undefined;
  await current?.manager.shutdown();
}

