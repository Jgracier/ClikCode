/** A tab loading an address whose host never accepts a connection holds up every other process that attaches to the shared Chrome.
 *
 * MEASURED 2026-11-30: a `page read` of docs.github.com took 2.8 s alone and 39.8 s while another process's tab was loading
 * https://upcity.com (a host that drops the connection attempt). Chrome holds a newly attached DevTools session's commands to a tab
 * (Page.enable, Network.enable, ...) until that tab's pending navigation ends, and Playwright's connectOverCDP waits for every tab to
 * answer them, so every attach waited for the stuck tab: past its 8 s limit, then again on each retry. A goto that times out does
 * not end the navigation either: Chrome keeps trying until its own network timeout, or until the tab closes.
 *
 * So every tab gets its own DevTools session from the moment it is adopted (made then, before any navigation, so it is never held),
 * and that session watches the tab's main-frame document requests. One whose request has not gone out on the wire within
 * CONNECT_DEADLINE_MS (the host never accepted a connection: Chrome reports the request headers as sent once it has a connection)
 * is stopped with Page.stopLoading, under the 8 s attach limit, so a waiting attach goes through on its first try. A host that
 * accepts but never answers is stopped when the caller's own goto gives up (`stopIfStillLoading`). Every stop is a lifecycle event. */
import type { CDPSession, Page } from 'playwright-core';
import { lifecycle, quiet } from '../../runtime/lifecycle-log.js';
import { sharedState } from './shared-state.js';

/** Under connect()'s 8 s attach limit in browser.ts: an attach that began as the navigation did still goes through. */
export const CONNECT_DEADLINE_MS = 7_000;

interface Pending { url: string; since: number; onWire: boolean; timer?: ReturnType<typeof setTimeout> }
interface Watch { session?: CDPSession; pending: Map<string, Pending>; early: Set<string>; stopped?: string; ready: Promise<boolean> }
const watches = sharedState('navigation-watches', () => new WeakMap<Page, Watch>());

const closed = (page: Page): boolean => { try { return page.isClosed(); } catch { /* fail-open-ok: a stand-in page with no state */ return false; } };
const hostOf = (url: string): string => { try { return new URL(url).host; } catch { return url.slice(0, 80); } };

interface SentEvent { requestId: string; type?: string; frameId?: string; request: { url: string }; redirectResponse?: unknown }

/** Start watching this tab's navigations. Resolves true once the watch is in place (false: it could not be set up, which is logged).
 * Call it while the tab is not navigating (it is about:blank when ClikCode makes it): a session made during a pending navigation is
 * itself held until it ends. Safe to call again for the same page. */
export function watchNavigations(page: Page, deadlineMs = CONNECT_DEADLINE_MS): Promise<boolean> {
  const known = watches.get(page);
  if (known) return known.ready;
  const watch: Watch = { pending: new Map(), early: new Set(), ready: Promise.resolve(false) };
  watches.set(page, watch);
  watch.ready = begin(page, watch, deadlineMs).then(() => true, (error: unknown) => {
    // A tab closed while the watch was being set up needs none.
    if (closed(page)) return false;
    lifecycle('browser.navigation.unwatched', { error: String(error instanceof Error ? error.message : error).split('\n')[0]!.slice(0, 160) });
    return false;
  });
  return watch.ready;
}

async function begin(page: Page, watch: Watch, deadlineMs: number): Promise<void> {
  const session = await page.context().newCDPSession(page);
  watch.session = session;
  // A page target's main frame has the target's id.
  const main = (await session.send('Target.getTargetInfo')).targetInfo.targetId;
  const done = (id: string): void => { const entry = watch.pending.get(id); if (!entry) return; clearTimeout(entry.timer); watch.pending.delete(id); };
  const check = (id: string): void => {
    const entry = watch.pending.get(id);
    if (!entry || entry.onWire || page.isClosed()) return;
    done(id);
    watch.stopped = `${hostOf(entry.url)} did not accept a connection in ${Math.round(deadlineMs / 1000)}s`;
    lifecycle('browser.navigation.stopped', { reason: 'no connection', host: hostOf(entry.url), ms: Date.now() - entry.since });
    void session.send('Page.stopLoading').catch(quiet('agent/computer/navigation-watch'));
  };
  session.on('Network.requestWillBeSent', (event: SentEvent) => {
    if (event.type !== 'Document' || event.frameId !== main || !/^https?:/i.test(event.request.url)) return;
    const known = watch.pending.get(event.requestId);
    if (known) clearTimeout(known.timer);
    // Each hop of a redirect is a new connection to wait for. The first hop's "sent" may have arrived first (the two come from
    // different Chrome processes); a redirect's arrives after its hop (an internal https upgrade sends nothing: its next hop does).
    const onWire = !known && watch.early.delete(event.requestId);
    if (!known) watch.stopped = undefined;
    const entry: Pending = { url: event.request.url, since: Date.now(), onWire };
    entry.timer = setTimeout(() => check(event.requestId), deadlineMs);
    entry.timer.unref?.();
    watch.pending.set(event.requestId, entry);
  });
  session.on('Network.requestWillBeSentExtraInfo', (event: { requestId: string }) => {
    const entry = watch.pending.get(event.requestId);
    if (entry) { entry.onWire = true; return; }
    // Every request of the page reports this; keep only the latest few, for a document whose own event comes next.
    watch.early.add(event.requestId);
    if (watch.early.size > 64) watch.early.delete(watch.early.values().next().value!);
  });
  for (const name of ['Network.responseReceived', 'Network.loadingFailed', 'Network.loadingFinished'] as const) session.on(name, (event: { requestId: string }) => done(event.requestId));
  page.once('close', () => { for (const id of [...watch.pending.keys()]) done(id); });
  // No bodies are kept: this session only watches requests start and end.
  await session.send('Network.enable', { maxTotalBufferSize: 0, maxResourceBufferSize: 0 });
}

/** Why the tab's last navigation was stopped, when this watch stopped it. */
export function stoppedNavigation(page: Page): string | undefined {
  return watches.get(page)?.stopped;
}

/** A navigation the caller gave up on (its goto timed out) is still loading until Chrome's own network timeout, holding up every
 * other attach to the browser: stop it now. Returns true when one was pending and was stopped. */
export async function stopIfStillLoading(page: Page): Promise<boolean> {
  const watch = watches.get(page);
  if (!watch?.session || !watch.pending.size || page.isClosed()) return false;
  const [first] = [...watch.pending.values()];
  for (const entry of watch.pending.values()) clearTimeout(entry.timer);
  watch.pending.clear();
  lifecycle('browser.navigation.stopped', { reason: 'caller gave up', host: hostOf(first!.url), ms: Date.now() - first!.since, onWire: first!.onWire });
  await watch.session.send('Page.stopLoading').catch(quiet('agent/computer/navigation-watch'));
  return true;
}

/** A goto's error, said plainly when this watch stopped the navigation, and the navigation stopped when the goto gave up on it. */
export async function navigationError(page: Page, error: unknown): Promise<Error> {
  await stopIfStillLoading(page);
  const stopped = stoppedNavigation(page);
  const plain = error instanceof Error ? error : new Error(String(error));
  return stopped && /ERR_ABORTED|Timeout/i.test(plain.message) ? new Error(`${stopped}; nothing was loaded.`) : plain;
}
