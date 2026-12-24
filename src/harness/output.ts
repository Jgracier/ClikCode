/**
 * How this program reports a turn when nobody is watching a terminal.
 *
 * `--json` and the control API both need the same events the interactive
 * screen shows, as records rather than rows. Kept apart from both the turn
 * loop and the command surface because both emit through it, and while it
 * lived in one of them the other could not be lifted out.
 */
import { sessionDisplayModel } from '../session/reported-model.js';
import { stdout as output } from 'node:process';
import chalk from 'chalk';
import { TERMINAL } from '../tui/active-terminal.js';
import { compactPath, sessionProviderLabel } from './protocol/labels.js';
import { nativeModelLabel } from './accounts/model-catalog.js';
import { modelLabel } from './model-label.js';
import { localModelLabel } from '../local-models/catalog.js';
import type { HarnessSession } from '../session/model.js';
import { isJsonDefaultMode } from '../cli/output-mode.js';
import { emitResult } from '../cli/structured-output.js';
import { gatewayDefaultEffort, gatewayEffort } from '../gateway/options.js';
import { gatewaySessionModelLabel } from '../gateway/models.js';
import { isClikCodeAgent } from '../session/route.js';
import { sessionSandboxMode } from '../agent/sandbox.js';
import { summaryHeadline } from '../session/conversation-summary.js';
import { stripAnsi } from '../tui/render/width.js';

function line(label: string, value: unknown): string {
  return `  ${chalk.dim(label.padEnd(10))}${String(value ?? '—')}`;
}

/** A session's model as every screen names it: a ClikCode Local model by
 * its catalog label, a Gateway model as chosen (its lab prefix says whose it
 * is), a harness's model without the harness's own name (nativeModelLabel). */
export function sessionModelLabel(session: HarnessSession, model: string | null | undefined = session.model): string | undefined {
  if (session.route === 'clikcode-local') return localModelLabel(model);
  // An agent's conversation names the agent, and the model that served its last turn.
  if (session.route === 'gateway' && session.gatewayAgentId) {
    const agent = session.gatewayAgentName ?? 'Agent';
    return model ? `${agent} · ${model}` : agent;
  }
  // Auto is "Auto" everywhere: which model the Gateway routed to is its business, and it does not say.
  if (session.route === 'gateway') return session.model ? gatewaySessionModelLabel(model ?? session.model) : 'Auto';
  return nativeModelLabel(session.nativeHarness, model);
}

export function renderSessionCard(session: HarnessSession, account?: string): string {
  const shownModel = sessionModelLabel(session, sessionDisplayModel(session));
  return [
    chalk.bold.cyan('ClikCode'),
    ...(session.name ? [line('chat', session.name)] : []),
    line('project', compactPath(session.workspace ?? process.cwd())),
    line('provider', sessionProviderLabel(session)),
    line('account', account ?? 'default'),
    // Omitted when there is no real model, never printed as a placeholder:
    // this card is also the JSON contract, and a fabricated model id there
    // would be consumed as if it were real.
    ...(shownModel ? [line('model', shownModel)] : []),
    line('effort', session.route === 'gateway' ? gatewayEffort(session) ?? (gatewayDefaultEffort(session.model ?? undefined) ? `${gatewayDefaultEffort(session.model ?? undefined)} (default)` : 'model default') : session.effort),
    ...(session.route === 'gateway' ? [line('speed', session.speed === 'fast' ? 'fast (fastest provider)' : 'default (cheapest provider)')] : []),
    // The Gateway route's agent runs on this machine and honours the approval setting.
    line('permissions', session.permissionMode ?? 'ask'),
    ...(isClikCodeAgent(session) ? [line('sandbox', sessionSandboxMode(session.sandbox) === 'workspace' ? 'on (writes the workspace, temp and caches)' : 'off')] : []),
    line('session', session.id.slice(0, 8)),
  ].join('\n');
}

/** Panels whose whole content is "that worked". Panels that answer a
 * question -- /help, /history, /diff, /cost, a list of accounts or
 * attachments, /cwd with nothing to change -- are not here, and are shown. */
const CONFIRMATION_PANELS: ReadonlySet<string> = new Set([
  'session-renamed', 'session-archived', 'session-deleted', 'session-closed', 'session-forked',
  'settings-updated', 'conversation-reset', 'account-removed', 'add-dir', 'copied', 'redo-done',
]);

/** A panel's text as the terminal draws it (colours included), or undefined
 * for a payload with nothing in it for a person to read. */
export function renderPanelText(payload: Record<string, unknown>): string | undefined {
  if (payload.status === 'ready') {
    const session = payload.session as HarnessSession;
    const account = typeof payload.account === 'string' ? payload.account : undefined;
    return (`\n${renderSessionCard(session, account)}\n\n${chalk.dim('Type your request, /provider to choose a provider, or /help for commands.')}\n\n`);
  }
  if (payload.panel === 'provider-selected' && typeof payload.harness === 'string') {
    const account = typeof payload.account === 'string' ? ` · ${payload.account}` : '';
    return (`\n${chalk.green('✓')} ${chalk.bold(payload.harness)} selected${chalk.dim(account)}\n\n`);
  }
  if (payload.panel === 'error' && typeof payload.message === 'string') {
    // Running out of every account is an outcome, not a fault.
    if (/^(?:All accounts exhausted|Usage Exhausted|Credits Exhausted)\b/.test(payload.message.trim())) {
      return `\n${payload.message}\n\n`;
    }
    return (`\n${chalk.red('Error:')} ${payload.message}\n\n`);
  }
  if (payload.panel === 'help' && typeof payload.helpText === 'string') {
    return (`\n${chalk.bold('Commands')}\n\n${payload.helpText}\n\n`);
  }
  // /status asks for the setup, so it is drawn -- in the TUI too, where a
  // `settings` panel (a setting just changed) is the status line's to show.
  if ((payload.panel === 'settings' || payload.panel === 'status') && payload.session) {
    const session = payload.session as HarnessSession;
    const account = typeof payload.account === 'string' ? payload.account : undefined;
    return (`\n${chalk.bold('Current setup')}\n${renderSessionCard(session, account)}\n\n${chalk.dim('Change with /model, /effort or /provider.')}\n\n`);
  }
  if (payload.panel === 'accounts' && Array.isArray(payload.accounts)) {
    const accounts = payload.accounts as Array<Record<string, unknown>>;
    return (`\n${chalk.bold('Accounts')}\n` + (accounts.length ? accounts.map((account) => {
      const selected = (payload.session as HarnessSession | undefined)?.accountId === account.id;
      return `  ${selected ? chalk.green('●') : chalk.dim('○')} ${account.label} ${chalk.dim(`(${account.provider} · ${account.status})`)}`;
    }).join('\n') : `  ${chalk.dim('No accounts yet.')}`) + `\n\n${chalk.dim('Use /account to choose, or /accounts login <provider> <label>.')}\n\n`);
  }
  if (payload.panel === 'accounts' && payload.selected && typeof payload.selected === 'object') {
    const selected = payload.selected as Record<string, unknown>;
    return (`\n${chalk.green('✓')} Account selected: ${chalk.bold(String(selected.label))} ${chalk.dim(`(${selected.provider})`)}\n\n`);
  }
  if (payload.panel === 'models' && Array.isArray(payload.models)) {
    const models = payload.models as Array<Record<string, unknown>>;
    return (`\n${chalk.bold('Models')}\n` + (models.length ? models.map((model) => {
      // A Gateway model shows its price; a local account's model, where it comes from.
      const note = 'price' in model ? (model.price ? `· ${model.price}` : '') : `(${model.provider ?? model.account})`;
      // Named as its row's provider shows it: `big-pickle`, not `opencode/big-pickle`.
      const shown = typeof model.label === 'string' && !('fits' in model) ? model.label : modelLabel(String(model.model), typeof model.provider === 'string' ? model.provider : undefined);
      return `  ${shown}${note ? ` ${chalk.dim(String(note))}` : ''}`;
    }).join('\n') : `  ${chalk.dim('Using the provider default. Set one with /model <name>.')}`) + '\n\n');
  }
  if (payload.panel === 'sessions' && Array.isArray(payload.sessions)) {
    const sessions = payload.sessions as Array<Record<string, unknown>>;
    return (`\n${chalk.bold('Sessions')}\n` + (sessions.length ? sessions.map((item) => `  ${String(item.id).slice(0, 8)}  ${item.harness ?? item.provider ?? 'unselected'}  ${chalk.dim(String(item.status))}`).join('\n') : `  ${chalk.dim('No saved sessions.')}`) + '\n\n');
  }
  if (payload.panel === 'conversation-reset') {
    return (`\n${chalk.green('✓')} New conversation started\n\n`);
  }
  if (payload.panel === 'history' && Array.isArray(payload.messages)) {
    const messages = payload.messages as Array<{ role: string; content: string }>;
    // A valid summary retained from an older build, alongside the full
    // conversation. Provider transfers no longer substitute it for history.
    const summary = payload.summary as { through: number; text: string } | undefined;
    const opening = summary ? `${chalk.dim(`${summaryHeadline(summary).replace(/^f/, 'F')}:`)}\n${summary.text.trim()}\n\n` : '';
    return (`\n${chalk.bold('Conversation')}\n\n${opening}` + (messages.length
      ? messages.map((message) => `${message.role === 'assistant' ? chalk.cyan('assistant') : chalk.green('you')}\n${message.content}`).join('\n\n')
      : chalk.dim('No messages yet.')) + '\n\n');
  }
  if (payload.panel === 'diff' && typeof payload.diff === 'string') {
    return (`\n${chalk.bold('Project changes')}\n\n${payload.diff || chalk.dim('Working tree is clean.')}\n\n`);
  }
  if (payload.panel === 'attachments' && Array.isArray(payload.attachments)) {
    const attachments = payload.attachments as string[];
    return (`\n${chalk.bold('Next-request attachments')}\n` + (attachments.length
      ? attachments.map((path) => `  ${chalk.cyan('•')} ${compactPath(path)}`).join('\n')
      : `  ${chalk.dim('None queued.')}`) + '\n\n');
  }
  if (payload.panel === 'usage' && typeof payload.text === 'string') {
    return (`\n${payload.text}\n\n`);
  }
  if (payload.panel === 'usage' && payload.totals && typeof payload.totals === 'object') {
    const totals = payload.totals as Record<string, unknown>;
    return (`\n${chalk.bold('Usage')}\n${line('calls', totals.calls)}\n${line('input', `${totals.inputTokens ?? 0} tokens`)}\n${line('output', `${totals.outputTokens ?? 0} tokens`)}\n\n`);
  }
  if (payload.panel === 'session-closed') {
    return (`\n${chalk.dim('Session saved. See you next time.')}\n\n`);
  }
  if (typeof payload.text === 'string') {
    return (`\n${payload.text}\n\n`);
  }
  if (typeof payload.panel === 'string') {
    const controls = Array.isArray(payload.controls) ? payload.controls.join(' · ') : '';
    const title = payload.panel.replace(/-/g, ' ').replace(/^./, (value) => value.toUpperCase());
    return (`\n${chalk.bold(title)}${controls ? `\n  ${chalk.dim(controls)}` : ''}\n\n`);
  }
  return undefined;
}

/** A rendered panel as a title and a body: the first line, and the rest. */
export function panelParts(text: string): { title: string; body: string } {
  const [title = '', ...rest] = text.replace(/^\n+|\n+$/g, '').split('\n');
  return { title: stripAnsi(title).trim(), body: rest.join('\n').replace(/^\n+/, '') };
}

/** What a command's output is on a terminal UI: nothing may be written at the composer cursor, so it is the prompter's panel, a repaint of the
 * status line, or -- for a panel that only confirms what was just done, whose result is already on screen -- nothing. One rule for a chat
 * here and for one on another machine (whose host sends the same payload as an `output` event). */
export function drawHarnessOutput(terminal: { panel(title: string, body: string): void; render(session: HarnessSession, account?: string): void }, payload: Record<string, unknown>): void {
  // State-changing commands are reflected by the persistent status line. Raw
  // panels here would be written into the composer and corrupt the TUI.
  if (payload.panel === 'settings' && payload.session) {
    terminal.render(payload.session as HarnessSession, typeof payload.account === 'string' ? payload.account : undefined);
    return;
  }
  if (payload.panel === 'provider-selected' || (payload.panel === 'accounts' && payload.selected) || payload.status === 'connected') return;
  // A panel that only CONFIRMS something just done is noise: "Conversation
  // renamed to X · esc to close" asked for a keypress to be told what the
  // title on the rule already says. Done means done -- the result is on
  // screen (the title, the status line, the chat moved to), or the action
  // has nothing to show and silence is its success. Only the TUI drops
  // them; a headless caller still gets the payload, which is its answer.
  if (typeof payload.panel === 'string' && (CONFIRMATION_PANELS.has(payload.panel) || payload.changed === true)) return;
  const text = renderPanelText(payload);
  // No panel and no text: nothing in it is for a person to read.
  if (text !== undefined) { const { title, body } = panelParts(text); terminal.panel(title, body); }
}

export function emitHarnessOutput(payload: Record<string, unknown>): void {
  if (isJsonDefaultMode()) return emitResult(payload);
  if (TERMINAL.active) { drawHarnessOutput(TERMINAL.active, payload); return; }
  const text = renderPanelText(payload);
  if (text !== undefined) { output.write(text); return; }
  emitResult(payload);
}
