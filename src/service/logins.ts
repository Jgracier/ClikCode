/** The accounts service's sign-ins (`POST /v1/logins`): each one a vendor's
 * own login, run by the same code `clikcode accounts login` runs
 * (commands/account.ts aiAccountSignIn -> native/login.ts), on a sign-in
 * screen of the service's own instead of a terminal's.
 *
 * That screen (SignInScreen, gateway/login/vendor-sign-in.ts) is the seam
 * every surface already uses -- the CLI's band, the VS Code panel's card.
 * Here it is a state an HTTP caller polls: a link the vendor printed is
 * `awaiting-user` (open it, approve it), a question the vendor asks is
 * `awaiting-input` (answer it with POST .../input), and the end is
 * `connected` with the account it landed on, or `failed`/`timeout`.
 *
 * What is typed back is never kept beyond handing it to the vendor, never
 * logged, and scrubbed out of any error the vendor printed afterwards. */
import { randomUUID } from 'node:crypto';
import type { LoginLink, SignInScreen } from '../gateway/login/vendor-sign-in.js';
import { redactForLog } from '../runtime/redact.js';
import { swallowed } from '../runtime/lifecycle-log.js';
import { pickSignInMethod } from '../gateway/login/method.js';

export type LoginState = 'starting' | 'installing' | 'awaiting-user' | 'awaiting-input' | 'connected' | 'failed' | 'timeout';

/** GET /v1/logins/:id. */
export interface LoginView {
  loginId: string;
  provider: string;
  state: LoginState;
  verificationUrl?: string;
  userCode?: string;
  prompt?: string;
  inputId?: string;
  /** Added: the question is one of these (answer with its number or its text). */
  choices?: string[];
  /** Added: the answer is a secret (a key): send it, it is never shown back. */
  secret?: boolean;
  /** Added: the vendor's own link is up and a key may be pasted instead of approving it. */
  acceptsInput?: boolean;
  accountId?: string;
  error?: string;
  /** Added: once it has ended, how -- `signed-in`, `failed` (a timeout too) or `cancelled`. Absent while it runs. */
  outcome?: LoginOutcome;
  /** Added: with `failed`, the typed reason (`timeout`, or the error's `code[:reason]`, e.g.
   * `signed-in-but-not-stored:keychain-unavailable`; `login-error` when it has none). With `cancelled`, only when
   * something other than the user cancelled it (`worker-exit`: the worker running it stopped). Never the vendor's text. */
  reason?: string;
}

export type LoginOutcome = 'signed-in' | 'failed' | 'cancelled';

/** How a sign-in ended: its `outcome`, and the typed `reason` (LoginView's). */
export interface LoginEnding { outcome: LoginOutcome; reason?: string }

/** How a sign-in ended, from its final state: the one derivation every surface uses (a login's view, the worker's
 * `needs-sign-in` for a sign-in a window ran or a turn dropped, the panel's card for an older worker's state). A final
 * state that already says its `outcome` (a newer worker's) is taken as it is. `state` is a final one (connected,
 * failed, timeout); `cancelled`: something stopped it rather than it failing. */
export function loginEnding(final: { state: string; outcome?: LoginOutcome; cancelled?: boolean; reason?: string }): LoginEnding {
  if (final.outcome) return { outcome: final.outcome, ...(final.reason ? { reason: final.reason } : {}) };
  if (final.state === 'connected') return { outcome: 'signed-in' };
  if (final.cancelled) return { outcome: 'cancelled', ...(final.reason ? { reason: final.reason } : {}) };
  return { outcome: 'failed', reason: final.reason ?? 'login-error' };
}

/** What a login needs from the machine: everything vendor-specific. The
 * service's real one is service/backend.ts; tests give a fake harness. */
export interface LoginDriver {
  /** The harness that signs in to `provider` (a provider id or a harness command), or undefined. */
  resolve(provider: string): { command: string; provider: string } | undefined;
  /** Whether its CLI must be installed first (a slow step, shown as `installing`). */
  needsInstall(command: string): Promise<boolean>;
  install(command: string): Promise<void>;
  /** Runs the vendor's login on `screen` to its end; the account it landed on. */
  signIn(command: string, options: { label?: string; accountId?: string }, screen: SignInScreen): Promise<{ id: string }>;
}

interface Pending {
  id: string;
  prompt: string;
  secret: boolean;
  alongside: boolean;
  choices?: readonly string[];
  answer: (value: string) => void;
}

/** How long a sign-in may wait on its person before it is stopped. */
export const LOGIN_TIMEOUT_MS = 15 * 60_000;
/** How long a finished sign-in is still answered for. */
const KEEP_FINISHED_MS = 60 * 60_000;


export class ServiceLogin {
  readonly loginId = randomUUID();
  private state: LoginState = 'starting';
  private link?: LoginLink;
  private readonly pending: Pending[] = [];
  private readonly given: string[] = [];
  private readonly acceptedInputs = new Set<string>();
  private accountId?: string;
  private error?: string;
  private reason?: string;
  /** It was cancelled (cancel()): typed, not read back out of its (scrubbed) error text. */
  private cancelled = false;
  private readonly controller = new AbortController();
  finishedAt?: number;
  private installing = false;
  private timer?: NodeJS.Timeout;
  /** Told, with the view as it now stands, each time the link, the question or the state changes (a worker that draws it for its windows). */
  onChange?: (view: LoginView) => void;

  constructor(readonly provider: string) {}

  get signal(): AbortSignal { return this.controller.signal; }

  view(): LoginView {
    const state = this.current();
    const question = this.question();
    const asking = state === 'awaiting-input' ? question : undefined;
    const beside = state === 'awaiting-user' ? this.pending.at(-1) : undefined;
    return {
      loginId: this.loginId, provider: this.provider, state,
      ...(this.link && !this.finishedAt ? { verificationUrl: this.link.url, ...(this.link.code ? { userCode: this.link.code } : {}) } : {}),
      ...(asking ? { prompt: describe(asking), inputId: asking.id, ...(asking.choices ? { choices: [...asking.choices] } : {}), ...(asking.secret ? { secret: true } : {}) } : {}),
      ...(beside ? { prompt: describe(beside), inputId: beside.id, acceptsInput: true } : {}),
      ...(this.accountId ? { accountId: this.accountId } : {}),
      ...(this.error ? { error: this.error } : {}),
      ...(this.finishedAt ? loginEnding({ state: this.state, cancelled: this.cancelled, ...(this.reason ? { reason: this.reason } : {}) }) : {}),
    };
  }

  private changed(): void {
    // A listener that throws must not stop the vendor's login, but it is a fault (the worker's settles the request): logged.
    try { this.onChange?.(this.view()); } catch (error) { swallowed('service/logins', error); }
  }

  /** The question an answer goes to: the vendor's own first, else the key field beside its link. */
  private question(): Pending | undefined {
    return [...this.pending].reverse().find((item) => !item.alongside) ?? this.pending.at(-1);
  }

  private current(): LoginState {
    if (this.finishedAt) return this.state;
    if (this.pending.some((item) => !item.alongside)) return 'awaiting-input';
    if (this.link) return 'awaiting-user';
    if (this.pending.length) return 'awaiting-input';
    return this.installing ? 'installing' : 'starting';
  }

  /** The answer to the question the vendor is waiting on. Throws when it waits on none. */
  input(value: string, inputId?: string): LoginView {
    if (inputId && this.acceptedInputs.has(inputId)) return this.view();
    if (this.finishedAt) throw new LoginError('login-finished', 'This sign-in has already ended.');
    const target = this.question();
    if (!target) throw new LoginError('not-awaiting-input', 'The sign-in is not waiting for anything to be typed.');
    if (inputId && target.id !== inputId) throw new LoginError('stale-input', 'This sign-in question has changed.');
    const text = String(value);
    if (text.trim()) this.given.push(text.trim());
    if (target.choices) {
      const at = choiceIndex(target.choices, text);
      if (at === undefined) {
        throw new LoginError('invalid-choice', `Answer with one of: ${target.choices.map((choice, index) => `${index + 1}`).join(', ')}.`);
      }
      this.pending.splice(this.pending.indexOf(target), 1);
      this.acceptedInputs.add(target.id);
      target.answer(String(at));
    } else {
      this.pending.splice(this.pending.indexOf(target), 1);
      this.acceptedInputs.add(target.id);
      target.answer(text);
    }
    this.changed();
    return this.view();
  }

  /** `reason`: a typed reason when it is not the user's cancel (`worker-exit`). */
  cancel(reason?: string): void {
    if (this.finishedAt) return;
    this.cancelled = true;
    this.finish('failed', { error: 'cancelled', ...(reason ? { reason } : {}) });
  }

  private running?: Promise<void>;

  /** Resolves once its driver has returned (the vendor's process is gone), not just once its state is final. */
  settled(): Promise<void> { return this.running ?? Promise.resolve(); }

  /** Runs the login with `driver`; resolves when it has ended, however it ends. */
  run(driver: LoginDriver, command: string, options: { label?: string; accountId?: string }, timeoutMs = LOGIN_TIMEOUT_MS): Promise<void> {
    this.running = this.drive(driver, command, options, timeoutMs);
    return this.running;
  }

  private async drive(driver: LoginDriver, command: string, options: { label?: string; accountId?: string }, timeoutMs: number): Promise<void> {
    this.timer = setTimeout(() => this.finish('timeout', { error: 'The sign-in was not finished in time.', reason: 'timeout' }), timeoutMs);
    this.timer.unref?.();
    try {
      if (await driver.needsInstall(command)) {
        this.installing = true;
        this.changed();
        await driver.install(command);
        this.installing = false;
      }
      if (this.signal.aborted) return;
      const account = await driver.signIn(command, options, this.screen());
      this.finish('connected', { accountId: account.id });
    } catch (error) {
      this.finish('failed', { error: error instanceof Error ? error.message : String(error), reason: typedReason(error) });
    }
  }

  private finish(state: 'connected' | 'failed' | 'timeout', outcome: { accountId?: string; error?: string; reason?: string }): void {
    if (this.finishedAt) return;
    clearTimeout(this.timer);
    this.state = state;
    this.finishedAt = Date.now();
    if (outcome.accountId) this.accountId = outcome.accountId;
    if (outcome.error) this.error = this.scrub(outcome.error);
    if (outcome.reason) this.reason = outcome.reason;
    for (const item of this.pending.splice(0)) item.answer('');
    // Stops the vendor (runVendorSignIn listens on the screen's signal).
    if (state !== 'connected') this.controller.abort();
    this.changed();
  }

  /** An error without anything that was typed into the sign-in, nor anything shaped like a credential. */
  private scrub(text: string): string {
    let out = text;
    for (const value of this.given) if (value.length >= 4) out = out.split(value).join('[hidden]');
    return redactForLog(out).slice(0, 1_000);
  }

  /** The sign-in screen the vendor's login draws on. */
  private screen(): SignInScreen {
    const ask = (prompt: string, secret: boolean, alongside: boolean, choices?: readonly string[]): Promise<string> => new Promise((resolve) => {
      if (this.finishedAt) { resolve(''); return; }
      // One question at a time from the vendor: a new one replaces the one
      // before it (its asker has moved on), as on every other screen.
      for (const item of this.pending.filter((other) => other.alongside === alongside)) {
        this.pending.splice(this.pending.indexOf(item), 1);
        item.answer('');
      }
      this.pending.push({ id: randomUUID(), prompt, secret, alongside, ...(choices ? { choices } : {}), answer: resolve });
      this.changed();
    });
    return {
      signal: this.signal,
      show: (link) => { this.link = link; this.changed(); },
      hide: () => { this.link = undefined; this.changed(); },
      ask: (prompt, secret, _optional, alongside) => ask(prompt, secret, Boolean(alongside)),
      choose: async (title, choices, selected) => {
        // No browser callback reaches a container: a device or headless sign-in is the one that can finish (pickSignInMethod).
        const method = pickSignInMethod(title, choices, false);
        if (method !== undefined) return method;
        if (choices.length === 1) return 0;
        const answer = await ask(title, false, false, choices);
        if (!answer) return selected === undefined || this.finishedAt ? undefined : selected;
        const at = Number(answer);
        return Number.isInteger(at) && at >= 0 && at < choices.length ? at : undefined;
      },
      stop: () => undefined,
      withdraw: () => this.cancel(),
    };
  }
}

/** An error's typed reason: its `code`, and its own `reason` after a colon, when both are short identifiers -- never its message. */
function typedReason(error: unknown): string | undefined {
  const word = (value: unknown): string | undefined => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(value) ? value : undefined;
  const fields = error && typeof error === 'object' ? error as { code?: unknown; reason?: unknown } : {};
  const code = word(fields.code);
  if (!code) return undefined;
  const reason = word(fields.reason);
  return reason ? `${code}:${reason}` : code;
}

export class LoginError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** A question as one line: a menu's options numbered after its title. */
function describe(item: Pending): string {
  if (!item.choices) return item.prompt;
  return `${item.prompt} -- ${item.choices.map((choice, index) => `${index + 1}) ${choice}`).join('  ')}`;
}

/** Which choice an answer names: its number (from 1) or its text. */
export function choiceIndex(choices: readonly string[], answer: string): number | undefined {
  const text = answer.trim();
  if (/^\d+$/.test(text)) {
    const at = Number(text) - 1;
    return at >= 0 && at < choices.length ? at : undefined;
  }
  const at = choices.findIndex((choice) => choice.trim().toLowerCase() === text.toLowerCase());
  return at >= 0 ? at : undefined;
}

/** Every sign-in this service is running or recently ran. */
export class LoginRegistry {
  private readonly logins = new Map<string, ServiceLogin>();

  constructor(private readonly driver: LoginDriver, private readonly timeoutMs = LOGIN_TIMEOUT_MS) {}

  start(input: { provider: string; label?: string; accountId?: string }): ServiceLogin {
    this.prune();
    const harness = this.driver.resolve(input.provider);
    if (!harness) throw new LoginError('unknown-provider', `ClikCode cannot sign in to "${input.provider}".`);
    const login = new ServiceLogin(input.provider);
    this.logins.set(login.loginId, login);
    void login.run(this.driver, harness.command, {
      ...(input.label?.trim() ? { label: input.label.trim() } : {}),
      ...(input.accountId ? { accountId: input.accountId } : {}),
    }, this.timeoutMs);
    return login;
  }

  get(loginId: string): ServiceLogin | undefined {
    this.prune();
    return this.logins.get(loginId);
  }

  cancel(loginId: string): boolean {
    const login = this.logins.get(loginId);
    if (!login) return false;
    login.cancel();
    return true;
  }

  /** Stops every sign-in still running (the service is stopping). */
  cancelAll(): void {
    for (const login of this.logins.values()) login.cancel();
  }

  private prune(now = Date.now()): void {
    for (const [id, login] of this.logins) if (login.finishedAt && now - login.finishedAt > KEEP_FINISHED_MS) this.logins.delete(id);
  }
}
