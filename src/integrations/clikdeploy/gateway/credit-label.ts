/** The Gateway's credit, worded for the composer rule: where a vendor lane
 * shows how much of its plan's window is left ("5h 96% left"), a Gateway
 * conversation shows what its calls are paid from. */
import type Conf from 'conf';
import { gatewayStatus } from '../../../ide/queries.js';
import { dollars } from '../../../harness/protocol/format.js';

/** A reading is reused this long when nothing says the balance moved: it only moves when a turn
 * is billed or the account changes, and those events ask for a fresh one. */
const CREDIT_TTL_MS = 60_000;
let cached: { at: number; label: string | undefined } | undefined;

/** The account's remaining Gateway credit. Conversation spend comes from
 * ClikCode's per-session invocation ledger, never the account's lifetime. */
export async function gatewayCreditLabel(config: Conf, options: { fresh?: boolean; cachedOnly?: boolean; fetchImpl?: typeof fetch } = {}): Promise<string | undefined> {
  // A periodic redraw never asks the Gateway: it shows what the last event read.
  if (options.cachedOnly) return cached?.label;
  if (!options.fresh && cached && Date.now() - cached.at < CREDIT_TTL_MS) return cached.label;
  const fetchImpl = options.fetchImpl ?? fetch;
  const credit = (await gatewayStatus(config, fetchImpl)).credit;
  const left = !credit ? undefined
    : credit.unlimited ? 'Unlimited'
      : credit.balanceUsd === undefined ? undefined
        : credit.balanceUsd <= 0 || credit.allowed === false ? 'Out of credits'
          : `${dollars(credit.balanceUsd)} credit left`;
  const label = left === 'Unlimited' ? 'Unlimited credit' : left;
  cached = { at: Date.now(), label };
  return label;
}

/** Test seam. */
export function resetGatewayCreditLabel(): void {
  cached = undefined;
}
