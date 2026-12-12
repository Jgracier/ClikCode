/** The terminal pickers, answered by the editor's own picker sheet.
 *
 * Every picker in tui/pickers takes a HarnessPrompter and ends in the same
 * command a typed slash line runs; this prompter makes the editor one more
 * surface for them, so choosing a model in VS Code is the terminal's model
 * picker -- its rows, its checks, its follow-up questions -- and not a second
 * copy of that logic that could drift from it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { SignInScreen } from '../gateway/login/vendor-sign-in.js';
import type { HarnessPrompter, PickerOption, PickerSettings } from '../harness/prompter.js';
import type { HarnessSession } from '../session/model.js';
import type { IdeEvent, IdePickItem, IdeUiRequest, IdeUiResult } from './protocol.js';
import { sessionEvent } from './session-event.js';
import { loginEnding, type LoginEnding, type LoginOutcome } from '../service/logins.js';
import { fallback } from '../runtime/lifecycle-log.js';

export interface IdeChannel {
  send(event: IdeEvent): void;
}

export function pickItems<T>(options: readonly PickerOption<T>[]): IdePickItem[] {
  return options.map((option) => ({
    label: option.label,
    ...(option.detail ? { detail: option.detail } : {}),
    ...(option.group ? { group: option.group } : {}),
    ...(option.argHint ? { argHint: option.argHint } : {}),
    ...(option.actions?.length ? { actions: option.actions.map(({ label, value }) => ({ label, value })) } : {}),
    ...(option.deleteAction ? { deleteAction: { label: option.deleteAction.label, value: option.deleteAction.value } } : {}),
    ...(option.inline ? { inline: { choices: option.inline.choices.map(({ label, value }) => ({ label, value })), current: option.inline.current } } : {}),
  }));
}

export class IdePrompter implements HarnessPrompter {
  private readonly pending = new Map<string, (result: IdeUiResult) => void>();
  private readonly filters = new Map<string, { query: (query: string) => Promise<readonly PickerOption<unknown>[]>; revision: number }>();

  /** Sign-ins whose card the panel shows, by id: its Cancel aborts one. */
  private readonly signIns = new Map<string, AbortController>();

  /** The key row a sign-in's card offers, by sign-in id: what is typed there. */
  private readonly signInAnswers = new Map<string, (text: string, inputId?: string) => void>();

  /** The bridge's queued job a sign-in opens inside: it lets the queue go
   * (see IdeBridge.enqueue). */
  private readonly queueHolder = new AsyncLocalStorage<(() => void) | undefined>();

  constructor(private readonly channel: IdeChannel) {}

  /** Pickers, inputs and sign-ins open in the editor now. */
  get openCount(): number {
    return this.pending.size + this.signIns.size;
  }

  /** Runs `work`; a sign-in opening anywhere inside it calls `release`. */
  holding<T>(release: (() => void) | undefined, work: () => Promise<T>): Promise<T> {
    return this.queueHolder.run(release, work);
  }

  /** A vendor sign-in in the panel: a card with its link and code (which
   * the extension opens on the editor's machine) and Cancel; a code or key
   * entered on that same card; a choice in a pick list. `busy` says it too,
   * for an extension from before the card. */
  signInScreen(name: string): SignInScreen {
    const id = randomUUID();
    const controller = new AbortController();
    this.signIns.set(id, controller);
    this.queueHolder.getStore()?.();
    this.channel.send({ type: 'busy', label: `signing in to ${name}…` });
    // The card as last sent: the link and code, and a key row while one is offered.
    let card: { url?: string; code?: string; ask?: { prompt: string; secret?: boolean; inputId?: string } } = {};
    const sendCard = (): void => this.channel.send({ type: 'sign-in-link', id, name, ...card });
    sendCard();
    const stop = (): void => {
      this.signInAnswers.delete(id);
      if (!this.signIns.delete(id)) return;
      this.channel.send({ type: 'sign-in-link', id, name, done: true });
      this.channel.send({ type: 'busy' });
    };
    return {
      signal: controller.signal,
      show: (link) => { card = { ...card, url: link.url, ...(link.code ? { code: link.code } : {}) }; sendCard(); },
      ask: async (prompt, secret, _optional, alongside) => {
        // Both the optional key offer and the vendor's actual credential
        // question use the same card. A second sheet hid that card and left
        // two competing places to paste the key.
        if (alongside || secret) {
          const inputId = randomUUID();
          card = { ...card, ask: { prompt, inputId, ...(secret ? { secret: true } : {}) } };
          sendCard();
          return new Promise<string>((resolve) => {
            this.signInAnswers.set(id, (text, answeredInput) => {
              if (answeredInput && answeredInput !== inputId) return;
              this.signInAnswers.delete(id);
              const { ask: _answered, ...rest } = card;
              card = rest;
              sendCard();
              this.channel.send({ type: 'sign-in-input-accepted', id, inputId });
              resolve(text);
            });
          });
        }
        const result = await this.ask({ kind: 'input', prompt, ...(secret ? { secret: true } : {}) });
        if ('text' in result) return result.text;
        controller.abort();
        return '';
      },
      choose: (title, choices) => this.select(title, choices.map((choice, index) => ({ label: choice, value: index }))),
      stop,
      // Taken down at once (the card goes), the vendor's login stopped by the abort.
      withdraw: () => { controller.abort(); stop(); },
    };
  }

  /** The cards of sign-ins the worker runs (`sign-in-state`), by id: shown here, run there. */
  private readonly workerSignIns = new Map<string, { name: string; cancel: () => void; answer: (text: string, inputId?: string) => void }>();

  /** The card of a sign-in the worker runs, as it now stands: the link and code, the key row while it asks, gone when it ended.
   * Its Cancel and typed text go back through `hooks` -- this screen only draws it, so closing it ends nothing. */
  workerSignIn(state: { id: string; name: string; state: string; verificationUrl?: string; userCode?: string; prompt?: string; inputId?: string; secret?: boolean; acceptsInput?: boolean; outcome?: LoginOutcome; reason?: string }, hooks: { cancel: () => void; answer: (text: string, inputId?: string) => void }): void {
    const { id, name } = state;
    if (state.state === 'connected' || state.state === 'failed' || state.state === 'timeout') {
      // How it ended is the final state's own (`outcome`); an older worker's has none, and loginEnding reads it from the
      // state alone. The card names only a reason the worker gave, and only for a failure.
      const { outcome } = loginEnding(state);
      this.closeWorkerSignIn(id, { outcome, ...(outcome === 'failed' && state.reason ? { reason: state.reason } : {}) });
      return;
    }
    const first = !this.workerSignIns.has(id);
    this.workerSignIns.set(id, { name, ...hooks });
    if (first) {
      const controller = new AbortController();
      controller.signal.addEventListener('abort', () => this.workerSignIns.get(id)?.cancel(), { once: true });
      this.signIns.set(id, controller);
      this.channel.send({ type: 'busy', label: `signing in to ${name}…` });
    }
    this.signInAnswers.set(id, (text, inputId) => this.workerSignIns.get(id)?.answer(text, inputId));
    this.channel.send({
      type: 'sign-in-link', id, name,
      ...(state.verificationUrl ? { url: state.verificationUrl } : {}),
      ...(state.userCode ? { code: state.userCode } : {}),
      ...(state.prompt ? { ask: { prompt: state.prompt, ...(state.inputId ? { inputId: state.inputId } : {}), ...(state.secret ? { secret: true } : {}) } } : {}),
    });
  }

  /** The worker's sign-in ended (or its request closed): the card goes, saying how it ended when its final state did. */
  closeWorkerSignIn(id: string, ending?: LoginEnding): void {
    const shown = this.workerSignIns.get(id);
    if (!shown) return;
    this.workerSignIns.delete(id);
    this.signInAnswers.delete(id);
    this.signIns.delete(id);
    this.channel.send({ type: 'sign-in-link', id, name: shown.name, done: true, ...(ending ?? {}) });
    this.channel.send({ type: 'busy' });
  }

  /** The card's Cancel. */
  cancelSignIn(id: string): void {
    this.signIns.get(id)?.abort();
  }

  /** A key typed into the card's key row. */
  answerSignIn(id: string, text: string, inputId?: string): void {
    this.signInAnswers.get(id)?.(text, inputId);
  }

  /** An answer from the editor. Unknown ids are ignored: a request the
   * bridge already gave up on is simply late. */
  answer(id: string, result: IdeUiResult): boolean {
    const resolve = this.pending.get(id);
    if (!resolve) return false;
    this.pending.delete(id);
    resolve(result);
    return true;
  }

  search(id: string, query: string): void {
    const filter = this.filters.get(id);
    if (!filter) return;
    const revision = ++filter.revision;
    void filter.query(query).then((items) => {
      if (this.filters.get(id) !== filter || filter.revision !== revision) return;
      this.channel.send({ type: 'ui-update', id, items: pickItems(items) });
    }, fallback('ide/prompter', undefined));
  }

  /** Everything still open is cancelled -- the editor went away. */
  cancelAll(): void {
    for (const [id, resolve] of [...this.pending]) {
      this.pending.delete(id);
      resolve({ cancelled: true });
    }
  }

  private ask(request: IdeUiRequest, id = randomUUID()): Promise<IdeUiResult> {
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.channel.send({ type: 'ui-request', id, request });
    });
  }

  async question(prompt: string, _commands?: unknown, settings?: { secret?: boolean }): Promise<string> {
    const result = await this.ask({ kind: 'input', prompt: prompt.replace(/\s*›\s*$/, ''), ...(settings?.secret ? { secret: true } : {}) });
    return 'text' in result ? result.text : '';
  }

  async select<T>(
    title: string,
    options: readonly PickerOption<T>[],
    onAction?: (value: T, action: string) => Promise<void>,
    settings?: PickerSettings<T>,
  ): Promise<T | undefined> {
    let current = options;
    let refresh = settings?.refresh;
    for (;;) {
      if (!current.length) return undefined;
      const id = randomUUID();
      const shown = current;
      if (settings?.onFilter) this.filters.set(id, { query: async (query) => {
        current = await settings.onFilter!(query);
        return current as readonly PickerOption<unknown>[];
      }, revision: 0 });
      const answer = this.ask({ kind: 'pick', title, items: pickItems(shown), canGoBack: Boolean(settings?.onBack), searchable: Boolean(settings?.onFilter) }, id);
      // Rows whose figures are still arriving (account usage) are replaced in
      // the open list, as the terminal repaints them.
      if (refresh && settings?.refreshedOptions) {
        const pendingRefresh = refresh;
        refresh = undefined;
        // Rows can land in stages (known ones, then fresh ones): update at each.
        for (const stage of [pendingRefresh].flat()) {
          void stage.then(() => {
            if (!this.pending.has(id)) return;
            current = settings.refreshedOptions!();
            this.channel.send({ type: 'ui-update', id, items: pickItems(current) });
          }, fallback('ide/prompter', undefined));
        }
      }
      const result = await answer;
      this.filters.delete(id);
      if ('cancelled' in result) {
        if (result.back && settings?.onBack) settings.onBack();
        else settings?.onEscape?.();
        return undefined;
      }
      if (!('index' in result)) return undefined;
      const option = current[result.index];
      if (!option) return undefined;
      // A row's action closes the list, as the terminal's does (option-picker.ts
      // runAction): whoever opened it rebuilds from state and reopens it if it
      // should. Reopening here too showed the list twice in a remote chat or the
      // editor -- once here, once by the caller -- and Esc only reopened it.
      if (result.action !== undefined) {
        await onAction?.(option.value, result.action);
        return undefined;
      }
      if (option.inline) {
        const { choices, current: selected } = option.inline;
        const next = choices.find((choice) => choice.value === result.value)
          ?? choices[(choices.findIndex((choice) => choice.value === selected) + 1) % choices.length];
        if (next) await option.inline.apply(next.value);
        current = settings?.refreshedOptions?.()
          ?? current.map((item) => (item === option && next ? { ...item, inline: { ...option.inline!, current: next.value } } : item));
        continue;
      }
      return option.value;
    }
  }

  render(session: HarnessSession, account?: string): void {
    this.channel.send(sessionEvent(session, account));
  }

  panel(title: string, body: string): void {
    this.channel.send({ type: 'panel', title, body });
  }

  close(): void {
    this.cancelAll();
  }
}
