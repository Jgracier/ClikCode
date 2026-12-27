import { chatCostLabel } from '../../../tui/render/usage-words.js';

/** The terminal composer shows this chat's recorded cost beside the account
 * balance. The editor renders the same two facts in separate status slots. */
export function gatewayConversationUsageLabel(costUsd: number | undefined, creditLabel: string | undefined): string | undefined {
  const parts = [chatCostLabel(costUsd), creditLabel].filter((part): part is string => Boolean(part));
  return parts.length ? parts.join(' • ') : undefined;
}
