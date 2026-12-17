/** THE WRITER A DECISION MODEL BORROWS FOR FREE TEXT. A decision model picks
 * the tool and every argument a closed list can offer; it cannot write a
 * search query or a command. For a tool that reads, fetches, edits or runs,
 * one small chat step writes just those arguments -- nothing else
 * (`writableTools`; the owner chose this for every permission mode, bypass
 * included). Platform tools run through call_tool stay limited to ones that
 * read (`callToolAllowed`). The call goes through the same executor and
 * permission rules as any other. */
import type { ModelClient, ModelStepRequest, ModelStepResult } from '../model-client.js';
import type { ToolDefinition } from '../tool-contract.js';
import type { DecisionModelClientOptions } from './decisions-model-client.js';
import { LOAD_MCP_TOOLS } from '../mcp/deferred.js';
import { LOAD_TOOLS } from '../on-demand-tools.js';

/** A server's `search_tools` (mcp__<server>__search_tools) only looks tools up. */
const SEARCH_TOOL = /^mcp__.+__search_tools$/;
const CALL_TOOL = /^mcp__.+__call_tool$/;

/** What a decision model's written call_tool may run: a platform tool whose name says it only reads. Anything else is the person's to approve in a chat model's turn. */
const READ_ONLY_TARGET = /^(list|get|read|search|describe|show|find|view|count|status)(_|$)/;
export function callToolAllowed(name: string, args: Record<string, unknown>): boolean {
  return !CALL_TOOL.test(name) || (typeof args.name === 'string' && READ_ONLY_TARGET.test(args.name));
}

/** The loaders only choose which tools are callable next step: they read nothing and change nothing, so a writer may name what to load. */
const LOADERS: ReadonlySet<string> = new Set([LOAD_MCP_TOOLS, LOAD_TOOLS]);

/** The tool classes whose calls change nothing outside the conversation. */
const WRITABLE_CLASSES: ReadonlySet<ToolDefinition['class']> = new Set(['read', 'network', 'write', 'exec']);

/** Which tools a writer may fill arguments for, from the registry's own classes: a tool the registry does not know (an MCP tool) is not one. */
export function writableTools(tools: readonly ToolDefinition[]): (name: string) => boolean {
  const byName = new Map(tools.map((tool) => [tool.name, tool.class]));
  return (name) => { if (LOADERS.has(name) || SEARCH_TOOL.test(name) || CALL_TOOL.test(name)) return true; const kind = byName.get(name); return kind !== undefined && WRITABLE_CLASSES.has(kind); };
}

const SYSTEM = 'You fill in the arguments of one tool call. Call the tool once, with the arguments the request needs. Keep to what the request says; add nothing. Never answer in prose.';

export function chatWriter(client: ModelClient): NonNullable<DecisionModelClientOptions['writer']> {
  return async (tool, request, soFar, fixed, signal) => {
    const text = [`Request: ${request}`, soFar.length ? `So far:\n${soFar.join('\n')}` : '', Object.keys(fixed).length ? `Already chosen: ${JSON.stringify(fixed)}` : '', tool.loadable?.length ? `Use only these names: ${tool.loadable.join(', ')}.` : ''].filter(Boolean).join('\n\n');
    // A free chat model sometimes answers in words instead of calling the tool: ask again, once, before giving up.
    for (let attempt = 0; attempt < 2; attempt++) {
      const step = await client.step({ system: SYSTEM, items: [{ type: 'text', role: 'user', text }], tools: [tool], onTextDelta: () => {}, ...(signal ? { signal } : {}) });
      const args = step.toolCalls.find((call) => call.name === tool.name)?.args;
      if (args) return args;
    }
    return undefined;
  };
}

/** The closing words of a turn the decision model finished: the same conversation, no tool, one chat step. */
export function chatFinisher(client: ModelClient): (request: ModelStepRequest) => Promise<ModelStepResult> {
  return (request) => client.step({ ...request, system: `${request.system}\n\nThe work is finished. Reply to the person now in plain words, from what the tools returned. Do not call a tool and do not write tool markup.`, toolChoice: 'none' });
}
