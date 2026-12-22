/** The one measure of text against a model's context: UTF-8 bytes per token. Every fit, budget and estimate in
 * ClikCode uses it (agent/context-view.ts estimateRequestTokens, turn/transfer.ts, turn/thread-start.ts,
 * turn/agent-history.ts).
 *
 * MEASURED 2026-12-22: a provider switch wrote 1,791,049 bytes of a conversation (its words, tool calls and tool
 * output) into a Claude thread, and Claude counted 707,585 tokens of it -- 2.53 bytes a token. Conversations are
 * mostly code, JSON and command output, not prose. At the 4 this was before, a thread meant to fill half a 1M
 * window filled 72% of it. */
export const BYTES_PER_TOKEN = 2.5;
