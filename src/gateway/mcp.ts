/** ClikDeploy's own MCP server, which every Gateway conversation gets.
 *
 * The platform serves ~1,000 account tools at /mcp -- apps, deploys, logs,
 * env, servers, backups -- ~670 KB of schemas, far too many to send on every
 * step. Its search mode (`?toolmode=search`) serves a pinned everyday set plus
 * `search_tools` (semantic search over the whole catalogue) and `call_tool`
 * (runs any of them, with the same validation and confirmation gate as a
 * direct call). The CLI-like core below is always offered; everything else is
 * a search away. Each tool carries the platform's risk as MCP annotations:
 * reads run freely, writes follow the conversation's approval setting.
 *
 * The Gateway agent reaches it through the same proxy every harness session
 * does (`clikcode clikdeploy-mcp-serve`, agent/mcp/clikdeploy-session.ts):
 * one key choice shared with the step-up, and an admin change refused
 * ADMIN_MFA_REQUIRED asks for the authenticator code privately and runs again. */

import type { McpServerSpec } from '../agent/mcp/config.js';
import type { AiHarnessPermissionMode } from '../harness/definition.js';
import { clikDeploySessionServer } from '../integrations/clikdeploy/session.js';
import { isGatewayService } from '../session/route.js';
import type { HarnessSession } from '../session/model.js';

/** The proxy's name for each platform tool (`clikdeploy_<name>`), so none collides with a harness's own tools. */
export const CLIKDEPLOY_TOOL_PREFIX = 'clikdeploy_';

/** What an agent reaches for without searching: who am I, my apps, their
 * logs and deployments, deploy and restart -- and the search and dispatcher
 * for the rest. */
export const CLIKDEPLOY_CORE_TOOLS: readonly string[] = [
  'meta_read', 'list_apps', 'get_app', 'get_app_logs', 'list_deployments', 'get_deployment',
  'deploy_app', 'restart_app', 'search_tools', 'call_tool',
];

/** How long a Gateway turn waits for ClikDeploy's MCP server. */
export const CLIKDEPLOY_MCP_TURN_WAIT_MS = 3000;

/** The header the platform reads (clikdeploy packages/clikagents permission-mode.ts HOST_PERMISSION_MODE_HEADER). */
export const PERMISSION_MODE_HEADER = 'x-clikdeploy-permission-mode';

/** The servers a conversation's route brings: the ClikDeploy proxy on the
 * Gateway (when signed in), none elsewhere. `permissionMode` is the
 * conversation's mode now, for a proxy that cannot read it from a worker
 * (as a vendor turn's CLIKDEPLOY_PERMISSION_MODE, turn-environment.ts). */
export function routeMcpServers(session: HarnessSession, permissionMode: AiHarnessPermissionMode | undefined = session.permissionMode): McpServerSpec[] {
  if (!isGatewayService(session)) return [];
  const proxy = clikDeploySessionServer();
  if (!proxy) return [];
  return [{
    ...proxy,
    ...(permissionMode ? { env: { ...proxy.env, CLIKDEPLOY_PERMISSION_MODE: permissionMode } } : {}),
    core: CLIKDEPLOY_CORE_TOOLS.map((tool) => `${CLIKDEPLOY_TOOL_PREFIX}${tool}`),
    // Its tools/list took the whole 30 s connect timeout in a harness
    // benchmark run (bench/harness), and every Gateway turn waited for it
    // before its first model step, coding turn or not. It answers in ~0.3 s
    // when healthy; a slower start joins a later turn instead.
    turnWaitMs: CLIKDEPLOY_MCP_TURN_WAIT_MS,
  }];
}
