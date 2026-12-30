/** ClikDeploy's tools for a harness session, over stdio (`clikcode clikdeploy-mcp-serve`;
 * handed out by integrations/clikdeploy/session.ts while this machine is signed in).
 *
 * A proxy of the platform's search-mode MCP server (`/mcp?toolmode=search`): the
 * everyday core (gateway/mcp.ts; the Gateway agent is handed this proxy too) plus
 * `search_tools` (semantic search over every tool, each connected connector's
 * actions too) and `call_tool` (runs any of them). Each is renamed
 * `clikdeploy_<name>`, so none can collide with ClikCode's own tools in a
 * harness that does not namespace MCP tools.
 *
 * The key is read from the sign-in config on every call and is held only in
 * this process: a new sign-in takes effect on the next call, and a refused one
 * answers with how to sign in again instead of failing the session. Each call
 * tells the platform the chat's permission mode as it is now, so a bypass chat
 * is not asked a second time by the account's assistant mode. */
import { createInterface } from 'node:readline';
import { openTransport, type McpTransport } from '../../agent/mcp/transport.js';
import { keyRefusal, toolRefusal } from './refusal.js';
import { clikDeployConnection, clikDeployConnectionId, CLIKDEPLOY_CHAT_ENV, type ClikDeployConnection } from './session.js';
import { holdTools, readHeldTools, withUsed } from '../../agent/mcp/held-tools.js';
import { CLIKDEPLOY_CORE_TOOLS, CLIKDEPLOY_TOOL_PREFIX, PERMISSION_MODE_HEADER } from './gateway/mcp.js';
import { untilInputEnds } from '../../cli/stop-signal.js';
import { quiet } from '../../runtime/lifecycle-log.js';
import { keepMadeMedia } from './made-media.js';

type Json = Record<string, any>;
type Rpc = { jsonrpc: '2.0'; id?: number | string; method?: string; params?: Json };

const AREA = 'integrations/clikdeploy/mcp-serve';
/** Claude Code's per-tool `_meta` key: a tool carrying it is in the first request, not behind ToolSearch. */
const ALWAYS_LOAD = 'anthropic/alwaysLoad';
export { CLIKDEPLOY_TOOL_PREFIX };
const VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
/** The header the platform reads to keep the tools this chat holds in its listing (clikdeploy packages/clikagents tool-search/held.ts). */
const HELD_TOOLS_HEADER = 'x-clikdeploy-held-tools';
const MODES = new Set(['ask', 'auto', 'bypass']);
/** A harness waits for the tool list before the session's first step; a slow or absent platform must not hold it. */
const LIST_WAIT_MS = 8_000;
/** A deploy through call_tool can run for minutes. */
const CALL_WAIT_MS = 10 * 60_000;

export { SIGN_IN_AGAIN } from './refusal.js';

/** Listed when the platform cannot be reached at session start: the two that reach everything, under stable names. */
const FALLBACK_TOOLS: readonly Json[] = [
  { name: 'search_tools', description: 'Search ClikDeploy\'s tools (platform actions and the actions of each connected connector, e.g. Gmail) by what you want to do. Returns tool names and their arguments for call_tool.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'What you want to do.' } }, required: ['query'] } },
  { name: 'call_tool', description: 'Run a ClikDeploy tool found with search_tools, by its exact name.',
    inputSchema: { type: 'object', properties: { name: { type: 'string' }, arguments: { type: 'object' } }, required: ['name'] } },
];

export interface ClikDeployProxyOptions {
  /** For tests: every key to try, best first (default: clikDeployConnectionCandidates). A refused one is set aside for the next. */
  connections?: () => ClikDeployConnection[];
  /** The chat's permission mode now; undefined leaves it to the account's assistant mode. */
  permissionMode?: () => Promise<string | undefined>;
  /** The chat this process answers for (default: CLIKCODE_CLIKDEPLOY_CHAT): what it was listed and used is kept for it (agent/mcp/held-tools.ts). */
  chat?: string;
  /** Asks the person privately for their authenticator code and unlocks the key the calls use (default: the step-up, run in the chat's
   * worker, which owns the private prompt). Undefined where no worker started this process: nobody can be asked. */
  unlockAdmin?: () => Promise<{ ok: boolean; output: string }> | undefined;
}

/** The step-up's unlock, in the worker that started this process: its window shows the private prompt, and it unlocks the key this
 * proxy calls with (both choose it by clikDeployConnection). */
function unlockInWorker(): Promise<{ ok: boolean; output: string }> | undefined {
  const workerPid = Number(process.env.CLIKCODE_WORKER_PID);
  if (!Number.isSafeInteger(workerPid) || workerPid <= 0) return undefined;
  return (async () => {
    const [{ callWorkerTool }, { CLIKDEPLOY_STEP_UP_TOOL }] = await Promise.all([import('../../commands/computer-tool-client.js'), import('./step-up.js')]);
    return callWorkerTool({ tool: CLIKDEPLOY_STEP_UP_TOOL, args: { action: 'unlock' } });
  })();
}

/** The permission mode of the chat whose worker started this process, as stored now (a /permissions change applies
 * to the next call); the turn's own CLIKDEPLOY_PERMISSION_MODE (turn-environment.ts) when the chat cannot be read. */
export async function chatPermissionMode(env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
  const workerPid = Number(env.CLIKCODE_WORKER_PID);
  if (Number.isSafeInteger(workerPid) && workerPid > 0) {
    try {
      const { listWorkerRecords } = await import('../../worker/registry.js');
      const sessionId = (await listWorkerRecords()).find((record) => record.pid === workerPid)?.sessionId;
      if (sessionId) {
        const { readState } = await import('../../session/state/read.js');
        const mode = (await readState({ transcripts: [] })).sessions.find((session) => session.id === sessionId)?.permissionMode;
        if (mode && MODES.has(mode)) return mode;
      }
    } catch { /* fail-open-ok: the turn's own mode below */ }
  }
  const fromTurn = env.CLIKDEPLOY_PERMISSION_MODE;
  return fromTurn && MODES.has(fromTurn) ? fromTurn : undefined;
}

const refusedSignIn = (error: unknown): boolean => /HTTP 40[13]\b/.test(error instanceof Error ? error.message : String(error));

export function createClikDeployProxy(options: ClikDeployProxyOptions = {}): (message: Rpc) => Promise<Json | undefined> {
  // Every key this process could use, best first. One the platform refuses is set aside for the life of this process (a revoked key never
  // comes back; a new login writes a new key, which is a new candidate), and the next is tried: a dead key that ranks first used to hide
  // a working one behind it, and the tools said "sign in again" while a valid sign-in sat in the next config file. Which key is the
  // session's one rule (clikDeployConnection), the step-up's too.
  const refused = new Set<string>();
  let tried: ClikDeployConnection | undefined;
  const connect = (): ClikDeployConnection => clikDeployConnection(process.env, refused, options.connections?.());
  /** Set the key that was just refused aside; true when another key is left to try. */
  const setAsideRefused = (): boolean => {
    if (!tried) return false;
    refused.add(clikDeployConnectionId(tried));
    upstream = undefined;
    return !refused.has(clikDeployConnectionId(connect()));
  };
  const permissionMode = options.permissionMode ?? (() => chatPermissionMode());
  const unlockAdmin = options.unlockAdmin ?? unlockInWorker;
  let upstream: { transport: McpTransport; headers: Record<string, string>; key: string; url: string; ready: Promise<void> } | undefined;

  /** The open connection, for the current sign-in: a new key or URL opens a new one. */
  async function open(): Promise<{ transport: McpTransport; connection: ClikDeployConnection; headers: Record<string, string> }> {
    const connection = connect();
    tried = connection;
    if (!upstream || upstream.transport.closed || upstream.key !== connection.key || upstream.url !== connection.url) {
      void upstream?.transport.close().catch(quiet(AREA));
      const headers: Record<string, string> = { authorization: `Bearer ${connection.key}` };
      const transport = openTransport({ name: 'clikdeploy', transport: 'http', url: `${connection.url}/mcp?toolmode=search`, headers }, {});
      const ready = (async () => {
        const initialized = await transport.request('initialize', { protocolVersion: VERSIONS[0], capabilities: {}, clientInfo: { name: 'clikcode', version: '1' } }, { timeoutMs: LIST_WAIT_MS });
        if (typeof initialized.protocolVersion === 'string') transport.setProtocolVersion(initialized.protocolVersion);
        transport.notify('notifications/initialized');
      })();
      upstream = { transport, headers, key: connection.key, url: connection.url, ready };
    }
    const current = upstream;
    try { await current.ready; } catch (error) { if (upstream === current) upstream = undefined; void current.transport.close().catch(quiet(AREA)); throw error; }
    return { transport: current.transport, connection, headers: current.headers };
  }

  /** The headers of this call: the chat's mode as it is now. A key the chat was handed (the canvas turn's) carries none: the turn that
   * handed the key already runs under the mode its person chose there. The admin unlock is ClikDeploy's to hold, for the key that sent the
   * code (clikdeploy lib/auth/admin-mfa.ts): no header carries it. */
  async function prepare(headers: Record<string, string>, connection: ClikDeployConnection): Promise<void> {
    const mode = connection.chat ? undefined : await permissionMode().catch(quiet(AREA));
    if (mode) headers[PERMISSION_MODE_HEADER] = mode; else delete headers[PERMISSION_MODE_HEADER];
  }

  /** The chat this process answers for; none (a plain terminal session) holds nothing between listings. */
  const chat = options.chat ?? process.env[CLIKDEPLOY_CHAT_ENV];
  /** search_tools and call_tool are always there: a platform that left one out still gets the stable name. */
  const withStable = (core: Json[]): Json[] => [...core, ...FALLBACK_TOOLS.filter((fallback) => !core.some((tool) => tool.name === fallback.name))];

  /** The tools this chat holds, named to the platform so a release that moved its pin sets keeps them (list and call alike). */
  function nameHeld(headers: Record<string, string>): void {
    const kept = readHeldTools(chat).clikdeploy;
    const holds = [...new Set([...(kept?.tools ?? []).map((tool) => String(tool.name)), ...(kept?.used ?? [])])];
    if (holds.length) headers[HELD_TOOLS_HEADER] = holds.join(','); else delete headers[HELD_TOOLS_HEADER];
  }

  async function listTools(): Promise<Json[]> {
    const kept = readHeldTools(chat).clikdeploy;
    try {
      const { transport, connection, headers } = await open();
      await prepare(headers, connection);
      // The chat says what it holds, so the platform keeps each such tool its surface still serves: a release that moved its pin sets
      // does not take a tool the chat already has.
      nameHeld(headers);
      const listed = await transport.request('tools/list', {}, { timeoutMs: LIST_WAIT_MS }).finally(() => { delete headers[HELD_TOOLS_HEADER]; });
      // The key the chat was handed answered for it before and does not now (it expired between turns, or was revoked with the turn):
      // the machine's sign-in would list another identity's tools, so the chat keeps what it was given.
      if (kept?.keyed && !connection.chat) return withStable(kept.tools);
      const tools = (Array.isArray(listed.tools) ? listed.tools : []) as Json[];
      // A lean chat (the canvas bar's) is listed what the platform chose for it, every one loaded from the start: they are few and
      // used on most turns. Any other chat has the everyday core, behind the harness's own tool search when it has one.
      const core = connection.lean
        ? tools.map((tool) => ({ ...tool, _meta: { ...tool._meta, [ALWAYS_LOAD]: true } }))
        : tools.filter((tool) => CLIKDEPLOY_CORE_TOOLS.includes(String(tool.name)));
      // This answer is the chat's: what the platform serves it now replaces what it was given (a tool the person switched off goes).
      await holdTools(chat, (current) => ({ ...current, clikdeploy: { keyed: Boolean(connection.chat), tools: core, used: current.clikdeploy?.used ?? [] } })).catch(quiet(AREA));
      return withStable(core);
    } catch (error) {
      // A refused key is set aside and the listing asked again with the next; otherwise: not signed in, refused, or unreachable.
      // The session starts anyway, and a call says why. A chat that was listed before keeps that listing meanwhile.
      if (refusedSignIn(error) && setAsideRefused()) return listTools();
      return kept ? withStable(kept.tools) : [...FALLBACK_TOOLS];
    }
  }

  /** A tool that ran (by its name or through call_tool) stays listed for the chat from now on. */
  async function noteUsed(name: string, args: Json): Promise<void> {
    const target = name === 'call_tool' ? args.name : name;
    if (typeof target !== 'string' || !target || target === 'search_tools' || target === 'call_tool') return;
    await holdTools(chat, (current) => {
      const held = current.clikdeploy;
      return held ? { ...current, clikdeploy: { ...held, used: withUsed(held.used, target) } } : undefined;
    }).catch(quiet(AREA));
  }

  async function callTool(name: string, args: Json): Promise<Json> {
    const text = (message: string): Json => ({ content: [{ type: 'text', text: message }], isError: true });
    // Not signed in: said plainly, with how to sign in.
    try { connect(); } catch (error) { return text(error instanceof Error ? error.message : String(error)); }
    let codeAsked = false;
    for (let attempt = 0; ; attempt++) {
      try {
        const opened = await open();
        await prepare(opened.headers, opened.connection);
        // A call names what the chat holds too: the platform resolves a held tool into the call surface, so a tool the chat was
        // told it holds is still there when it calls one after a release moved the pin sets.
        nameHeld(opened.headers);
        const result = await opened.transport.request('tools/call', { name, arguments: args }, { timeoutMs: CALL_WAIT_MS }).finally(() => { delete opened.headers[HELD_TOOLS_HEADER]; });
        // An admin change the key is not unlocked for: the person is asked for their code here, privately, and this same call runs
        // again, so they type one code and the model makes no round trip for it. Asked once per call.
        if (!codeAsked && toolRefusal(result)?.code === 'ADMIN_MFA_REQUIRED') {
          const asking = unlockAdmin();
          if (asking) {
            codeAsked = true;
            const unlocked = await asking.catch((error: unknown) => ({ ok: false, output: error instanceof Error ? error.message : String(error) }));
            if (!unlocked.ok) return text(unlocked.output);
            attempt = -1;
            continue;
          }
        }
        if (result?.isError !== true) await noteUsed(name, args);
        // A picture, a voice or a video the platform made is kept on this machine too, and the answer says where.
        return await keepMadeMedia(result, opened.connection) ?? result;
      } catch (error) {
        if (refusedSignIn(error)) {
          // A key the canvas turn handed this chat is the only one its calls run with: refused, it says so (keyRefusal), never another key.
          const handed = tried?.chat === true;
          if (!handed && setAsideRefused()) { attempt = -1; continue; }
          return text(keyRefusal(401, error instanceof Error ? error.message : String(error), handed));
        }
        // A connection the platform dropped (a forgotten session, a restart) is opened again once.
        if (attempt === 0 && upstream?.transport.closed !== false) { upstream = undefined; continue; }
        return text(`ClikDeploy could not run ${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  return async (message) => {
    if (message.id === undefined) return undefined; // a notification wants no answer
    const reply = (result: unknown): Json => ({ jsonrpc: '2.0', id: message.id, result });
    switch (message.method) {
      case 'initialize': {
        const asked = String(message.params?.protocolVersion ?? '');
        return reply({ protocolVersion: VERSIONS.includes(asked) ? asked : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: 'clikdeploy', version: '1' } });
      }
      case 'ping': return reply({});
      case 'tools/list':
        return reply({ tools: (await listTools()).map((tool) => ({ ...tool, name: `${CLIKDEPLOY_TOOL_PREFIX}${String(tool.name)}` })) });
      case 'tools/call': {
        const called = String(message.params?.name ?? '');
        if (!called.startsWith(CLIKDEPLOY_TOOL_PREFIX)) return { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: `Unknown tool "${called}".` } };
        return reply(await callTool(called.slice(CLIKDEPLOY_TOOL_PREFIX.length), (message.params?.arguments ?? {}) as Json));
      }
      default: return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
    }
  };
}

/** Serves until the harness closes stdin or `signal` stops it, then finishes the calls in flight. */
export async function clikDeployMcpServe(signal?: AbortSignal): Promise<void> {
  const handle = createClikDeployProxy();
  const lines = createInterface({ input: process.stdin });
  const pending = new Set<Promise<void>>();
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let message: Rpc;
    try { message = JSON.parse(line) as Rpc; } catch { return; }
    const work = handle(message).then((response) => { if (response) process.stdout.write(`${JSON.stringify(response)}\n`); }, quiet('integrations/clikdeploy/mcp-serve'));
    pending.add(work);
    void work.finally(() => pending.delete(work));
  });
  await untilInputEnds(lines, signal);
  await Promise.allSettled([...pending]);
}
