/** One newline-delimited JSON-RPC peer over a child process. ACP and the Codex
 * app-server both speak this framing; keeping the lifecycle here means pending
 * requests, EPIPE, partial lines and process-tree shutdown are solved once
 * instead of drifting apart in two hand-rolled copies. */
import { markTurn } from '../../runtime/turn-latency.js';
import type { ChildProcess } from 'node:child_process';
import { killProcessTreePortable } from './spawn.js';
import { forwardParentSignals } from './parent-signals.js';
import { LineBuffer } from '../protocol/json-lines.js';
import { lifecycle, swallowed, fallback } from '../../runtime/lifecycle-log.js';

type JsonRpcMessage = Record<string, any>;

const NOISE_LIMIT = 8000;

/** `exit` can precede `close` indefinitely when a grandchild inherited the
 * pipes. Output completeness matters, so `close` is preferred, but callers
 * must never hang on a process that is already gone. */
const CLOSE_AFTER_EXIT_MS = 500;
/** After the leader of a detached child's group exits, how long what it left in
 * its group (MCP servers, shells, daemons) gets between SIGTERM and SIGKILL. */
const GROUP_REAP_MS = 2_000;

/** Signal process group `pgid`; false when it has no member left. */
function signalGroup(pgid: number, signal: NodeJS.Signals): boolean {
  try { process.kill(-pgid, signal); return true; } catch { /* fallback-ok: the group has no member this process may signal: the reap ends */ return false; }
}

interface JsonRpcRequestOptions {
  /** No timeout when omitted: a prompt request legitimately runs for hours. */
  timeoutMs?: number;
  /** Treat the timeout as an idle window: anything from the child (a message,
   * output, stderr) restarts it. Setup calls stream while they work. */
  idleReset?: boolean;
  /** Told the id the request went out under, for a protocol-level cancel
   * (MCP's `notifications/cancelled` names the request it abandons). */
  onId?: (id: number) => void;
}

export interface JsonRpcPeerOptions {
  /** Human label used in error messages, e.g. `copilot ACP`. */
  label: string;
  /** ACP requires the `jsonrpc: "2.0"` member; Codex app-server omits it. */
  jsonrpcVersion?: boolean;
  /** How messages are delimited: one per line (ACP, Codex app-server), or
   * LSP-style `Content-Length` headers (the Copilot SDK server). */
  framing?: 'lines' | 'content-length';
  /** True when the child was spawned `detached` on POSIX, so signals should
   * target its process group and take grandchildren down with it. */
  detached?: boolean;
  /** Forward parent SIGINT/SIGTERM/SIGHUP to the child tree. Default true. */
  forwardParentSignals?: boolean;
  /** Server-initiated request. Return a promise of the JSON-RPC `result`, or
   * `undefined` (synchronously) for an unknown method, answered with -32601. */
  onRequest?: (method: string, params: JsonRpcMessage, id: number | string) => Promise<unknown> | undefined;
  onNotification?: (method: string, params: JsonRpcMessage) => void;
  /** Fired exactly once, after every pending request has been rejected. */
  onClose?: (error: Error) => void;
  /** The child failed to start (its `error` event): what to say instead of
   * Node's error, which every pending request and onClose then carry. */
  startFailure?: (error: Error) => Error;
  /** Why the child has crashed, read from its stderr so far, while its process
   * stays alive with nothing left to answer; undefined while it has not. The
   * transport closes and the child is stopped. (A Rust agent's panic report:
   * rust-panic.ts.) */
  crashReport?: (stderr: string) => string | undefined;
}

interface JsonRpcShutdownOptions {
  /** Protocol-level cancel (e.g. `turn/interrupt`) attempted before signals. */
  cancel?: () => Promise<unknown> | void;
  /** Budget for cancel + stdin EOF to produce an exit before SIGTERM. */
  graceMs?: number;
  /** Delay between SIGTERM and SIGKILL. */
  killMs?: number;
}

/** The vendor's own machine-readable failure kind in an error's `data`, so
 * classification need not read prose: claude-agent-acp's `data.errorKind`
 * (`authentication_failed`, `billing_error`, `budget_exhausted`, ...) and
 * Codex's `codexErrorInfo` (a string such as `usageLimitExceeded`, or a tagged
 * object `{httpConnectionFailed:{httpStatusCode:429}}`). `statusCode` is any
 * HTTP status carried inside it. */
export function jsonRpcStructuredKind(data: unknown): { errorKind?: string; statusCode?: number } {
  if (!data || typeof data !== 'object') return {};
  const record = data as Record<string, unknown>;
  let errorKind: string | undefined;
  let statusCode: number | undefined;
  const direct = [record.errorKind, record.error_kind].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
  if (direct) errorKind = direct.trim();
  const info = record.codexErrorInfo ?? record.codex_error_info;
  if (!errorKind && typeof info === 'string' && info.trim()) errorKind = info.trim();
  else if (info && typeof info === 'object') {
    const [tag, body] = Object.entries(info as Record<string, unknown>)[0] ?? [];
    if (!errorKind && tag) errorKind = tag;
    const code = body && typeof body === 'object' ? (body as Record<string, unknown>).httpStatusCode ?? (body as Record<string, unknown>).http_status_code : undefined;
    if (typeof code === 'number' && code >= 400 && code < 600) statusCode = code;
  }
  return { ...(errorKind ? { errorKind } : {}), ...(statusCode !== undefined ? { statusCode } : {}) };
}

/** What an error response's `data` says, when it says more than its message.
 *
 * Agents put the vendor's real refusal there and a generic line in `message`:
 * Factory Droid answers `{code:-32603, message:"Internal error: Agent error",
 * data:"402 {\"detail\":\"No active subscription found. ...\",\"status\":402}"}`.
 * Read as `message` alone, a spent plan was an unexplained crash.
 *
 * The TypeScript ACP SDK (Cursor, and every agent built on it) answers any
 * error it did not raise itself with `{code:-32603, message:"Internal
 * error", data:{details:"<the error's own message>"}}` -- so `details` is
 * read too, or a refused turn was just "Internal error" and no account
 * switch could follow. */
export function jsonRpcErrorDetail(data: unknown): { reason?: string; statusCode?: number } {
  const field = (name: 'message' | 'details' | 'error' | 'reason' | 'detail'): string | undefined => {
    const value = data && typeof data === 'object' ? (data as Record<string, unknown>)[name] : undefined;
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  };
  const text = typeof data === 'string' ? data.trim() : field('message') ?? field('details') ?? field('error') ?? field('reason') ?? field('detail');
  if (!text) return {};
  const leading = /^(\d{3})\b\s*/.exec(text);
  const body = leading ? text.slice(leading[0].length) : text;
  let reason = body;
  let status = leading ? Number(leading[1]) : undefined;
  try {
    const parsed = JSON.parse(body) as { detail?: unknown; message?: unknown; error?: unknown; status?: unknown };
    const said = [parsed.detail, parsed.message, parsed.error].find((value): value is string => typeof value === 'string' && value.trim().length > 0);
    if (said) reason = said.replace(/\s+/g, ' ').trim();
    if (status === undefined && typeof parsed.status === 'number') status = parsed.status;
  } catch { /* fail-open-ok: not JSON: the text is the reason */ }
  return { reason, ...(status !== undefined && status >= 400 && status < 600 ? { statusCode: status } : {}) };
}

class JsonRpcError extends Error {
  readonly statusCode?: number;
  /** The vendor's structured failure kind (data.errorKind, codexErrorInfo);
   * classifyAccountFailure reads it before any wording. */
  readonly errorKind?: string;
  constructor(message: string, readonly rpcCode?: number, readonly data?: unknown) {
    const detail = jsonRpcErrorDetail(data);
    const structured = jsonRpcStructuredKind(data);
    super(detail.reason && !message.includes(detail.reason) ? `${message}: ${detail.reason}` : message);
    this.name = 'JsonRpcError';
    const status = detail.statusCode ?? structured.statusCode;
    if (status !== undefined) this.statusCode = status;
    if (structured.errorKind) this.errorKind = structured.errorKind;
  }
}

interface Pending {
  method: string;
  resolve: (value: JsonRpcMessage) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  idleReset: boolean;
}

export class JsonRpcPeer {
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private readonly lines = new LineBuffer();
  /** Unparsed bytes under Content-Length framing. */
  private frames = Buffer.alloc(0);
  private stderrTail = '';
  private stdoutNoise = '';
  private isClosed = false;
  private exited = false;
  private exitCode: number | null = null;
  private exitSignal: NodeJS.Signals | null = null;
  private closeFallback?: NodeJS.Timeout;
  private shutdownPromise?: Promise<void>;
  private readonly exitWaiters: Array<() => void> = [];
  private readonly signalCleanup: Array<() => void> = [];
  /** The group is to outlive its leader (keepGroup). */
  private groupKept = false;
  private groupReaped = false;

  constructor(private readonly child: ChildProcess, private readonly options: JsonRpcPeerOptions) {
    const framed = options.framing === 'content-length';
    // Content-Length counts bytes, so that framing reads bytes.
    if (!framed) child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk: string | Buffer) => framed ? this.receiveFrames(Buffer.from(chunk)) : this.receive(String(chunk)));
    child.stderr?.on('data', (chunk: string | Buffer) => {
      this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-NOISE_LIMIT);
      this.stillAlive();
      const crash = this.options.crashReport?.(this.stderrTail);
      if (crash === undefined || this.isClosed) return;
      this.handleClose(new Error(`the agent crashed: ${crash}`));
      lifecycle('agent.crash.kill', { pid: this.child.pid, reason: crash.slice(0, 300) });
      killProcessTreePortable(this.child, 'SIGTERM', this.options.detached === true);
    });
    // A child that exits mid-write raises EPIPE asynchronously on the stream.
    // Without a listener that is an uncaught exception that kills ClikCode.
    child.stdin?.on('error', () => undefined);
    child.stdout?.on('error', () => undefined);
    child.stderr?.on('error', () => undefined);
    child.once('error', (error) => {
      this.markExited(null, null);
      const cause = error instanceof Error ? error : new Error(String(error));
      this.handleClose(this.options.startFailure?.(cause) ?? cause);
    });
    child.once('exit', (code, signal) => {
      this.markExited(code, signal);
      if (this.isClosed) return;
      this.closeFallback = setTimeout(() => this.handleClose(), CLOSE_AFTER_EXIT_MS);
    });
    child.once('close', (code, signal) => { this.markExited(code, signal); this.handleClose(); });
    if (options.forwardParentSignals !== false) this.installSignalForwarding();
  }

  get closed(): boolean { return this.isClosed; }
  get pendingCount(): number { return this.pending.size; }

  /** Best available explanation for a dead child: stderr, then stray stdout. */
  failureDetail(): string {
    return this.stderrTail.trim() || this.stdoutNoise.trim();
  }

  /** Fire-and-forget write. A no-op once the peer is closed or stdin is gone. */
  send(message: JsonRpcMessage): boolean {
    const stdin = this.child.stdin;
    if (this.isClosed || this.exited || !stdin || stdin.destroyed || stdin.writableEnded) return false;
    const framed = this.options.jsonrpcVersion === false ? message : { jsonrpc: '2.0', ...message };
    try {
      if (this.options.framing === 'content-length') {
        const body = Buffer.from(JSON.stringify(framed));
        stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]));
      } else stdin.write(`${JSON.stringify(framed)}\n`);
      return true;
    } catch { /* fallback-ok: a write that failed is reported as not sent */
      return false;
    }
  }

  notify(method: string, params?: JsonRpcMessage): boolean {
    return this.send(params === undefined ? { method } : { method, params });
  }

  request(method: string, params: JsonRpcMessage, options: JsonRpcRequestOptions = {}): Promise<JsonRpcMessage> {
    return new Promise((resolve, reject) => {
      if (this.isClosed || this.exited) return reject(this.closedError());
      const id = this.nextId++;
      const entry: Pending = { method, resolve, reject, idleReset: options.idleReset === true };
      if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          const seconds = Math.round(options.timeoutMs! / 1000);
          const message = entry.idleReset
            ? `${this.options.label} stalled at ${method}: nothing from it for ${seconds}s`
            : `${this.options.label} ${method} timed out after ${seconds}s`;
          reject(Object.assign(new JsonRpcError(message), { code: 'ERR_JSONRPC_TIMEOUT' }));
        }, options.timeoutMs);
      }
      this.pending.set(id, entry);
      options.onId?.(id);
      if (!this.send({ id, method, params })) {
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(this.closedError());
      }
    });
  }

  /** Reject in-flight requests without closing the peer. Turn-scoped calls
   * such as `turn/steer` must settle when their turn ends, even though the
   * server may never answer them. */
  rejectPending(error: Error, filter?: (method: string) => boolean): void {
    for (const [id, entry] of [...this.pending]) {
      if (filter && !filter(entry.method)) continue;
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  /** Resolves once the child has exited (immediately if it already has). */
  waitForExit(): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise((resolve) => { this.exitWaiters.push(resolve); });
  }

  /** Whether the child's process group is left running when its leader exits.
   * By default it is not: a vendor that exits (or crashes) leaves its MCP servers,
   * shells and daemons in its group, and they get SIGTERM, then SIGKILL after
   * GROUP_REAP_MS. A retired session (persistent-session.ts retire) keeps its
   * group: its work runs on after the vendor. Released (false) after the leader
   * has gone, the group is reaped now. */
  keepGroup(keep = true): void {
    this.groupKept = keep;
    if (!keep && this.exited) this.reapGroup();
  }

  /** The leader is gone: end what it left in its group, unless kept. Once. */
  private reapGroup(): void {
    const pgid = this.child.pid;
    if (this.groupKept || this.groupReaped || this.options.detached !== true || process.platform === 'win32' || !pgid) return;
    this.groupReaped = true;
    if (!signalGroup(pgid, 'SIGTERM')) return;
    const timer = setTimeout(() => { signalGroup(pgid, 'SIGKILL'); }, GROUP_REAP_MS);
    timer.unref?.();
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): void {
    if (this.exited) return;
    killProcessTreePortable(this.child, signal, this.options.detached === true);
  }

  /** cancel -> stdin EOF -> (graceMs) SIGTERM -> (killMs) SIGKILL. Idempotent;
   * resolves when the child is gone or SIGKILL has been delivered. */
  shutdown(options: JsonRpcShutdownOptions = {}): Promise<void> {
    this.shutdownPromise ??= this.runShutdown(options);
    return this.shutdownPromise;
  }

  private async runShutdown(options: JsonRpcShutdownOptions): Promise<void> {
    // The leader already went: its group was reaped as it did (reapGroup), unless kept.
    if (this.exited) return;
    const graceMs = options.graceMs ?? 2000;
    const killMs = options.killMs ?? 3000;
    const exit = this.waitForExit();
    let graceTimer: NodeJS.Timeout | undefined;
    const grace = new Promise<'timeout'>((resolve) => { graceTimer = setTimeout(() => resolve('timeout'), graceMs); });
    try {
      let timedOut = false;
      if (options.cancel) {
        const cancelled = Promise.resolve().then(() => options.cancel!()).then(() => undefined, fallback('harness/transport/jsonrpc-peer', undefined));
        timedOut = await Promise.race([cancelled, exit, grace]) === 'timeout';
      }
      if (this.exited) return;
      // Stdio servers treat EOF as the polite request to leave.
      try { this.child.stdin?.end(); } catch { /* fail-open-ok: already gone */ }
      if (!timedOut) await Promise.race([exit, grace]);
    } finally {
      if (graceTimer) clearTimeout(graceTimer);
    }
    if (this.exited) return;
    this.kill('SIGTERM');
    let killTimer: NodeJS.Timeout | undefined;
    const escalate = new Promise<void>((resolve) => { killTimer = setTimeout(resolve, killMs); });
    await Promise.race([exit, escalate]);
    if (killTimer) clearTimeout(killTimer);
    if (!this.exited) this.kill('SIGKILL');
  }

  private closedError(): Error {
    const detail = this.failureDetail();
    const status = this.exitSignal ? `stopped (${this.exitSignal})` : this.exited ? `exited ${this.exitCode ?? 1}` : 'closed';
    return Object.assign(new JsonRpcError(detail || `${this.options.label} ${status}`), { code: 'ERR_JSONRPC_CLOSED' });
  }

  private markExited(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    this.exitSignal = signal;
    for (const cleanup of this.signalCleanup.splice(0)) cleanup();
    for (const waiter of this.exitWaiters.splice(0)) waiter();
    this.reapGroup();
  }

  private handleClose(cause?: Error): void {
    if (this.isClosed) return;
    if (this.closeFallback) clearTimeout(this.closeFallback);
    // A final response may sit in the buffer without a trailing newline.
    const tail = this.lines.flush();
    if (tail.trim()) this.handleLine(tail);
    const error = cause ?? this.closedError();
    this.isClosed = true;
    this.rejectPending(error);
    this.options.onClose?.(error);
  }

  /** Anything from the child -- a message, a partial line, stderr -- is a sign
   * of life: an idle-window request's clock starts again. */
  private stillAlive(): void {
    for (const entry of this.pending.values()) if (entry.idleReset) entry.timer?.refresh();
  }

  private receive(chunk: string): void {
    if (this.isClosed) return;
    this.stillAlive();
    // The vendor's first byte after the prompt went out (once per turn).
    markTurn('first-byte');
    for (const line of this.lines.push(chunk)) if (line.trim()) this.handleLine(line);
  }

  private receiveFrames(chunk: Buffer): void {
    if (this.isClosed) return;
    this.stillAlive();
    this.frames = Buffer.concat([this.frames, chunk]);
    for (;;) {
      const headerEnd = this.frames.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;
      const length = Number(/Content-Length:\s*(\d+)/i.exec(this.frames.subarray(0, headerEnd).toString())?.[1]);
      if (!Number.isFinite(length)) {
        // Not a header: noise, dropped up to where it ends.
        this.stdoutNoise = `${this.stdoutNoise}${this.frames.subarray(0, headerEnd + 4).toString()}`.slice(-NOISE_LIMIT);
        this.frames = this.frames.subarray(headerEnd + 4);
        continue;
      }
      if (this.frames.length < headerEnd + 4 + length) return;
      const body = this.frames.subarray(headerEnd + 4, headerEnd + 4 + length).toString();
      this.frames = this.frames.subarray(headerEnd + 4 + length);
      this.handleLine(body);
    }
  }

  private handleLine(line: string): void {
    let message: JsonRpcMessage;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not a message');
      message = parsed as JsonRpcMessage;
    } catch {
      this.stdoutNoise = `${this.stdoutNoise}${line}\n`.slice(-NOISE_LIMIT);
      return;
    }
    const hasId = message.id !== undefined && message.id !== null;
    if (typeof message.method === 'string') {
      if (hasId) this.handleServerRequest(message.method, message.params ?? {}, message.id);
      else {
        try { this.options.onNotification?.(message.method, message.params ?? {}); } catch (error) { /* a renderer bug must not kill the transport */ swallowed('harness/transport/jsonrpc-peer', error); }
      }
      return;
    }
    if (!hasId) return;
    const entry = this.pending.get(Number(message.id));
    if (!entry) return;
    this.pending.delete(Number(message.id));
    if (entry.timer) clearTimeout(entry.timer);
    if (message.error) {
      const detail = message.error as JsonRpcMessage;
      entry.reject(new JsonRpcError(String(detail.message ?? `${entry.method} failed`), typeof detail.code === 'number' ? detail.code : undefined, detail.data));
    } else entry.resolve((message.result as JsonRpcMessage) ?? {});
  }

  private handleServerRequest(method: string, params: JsonRpcMessage, id: number | string): void {
    let handled: Promise<unknown> | undefined;
    try {
      handled = this.options.onRequest?.(method, params, id);
    } catch (error) {
      handled = Promise.reject(error);
    }
    if (!handled) {
      // Never leave the server blocked on a request this client cannot serve.
      this.send({ id, error: { code: -32601, message: `Unsupported client method: ${method}` } });
      return;
    }
    handled.then(
      (result) => { this.send({ id, result: result ?? {} }); },
      (error) => { this.send({ id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } }); },
    );
  }

  private installSignalForwarding(): void {
    this.signalCleanup.push(forwardParentSignals((signal) => this.kill(signal)));
    // A detached child is outside the terminal's process group, so nothing
    // else reaps it if ClikCode exits while a persistent session is parked.
    const onExit = (): void => this.kill('SIGKILL');
    process.once('exit', onExit);
    this.signalCleanup.push(() => process.off('exit', onExit));
  }
}
