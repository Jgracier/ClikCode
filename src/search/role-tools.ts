/** The Orchestrator role's tools (session/roles.ts) on this machine: pass a message on to another chat, stop one, and change what
 * one runs on (its model, provider, roles). Seeing and reading chats are the conversation tools every chat has (search/tools.ts:
 * active_conversations, read_conversation). Given only to a chat holding the role, and each call checks the role again: a chat
 * that let it go since its tool list was made is refused. */
import { hasRole } from '../session/roles.js';
import { readState } from '../session/state/read.js';
import { conversationGroups, conversationTitle, findConversation } from './conversations.js';

interface RoleToolResult { text: string; isError?: boolean }
export interface RoleTool {
  name: 'message_conversation' | 'stop_conversation' | 'configure_conversation';
  description: string;
  inputSchema: Record<string, unknown>;
  run(args: Record<string, unknown>, context: { currentSessionId?: string }): Promise<RoleToolResult>;
}

export { ROLE_TOOLS_NOTE } from './role-tools-note.js';

/** Whether the chat a tool call comes from holds the Orchestrator role now. */
export async function holdsOrchestrator(sessionId: string | undefined): Promise<boolean> {
  if (!sessionId) return false;
  const session = (await readState({ transcripts: [] })).sessions.find((item) => item.id === sessionId);
  return hasRole(session?.roles, 'orchestrator');
}

/** The chat an id names (a conversation id, a chat id, or the start of either), never the caller's own. */
async function target(id: unknown, self: string | undefined): Promise<{ sessionId: string; title: string } | RoleToolResult> {
  if (typeof id !== 'string' || !id.trim()) return { text: 'Say which chat: its id from active_conversations.', isError: true };
  const found = findConversation(await conversationGroups(), id);
  if (!found) return { text: `No chat "${id.trim()}" on this machine (at least 6 characters of its id).`, isError: true };
  const session = found.branch ?? found.group.newest;
  if (self && (session.id === self || found.group.branches.some((branch) => branch.id === self))) return { text: 'That is this chat. Name another.', isError: true };
  return { sessionId: session.id, title: conversationTitle(found.group.newest) };
}

const refuse = (): RoleToolResult => ({ text: 'This chat does not hold the Orchestrator role (/roles +orchestrator gives it).', isError: true });

const messageTool: RoleTool = {
  name: 'message_conversation',
  description: 'Pass a message on to another of the user\'s chats on this machine, as their words: it starts a turn there now, or is queued behind the turn it is in. Returns at once; you are told when that chat finishes.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['id', 'message'],
    properties: {
      id: { type: 'string', description: 'The chat, by its id from active_conversations (at least its first 6 characters).' },
      message: { type: 'string', description: 'What to tell it: what the user asked, without adding to it.' },
    },
  },
  async run(args, context) {
    if (!(await holdsOrchestrator(context.currentSessionId))) return refuse();
    const chat = await target(args.id, context.currentSessionId);
    if (!('sessionId' in chat)) return chat;
    const { messageChat } = await import('../worker/chat-deliver.js');
    const delivered = await messageChat(chat.sessionId, String(args.message ?? ''));
    const how = delivered === 'started' ? 'it is answering now' : delivered === 'queued' ? 'it runs after the turn it is in' : 'handed to it';
    return { text: `Sent to "${chat.title}": ${how}. You are told when it finishes.` };
  },
};

const stopTool: RoleTool = {
  name: 'stop_conversation',
  description: 'Stop the turn another of the user\'s chats on this machine is running.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['id'],
    properties: { id: { type: 'string', description: 'The chat, by its id from active_conversations.' } },
  },
  async run(args, context) {
    if (!(await holdsOrchestrator(context.currentSessionId))) return refuse();
    const chat = await target(args.id, context.currentSessionId);
    if (!('sessionId' in chat)) return chat;
    const { stopChat } = await import('../worker/chat-deliver.js');
    return { text: (await stopChat(chat.sessionId)) ? `Stopping "${chat.title}".` : `"${chat.title}" is not running anything.` };
  },
};

/** One setting of a chat, as the command that sets it. The commands do their own checks (a model the provider does
 * not publish, a signed-out account) and the chat's next model call reads the result: nothing here re-decides them.
 * A provider is `aiHarnessSelect`, the move the command line's own provider choice makes: `/provider` opens a picker. */
const SETTINGS = {
  model: 'model',
  route: 'settings route',
  roles: 'roles',
} as const;

const configureTool: RoleTool = {
  name: 'configure_conversation',
  description: 'Change what another of the user\'s chats on this machine runs on: its model, its provider (harness), its route (gateway or clikcode-local), or its roles. Leave a setting out to keep it. Answers with the chat\'s settings afterwards. What the user asked is applied as they asked it; a change the chat cannot take is refused with the reason.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['id'],
    properties: {
      id: { type: 'string', description: 'The chat, by its id from active_conversations.' },
      model: { type: 'string', description: 'The model, by name or id, as /model takes it. "auto" on the Gateway.' },
      provider: { type: 'string', description: 'The provider (harness), by its command name, as /provider takes it: anthropic, openai, gemini, claude …' },
      route: { type: 'string', enum: ['gateway', 'clikcode-local'], description: 'Where ClikCode\'s own agent runs it: the ClikDeploy Gateway, or ClikCode Local.' },
      roles: { type: 'array', items: { type: 'string' }, description: 'The chat\'s roles, all of them; an empty list makes it a regular chat again.' },
    },
  },
  async run(args, context) {
    if (!(await holdsOrchestrator(context.currentSessionId))) return refuse();
    const chat = await target(args.id, context.currentSessionId);
    if (!('sessionId' in chat)) return chat;
    const asked = Object.entries(SETTINGS).flatMap(([key, command]) => {
      const value = args[key];
      if (key === 'roles') {
        if (!Array.isArray(value)) return [];
        const roles = value.filter((role): role is string => typeof role === 'string' && role.trim() !== '').map((role) => role.trim()).join(',');
        return [{ key, line: `/roles ${roles || 'none'}` }];
      }
      return typeof value === 'string' && value.trim() ? [{ key, line: `/${command} ${value.trim()}` }] : [];
    });
    if (!asked.length && typeof args.provider !== 'string') return { text: 'Say what to change: model, provider, route or roles.', isError: true };
    const { aiSessionCommand } = await import('../tui/slash/handlers.js');
    const said: string[] = [];
    if (typeof args.provider === 'string' && args.provider.trim()) {
      const provider = args.provider.trim();
      try {
        const { aiHarnessSelect } = await import('../commands/ai/harness.js');
        // Signed out stays signed out: the chat's first turn asks, as a command-line send does.
        await aiHarnessSelect(provider, chat.sessionId, { signIn: false });
        said.push(`provider: ${provider}`);
      } catch (error) {
        said.push(`provider: not changed (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    for (const { key, line } of asked) {
      try {
        await aiSessionCommand(chat.sessionId, line);
        said.push(`${key}: ${line.replace(/^\/(settings )?/, '')}`);
      } catch (error) {
        said.push(`${key}: not changed (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    const after = (await readState({ transcripts: [] })).sessions.find((item) => item.id === chat.sessionId);
    const now = after ? `Now: provider ${after.provider ?? '—'}, model ${after.model ?? 'Auto'}, route ${after.route}, roles ${(after.roles ?? []).join(', ') || 'none'}.` : '';
    return { text: `"${chat.title}": ${said.join('; ')}. ${now}`, ...(said.some((line) => line.includes('not changed')) ? { isError: true } : {}) };
  },
};

export const ROLE_TOOLS: readonly RoleTool[] = [messageTool, stopTool, configureTool];
