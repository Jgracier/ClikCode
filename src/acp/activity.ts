import type { HarnessActivityEvent } from '../harness/prompter.js';

/** The tool and thought shapes shared by ClikCode's ACP endpoints. */
export function acpActivityUpdate(event: HarnessActivityEvent): object | undefined {
  if (event.kind === 'thinking') {
    return { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: event.label } };
  }
  if (!event.id) return undefined;
  const kind = event.category === 'run' ? 'execute'
    : event.category === 'read' ? 'read'
      : event.category === 'edit' ? 'edit'
        : event.category === 'search' ? 'search'
          : event.category === 'fetch' ? 'fetch' : 'other';
  return {
    sessionUpdate: event.kind === 'tool-start' ? 'tool_call' : 'tool_call_update',
    toolCallId: event.id,
    title: event.label,
    kind,
    status: event.kind === 'tool-start' ? 'in_progress' : event.kind === 'tool-done' ? 'completed' : 'failed',
    ...(event.output?.length ? {
      content: [{ type: 'content', content: { type: 'text', text: event.output.join('\n') } }],
    } : {}),
  };
}
