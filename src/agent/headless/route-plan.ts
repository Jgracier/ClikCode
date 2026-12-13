/** The ordered routes a headless agent run may use, and what happens when one is at a limit. A route is where the model comes from: the user's
 * subscription (the account route, agent/headless/route.ts) or a Gateway model run through the same `claude` CLI. The CALLER (the connector loop)
 * owns which models are capable and in what order; this owns running them: a limit or a model that is not served moves the run to the next route,
 * with the switch written down and the limited route held until its reset; anything else is a fault and is returned, never hidden by a switch. */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { classifyAccountFailure } from '../../turn/failover.js';
import { objectOrEmpty, updateJsonFile } from '../../session/store/json-file.js';
import { swallowed } from '../../runtime/lifecycle-log.js';

export type PlannedRoute = { kind: 'subscription' } | { kind: 'gateway'; model: string };
export type RouteFailure = 'limit' | 'not-served' | 'fault';
export interface RouteSwitch { at: string; from: string; to: string; reason: 'limit' | 'not-served'; detail: string; until?: string }

export const routeLabel = (route: PlannedRoute): string => route.kind === 'gateway' ? `gateway:${route.model}` : 'subscription';

/** The routes file a caller passes (`agent run --routes`): a JSON array of {kind:'subscription'} and {kind:'gateway', model}. Throws on anything else. */
export function parseRoutes(text: string): PlannedRoute[] {
  const value = JSON.parse(text) as unknown;
  if (!Array.isArray(value) || !value.length) throw new Error('The routes file must be a JSON array with at least one route.');
  const seen = new Set<string>();
  return value.map((item, index) => {
    const entry = (item ?? {}) as { kind?: unknown; model?: unknown };
    const route: PlannedRoute | undefined = entry.kind === 'subscription' ? { kind: 'subscription' }
      : entry.kind === 'gateway' && typeof entry.model === 'string' && /^[\w./:@+-]{1,120}$/.test(entry.model) ? { kind: 'gateway', model: entry.model } : undefined;
    if (!route) throw new Error(`Route ${index + 1} must be {"kind":"subscription"} or {"kind":"gateway","model":"<model id>"}.`);
    if (seen.has(routeLabel(route))) throw new Error(`Route ${routeLabel(route)} is listed twice.`);
    seen.add(routeLabel(route));
    return route;
  });
}

const NOT_SERVED = /\b(?:issue with the selected model|model[^.\n]{0,60}(?:not found|not available|unavailable|not served|not supported|does not exist|unknown|no provider|not enabled|no longer)|(?:no|unknown) (?:such )?model|MODEL_(?:NOT_FOUND|UNAVAILABLE|NOT_SERVED)|model_not_found)\b/i;

/** A limit (the route is out of usage or throttled: wait for its reset), a model that is not served (take another), or a fault (a real error: never
 * switched away, so it stays visible). Machine signals first (status, the CLI's error kind); wording only from the vendor's own error text. */
export function classifyRouteFailure(text: string, status?: number): RouteFailure {
  // 529: the provider has no capacity right now ("retry shortly"): a limit, waited out, not a fault of the run.
  if (status === 429 || status === 402 || status === 529) return 'limit';
  const kind = classifyAccountFailure(new Error(text), { stderrText: text, ...(status ? { statusCode: status } : {}) });
  if (kind === 'quota-exhausted' || kind === 'temporarily-throttled') return 'limit';
  if (kind === 'account-ineligible' || status === 404 || NOT_SERVED.test(text)) return 'not-served';
  return 'fault';
}

/** When a route can be tried again: the vendor's own "retry after N seconds" when it said one, else a window by the kind of limit. */
export function resetAfter(text: string, kind: 'limit' | 'not-served', now: number): number {
  const seconds = /retry[- ]after[": ]+(\d{1,6})\b/i.exec(text)?.[1];
  if (seconds) return now + Math.min(Number(seconds), 24 * 3600) * 1000;
  const minutes = /(?:resets?|try again|retry) in (\d{1,4}) ?(?:min|minutes)\b/i.exec(text)?.[1];
  if (minutes) return now + Number(minutes) * 60_000;
  if (kind === 'not-served') return now + 30 * 60_000;
  return now + (/rate[- ]?limit|throttl|too many requests|overloaded|retry shortly|429|529/i.test(text) && !/quota|usage|credit|balance|budget|spend/i.test(text) ? 2 : 30) * 60_000;
}

interface CooldownRecord { until: string; reason: RouteFailure; at: string }
const cooldownPath = (stateDir: string): string => path.join(stateDir, 'computer', 'route-cooldowns.json');

/** Routes held until their reset, kept across runs so a loop does not hit a limited route again and again. */
export async function routeCooldowns(stateDir: string, now = Date.now()): Promise<Record<string, CooldownRecord>> {
  try {
    const all = JSON.parse(await readFile(cooldownPath(stateDir), 'utf8')) as Record<string, CooldownRecord>;
    return Object.fromEntries(Object.entries(all).filter(([, record]) => Date.parse(record.until) > now));
  } catch (error) { swallowed('agent/headless/route-plan', error); return {}; } // none kept, or unreadable: nothing is held
}

export async function holdRoute(stateDir: string, label: string, reason: RouteFailure, until: number, now = Date.now()): Promise<void> {
  await updateJsonFile(cooldownPath(stateDir), objectOrEmpty, current => {
    const live = Object.fromEntries(Object.entries(current as Record<string, CooldownRecord>).filter(([, record]) => Date.parse(record.until) > now));
    return { ...live, [label]: { until: new Date(until).toISOString(), reason, at: new Date(now).toISOString() } };
  });
}
