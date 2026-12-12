/** Which MCP servers ClikCode's own agent connects to.
 *
 * The source is `<state dir>/mcp.json`, in the same `{ "mcpServers": { … } }`
 * shape Cursor, Kimi and Claude's project file use. `clikcode mcp add` (and
 * the Tools picker) writes it here. These are the global servers: a vendor
 * harness does not read this file, but every harness that takes servers per
 * run is handed them -- ACP sessions, the Codex app-server launch, Amp's
 * --mcp-config (harness/transport/acp-mcp-servers.ts) -- beside the servers
 * the harness has of its own. ClikCode never writes into a vendor's config.
 *
 * The file is read, never assumed to be ClikCode's alone: a user may edit it by
 * hand, so the keys other tools write (`env`, `headers`, `type`, `disabled`)
 * are honoured rather than dropped.
 *
 * A project-level `.mcp.json` is deliberately NOT read. The vendor-harness
 * registry honours none either, and a repository that could name a command
 * for this agent to spawn would be code execution on clone, before any
 * approval prompt could be shown.
 */
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Set on ClikCode's own MCP server (harness/transport/acp-mcp-servers.ts) for a harness that re-reads its tool list:
 * the computer tools are listed only once the model asks for them (commands/mcp-serve.ts). */
export const DEFER_COMPUTER_TOOLS_ENV = 'CLIKCODE_MCP_DEFER_COMPUTER';

export type McpServerSpec = (
  | { name: string; transport: 'stdio'; command: string; args: readonly string[]; env: Readonly<Record<string, string>> }
  | {
    name: string; transport: 'http' | 'sse'; url: string; headers: Readonly<Record<string, string>>;
    /** Present when the user configured this server's OAuth client
     * (`clikcode mcp add --client-id`): its authorization server registers
     * none dynamically, or the user wants their own. See oauth.ts. */
    oauth?: McpOAuthConfig;
  }
) & {
  /** Tools of this server always offered with their schemas, never deferred
   * behind the loader -- a built-in server's everyday set (the rest are found
   * with its search). Absent: every tool follows the deferral rule. */
  core?: readonly string[];
  /** The `_meta` key with which the server itself marks a tool as core (true): the server's own declaration, read
   * from each listing, instead of a list of names kept here. */
  coreMeta?: string;
  /** How long a turn waits for this server before going on without its
   * tools; a start still under way carries on and serves a later turn. Set
   * on a built-in server a coding turn does not need (the Gateway's
   * ClikDeploy server): absent, a turn waits the full connect timeout. */
  turnWaitMs?: number;
};

/** ClikCode's own key in an entry; no vendor reads it, and provisioning never
 * copies it (nor the server: one ClikCode signs in to is never a vendor's). */
export interface McpOAuthConfig { clientId?: string; callbackPort?: number; scope?: string }

function oauthConfig(value: unknown): McpOAuthConfig | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const port = Number(raw.callbackPort);
  const config: McpOAuthConfig = {
    ...(typeof raw.clientId === 'string' && raw.clientId.trim() ? { clientId: raw.clientId.trim() } : {}),
    ...(Number.isInteger(port) && port > 0 && port < 65536 ? { callbackPort: port } : {}),
    ...(typeof raw.scope === 'string' && raw.scope.trim() ? { scope: raw.scope.trim() } : {}),
  };
  return Object.keys(config).length ? config : undefined;
}

export const MCP_SERVERS_KEY = 'mcpServers';

export function mcpConfigFilePath(stateDir: string): string {
  return join(stateDir, 'mcp.json');
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

/** One entry as written by us or by hand, or undefined when it names nothing
 * runnable. `type: "sse"` is the only way to ask for the legacy transport;
 * any other URL starts with streamable HTTP and falls back on its own. */
export function parseMcpServerEntry(name: string, raw: unknown): McpServerSpec | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const entry = raw as Record<string, unknown>;
  if (entry.disabled === true || entry.enabled === false) return undefined;
  const url = typeof entry.url === 'string' ? entry.url : typeof entry.uri === 'string' ? entry.uri : undefined;
  if (url && /^https?:\/\//i.test(url)) {
    const oauth = oauthConfig(entry.oauth);
    return { name, transport: entry.type === 'sse' ? 'sse' : 'http', url, headers: stringRecord(entry.headers), ...(oauth ? { oauth } : {}) };
  }
  const command = typeof entry.command === 'string' ? entry.command : typeof entry.cmd === 'string' ? entry.cmd : undefined;
  if (!command?.trim()) return undefined;
  const args = Array.isArray(entry.args) ? entry.args.filter((arg): arg is string => typeof arg === 'string') : [];
  return { name, transport: 'stdio', command, args, env: stringRecord(entry.env) };
}

/** Every usable server in the file. A missing file is the normal case (no
 * servers); a malformed or unreadable one is reported, because silently offering no tools
 * would look like the servers themselves were broken. */
export async function loadMcpServers(stateDir: string): Promise<{ servers: McpServerSpec[]; problem?: string }> {
  const path = mcpConfigFilePath(stateDir);
  let text: string;
  try { text = await readFile(path, 'utf8'); } catch (error) {
    // Not there: no servers. There but unreadable: said, as a malformed one is -- not "none configured".
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' ? { servers: [] } : { servers: [], problem: `${path} could not be read (${code ?? String(error)}); no MCP servers were started` };
  }
  if (!text.trim()) return { servers: [] };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { servers: [], problem: `${path} is not valid JSON; no MCP servers were started` }; }
  const table = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>)[MCP_SERVERS_KEY] : undefined;
  if (!table || typeof table !== 'object' || Array.isArray(table)) return { servers: [] };
  return {
    servers: Object.entries(table).flatMap(([name, raw]) => parseMcpServerEntry(name, raw) ?? []),
  };
}

/** `clikcode mcp add --client-id …`: the OAuth settings go on the entry just
 * recorded, beside whatever else it holds. */
export async function writeMcpOAuthConfig(stateDir: string, name: string, oauth: McpOAuthConfig): Promise<void> {
  const path = mcpConfigFilePath(stateDir);
  const root = JSON.parse(await readFile(path, 'utf8')) as Record<string, any>;
  const entry = root?.[MCP_SERVERS_KEY]?.[name];
  if (!entry || typeof entry !== 'object') throw new Error(`${name} is not recorded in ${path}`);
  entry.oauth = oauth;
  await writeFile(path, `${JSON.stringify(root, null, 2)}\n`, 'utf8');
}
