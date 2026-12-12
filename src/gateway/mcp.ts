/** ClikDeploy's own MCP server, which every Gateway conversation gets.
 *
 * The platform serves ~1,000 account tools at /mcp -- apps, deploys, logs,
 * env, servers, backups -- ~670 KB of schemas, far too many to send on every
 * step. Its search mode (`?toolmode=search`) serves a pinned everyday set plus
 * `search_tools` (semantic search over the whole catalogue) and `call_tool`
 * (runs any of them, with the same validation and confirmation gate as a
 * direct call). Of those, the CLI-like core below is always offered; the rest
 * of the pinned set waits behind the loader, and everything else is a search
 * away. Authenticated with the Gateway's own key, so it is exactly the account
 * the conversation already runs on. Each tool carries the platform's risk as
 * MCP annotations: reads run freely, writes follow the conversation's
 * approval setting. */

import type Conf from 'conf';
import type { McpServerSpec } from '../agent/mcp/config.js';
import type { AiHarnessPermissionMode } from '../harness/definition.js';
import { gatewayConnection } from '../agent/models/for-session.js';
import { isGatewayService } from '../session/route.js';
import type { HarnessSession } from '../session/model.js';

const CLIKDEPLOY_MCP_SERVER = 'clikdeploy';

/** What an agent reaches for without searching (who am I, my apps, their logs and deployments, deploy and restart, and the search
 * and dispatcher for the rest) is the platform's to say: its search-mode listing marks each such tool with this `_meta` key
 * (clikdeploy packages/clikagents tool-search/pinned.ts CLI_CORE_META, pin set `cli`). A list of names kept here fell out of
 * step with the platform's tools, which nothing tied it to. */
export const CLIKDEPLOY_CORE_META = 'clikdeploy/core';

/** How long a Gateway turn waits for ClikDeploy's MCP server. */
export const CLIKDEPLOY_MCP_TURN_WAIT_MS = 3000;

/** The header the platform reads (clikdeploy packages/clikagents permission-mode.ts HOST_PERMISSION_MODE_HEADER). */
export const PERMISSION_MODE_HEADER = 'x-clikdeploy-permission-mode';

/**
 * `permissionMode` is the mode this conversation runs in. The agent already asks the person by that mode before it runs a tool (its
 * approval card, or not at all in bypass), so the server is told which, and does not ask a second time by the account's assistant mode:
 * a bypass conversation is not stopped on every write. Left out while the conversation has no mode set, so the account's mode decides.
 */
export function clikDeployMcpServer(connection: { baseUrl: string; apiKey: string }, adminMfaToken?: string, permissionMode?: AiHarnessPermissionMode): McpServerSpec {
  return {
    name: CLIKDEPLOY_MCP_SERVER,
    transport: 'http',
    url: `${connection.baseUrl.replace(/\/+$/, '')}/mcp?toolmode=search`,
    headers: {
      authorization: `Bearer ${connection.apiKey}`,
      ...(adminMfaToken ? { 'x-admin-mfa': adminMfaToken } : {}),
      ...(permissionMode ? { [PERMISSION_MODE_HEADER]: permissionMode } : {}),
    },
    coreMeta: CLIKDEPLOY_CORE_META,
    // Its tools/list took the whole 30 s connect timeout in a harness
    // benchmark run (bench/harness), and every Gateway turn waited for it
    // before its first model step, coding turn or not. It answers in ~0.3 s
    // when healthy; a slower start joins a later turn instead.
    turnWaitMs: CLIKDEPLOY_MCP_TURN_WAIT_MS,
  };
}

/** The servers a conversation's route brings: the ClikDeploy server on the
 * Gateway (when signed in), none elsewhere. */
export function routeMcpServers(session: HarnessSession, config: Conf, permissionMode: AiHarnessPermissionMode | undefined = session.permissionMode): McpServerSpec[] {
  if (!isGatewayService(session)) return [];
  try {
    const token = typeof config.get === 'function' ? config.get('adminMfaToken') : undefined;
    return [clikDeployMcpServer(gatewayConnection(config), typeof token === 'string' ? token : undefined, permissionMode)];
  } catch { /* fallback-ok: the turn's own gateway connection fails the same way and says so */
    // Not signed in: the turn itself says so; there is no account to control.
    return [];
  }
}

