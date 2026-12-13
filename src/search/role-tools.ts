/** The Orchestrator role's tools (session/roles.ts) on this machine: pass a message on to another chat, and stop one. Seeing and
 * reading chats are the conversation tools every chat has (search/tools.ts: active_conversations, read_conversation). Given only to
 * a chat holding the role, and each call checks the role again: a chat that let it go since its tool list was made is refused. */
import { hasRole } from '../session/roles.js';
import { readState } from '../session/state/read.js';
import { conversationGroups, conversationTitle, findConversation } from './conversations.js';

interface RoleToolResult { text: string; isError?: boolean }
export interface RoleTool {
  name: 'message_conversation' | 'stop_conversation';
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

export const ROLE_TOOLS: readonly RoleTool[] = [messageTool, stopTool];
