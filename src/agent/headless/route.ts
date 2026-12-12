/** Which signed-in harness account a headless agent runs on: the user's own chat route (harness, account), moving to another signed-in
 * account of the same vendor on a usage limit the way a chat turn does. Never Gateway credit, never an inherited API key. */
import type { AiHarnessAccount } from '../../harness/definition.js';
import type { HarnessSession, HarnessState } from '../../session/model.js';
import { accountCanTakeTurn } from '../../harness/accounts/usage-reading.js';
import { quotaScopeForModel } from '../../harness/accounts/quota-scope.js';
import { matchesVendorTurn, nextUsableFailoverAccount } from '../../turn/account-routing.js';
import { localHarnessForProvider } from '../../runtime/lazy-bridge.js';

export type HeadlessHarness = string;

/** Resolve the initiating chat and native account without a provider allowlist.
 * Model selection is shared with every helper in models.ts. */
export function agentRoute(state: { sessions: readonly HarnessSession[]; accounts: readonly AiHarnessAccount[] }, options: { now?: number; sessionId?: string; attempted?: ReadonlyMap<string, number>; model?: string; /** Run on this subscription account, no chat involved: the agent's own binding (the environment CLIKCODE_AGENT_ACCOUNT, `agent run --account`). Wins over sessionId. */ accountId?: string }): { sessionId?: string; harness: HeadlessHarness; account: AiHarnessAccount; model?: string; movedFrom?: string } | { error: string } {
  const now = options.now ?? Date.now();
  const attempted = options.attempted ?? new Map<string, number>();
  const { sessionId, accountId } = options;
  if (accountId) return accountRoute(state, accountId, options.model, now, attempted);
  const chats = [...state.sessions].filter(session => session.route === 'local' && session.nativeHarness && session.accountId)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  if (!chats.length && !sessionId) return { error: 'No chat with a signed-in harness was found to run the agent on.' };
  const chat = sessionId ? chats.find(session => session.id === sessionId) ?? lastNativeRoute(state.sessions.find(session => session.id === sessionId)) : chats[0];
  if (!chat) return { error: sessionId ? unboundReason(sessionId, state.sessions.find(session => session.id === sessionId)) : 'No chat with a signed-in harness was found to run the agent on.' };
  const candidates = [chat];
  let lastFailure = '';
  for (const candidateChat of candidates) {
    const harness = candidateChat.nativeHarness as HeadlessHarness;
    const account = state.accounts.find(item => item.id === candidateChat.accountId);
    if (!account?.nativeProfile || account.authKind !== 'vendor-cli') { lastFailure = `The ${harness} account is not signed in through a native subscription profile.`; continue; }
    const picked = options.model ?? candidateChat.model;
    const model = picked ? { model: picked } : {};
    // Check the exact model's quota, then use ClikCode's same-vendor subscription failover before trying another harness.
    if (accountCanTakeTurn(account, now, quotaScopeForModel(account, picked ?? undefined)) && !attempted.has(account.id)) return { sessionId: candidateChat.id, harness, account, ...model };
    const next = nextUsableFailoverAccount(state as unknown as HarnessState, account,
      candidate => matchesVendorTurn(candidate) && candidate.authKind === 'vendor-cli' && candidate.nativeProfile !== undefined, new Map([...attempted, [account.id, now]]), now, picked ?? undefined);
    if (next) return { sessionId: candidateChat.id, harness, account: next, ...model, movedFrom: account.label };
    lastFailure = `The ${harness} account (${account.label}) has no usage left now, and no other signed-in ${harness} account can take ${picked ?? 'the work'}.`;
    if (sessionId) return { error: `The current chat's ${harness} account (${account.label}) has no usage left now, and no other signed-in ${harness} account can take the work.` };
  }
  return { error: lastFailure || 'No signed-in account of the initiating harness can take the work.' };
}

/** A bound chat is a way to name a subscription account, not a promise that the chat stays on it: while the user has the chat on a Gateway or other
 * non-native model it has no native harness, and every agent bound to it would fail (2026-12-11 15:00-23:08 and 2026-12-12 04:00-17:33: about 2,600 runs
 * ended "bound chat missing or has no signed-in local harness" because the chat was on a gateway model). The account the chat last ran natively on
 * (previousNativeThread, else its newest parked thread) is still its own subscription, so the agent keeps using it. No other chat's account is used. */
function lastNativeRoute(session: HarnessSession | undefined): HarnessSession | undefined {
  if (!session || session.route !== 'local' && session.route !== 'gateway') return undefined;
  const previous = session.previousNativeThread;
  const parked = Object.entries(session.nativeThreads ?? {}).filter(([, thread]) => thread.accountId);
  const found = previous?.harness && previous.accountId ? { harness: previous.harness, accountId: previous.accountId } : parked.length === 1 ? { harness: parked[0]![0], accountId: parked[0]![1].accountId! } : undefined;
  return found ? { ...session, route: 'local', nativeHarness: found.harness, accountId: found.accountId } : undefined;
}

function unboundReason(sessionId: string, session: HarnessSession | undefined): string {
  if (!session) return `The chat this agent is bound to (${sessionId}) does not exist on this computer; no other chat will be used.`;
  return `The chat this agent is bound to (${sessionId}) is on ${session.route === 'gateway' ? 'the Gateway' : `a ${session.provider ?? 'non-native'} route`} (model ${session.model ?? 'unset'}) and has never run on a signed-in native harness, so it names no subscription account; no other chat will be used. Put the chat on a Claude Code or Codex account once, or bind the agent to one that is.`;
}

/** An agent bound to an account runs on it and nothing else decides: not a chat's current model, not which chat is open. Same-vendor failover on a usage
 * limit stays (the account's other signed-in logins of the same vendor), the way a chat turn moves. */
function accountRoute(state: { accounts: readonly AiHarnessAccount[] }, accountId: string, picked: string | undefined, now: number, attempted: ReadonlyMap<string, number>): ReturnType<typeof agentRoute> {
  const account = state.accounts.find(item => item.id === accountId);
  if (!account) return { error: `The account this agent is bound to (${accountId}) is not on this computer.` };
  const harness = localHarnessForProvider(account.provider)?.command;
  if (!harness) return { error: `The account this agent is bound to (${account.label}, ${account.provider}) has no harness that can run an agent.` };
  if (!account.nativeProfile || account.authKind !== 'vendor-cli') return { error: `The account this agent is bound to (${account.label}) is not signed in through a native subscription profile.` };
  const model = picked ? { model: picked } : {};
  if (accountCanTakeTurn(account, now, quotaScopeForModel(account, picked)) && !attempted.has(account.id)) return { harness, account, ...model };
  const next = nextUsableFailoverAccount(state as unknown as HarnessState, account,
    candidate => matchesVendorTurn(candidate) && candidate.authKind === 'vendor-cli' && candidate.nativeProfile !== undefined, new Map([...attempted, [account.id, now]]), now, picked);
  if (next) return { harness, account: next, ...model, movedFrom: account.label };
  return { error: `The account this agent is bound to (${account.label}) has no usage left now, and no other signed-in ${harness} account can take the work.` };
}
