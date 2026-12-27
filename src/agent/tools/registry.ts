import type { ToolSpec } from '../model-client.js';
import type { ToolDefinition } from '../tool-contract.js';
import { applyPatchTool } from './apply-patch.js';
import { askUserTool } from './ask-user.js';
import { agentTool } from './agent.js';
import { agentSendTool, agentWaitTool } from './agent-messaging.js';
import { bashInputTool, bashOutputTool, bashTool, killBashTool } from './bash.js';
import { conversationTools, roleTools } from './conversations.js';
import { editFileTool } from './edit-file.js';
import { enterPlanModeTool } from './enter-plan-mode.js';
import { exitPlanModeTool } from './exit-plan-mode.js';
import { globTool } from './glob.js';
import { grepTool } from './grep.js';
import { listAgentsTool } from './list-agents.js';
import { listDirTool } from './list-dir.js';
import { lspTool } from './lsp.js';
import { monitorTool } from './monitor.js';
import { multiEditTool } from './multi-edit.js';
import { notebookEditTool } from './notebook.js';
import { readFileTool } from './read-file.js';
import { scheduleWakeupTool } from './schedule-wakeup.js';
import { skillTool } from './skill.js';
import { taskTool } from './task.js';
import { todoWriteTool } from './todo-write.js';
import { webFetchTool } from './web-fetch.js';
import { waitTool } from './wait.js';
import { webSearchTool } from './web-search.js';
import { writeFileTool } from './write-file.js';

/** `orchestrator`: the chat holds the Orchestrator role (session/roles.ts), so it can message and stop other chats. */
export function defaultTools(orchestrator = false): ToolDefinition[] {
  return [
    readFileTool, listDirTool, globTool, grepTool, lspTool,
    writeFileTool, editFileTool, multiEditTool, applyPatchTool, notebookEditTool,
    bashTool, bashOutputTool, bashInputTool, killBashTool, waitTool, monitorTool, scheduleWakeupTool,
    webFetchTool, webSearchTool, todoWriteTool, enterPlanModeTool, exitPlanModeTool, skillTool,
    taskTool, agentTool, agentSendTool, agentWaitTool, listAgentsTool, askUserTool, ...conversationTools,
    ...(orchestrator ? roleTools : []),
  ];
}

/** Built-ins first, then extras. A later tool may not shadow an earlier one:
 * an MCP server must never be able to replace `bash` or `write_file`. */
export function mergeTools(base: readonly ToolDefinition[], extra: readonly ToolDefinition[] = []): ToolDefinition[] {
  const seen = new Set<string>();
  const out: ToolDefinition[] = [];
  for (const tool of [...base, ...extra]) {
    if (seen.has(tool.name)) continue;
    seen.add(tool.name);
    out.push(tool);
  }
  return out;
}

export function toolSpecs(tools: readonly ToolDefinition[]): ToolSpec[] {
  return tools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters, ...(tool.loadable ? { loadable: tool.loadable } : {}), ...(tool.always ? { always: true as const } : {}) }));
}
