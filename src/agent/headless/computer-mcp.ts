/** `clikcode computer mcp`: ClikCode's computer tools (browser_use, account_use) as a bounded MCP server over stdio, for a headless agent
 * or a script. Every call runs in this process in the ONE tab it was started with (a caller cannot name another, so the default tab is
 * never touched), leaves through the egress it was given, and counts against a call budget: past it a call is refused with the
 * instruction to stop. Addresses matching a blocked pattern are refused before they open, and a page that redirects into one is left at
 * once and not shown. When the input ends the tab is closed. */
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { lifecycle, quiet } from '../../runtime/lifecycle-log.js';
import { untilInputEnds } from '../../cli/stop-signal.js';
import { stateDirectory } from '../../session/store/paths.js';
import type { ToolContext, ToolDefinition } from '../tool-contract.js';
import { scrubSecrets } from '../computer/secret-scrubber.js';
import { withFileLock } from '../../session/store/locks.js';
import { ACTIVITY_ENV, MAX_CALLS_ENV, markActivity, readActivity } from './activity.js';
import { computerToolNames } from './tool-fittings.js';

/** Scrub values before serialization so escaping cannot corrupt the JSON envelope. */
function scrubStructured(value: unknown): unknown {
  if (typeof value === 'string') return scrubSecrets(value);
  if (Array.isArray(value)) return value.map(scrubStructured);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrubSecrets(key), scrubStructured(item)]));
  return value;
}

type Rpc = { jsonrpc: '2.0'; id?: number | string; method?: string; params?: Record<string, any> };
export interface ComputerMcpOptions {
  tab: string;
  /** MCP supports image content; callers with a text-only model can disable it. */ acceptsImages?: boolean;
  signal?: AbortSignal;
  /** The call budget. With an activity file it is shared with the other servers that write to it. */ maxCalls: number;
  /** The shared activity file (activity.ts). Default: CLIKCODE_AGENT_ACTIVITY. */ activity?: string;
  tools?: readonly ToolDefinition[]; stateDir?: string;
  /** The way out the tab's pages leave through (egress.ts). */ egress?: string;
  /** Addresses never opened (regular expressions, case-insensitive), and what the caller is told instead. */
  blockUrls?: readonly string[]; blockMessage?: string;
  /** Which computer tools are served (tool-fittings.ts): deny wins; computer_use only when allowed. */ allow?: readonly string[]; deny?: readonly string[];
  /** Binds the tab to the egress (browser.ts bindTabEgress); tests give a fake. */ bindEgress?: (stateDir: string, tab: string, egress: string) => Promise<void>;
  /** Every page the tab holds now, its popups included (browser.ts ownedPages); tests give a fake. */ tabPages?: (stateDir: string, tab: string) => Promise<TabPages>;
}

/** What the blocked-address sweep needs of the tab's pages. */
export interface LeavablePage { url(): string; isClosed(): boolean; close(): Promise<void>; goto(url: string): Promise<unknown> }
export interface TabPages { pages: LeavablePage[]; current: LeavablePage | undefined }

async function liveTabPages(stateDir: string, tab: string): Promise<TabPages> {
  const browser = await import('../computer/browser.js');
  return browser.ownedPages(stateDir, tab);
}

/** Leaves every page of the tab that is on a blocked address: a popup is closed, the page in front is sent to about:blank (the tab
 * stays). True when one was found. A popup the call opened is not named in its result, so the pages themselves are looked at. */
export async function leaveBlockedPages(patterns: readonly RegExp[], held: TabPages): Promise<boolean> {
  if (!patterns.length) return false;
  let found = false;
  const open = held.pages.filter(page => !page.isClosed());
  for (const page of open) {
    let url = '';
    try { url = page.url(); } catch { /* fallback-ok: a page closing meanwhile is not a match */ continue; }
    if (!url || !patterns.some(pattern => pattern.test(url))) continue;
    found = true;
    const keep = page === held.current || open.length === 1;
    await (keep ? page.goto('about:blank') : page.close()).catch(quiet('agent/headless/computer-mcp'));
  }
  return found;
}

/** Whether a call opens, or a result shows, an address matching one of `patterns`. */
export function blockedAddress(patterns: readonly RegExp[], args: Record<string, unknown>, output = ''): boolean {
  if (!patterns.length) return false;
  const url = typeof args.url === 'string' ? args.url.trim() : '';
  const shown = /^(?:[^\n]*\n){0,8}?Page: (\S+)/.exec(output)?.[1] ?? '';
  return patterns.some(pattern => (url && pattern.test(url)) || (shown && pattern.test(shown)));
}

/** The longest one tool call may run: waits, mailbox or text reads and captcha solves carry their own wait, anything else gets two minutes. */
export function callCeilingMs(args: Record<string, unknown>): number {
  const seconds = typeof args.seconds === 'number' && Number.isFinite(args.seconds) ? Math.max(0, args.seconds) : 0;
  const slow = /email|sms|wait|human|captcha|solve|oauth/.test(String(args.action ?? ''));
  return Math.max(slow ? 600_000 : 120_000, seconds * 1000 + 60_000);
}

export function computerMcpHandler(options: ComputerMcpOptions): (message: Rpc) => Promise<Record<string, unknown> | undefined> {
  let calls = 0;
  let bound: Promise<void> | undefined;
  const activity = options.activity ?? process.env[ACTIVITY_ENV];
  const patterns = (options.blockUrls ?? []).map(source => new RegExp(source, 'i'));
  const served = computerToolNames({ allow: options.allow ?? [], deny: options.deny ?? [] }) as string[];
  // The desktop is outside the tab: a blocked address could be opened there.
  if (served.includes('computer_use') && patterns.length) throw new Error('computer_use acts outside the tab and cannot honor --block-url; deny it or drop the blocked addresses.');
  const refusal = options.blockMessage ?? 'Refused: this address is not open to this run.';
  const bindEgress = (stateDir: string): Promise<void> => {
    if (!options.egress || options.egress === 'home') return Promise.resolve();
    // A failed bind is not kept: the next call tries again instead of failing for the rest of the run.
    if (!bound) {
      const binding = options.bindEgress ? options.bindEgress(stateDir, options.tab, options.egress) : import('../computer/browser.js').then(browser => browser.bindTabEgress(stateDir, options.tab, options.egress));
      bound = binding;
      binding.catch(() => { if (bound === binding) bound = undefined; }); // fallback-ok: cleanup: the error reaches the caller through `bound`
    }
    return bound;
  };
  const load = async (): Promise<readonly ToolDefinition[]> => {
    if (options.tools) return options.tools.filter(tool => served.includes(tool.name));
    const { accountUseTool, browserUseTool } = await import('../tools/computer-web.js');
    const all = [browserUseTool, accountUseTool] as unknown as ToolDefinition[];
    if (served.includes('computer_use')) all.push((await import('../tools/computer.js')).computerDesktopTool as unknown as ToolDefinition);
    return all.filter(tool => served.includes(tool.name));
  };
  // Checking the budget and taking a call are one step: two calls at once (or two servers sharing the activity file) cannot
  // both see the last call free. The activity file's lock covers every server on it; without one the count is in this process.
  // Answers the calls left after this one, or false when none is left.
  const takeCall = async (): Promise<number | false> => {
    if (!activity) { if (calls >= options.maxCalls) return false; calls++; return options.maxCalls - calls; }
    return withFileLock(`${activity}.lock`, async () => {
      // A budget that cannot be read is not free: the call is refused, not taken past it.
      const read = await readActivity(activity);
      if (!read.known || read.value.started >= options.maxCalls) return false;
      calls++;
      await markActivity(activity, '+');
      return options.maxCalls - read.value.started - 1;
    });
  };
  return async message => {
    if (message.id === undefined) return undefined;
    const reply = (result: unknown): Record<string, unknown> => ({ jsonrpc: '2.0', id: message.id, result });
    switch (message.method) {
      case 'initialize': return reply({ protocolVersion: String(message.params?.protocolVersion ?? '2025-06-18'), capabilities: { tools: {} }, serverInfo: { name: 'clikcode', version: '1' } });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: (await load()).map(t => ({ name: t.name, description: t.description, inputSchema: t.parameters })) });
      case 'tools/call': {
        const name = String(message.params?.name ?? '');
        const tool = (await load()).find(t => t.name === name);
        if (!tool) return { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: `Unknown tool "${name}" (or not allowed in this run).` } };
        const left = await takeCall();
        // The answer is whatever records the run's result: a caller's own report tool, where it gave one, is not a computer call and stays
        // open (connector worker: connector_task tool=report). "Give your final answer" alone made agents end in prose and nothing was recorded.
        if (left === false) return reply({ content: [{ type: 'text', text: `${BUDGET_USED(options.maxCalls)}` }], isError: true });
        // Which actions headless agents use, and how each ends, is counted (no arguments or output), so the tools can be cut to what is used.
        const began = Date.now();
        const action = String((message.params?.arguments as { action?: unknown } | undefined)?.action ?? '').slice(0, 40);
        let ok = false;
        // A failed call keeps its first words (emails masked, secrets scrubbed), and an email read its filters, so a miss can be traced.
        let why: string | undefined;
        const callArgs = (message.params?.arguments ?? {}) as Record<string, unknown>;
        const mask = (text: string): string => scrubSecrets(text).replace(/[A-Za-z0-9._%+-]+@/g, '…@').slice(0, 240);
        const filters = /email/.test(action) ? Object.fromEntries(['from', 'subject', 'address', 'seconds'].filter(k => callArgs[k] !== undefined).map(k => [k, mask(String(callArgs[k]))])) : undefined;
        lifecycle('headless.tool.start', { tool: name, action, tab: options.tab });
        try {
          // The tab is ours, whatever the caller passes (the desktop tool has none).
          const args = { ...(message.params?.arguments ?? {}), ...(name === 'computer_use' ? {} : { tab: options.tab }) } as Record<string, unknown>;
          const stateDir = options.stateDir ?? stateDirectory();
          options.signal?.throwIfAborted();
          const context = { cwd: process.cwd(), stateDir, homeDir: homedir(), signal: options.signal, acceptsImages: options.acceptsImages ?? true, pageView: 'agent', emitOutput: () => undefined } as unknown as ToolContext;
          if (blockedAddress(patterns, args)) return reply({ content: [{ type: 'text', text: refusal }], isError: true });
          await bindEgress(stateDir);
          // One call never holds the agent past its ceiling: a page or process that stops answering returns an error the agent can act on
          // (measured 2026-12-06: `open` calls that never returned held eight vendor runs for 15 minutes each, until the stall watch ended them).
          const ceilingMs = callCeilingMs(callArgs);
          const hung = new AbortController();
          const timer = setTimeout(() => hung.abort(new Error(`The ${name} ${action} call did not finish within ${Math.round(ceilingMs / 1000)} s and was stopped; the page may be stuck. Try another address or step.`)), ceilingMs);
          const result = await Promise.race([
            tool.run(args as never, { ...context, signal: context.signal ? AbortSignal.any([context.signal, hung.signal]) : hung.signal } as ToolContext),
            new Promise<never>((_, reject) => hung.signal.addEventListener('abort', () => reject(hung.signal.reason), { once: true })),
          ]).finally(() => clearTimeout(timer));
          // A page that redirected into a blocked address is left at once and not shown; so is any popup or other page of the tab that
          // landed on one, whatever the result names.
          const shownBlocked = blockedAddress(patterns, {}, result.output);
          if (shownBlocked) await tool.run({ action: 'open', url: 'about:blank', tab: options.tab } as never, context).catch(quiet('agent/headless/computer-mcp'));
          const pagesBlocked = patterns.length ? await (options.tabPages ?? liveTabPages)(stateDir, options.tab).then(held => leaveBlockedPages(patterns, held)).catch(quiet('agent/headless/computer-mcp')) : false;
          if (shownBlocked || pagesBlocked) return reply({ content: [{ type: 'text', text: refusal }], isError: true });
          ok = !result.isError;
          if (!ok) why = mask(result.output);
          return reply({ content: [
            { type: 'text', text: scrubSecrets(result.output) },
            // Near the end of the budget the agent is told, so it records its result before the calls run out rather than after.
            ...(left <= BUDGET_WARN_LEFT ? [{ type: 'text', text: BUDGET_LOW(left) }] : []),
            ...(options.acceptsImages === false ? [] : (result.images ?? []).map(image => ({ type: 'image', data: image.data, mimeType: image.mimeType }))),
          ], ...(result.structuredContent ? { structuredContent: scrubStructured(result.structuredContent) } : {}), isError: !!result.isError });
        } catch (error) {
          why = mask(error instanceof Error ? error.message : String(error));
          return reply({ content: [{ type: 'text', text: scrubSecrets(error instanceof Error ? error.message : String(error)) }], isError: true });
        } finally { await markActivity(activity, '.'); lifecycle('headless.tool', { tool: name, action, ok, ms: Date.now() - began, tab: options.tab, ...(why ? { why } : {}), ...(filters && Object.keys(filters).length ? { filters } : {}) }); }
      }
      default: return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } };
    }
  };
}

/** Calls left at which every answer carries a warning. */
export const BUDGET_WARN_LEFT = 8;
export const BUDGET_LOW = (left: number): string => `${left} computer tool call${left === 1 ? '' : 's'} left in this run. If a tool records your result (a report tool), call it before they run out; it does not use this budget.`;
export const BUDGET_USED = (max: number): string => `Call budget of ${max} used for computer tools: no more browser or account calls. Record your result now with the tool you were given for it (a report tool), which still works; only if you have none, give your final answer.`;

/** How long calls still running may finish once the server is told to stop, before its tab is closed. */
export const STOP_DRAIN_MS = 3_000;

/** Cleanup must also finish when a browser connection is stuck. */
async function drain(work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([work, new Promise(resolve => { timer = setTimeout(resolve, STOP_DRAIN_MS); })]); }
  finally { clearTimeout(timer); }
}

/** Serves until stdin closes or `signal` stops it, then closes its tab; the caller exits after. */
export async function serveComputerMcp(options: ComputerMcpOptions, signal?: AbortSignal): Promise<void> {
  const stopping = new AbortController();
  const callSignal = AbortSignal.any([stopping.signal, ...[signal, options.signal].filter((value): value is AbortSignal => !!value)]);
  const handle = computerMcpHandler({ ...options, signal: callSignal });
  const lines = createInterface({ input: process.stdin });
  const pending = new Set<Promise<void>>();
  lines.on('line', line => {
    let message: Rpc;
    try { message = JSON.parse(line) as Rpc; } catch { return; }
    const work = handle(message).then(response => { if (response) process.stdout.write(`${JSON.stringify(response)}\n`); }, error => {
      if (message.id !== undefined) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: scrubSecrets(error instanceof Error ? error.message : String(error)) } })}\n`);
    });
    pending.add(work);
    void work.then(() => pending.delete(work), error => { pending.delete(work); quiet('agent/headless/computer-mcp')(error); });
  });
  await untilInputEnds(lines, callSignal);
  stopping.abort();
  // EOF and process cancellation both stop outstanding calls. Never wait forever on a client that has left.
  await drain(Promise.allSettled([...pending]));
  const { closeComputerPage, releaseComputerBrowser } = await import('../computer/browser.js');
  await drain(closeComputerPage(options.stateDir ?? stateDirectory(), options.tab).catch(quiet('agent/headless/computer-mcp')));
  await drain(releaseComputerBrowser(options.stateDir ?? stateDirectory()).catch(quiet('agent/headless/computer-mcp')));
}

export const maxCallsFromEnv = (): number | undefined => { const n = Number(process.env[MAX_CALLS_ENV]); return Number.isInteger(n) && n > 0 ? n : undefined; };
