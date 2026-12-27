/** A Gateway agent, run as ClikCode's own agent.
 *
 * ClikCode is the harness and the Gateway supplies the model; an agent such as @silas adds who it is
 * and the platform tools it holds. ClikDeploy returns that per turn (POST /v1/agents/{id}/session): the
 * agent's instructions, model and settings, and a short-lived key for its tools at /mcp, which serves
 * exactly the agent's grant under the agent's own permission mode. The turn then runs locally with every
 * ClikCode tool beside the agent's -- files, shell, attachments, the user's MCP servers, subagents, undo.
 */

import type Conf from 'conf';
import type { McpServerSpec } from '../../../agent/mcp/config.js';
import { gatewayConnection } from '../../../platform/gateway-connection.js';
import type { HarnessSession } from '../../../session/model.js';
import { CLIKCODE_USER_AGENT } from '../../../version.js';
import { gatewayErrorMessage } from '../../../gateway/error-message.js';

export interface GatewayAgentSession {
  agent: { id: string; handle: string; name: string };
  /** The agent's identity, charter and run facts. */
  system: string;
  runId?: string;
  /** The model the agent runs on, as the Gateway names it; null = the Gateway chooses. */
  model: string | null;
  effort: string | null;
  permissionMode: string;
  mcp?: { path: string; apiKey: string; expiresAt: string; core?: readonly string[] };
}

/** The agent for this turn. Every ClikDeploy the Gateway runs on serves this route (prod answered
 * POST /v1/agents/{id}/session on 2026-10-10); a server without it cannot run the agent here. */
export async function gatewayAgentSession(config: Conf, session: HarnessSession & { gatewayAgentId: string }, signal?: AbortSignal, connection = gatewayConnection(config)): Promise<GatewayAgentSession & { runId: string }> {
  const agentId = session.gatewayAgentId;
  const { baseUrl, apiKey } = connection;
  const response = await fetch(`${baseUrl}/v1/agents/${encodeURIComponent(agentId)}/session`, {
    method: 'POST',
    ...(signal ? { signal } : {}),
    headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json', 'content-type': 'application/json', 'user-agent': CLIKCODE_USER_AGENT },
    body: JSON.stringify({
      recordRun: true,
      // The session's own choices win over the agent's, as they do for every turn the agent takes.
      ...(session.model ? { model: session.model } : {}),
      ...(session.permissionMode ? { permissionMode: session.permissionMode } : {}),
    }),
  });
  if (response.status === 404 || response.status === 405) {
    const body = await response.json().catch(() => ({})); // fallback-ok: display: a body that does not parse is the older-server message
    // An unknown agent is a real refusal; a missing route is an older server.
    if (gatewayErrorMessage(body) === 'Agent not found') throw new Error(`@${session.gatewayAgentName ?? 'agent'} is not available to this Gateway account.`);
    throw new Error('This Gateway server cannot run agents: it has no /v1/agents/{id}/session route.');
  }
  // A started session whose answer cannot be read is not a session with no fields: it fails here, not later on an empty id.
  const body = await response.json().catch((error: unknown) => {
    if (response.ok) throw new Error(`The Gateway agent session's answer could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }) as GatewayAgentSession & { error?: unknown };
  if (!response.ok) throw new Error(gatewayErrorMessage(body) ?? `The Gateway agent could not be started (${response.status}).`);
  if (!body.runId) throw new Error('This Gateway server does not record ClikCode agent runs.');
  return { ...body, runId: body.runId };
}

export type GatewayRunOutcome = 'succeeded' | 'failed' | 'cancelled';

export async function gatewayRunLifecycle(
  connection: ReturnType<typeof gatewayConnection>, agentId: string,
  operation: { statusRunId: string } | { finish: { id: string; outcome: GatewayRunOutcome } },
  signal?: AbortSignal,
): Promise<boolean> {
  const timeout = AbortSignal.timeout(5_000);
  const response = await fetch(`${connection.baseUrl}/v1/agents/${encodeURIComponent(agentId)}/session`, {
    method: 'POST',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { authorization: `Bearer ${connection.apiKey}`, 'content-type': 'application/json', 'user-agent': CLIKCODE_USER_AGENT },
    body: JSON.stringify(operation),
  });
  if (!response.ok) throw new Error(`Gateway agent run update failed (${response.status}).`);
  const body = await response.json() as { stopped?: boolean };
  return body.stopped === true;
}

/** The agent's tools as an MCP server beside ClikCode's own: its whole grant, its chat core always loaded. */
export function agentMcpServer(config: Conf, agent: GatewayAgentSession): McpServerSpec | undefined {
  if (!agent.mcp) return undefined;
  const { baseUrl } = gatewayConnection(config);
  // The Gateway serves /v1 under its origin; /mcp is at the origin itself.
  const origin = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '');
  return {
    name: agent.agent.handle,
    transport: 'http',
    url: `${origin}${agent.mcp.path}`,
    headers: { authorization: `Bearer ${agent.mcp.apiKey}` },
    ...(agent.mcp.core?.length ? { core: agent.mcp.core } : {}),
  };
}
