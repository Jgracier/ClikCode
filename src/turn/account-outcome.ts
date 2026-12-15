/** What a turn's outcome records on its account. */
import { clearModelRefusal } from '../harness/accounts/model-refusals.js';
import { clearQuotaMark, markQuotaExhausted, vendorWindows, windowKey, windowSpent } from '../harness/accounts/usage-reading.js';
import { quotaScopeForModel } from '../harness/accounts/quota-scope.js';
import { quotaRetryHint, quotaRollingWindowMs } from './failover.js';
import type { AiHarnessAccount } from '../harness/definition.js';
import type { HarnessState } from '../session/model.js';
import { readState } from '../session/state/read.js';
import { writeState } from '../session/state/write.js';

/** A turn the vendor allowed. */
/** Whether this account's record changed, so the caller knows a write is owed: a turn that changed
 * nothing (the usual case) needs none, and the turn's own checkpoint write already covers the rest. */
export function recordSuccessfulAccountTurn(account: AiHarnessAccount, model?: string): boolean {
  const before = JSON.stringify([account.disprovenWindows, account.quotaScopes, account.verification, account.quotaState, account.quotaExhaustedAt, account.quotaRetryAt, account.refusedModels]);
  // The vendor served this turn: any window its reading calls spent is not.
  const spent = vendorWindows(account).filter(windowSpent).map(windowKey);
  if (spent.length) account.disprovenWindows = [...new Set([...account.disprovenWindows ?? [], ...spent])];
  clearQuotaMark(account);
  const scope = quotaScopeForModel(account, model);
  if (scope && account.quotaScopes?.[scope]) {
    delete account.quotaScopes[scope];
    if (!Object.keys(account.quotaScopes).length) account.quotaScopes = undefined;
  }
  account.verification = undefined;
  clearModelRefusal(account, model);
  return JSON.stringify([account.disprovenWindows, account.quotaScopes, account.verification, account.quotaState, account.quotaExhaustedAt, account.quotaRetryAt, account.refusedModels]) !== before;
}

/** A free-plan refusal can arrive before the billing probe has named the
 * plan. Without that, the refusal is not learned and the status line never
 * leaves "Free plan". */
function noteFreePlan(account: AiHarnessAccount, failure: unknown): void {
  if (account.plan) return;
  const carried = (failure ?? {}) as { stderrTail?: unknown; message?: unknown };
  const text = [carried.stderrTail, carried.message].filter((part): part is string => typeof part === 'string').join('\n');
  if (/free-usage-exhausted/i.test(text)) account.plan = { name: 'Free' };
}

/** The one way an account is marked spent. On `state`, the copy the caller
 * holds and writes (a turn); storeQuotaRefusal for a refusal outside a turn.
 *
 * A refusal holds until the vendor says it ends: the refusal's own "resets
 * in", else the reset of a window its last reading showed spent, else the
 * rolling window's length the refusal named. With none of those, the mark
 * uses the default (see quotaMarkExpiresAt) and the account is tried again
 * on a later turn. */
export function recordQuotaRefusal(state: HarnessState, account: AiHarnessAccount, failure: unknown, now = Date.now(), model?: string): void {
  // A refusal makes the vendor's readings credible again.
  account.disprovenWindows = undefined;
  noteFreePlan(account, failure);
  const named = quotaRetryHint(failure, now);
  // A rolling window names its length, not a reset instant: it is the last resort.
  const windowMs = quotaRollingWindowMs(failure);
  const exact = windowMs ? undefined : named;
  const spentReset = vendorWindows(account)
    .filter((window) => windowSpent(window) && window.resetsAt !== undefined && Date.parse(window.resetsAt) > now)
    .map((window) => window.resetsAt!).sort().at(-1);
  const retryAt = exact ?? spentReset ?? named;
  const scope = quotaScopeForModel(account, model);
  if (scope) {
    account.quotaScopes ??= {};
    account.quotaScopes[scope] = { exhaustedAt: new Date(now).toISOString(), ...(retryAt ? { retryAt } : {}) };
  } else markQuotaExhausted(account, now, retryAt);
}

/** A refusal that came outside any turn (a background agent's end, a vendor
 * speaking between turns): recordQuotaRefusal on the stored record of
 * `accountId`, written now. False when there is no such account. */
export async function storeQuotaRefusal(accountId: string, failure: unknown): Promise<boolean> {
  const state = await readState({ transcripts: [] });
  const account = state.accounts.find((item) => item.id === accountId);
  if (!account) return false;
  recordQuotaRefusal(state, account, failure);
  await writeState(state);
  return true;
}
