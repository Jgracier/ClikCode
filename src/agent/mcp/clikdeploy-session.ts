/** ClikDeploy's tools in every harness session, while this machine is signed in
 * to ClikDeploy (`clikdeploy login` or `clikcode gateway login`).
 *
 * The harness is handed a stdio server, `clikcode clikdeploy-mcp-serve`
 * (commands/clikdeploy-mcp-serve.ts), which proxies the platform's search-mode
 * MCP server (`/mcp?toolmode=search`). The key never goes in the spec: the
 * proxy reads it from the sign-in config itself on every call. A spec is copied
 * into places a key must not be -- Amp's --mcp-config file, Codex's launch
 * line, the agent's own command line (claude-agent-acp passes its servers to
 * the Claude CLI inline) -- and some harnesses cannot take a remote server at
 * all. The spec carries only where the sign-in config is and which chat it is. */
import Conf from 'conf';
import { dirname } from 'node:path';
import type { McpServerSpec } from './config.js';
import { getApiKeyForUrl, getApiUrl } from '../../gateway/credentials.js';
import { stateDirectory } from '../../session/store/paths.js';
import { readChatClikDeployKey } from './chat-clikdeploy-key.js';

export const CLIKDEPLOY_SESSION_MCP_NAME = 'clikdeploy';
/** Where the sign-in configs are, for a proxy started under a vendor's redirected HOME or XDG directories. */
export const CLIKDEPLOY_CONFIG_DIR_ENV = 'CLIKCODE_CLIKDEPLOY_CONFIG_DIR';
export const CLIKCODE_CONFIG_DIR_ENV = 'CLIKCODE_GATEWAY_CONFIG_DIR';
/** The chat whose own ClikDeploy key (chat-clikdeploy-key.ts) this proxy uses, when it was handed one. */
export const CLIKDEPLOY_CHAT_ENV = 'CLIKCODE_CLIKDEPLOY_CHAT';

/** `lean`: that chat starts with only what the platform lists for it (chat-clikdeploy-key.ts).
 * `chat`: the key is one the chat was handed (the canvas turn's), not this machine's sign-in. */
export interface ClikDeployConnection { url: string; key: string; config: Conf; codeConfig: Conf; chat?: true; lean?: true }

const configAt = (projectName: string, cwd: string | undefined): Conf =>
  new Conf({ projectName, configFileMode: 0o600, ...(cwd ? { cwd } : {}) });

/**
 * EVERY key this process could sign in with, best first: the key the chat was handed ALONE when it was handed one, else the clikdeploy
 * CLI's, then ClikCode's Gateway sign-in. They are separate sign-ins, and a login rotates or revokes the one it replaces, so the best one is not always the
 * one that still works: a caller that is refused moves to the next (clikDeployConnection) instead of stopping at the first.
 * Each key appears once, however many places hold it. Empty when nothing is signed in.
 */
/** CLIKCODE_STANDALONE=1: ClikCode runs on its own. No ClikDeploy sign-in is read, its tools and step-up are not offered, and its
 * line provider and vault stay empty. Other MCP servers, local tools and local models are unaffected. */
export const STANDALONE_ENV = 'CLIKCODE_STANDALONE';
export const standalone = (env: NodeJS.ProcessEnv = process.env): boolean => /^(1|true|yes|on)$/i.test(env[STANDALONE_ENV] ?? '');

export function clikDeployConnectionCandidates(env: NodeJS.ProcessEnv = process.env): ClikDeployConnection[] {
  if (standalone(env)) return [];
  const cli = configAt('clikdeploy', env[CLIKDEPLOY_CONFIG_DIR_ENV]);
  const code = configAt('clikcode', env[CLIKCODE_CONFIG_DIR_ENV]);
  const out: ClikDeployConnection[] = [];
  const add = (connection: ClikDeployConnection) => { if (!out.some((known) => clikDeployConnectionId(known) === clikDeployConnectionId(connection))) out.push(connection); };
  const handed = readChatClikDeployKey(env[CLIKDEPLOY_CHAT_ENV]);
  // A chat a canvas turn handed a key runs as that turn and nothing else: were it refused, moving on to this machine's own sign-in would
  // carry the canvas turn on the machine's full key (and the person's key on to a turn they did not type here). The refusal is said instead.
  if (handed) return [{ url: handed.url, key: handed.key, config: cli, codeConfig: code, chat: true, ...(handed.lean ? { lean: true } : {}) }];
  const cliUrl = (env.CLIKDEPLOY_API_URL_OVERRIDE || env.CLIKDEPLOY_API_URL || getApiUrl(cli)).replace(/\/+$/, '');
  const cliKey = getApiKeyForUrl(cli, cliUrl);
  if (cliKey) add({ url: cliUrl, key: cliKey, config: cli, codeConfig: code });
  const codeUrl = getApiUrl(code);
  const codeKey = getApiKeyForUrl(code, codeUrl);
  if (codeKey) add({ url: codeUrl, key: codeKey, config: code, codeConfig: code });
  return out;
}

/** One sign-in, as `refused` sets hold it. */
export const clikDeployConnectionId = (connection: Pick<ClikDeployConnection, 'url' | 'key'>): string => `${connection.url}\0${connection.key}`;

/**
 * The ClikDeploy account a chat's calls run as: the best candidate ClikDeploy has not refused (`refused`, by clikDeployConnectionId).
 * The ONE key choice: the tools' proxy (clikdeploy-mcp-serve.ts) and the step-up (clikdeploy-step-up.ts) both make it, so a code
 * unlocks the very key the tools call with. Every key refused, the best one still (its call fails with how to sign in again).
 * Throws when nothing is signed in.
 */
export function clikDeployConnection(
  env: NodeJS.ProcessEnv = process.env, refused: ReadonlySet<string> = new Set(), all: readonly ClikDeployConnection[] = clikDeployConnectionCandidates(env),
): ClikDeployConnection {
  const live = all.find((connection) => !refused.has(clikDeployConnectionId(connection))) ?? all[0];
  if (!live) throw new Error('Sign in to ClikDeploy with clikdeploy login or clikcode gateway login first.');
  return live;
}

/** The connection THIS chat's ClikDeploy tools use (CLIKCODE_SESSION_ID, set by its worker): the key it was handed, else the
 * machine's sign-in. What the step-up unlocks, so the code opens exactly the key the chat's tools call with. */
export function chatClikDeployConnection(env: NodeJS.ProcessEnv = process.env, refused?: ReadonlySet<string>): ClikDeployConnection {
  const chat = env.CLIKCODE_SESSION_ID;
  return clikDeployConnection(chat ? { ...env, [CLIKDEPLOY_CHAT_ENV]: chat } : env, refused);
}

/** The stdio server that gives a harness session ClikDeploy's tools; undefined while neither
 * this chat (CLIKCODE_SESSION_ID, set by its worker) was handed a key nor the machine is signed in.
 * The spec always names the chat: its key can come after the session was opened (a chat shown on the
 * canvas is warmed before its first message brings one), and the proxy reads it on every call. A spec
 * that named the chat only when the key was already there left such a chat on the machine's sign-in
 * for good, without the tools only its own key serves (2026-12-11: the canvas bar could not see the screen). */
export function clikDeploySessionServer(entry: string | undefined = process.env.CLIKCODE_MCP_ENTRY || process.argv[1]): Extract<McpServerSpec, { transport: 'stdio' }> | undefined {
  if (!entry) return undefined;
  const chat = process.env.CLIKCODE_SESSION_ID;
  let connection: ClikDeployConnection;
  try { connection = clikDeployConnection(chat ? { ...process.env, [CLIKDEPLOY_CHAT_ENV]: chat } : process.env); } catch { /* fallback-ok: no connection: the server is not offered */ return undefined; }
  return {
    name: CLIKDEPLOY_SESSION_MCP_NAME, transport: 'stdio', command: process.execPath, args: [entry, 'clikdeploy-mcp-serve'],
    env: {
      CLIKCODE_WORKER_PID: String(process.pid),
      CLIKCODE_HOME: stateDirectory(),
      [CLIKDEPLOY_CONFIG_DIR_ENV]: dirname(connection.config.path),
      [CLIKCODE_CONFIG_DIR_ENV]: dirname(connection.codeConfig.path),
      ...(chat ? { [CLIKDEPLOY_CHAT_ENV]: chat } : {}),
    },
  };
}

/** What of ClikDeploy's tools is settled when this chat's harness session opens: whether it has them, and whether it opens lean
 * (acp-client.ts). A child opened before the chat's key came and answering differently is not reused (turn/vendor-process.ts). */
export function clikDeployToolsAtOpen(): 'none' | 'tools' | 'lean' {
  if (readChatClikDeployKey(process.env.CLIKCODE_SESSION_ID)?.lean) return 'lean';
  return clikDeploySessionServer() ? 'tools' : 'none';
}
