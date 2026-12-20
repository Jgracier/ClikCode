/** Which tools a headless agent may use (`agent run --allow-tool/--deny-tool`, `computer mcp --allow-tool/--deny-tool`).
 *
 * A rule names a tool as `server__tool`, the bare `tool`, or Claude Code's `mcp__server__tool`, and may end in `*` (any rest): `browser_use`,
 * `clikcode__*`, `mcp__github__get_*`, `*`. A tool is served when no allow rule is given or an allow rule matches it, and no deny rule
 * matches it: deny wins. ClikCode's own computer tools are the server `clikcode`. A tool that is not served is not listed to the agent
 * at all, and a call to it is refused. Opt-in tools (computer_use) are served only when an allow rule matches them. */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { markActivity } from './activity.js';

export interface ToolRules { allow?: readonly string[]; deny?: readonly string[] }

/** ClikCode's computer tools that `computer mcp` can serve, with one line each (`computer tools --json`). */
export const COMPUTER_TOOLS = [
  { name: 'browser_use', description: 'Drive a web page in ClikCode\'s browser tab: open, observe, click, fill, read mail codes, solve human checks.', default: true },
  { name: 'account_use', description: 'Sign in, sign up, and capture or send API keys on a site, in the same tab, without showing secrets to the agent.', default: true },
  { name: 'computer_use', description: 'Control the local desktop (windows, apps, dialogs) outside the tab; served only when an allow rule names it.', default: false },
] as const;
export type ComputerToolName = (typeof COMPUTER_TOOLS)[number]['name'];

/** The server name ClikCode's computer tools are known by. */
export const COMPUTER_SERVER = 'clikcode';

const RULE = /^(?:mcp__)?[A-Za-z0-9_.-]*\*?$/;
/** Throws on a rule that cannot name a tool. */
export function checkToolRule(rule: string, flag: string): string {
  const value = rule.trim();
  if (!value || !RULE.test(value) || (value.includes('*') && !value.endsWith('*'))) throw new Error(`--${flag} "${rule}" is a tool name (server__tool or tool), with an optional * at the end.`);
  return value;
}

function matches(rule: string, server: string, tool: string): boolean {
  const bare = rule.startsWith('mcp__') ? rule.slice(5) : rule;
  const names = [tool, `${server}__${tool}`];
  if (bare.endsWith('*')) { const head = bare.slice(0, -1); return names.some(name => name.startsWith(head)); }
  return names.includes(bare);
}

/** Whether `tool` of `server` is served under `rules`; `optIn` tools need an allow rule that matches them. */
export function toolAllowed(rules: ToolRules, server: string, tool: string, optIn = false): boolean {
  if ((rules.deny ?? []).some(rule => matches(rule, server, tool))) return false;
  const allow = rules.allow ?? [];
  if (!allow.length) return !optIn;
  return allow.some(rule => matches(rule, server, tool));
}

/** The computer tools served under `rules`. */
export const computerToolNames = (rules: ToolRules): ComputerToolName[] =>
  COMPUTER_TOOLS.filter(tool => toolAllowed(rules, COMPUTER_SERVER, tool.name, !tool.default)).map(tool => tool.name);

export const hasRules = (rules: ToolRules): boolean => !!(rules.allow?.length || rules.deny?.length);

/** What `clikcode agent mcp-filter <spec>` reads: the server to run and the rules its tools are held to. */
export interface McpFilterSpec extends ToolRules { server: string; command: string; args?: string[] }

/** One message from the client: a call to a tool that is not served is answered here and never reaches the server. Returns the
 * refusal to send back, or undefined to pass the message on. `listing` collects ids of tools/list requests. */
export function filterRequest(spec: McpFilterSpec, message: { id?: unknown; method?: unknown; params?: { name?: unknown } }, listing: Set<unknown>): Record<string, unknown> | undefined {
  if (message.method === 'tools/list' && message.id !== undefined) listing.add(message.id);
  if (message.method !== 'tools/call' || message.id === undefined) return undefined;
  const name = String(message.params?.name ?? '');
  if (toolAllowed(spec, spec.server, name)) return undefined;
  return { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: `The tool "${name}" is not allowed in this run.` } };
}

/** One message from the server: a tools/list answer keeps only the tools served. */
export function filterResponse(spec: McpFilterSpec, message: { id?: unknown; result?: { tools?: Array<{ name?: unknown }> } }, listing: Set<unknown>): unknown {
  if (message.id === undefined || !listing.has(message.id)) return message;
  listing.delete(message.id);
  const tools = message.result?.tools;
  if (!Array.isArray(tools)) return message;
  return { ...message, result: { ...message.result, tools: tools.filter(tool => toolAllowed(spec, spec.server, String(tool.name ?? ''))) } };
}

/** Runs the server with stdio passed through, its tool list and calls held to the rules (MCP stdio: one JSON message per line).
 * Resolves with the server's exit code. */
export function serveMcpFilter(spec: McpFilterSpec): Promise<number> {
  const child = spawn(spec.command, spec.args ?? [], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env });
  const listing = new Set<unknown>();
  // The wrapped server's calls are the agent's activity too: the runner's stall watch reads the shared file, and a call that is
  // working (a texted code, a long provider call) must never read as a stall. The server itself may append as well; both marks are.
  const activity = process.env.CLIKCODE_AGENT_ACTIVITY;
  const inFlight = new Set<unknown>();
  const toClient = (line: string): void => void process.stdout.write(`${line}\n`);
  createInterface({ input: process.stdin }).on('line', line => {
    let message: unknown;
    try { message = JSON.parse(line); } catch { child.stdin!.write(`${line}\n`); return; }
    const refusal = message && typeof message === 'object' ? filterRequest(spec, message as never, listing) : undefined;
    if (refusal) toClient(JSON.stringify(refusal));
    else {
      const call = message as { id?: unknown; method?: unknown };
      if (call.method === 'tools/call' && call.id !== undefined) { inFlight.add(call.id); void markActivity(activity, '+'); }
      child.stdin!.write(`${line}\n`);
    }
  }).on('close', () => child.stdin!.end());
  createInterface({ input: child.stdout! }).on('line', line => {
    let message: unknown;
    try { message = JSON.parse(line); } catch { toClient(line); return; }
    const answer = message && typeof message === 'object' ? message as { id?: unknown } : undefined;
    if (answer && inFlight.delete(answer.id)) void markActivity(activity, '.');
    toClient(message && typeof message === 'object' ? JSON.stringify(filterResponse(spec, message as never, listing)) : line);
  });
  for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(name, () => { try { child.kill(name); } catch { /* fail-open-ok: the server already ended */ } });
  return new Promise(resolve => {
    child.on('error', error => { process.stderr.write(`${String(error)}\n`); resolve(127); });
    child.on('exit', code => resolve(code ?? 1));
  });
}
