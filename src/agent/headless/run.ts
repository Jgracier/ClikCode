/** `clikcode agent run`: one headless agent turn on the user's own subscription (the initiating chat's harness),
 * with only the MCP tools it is given: ClikCode's computer tools in one tab (computer-mcp.ts) and any MCP servers the caller adds. No
 * built-in tools, no session kept. It runs until it ends, until it stalls (no tool activity for `stallMs`, or three times that while a call is pending), or until the
 * ceiling `maxMs`; an agent that keeps working is never cut off early. A vendor that refuses the account for usage before any tool call
 * is stored as that account's refusal (as a chat turn stores it) and the run moves to the next account, each tried once. */
import { createInterface } from 'node:readline';
import { ClaudeOutput } from './claude-output.js';
import { check, lifecycle, quiet } from '../../runtime/lifecycle-log.js';
import { guardedEnvironment } from '../../harness/transport/output-guard.js';
import { registerSecret, scrubSecrets } from '../computer/secret-scrubber.js';
import { classifyRouteFailure, holdRoute, resetAfter, routeCooldowns, routeLabel, type PlannedRoute, type RouteSwitch } from './route-plan.js';
import { gatewayCliEnvironment, statusIn } from './gateway-cli.js';
import { ACTIVITY_ENV, MAX_CALLS_ENV, readActivity } from './activity.js';
import { helperRoutes } from './models.js';
import { catalogTurn } from './catalog-turn.js';
import type { ChildProcess } from 'node:child_process';
import { killOnExit, stopTree } from '../computer/run-cli.js';
import { COMPUTER_SERVER, hasRules, type McpFilterSpec } from './tool-fittings.js';

export interface McpServerEntry { command: string; args?: string[]; env?: Record<string, string> }
export interface HeadlessAgentOptions {
  prompt: string;
  /** Instructions apart from the task: Claude Code's system prompt, Codex's developer instructions; set ahead of the prompt elsewhere. */ systemPrompt?: string;
  /** Tool rules (tool-fittings.ts): with an allow list only matching tools are served; deny wins. */ allowTools?: string[]; denyTools?: string[];
  /** Gateway captcha voters for the computer tools (`none`: []); absent: the env, the setting or the built-in roster. */ captchaVoters?: string[];
  /** ClikCode's computer tools in this tab; absent: no computer tools. */ computer?: { tab: string; egress?: string; blockUrls?: string[]; blockMessage?: string };
  /** Other MCP servers, by name; all their tools are allowed. */ servers?: Record<string, McpServerEntry>;
  maxCalls: number; maxMs: number; stallMs: number;
  /** Bind the route to this chat (else the most recent local chat). */ sessionId?: string;
  /** Bind the route to this subscription account, no chat: wins over sessionId. A background agent (the connector loop) runs so. */ accountId?: string;
  /** An explicitly selected model, validated against the account catalog. */ model?: string;
  /** Stops the run (Ctrl-C): the agent and its tool servers are stopped as on a timeout, the temporary directory removed. */ signal?: AbortSignal;
  stateDir: string;
  /** Write every step of the run here (JSON lines, secrets hidden): what the agent said, each tool call with its input, each answer. Claude Code only. */
  recordFile?: string;
  /** The routes the run may use, in order (route-plan.ts). A limit or a model that is not served moves the run to the next; absent: the subscription only. */
  routes?: PlannedRoute[];
}
export interface HeadlessAgentResult {
  /** Tool calls the agent started; null when the activity file could not be read. */
  text: string; calls: number | null; timedOut: boolean; stalled?: boolean; error?: string;
  harness?: string; account?: string; model?: string; movedFrom?: string;
  /** How a system prompt reached the agent: `system` (its own system prompt), `developer` (Codex developer instructions), `prompt` (ahead of the task). */
  systemPrompt?: 'system' | 'developer' | 'prompt';
  /** With computer tools: the Gateway voters seated, and those left out with why (`unchecked`: the Gateway list could not be read). */
  captchaVoters?: import('../computer/captcha-model.js').VoterCheck;
  /** Tokens the run used (Claude Code's own count). */
  usage?: import('./claude-output.js').RunUsage;
  /** Steps written to the record file. */
  recorded?: number;
  /** The route the run ended on (`subscription`, `gateway:<model>`), and each move to another before it: when, from, to, why. */
  route?: string;
  switches?: RouteSwitch[];
}

/** The ClikCode program a spawned MCP server runs (this same installed build). */
const clikcodeEntry = (): string => process.argv[1]!;

export async function runHeadlessAgent(options: HeadlessAgentOptions): Promise<HeadlessAgentResult> {
  const trace: { switches: RouteSwitch[]; route?: string } = { switches: [] };
  const result = await runOnRoutes(options, trace);
  return { ...result, ...(trace.route ? { route: trace.route } : {}), ...(trace.switches.length ? { switches: trace.switches } : {}) };
}

async function runOnRoutes(options: HeadlessAgentOptions, trace: { switches: RouteSwitch[]; route?: string }): Promise<HeadlessAgentResult> {
  const [{ mkdtemp, writeFile, readFile, rm }, { tmpdir }, { join }, { spawn }] = await Promise.all([import('node:fs/promises'), import('node:os'), import('node:path'), import('node:child_process')]);
  const { readState } = await import('../../session/state/read.js');
  const { subscriptionCliEnvironment } = await import('../../harness/transport/profile-environment.js');
  const { classifyAccountFailure } = await import('../../turn/failover.js');
  const { storeQuotaRefusal } = await import('../../turn/account-outcome.js');
  let sessionId = options.sessionId;
  const attempted = new Map<string, number>();
  const rules = { allow: options.allowTools ?? [], deny: options.denyTools ?? [] };
  let voters: HeadlessAgentResult['captchaVoters'];
  if (options.computer) {
    const { checkCaptchaVoters, gatewayVoterNames } = await import('../computer/captcha-model.js');
    try { voters = await checkCaptchaVoters(options.captchaVoters ?? (await gatewayVoterNames(options.stateDir)).names); }
    catch (error) { return { text: '', calls: 0, timedOut: false, error: error instanceof Error ? error.message : String(error) }; }
  }
  const extra = (): Partial<HeadlessAgentResult> => (voters ? { captchaVoters: voters } : {});
  const plan: PlannedRoute[] = options.routes?.length ? options.routes : [{ kind: 'subscription' }];
  const held = await routeCooldowns(options.stateDir);
  let planAt = plan.findIndex(item => !held[routeLabel(item)]);
  if (planAt < 0) return { text: '', calls: 0, timedOut: false, error: `Every capable route is at a limit: ${plan.map(item => `${routeLabel(item)} until ${held[routeLabel(item)]?.until}`).join('; ')}.`, ...extra() };
  /** The route is at a limit (or its model is not served): hold it until its reset, write the switch down, take the next route that is not held. False: none left. */
  const moveOn = async (reason: 'limit' | 'not-served', detail: string): Promise<boolean> => {
    const from = routeLabel(plan[planAt]!);
    const now = Date.now(), until = resetAfter(detail, reason, now);
    if (plan[planAt]!.kind === 'gateway') await holdRoute(options.stateDir, from, reason, until, now).catch(quiet('agent/headless/run'));
    let next = planAt + 1;
    while (next < plan.length && held[routeLabel(plan[next]!)]) next++;
    if (next >= plan.length) return false;
    const record: RouteSwitch = { at: new Date(now).toISOString(), from, to: routeLabel(plan[next]!), reason, detail: scrubSecrets(detail).replace(/\s+/g, ' ').slice(0, 300), until: new Date(until).toISOString() };
    trace.switches.push(record);
    lifecycle('headless.agent.route-switch', { ...record });
    planAt = next;
    return true;
  };
  for (;;) {
    const planned = plan[planAt]!;
    const viaGateway = planned.kind === 'gateway';
    trace.route = routeLabel(planned);
    let gatewayLink: { baseUrl: string; apiKey: string } | undefined;
    let route;
    if (planned.kind === 'gateway') {
      try {
        const [{ gatewayConnection }, Conf] = await Promise.all([import('../models/for-session.js'), import('conf').then(m => m.default)]);
        gatewayLink = gatewayConnection(new Conf({ projectName: 'clikcode', configFileMode: 0o600 }));
        registerSecret(gatewayLink.apiKey);
      } catch (error) { return { text: '', calls: 0, timedOut: false, error: error instanceof Error ? error.message : String(error), ...extra() }; }
      route = { harness: 'claude', account: { id: 'gateway', label: 'Gateway' } as unknown as import('../../harness/definition.js').AiHarnessAccount, model: planned.model, sessionId: undefined as string | undefined };
    } else try { [route] = await helperRoutes(await readState({ transcripts: [] }), { sessionId, ...(options.accountId ? { accountId: options.accountId } : {}), attempted, model: options.model, purpose: options.computer || Object.keys(options.servers ?? {}).length ? 'tools' : undefined }); }
    catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      // Every account of the subscription route is at its limit: the next route takes the run. Anything else is the error, as before.
      if (classifyRouteFailure(said) === 'limit' && await moveOn('limit', said)) continue;
      return { text: '', calls: 0, timedOut: false, error: said, ...extra() };
    }
    if (!route) return { text: '', calls: 0, timedOut: false, error: 'No helper route available.', ...extra() };
    sessionId = route.sessionId ?? sessionId;
    const { account, model } = route;
    attempted.set(account.id, Date.now());
    lifecycle('headless.agent.route', { harness: route.harness, accountId: account.id, model, session: sessionId, ...(route.movedFrom ? { movedFrom: route.movedFrom } : {}) });
    const useCodex = route.harness === 'codex';
    const dir = await mkdtemp(join(tmpdir(), 'clikcode-agent-'));
    const activity = join(dir, 'activity');
    await writeFile(activity, '');
    try {
      // The agent's browser tools run in this process's browser lane (browser-lane.ts), not in whatever environment the harness CLI hands its servers.
      const { browserLane, LANE_ENV } = await import('../computer/browser-lane.js');
      const shared = { ...(sessionId ? { CLIKCODE_SESSION_ID: sessionId } : {}), [ACTIVITY_ENV]: activity, [MAX_CALLS_ENV]: String(options.maxCalls), [LANE_ENV]: browserLane() };
      const servers: Record<string, McpServerEntry> = {};
      if (options.computer) {
        const c = options.computer;
        servers[COMPUTER_SERVER] = { command: process.execPath, args: [clikcodeEntry(), 'computer', 'mcp', '--tab', c.tab, '--max-calls', String(options.maxCalls), ...(c.egress ? ['--egress', c.egress] : []), ...(c.blockUrls ?? []).flatMap(p => ['--block-url', p]), ...(c.blockMessage ? ['--block-message', c.blockMessage] : []),
          ...rules.allow.flatMap(r => ['--allow-tool', r]), ...rules.deny.flatMap(r => ['--deny-tool', r]),
          // The voters already checked: only those the Gateway lists are seated (none: `none`). Unchecked ones keep their own source.
          ...(voters && (options.captchaVoters || voters.unavailable.length) ? ['--captcha-voters', voters.seated.join(',') || 'none'] : [])], env: shared };
      }
      for (const [name, entry] of Object.entries(options.servers ?? {})) {
        if (name === COMPUTER_SERVER && options.computer) throw new Error('The MCP server name "clikcode" is ClikCode\'s own computer tools.');
        if (!hasRules(rules)) { servers[name] = { ...entry, env: { ...(entry.env ?? {}), ...shared } }; continue; }
        // Another server's tools are held to the rules by a filter in front of it: the agent is never shown a tool it may not use.
        const spec = join(dir, `filter-${name.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
        await writeFile(spec, JSON.stringify({ server: name, command: entry.command, args: entry.args ?? [], ...rules } satisfies McpFilterSpec), { mode: 0o600 });
        servers[name] = { command: process.execPath, args: [clikcodeEntry(), 'agent', 'mcp-filter', spec], env: { ...(entry.env ?? {}), ...shared } };
      }
      const placed = systemPromptPlacement(route.harness, options.systemPrompt);
      const prompt = placed.prompt === undefined ? options.prompt : `${placed.prompt}\n\n${options.prompt}`;
      const told = options.systemPrompt ? { systemPrompt: placed.via } : {};
      if (route.harness !== 'claude' && route.harness !== 'codex') {
        const { isolatedHelperEnvironment } = await import('./environment.js');
        const controller = new AbortController();
        let timedOut = false, stalled = false, seen = 0, last = Date.now();
        const timer = setTimeout(() => { timedOut = true; controller.abort(); }, options.maxMs);
        // A tick that cannot read the file is neither progress nor a stall; maxMs still bounds the run.
        const watch = setInterval(() => { void readActivity(activity).then(read => {
          if (!read.known) return;
          const now = read.value;
          if (now.started + now.finished > seen) { seen = now.started + now.finished; last = Date.now(); }
          else if (Date.now() - last > options.stallMs * (now.inFlight ? 3 : 1)) { timedOut = true; stalled = true; controller.abort(); }
        }); }, 1000);
        try {
          const environment = await isolatedHelperEnvironment(route.harness, account, dir);
          const text = await catalogTurn({ harness: route.harness, model, prompt, dir, environment, servers,
            signal: options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal });
          return { text: scrubSecrets(text), calls: await callsMade(activity), timedOut, stalled, harness: route.harness, account: account.label, model, ...told, ...extra() };
        } catch (error) {
          if (!timedOut && await callsMade(activity) === 0 && classifyAccountFailure(error) === 'quota-exhausted') {
            await storeQuotaRefusal(account.id, error).catch(quiet('agent/headless/run'));
            continue;
          }
          return { text: '', calls: await callsMade(activity), timedOut, stalled, error: timedOut ? undefined : String(error), harness: route.harness, account: account.label, model, ...told, ...extra() };
        } finally { clearTimeout(timer); clearInterval(watch); }
      }
      const config = join(dir, 'mcp.json');
      // The servers' environments (API keys a caller's MCP server needs) stay in files only this user can read, never on argv.
      await writeFile(config, JSON.stringify({ mcpServers: Object.fromEntries(Object.entries(servers).map(([name, entry]) => [name, { ...entry, alwaysLoad: true }])) }), { mode: 0o600 });
      const final = join(dir, 'final.txt');
      let launch = servers;
      if (useCodex) {
        await writeFile(join(dir, ENV_LAUNCHER), ENV_LAUNCHER_SOURCE, { mode: 0o600 });
        launch = {};
        for (const [name, entry] of Object.entries(servers)) {
          const envFile = join(dir, `env-${name.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
          await writeFile(envFile, JSON.stringify(entry.env ?? {}), { mode: 0o600 });
          launch[name] = { command: process.execPath, args: [join(dir, ENV_LAUNCHER), envFile, entry.command, ...(entry.args ?? [])] };
        }
      }
      const args = agentArgs({ useCodex, ...(model ? { model } : {}), servers: launch, dir, config, final, prompt, ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}) });
      // A signed-in native account, never a key, token, gateway URL or cloud switch inherited from the parent.
      const env = viaGateway ? gatewayCliEnvironment(gatewayLink!, join(dir, 'claude-home'), 'connector-agent') : subscriptionCliEnvironment(account.nativeProfile!);
      if (!useCodex) {
        // These local tools are required, so wait for schemas instead of starting a
        // browser task with only the connector server (or no tools at all).
        env.MCP_CONNECTION_NONBLOCKING = '0';
        env.MCP_CONNECT_TIMEOUT_MS = '30000';
      }
      if (options.signal?.aborted) return { text: '', calls: 0, timedOut: false, error: 'The agent run was stopped.', ...extra() };
      const child = spawn(useCodex ? 'codex' : 'claude', args, { cwd: dir, env: guardedEnvironment(env), stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
      let text = '', diagnostics = '';
      const output = useCodex ? undefined : new ClaudeOutput(Object.keys(servers));
      const unavailable = new AbortController();
      const lines = output ? createInterface({ input: child.stdout! }) : undefined;
      lines?.on('line', line => {
        output!.accept(line);
        if (output!.error) unavailable.abort();
        // A Gateway route told no, before any step ran: the CLI would retry ten times; the plan moves on at once.
        else if (viaGateway && output!.refusal && output!.steps.length === 0 && classifyRouteFailure(`API Error: ${output!.refusal.status} ${output!.refusal.message}`, output!.refusal.status) !== 'fault') unavailable.abort();
      });
      if (useCodex) child.stdout!.on('data', c => { text = (text + String(c)).slice(-20_000); });
      child.stderr!.on('data', c => { diagnostics = (diagnostics + String(c)).slice(-4_000); });
      const { code, timedOut, stalled, stopped } = await superviseAgent(child, { activity, maxMs: options.maxMs, stallMs: options.stallMs, signal: options.signal ? AbortSignal.any([options.signal, unavailable.signal]) : unavailable.signal });
      lines?.close();
      if (output) text = output.text;
      if (viaGateway) {
        // Only the CLI's own error channels are read for a limit, never what the model said: prose about a rate limit is not one.
        const said = [diagnostics, output?.diagnostics, output?.error, output?.resultError, output?.refusal && `API Error: ${output.refusal.status} ${output.refusal.message}`].filter(Boolean).join('\n');
        if (said && !timedOut && (code !== 0 || output?.error || output?.resultError || output?.refusal) && await callsMade(activity) === 0) {
          const kind = classifyRouteFailure(said, statusIn(said));
          if (kind !== 'fault' && await moveOn(kind, said)) continue;
        }
      }
      // The record is written whatever the ending: a run that failed is the one whose steps matter most.
      const recorded = output && options.recordFile ? await writeRecord(options.recordFile, output.steps) : undefined;
      const kept = { ...(output?.usage ? { usage: output.usage } : {}), ...(recorded !== undefined ? { recorded } : {}) };
      if (output?.error) return { text: scrubSecrets(text), calls: await callsMade(activity), timedOut: false, error: `the agent could not run: ${output.error}`, harness: route.harness, account: account.label, ...told, ...extra(), ...kept };
      if (stopped) return { text: scrubSecrets(text), calls: await callsMade(activity), timedOut: false, error: 'The agent run was stopped.', harness: route.harness, account: account.label, ...told, ...extra(), ...kept };
      // Codex's last message file: none means it wrote no answer; one that cannot be read is an error, never an empty answer.
      let unread: string | undefined;
      if (useCodex) {
        const last = await check('agent/headless/run', readFile(final, 'utf8'), { absentAs: '' });
        if (last.known) text = last.value; else { text = ''; unread = `the agent's answer could not be read: ${last.reason}`; }
      }
      const calls = await callsMade(activity);
      if ((code !== 0 || output?.resultError) && !timedOut && calls === 0) {
        // With no tool call made, what the vendor printed is its own refusal, not the agent's prose.
        const said = `${diagnostics}\n${output?.diagnostics ?? ''}\n${text}`;
        if (classifyAccountFailure(new Error(said), { stderrText: said }) === 'quota-exhausted') {
          await storeQuotaRefusal(account.id, new Error(said)).catch(quiet('agent/headless/run'));
          lifecycle('headless.agent.usage-refused', { harness: route.harness, accountId: account.id });
          continue;
        }
      }
      return {
        text: scrubSecrets(text), calls, timedOut, ...(stalled ? { stalled } : {}),
        ...(unread ? { error: unread } : output?.resultError && !timedOut ? { error: `the agent could not run: ${output.resultError}` } : output?.startupError() && !timedOut ? { error: `the agent could not run: ${output.startupError()}` } : code !== 0 && !timedOut ? { error: `the agent could not run: ${useCodex ? 'Codex' : 'Claude Code'} (${account.label}) exited ${code}` } : {}),
        harness: route.harness, account: account.label, ...(model ? { model } : {}), ...(route.movedFrom ? { movedFrom: route.movedFrom } : {}), ...told, ...extra(), ...kept,
      };
    } finally { await rm(dir, { recursive: true, force: true }).catch(quiet('agent/headless/run')); }
  }
}

/** Writes the run's steps, each field scrubbed of every secret this process holds, as JSON lines readable only by this user. */
async function writeRecord(file: string, steps: readonly import('./claude-output.js').RunStep[]): Promise<number> {
  const { writeFile } = await import('node:fs/promises');
  const clean = steps.map(step => Object.fromEntries(Object.entries(step).map(([k, v]) => [k, typeof v === 'string' ? scrubSecrets(v) : v])));
  await writeFile(file, clean.map(step => JSON.stringify(step)).join('\n') + (clean.length ? '\n' : ''), { mode: 0o600 });
  return clean.length;
}

/** The calls a run's tools started, or null when that cannot be read: never 0, which would retry the task on another
 * account after its tools had acted. */
async function callsMade(activity: string): Promise<number | null> {
  const read = await readActivity(activity);
  return read.known ? read.value.started : null;
}

/** Where a system prompt goes for a harness: Claude Code and Codex take it on their command line (agentArgs); the others have no
 * per-run system prompt, so it is set ahead of the task, marked as standing instructions. */
export function systemPromptPlacement(harness: string, systemPrompt: string | undefined): { via: 'system' | 'developer' | 'prompt'; prompt?: string } {
  if (harness === 'claude') return { via: 'system' };
  if (harness === 'codex') return { via: 'developer' };
  return { via: 'prompt', ...(systemPrompt ? { prompt: `<instructions>\n${systemPrompt}\n</instructions>` } : {}) };
}

/** The vendor CLI's command line. Under Claude Code the servers come from the config file; under Codex each server is named in
 * -c overrides with its command and args only (its environment is in a file the launcher reads, ENV_LAUNCHER). With no MCP
 * server at all there are no tools to allow, and no --allowedTools (an empty list would swallow the next flag). */
export function agentArgs(input: { useCodex: boolean; model?: string; servers: Record<string, McpServerEntry>; dir: string; config: string; final: string; prompt: string; systemPrompt?: string }): string[] {
  const { useCodex, model, servers, dir, config, final, prompt, systemPrompt } = input;
  const names = Object.keys(servers);
  if (useCodex) {
    return ['exec', ...(model ? ['-m', model] : []), '--ephemeral', '--ignore-user-config', '--skip-git-repo-check', '-C', dir, '-s', 'read-only',
      '-c', 'approval_policy="never"', '-c', 'features.shell_tool=false', '-c', 'web_search="disabled"',
      // A TOML basic string: JSON's escapes are TOML's.
      ...(systemPrompt ? ['-c', `developer_instructions=${JSON.stringify(systemPrompt)}`] : []),
      ...names.flatMap(name => ['-c', `mcp_servers.${name}.command=${JSON.stringify(servers[name]!.command)}`, '-c', `mcp_servers.${name}.args=${JSON.stringify(servers[name]!.args ?? [])}`,
        '-c', `mcp_servers.${name}.required=true`, '-c', `mcp_servers.${name}.default_tools_approval_mode="approve"`]),
      '-o', final, prompt];
  }
  return ['-p', prompt, ...(model ? ['--model', model] : []), ...(systemPrompt ? ['--system-prompt', systemPrompt] : []), '--output-format', 'stream-json', '--verbose', '--mcp-config', config, '--strict-mcp-config', '--tools', '',
    ...(names.length ? ['--allowedTools', ...names.map(name => `mcp__${name}__*`)] : []), '--permission-mode', 'dontAsk', '--no-session-persistence'];
}

/** A Codex MCP server is started through this: it reads the server's environment from a 0600 file and runs the server with it,
 * passing stdio through and forwarding stop signals, so no secret appears in any process's argv. */
export const ENV_LAUNCHER = 'mcp-env-launcher.cjs';
export const ENV_LAUNCHER_SOURCE = `'use strict';
const { spawn } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { constants } = require('node:os');
const [file, command, ...args] = process.argv.slice(2);
const child = spawn(command, args, { stdio: 'inherit', env: { ...process.env, ...JSON.parse(readFileSync(file, 'utf8')) } });
for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(name, () => { try { child.kill(name); } catch {} });
child.on('error', error => { process.stderr.write(String(error) + '\\n'); process.exit(127); });
child.on('exit', (code, signal) => process.exit(code ?? 128 + (constants.signals[signal] || 1)));
`;

/** How long a stopped agent and its tool servers get between SIGTERM and SIGKILL: enough for `clikcode computer mcp` to close its tab. */
export const AGENT_STOP_GRACE_MS = 10_000;

/** Watches a running agent until it exits: the ceiling `maxMs`, the stall rule (no tool activity for `stallMs`, with three times that allowance for pending calls), and
 * the caller's `signal` (Ctrl-C) each stop it by SIGTERM to its whole process group -- the vendor CLI and the MCP servers it started
 * -- then SIGKILL after `graceMs`. Once it exits, whatever is left in its group gets the same treatment, and ClikCode exiting kills
 * it. Never answers before the agent's own process has exited. */
export async function superviseAgent(child: ChildProcess, options: { activity: string; maxMs: number; stallMs: number; signal?: AbortSignal; graceMs?: number; pollMs?: number }): Promise<{ code: number | null; timedOut: boolean; stalled: boolean; stopped: boolean }> {
  const grace = options.graceMs ?? AGENT_STOP_GRACE_MS;
  const untrack = killOnExit(child);
  let timedOut = false, stalled = false, stopped = false;
  const stop = (): void => stopTree(child, grace);
  const timer = setTimeout(() => { timedOut = true; stop(); }, options.maxMs);
  const onAbort = (): void => { stopped = true; stop(); };
  if (options.signal?.aborted) onAbort(); else options.signal?.addEventListener('abort', onAbort, { once: true });
  // Only actual starts and completions move the deadline. A pending call gets extra time for captcha or mailbox work,
  // but cannot refresh its own deadline forever: a wedged MCP call otherwise occupies a slot until the whole run expires.
  let seen = 0, lastCall = Date.now();
  const watch = setInterval(() => {
    void readActivity(options.activity).then(read => {
      if (!read.known) return;
      const now = read.value;
      if (now.started + now.finished > seen) { seen = now.started + now.finished; lastCall = Date.now(); }
      else if (Date.now() - lastCall > options.stallMs * (now.inFlight ? 3 : 1) && !timedOut && !stopped) { timedOut = true; stalled = true; stop(); }
    });
  }, options.pollMs ?? 5_000);
  try {
    const code = await new Promise<number | null>(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(child.exitCode); return; }
      child.once('exit', resolve);
      child.once('error', () => resolve(-1));
    });
    // Tool servers the agent left behind get their stop signal and grace too (they close their tabs on SIGTERM).
    if (process.platform !== 'win32' && child.pid !== undefined) {
      try { process.kill(-child.pid, 'SIGTERM'); } catch { /* fail-open-ok: nothing left in the group */ }
      const pid = child.pid;
      setTimeout(() => { try { process.kill(-pid, 'SIGKILL'); } catch { /* fail-open-ok: the group ended on SIGTERM */ } }, grace).unref();
    }
    // Output still in the pipe is read, but a leftover holding it open cannot keep the answer back.
    await new Promise<void>(resolve => { const t = setTimeout(resolve, 1_000); child.once('close', () => { clearTimeout(t); resolve(); }); if (child.stdout?.closed !== false && child.stderr?.closed !== false) { clearTimeout(t); resolve(); } });
    return { code, timedOut, stalled, stopped };
  } finally {
    clearTimeout(timer); clearInterval(watch);
    options.signal?.removeEventListener('abort', onAbort);
    untrack();
  }
}
