/** `/cost` and the context-window line: tokens counted and priced. */

import { GATEWAY_LABEL, isClikCodeAgent } from '../../session/route.js';
import type { HarnessSession } from '../../session/model.js';
import { sessionTranscriptMessages } from '../../turn/checkpoint.js';
import { sessionHarness } from './context.js';
import { compactCount, relativeTime } from '../../harness/protocol/format.js';
import { contextTokens } from '../../turn/compaction.js';

function formatTokens(value: number | undefined): string {
  return value === undefined ? '—' : compactCount(value);
}

export function contextUsageText(session: HarnessSession): string {
  const usage = session.lastUsage;
  const who = isClikCodeAgent(session) ? GATEWAY_LABEL : sessionHarness(session)?.displayName ?? 'The provider';
  if (!usage) return `${who} has not reported token usage for this conversation yet. It appears here after a turn on a harness that publishes usage events.`;
  // What the conversation holds now: the latest model call's reading (compaction's own rule). The turn's
  // input and total are sums over its calls -- a 50-step turn reads its context 50 times -- never a window share.
  const used = contextTokens(usage);
  const window = usage.contextWindow;
  return [
    `Context usage (${relativeTime(usage.at)})`,
    window && used !== undefined ? `  window     ${formatTokens(used)} / ${formatTokens(window)} tokens (${Math.min(100, Math.round((used / window) * 100))}%)` : `  window     not reported by ${who}`,
    `  input      ${formatTokens(usage.input)}`,
    `  cached     ${formatTokens(usage.cacheRead)}`,
    `  output     ${formatTokens(usage.output)}`,
    `  total      ${formatTokens(usage.totalTokens ?? ((usage.input ?? 0) + (usage.output ?? 0) || undefined))}`,
    `  messages   ${sessionTranscriptMessages(session).length}`,
  ].join('\n');
}
