/** The chat-level state a session snapshot sets, and what a new conversation starts from. */
import { sessionDisplayModel } from '../../../../src/session/reported-model.js';
import { pendingPromptText } from '../../../../src/tui/render/pending-prompt';
import type { HarnessSession, IdeModelLabel } from '../protocol';
import { withSavedTraces } from './traces';
import type { ChatModel } from './types';


export function emptyModel(): ChatModel {
  return { connection: 'starting', messages: [], notes: [], queued: [], running: false, plan: [], approvals: [], submissions: [], traces: [] };
}

/** What `choose provider` calls the provider a session runs on, for a bridge
 * that does not say (the `session` event's `providerId` does). */
export function providerIdOf(session: HarnessSession): string | undefined {
  // A model on this computer is hosted AI under the Gateway: the same provider.
  if (session.route === 'gateway' || session.route === 'clikcode-local') return 'gateway';
  return session.nativeHarness ?? undefined;
}

/** What a turn's end, a worker's shutdown and a lost connection all drop: the
 * locally echoed prompt, open requests, unanswered submissions and a Stop
 * waiting for its turn. The one place these are cleared. */
export const NO_TRANSIENT: Pick<ChatModel, 'pendingPrompt' | 'approvals' | 'submissions' | 'stopPending'> = {
  pendingPrompt: undefined, approvals: [], submissions: [], stopPending: undefined,
};

export function freshFor(model: ChatModel): ChatModel {
  return {
    ...emptyModel(), connection: model.connection,
    ...(model.machine ? { machine: model.machine } : {}),
    ...(model.machineId ? { machineId: model.machineId } : {}),
    ...(model.machineUpdate ? { machineUpdate: model.machineUpdate } : {}),
    ...(model.version ? { version: model.version } : {}), ...(model.revision ? { revision: model.revision } : {}),
  };
}

/** The provider the bridge named with the session (its `session` event). */
export interface SessionProvider { id?: string; name?: string }

export function applySession(model: ChatModel, session: HarnessSession, account?: string, label?: IdeModelLabel, provider?: SessionProvider): ChatModel {
  const providerId = provider?.id ?? providerIdOf(session);
  if (model.sessionId && model.sessionId !== session.id) model = freshFor(model);
  // An empty chat that moves to another provider starts clean: what was said about the last one (a
  // cancelled sign-in) is not about this one, and would otherwise keep the welcome off the page.
  else if (model.sessionId === session.id && model.providerId !== undefined && model.providerId !== providerId
    && !model.messages.length && !model.running && !model.pendingPrompt && model.notes.length) model = { ...model, notes: [] };
  const pending = session.pendingTurn;
  // What the account has used belongs to that account: a switch leaves the
  // old one's figures until the new account's `usage` event, which must not be
  // shown as the new account's meanwhile.
  const switched = model.account !== undefined && model.account !== account;
  return {
    ...model,
    ...(switched ? { accountUsage: undefined, accountUsageNext: undefined, accountUsageDetail: undefined } : {}),
    ...(label ? { modelLabel: label } : {}),
    sessionId: session.id,
    title: session.name,
    harness: session.route === 'gateway' || session.route === 'clikcode-local' ? 'ClikDeploy Gateway' : session.nativeHarness,
    providerId,
    // A snapshot from the worker names no provider: the name stands while it is the same one.
    ...(provider ? (provider.name ? { providerName: provider.name } : { providerName: undefined }) : model.providerId === providerId && model.providerName ? { providerName: model.providerName } : { providerName: undefined }),
    // Automatic reads as the Gateway's own `auto`, never as a model it routed to.
    model: session.route === 'gateway' && !session.model && !session.gatewayAgentId ? 'auto' : sessionDisplayModel(session) ?? undefined,
    account,
    agentId: session.route === 'gateway' ? session.gatewayAgentId : undefined,
    effort: session.route === 'gateway' ? undefined : session.effort || undefined,
    // What an agent may do to this machine applies on every route, the
    // Gateway's included: ClikCode's own agent asks before it edits.
    permissions: session.permissionMode ?? 'ask',
    route: session.route,
    workspace: session.workspace,
    movedTo: session.movedTo ? { machine: session.movedTo.machine, sessionId: session.movedTo.sessionId, ...(session.movedTo.installationId ? { installationId: session.movedTo.installationId } : {}) } : undefined,
    messages: sameMessages(model.messages, session.messages ?? []) ? model.messages : (session.messages ?? []).map(({ role, content, automatic }) => ({ role, content, ...(automatic ? { automatic } : {}) })),
    traces: withSavedTraces(model.traces, session.messages ?? []),
    // What ClikCode owes the model (a finished background shell) is not the user's to see.
    // One the turn already took in (its steered acknowledgement, or the live
    // turn's own record of it) is not queued any more, whatever an older
    // snapshot says.
    queued: (session.queuedTurns ?? []).filter((item) => item.kind !== 'notification' && !tookIn(model, item.id)).map((item) => ({
      id: item.id, text: item.text, command: item.kind === 'command',
      // The running turn is holding it to send in once no tool call is open
      // (acp-client.ts); queued only in case that moment never comes.
      ...(item.steer === true && pending?.startedAt !== undefined ? { held: true } : {}),
    })),
    submissions: confirmedSubmissions(model, session),
    // The worker's journal of the running turn has the prompt from here on.
    // A send is drawn before the bridge prepares a worker. A snapshot taken
    // during that preparation has no pendingTurn yet; keep the local prompt
    // until the worker acknowledges it or the send is rejected.
    // The durable copy wins, and the sticky one goes once the transcript
    // holds it (the TUI's pendingPromptText): drawn on top of it, the
    // prompt showed twice.
    pendingNotice: pending?.automatic,
    pendingPrompt: pending?.automatic ? undefined : pendingPromptText({
      ...(pending?.prompt ? { durable: pending.prompt } : {}),
      ...((model.running || model.ownTurn) && model.pendingPrompt ? { sticky: model.pendingPrompt } : {}),
      // Where this turn's prompt lands: the message there, not the last
      // (an answered turn ends on the assistant's reply).
      lastMessage: session.messages?.[model.turnUserIndex ?? model.messages.length],
    }),
  };
}

/** The turn took this message into itself: its steered acknowledgement came, or the live turn holds it. */
function tookIn(model: ChatModel, id: string): boolean {
  return model.submissions.some((item) => item.id === id && item.disposition === 'steered') || Boolean(model.live?.steers.some((steer) => steer.id === id));
}

/** The submissions still owed a row. A steered message the turn took in is
 * drawn until the saved transcript holds it (its turn's end must not take it
 * off the screen before the messages that replace it arrive); once a
 * snapshot with no running turn carries it as a message, it is that message.
 * By count, not by text alone: two steers that say "yes" are two messages. */
function confirmedSubmissions(model: ChatModel, session: HarnessSession): ChatModel['submissions'] {
  if (session.pendingTurn || !model.submissions.length) return model.submissions;
  const saved = (session.messages ?? []).slice(model.messages.length).filter((message) => message.role === 'user').map((message) => message.content.trim());
  const kept = model.submissions.filter((item) => {
    if (item.disposition !== 'steered') return false;
    const at = saved.indexOf(item.text.trim());
    if (at < 0) return true;
    saved.splice(at, 1);
    return false;
  });
  return kept.length === model.submissions.length ? model.submissions : kept;
}

/** Every snapshot carries the whole transcript as a new array; the one the
 * page already has is kept when it says the same, so it is not resent. */
export function sameMessages(previous: ChatModel['messages'], next: ChatModel['messages']): boolean {
  return previous.length === next.length
    && previous.every((message, index) => message.role === next[index]!.role && message.content === next[index]!.content && message.automatic === next[index]!.automatic);
}
