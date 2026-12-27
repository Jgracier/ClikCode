/** Specialist tools keep their full schemas and permission checks, but join
 * the prompt only when requested. The transcript is the source of loaded state. */
import { defineTool, type ToolDefinition } from './tool-contract.js';
import type { ConversationItem } from './model-client.js';

export const LOAD_TOOLS = 'load_tools';
/** Always in the prompt, besides any tool marked `always` (a platform's: a chat refused for a code must always be able to ask for it; a
 * small window starts from read_context alone, and the loader names such a tool among what it loads).
 * The sub-agent tools (`task`, `agent`) are core too: an agent normally delegates work, and a model that never
 * loads them by name reports that no sub-agent tool is offered (2026-12-21, a session through the ClikDeploy gateway).
 * In a sub-agent's own turn, the loop still refuses a nested `task`/`agent`: this set only decides what is advertised. */
export const CORE_TOOLS = new Set(['read_file', 'grep', 'glob', 'bash', 'apply_patch', 'edit_file', 'write_file', 'ask_user', 'skill', 'read_context', 'list_dir', 'multi_edit', 'todo_write', 'enter_plan_mode', 'exit_plan_mode', 'notebook_edit', 'task', 'agent']);

export function exposeSpecialists(tools: readonly ToolDefinition[], smallWindow = false) {
  // Small windows start with retrieval and discovery; actual schemas are
  // loaded as needed, still validated and executed through the normal registry.
  const core = smallWindow ? new Set(['read_context']) : CORE_TOOLS;
  const deferred = tools.filter((tool) => !tool.mcp && !core.has(tool.name) && !(tool.always && !smallWindow) && tool.name !== 'load_mcp_tools' && tool.name !== LOAD_TOOLS);
  if (!deferred.length) return { all: [...tools], advertised: (_items: readonly ConversationItem[]) => [...tools] };
  const names = new Set(deferred.map((tool) => tool.name));
  const loader = defineTool<{ tools: string[] }>({
    name: LOAD_TOOLS, class: 'meta', loadable: [...names],
    description: 'Load specialist tool schemas before using them. Pass the exact names; tool search finds them by what they do. All loaded tools retain their normal permissions.',
    // No enum: the set of loaded tools grows during a turn (load_mcp_tools adds MCP tools), and an enum frozen at
    // turn start would refuse a tool that was loaded a step earlier. A name is checked here, when it is loaded.
    parameters: { type: 'object', additionalProperties: false, required: ['tools'], properties: { tools: { type: 'array', minItems: 1, items: { type: 'string' } } } },
    label: (args) => `Load ${args.tools.join(', ')}`,
    run: async (args) => {
      const unknown = args.tools.filter((name) => !names.has(name));
      return unknown.length
        ? { output: `Unknown tools: ${unknown.join(', ')}. Available: ${[...names].join(', ')}`, isError: true }
        : { output: `Loaded ${args.tools.join(', ')}. Their schemas are available on your next step.` };
    },
  });
  const all = [...tools.filter((tool) => tool.name !== LOAD_TOOLS), loader];
  return {
    all,
    advertised(items: readonly ConversationItem[]) {
      const loaded = new Set<string>();
      for (const item of items) {
        if (item.type !== 'tool_call') continue;
        loaded.add(item.name);
        if (item.name === LOAD_TOOLS && Array.isArray(item.args.tools)) for (const name of item.args.tools) if (typeof name === 'string') loaded.add(name);
      }
      return all.filter((tool) => !names.has(tool.name) || loaded.has(tool.name));
    },
  };
}
