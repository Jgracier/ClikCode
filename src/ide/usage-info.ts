/** The account usage label as data, for a surface that draws its own (the canvas): the label the composer rule shows, how much is left
 * in it (read out of that label, as the rule reads it), and the window nearest its end with when it resets. */
import { usageNextWindow, usageWindowTitle, type UsageWindow } from '../harness/accounts/usage-reading.js';
import { usageRemainingPercent } from '../tui/render/usage-words.js';

export interface IdeUsageInfo { label: string; remaining?: number; resetsAt?: string; windowLabel?: string }

export function usageInfo(label: string | undefined, windows: readonly UsageWindow[] | undefined, now: number = Date.now()): IdeUsageInfo | undefined {
  if (!label) return undefined;
  const remaining = usageRemainingPercent(label);
  const next = usageNextWindow(windows, now);
  return {
    label,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(next?.resetsAt ? { resetsAt: next.resetsAt } : {}),
    ...(next ? { windowLabel: usageWindowTitle(next.name) } : {}),
  };
}
