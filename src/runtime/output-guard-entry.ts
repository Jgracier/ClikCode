/** `node dist/output-guard.cjs shell <shell> <args...>` and `... hook`: what stands between a vendor CLI's tools and its transcript
 * (harness/transport/output-guard.ts says why and starts both). A bundle of its own with nothing in it but the mask, because it starts
 * with every command. */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync, readSync, unlinkSync, writeSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { maskSecretValue, StreamMask } from './secret-mask.js';

/** Says who hid it: an agent that met a bare mark took the file itself to be odd, and looked into it. */
const MARK = '[secret hidden by ClikCode]';
const POLL_MS = 50;
/** How long an unfinished line waits before it is shown as it stands. */
const IDLE_MS = 1_000;

/** A file the command writes to, and the masked copy of it on `to`. A file and not a pipe: a process the command leaves in the background
 * keeps writing after its shell is gone, and would be killed by a closed pipe or hold this one open for ever. It has no name once open. */
class Copy {
  readonly fd: number;
  private at = 0;
  private lastMs = Date.now();
  private readonly decoder = new StringDecoder('utf8');
  private readonly mask = new StreamMask(MARK);
  private readonly buffer = Buffer.allocUnsafe(256 * 1024);

  constructor(private readonly to: number) {
    const path = join(tmpdir(), `.clikcode-output-${randomUUID()}`);
    this.fd = openSync(path, 'ax+', 0o600);
    unlinkSync(path);
  }

  private give(text: string): void {
    let rest = Buffer.from(text);
    while (rest.length) {
      try { rest = rest.subarray(writeSync(this.to, rest)); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error;
      }
    }
  }

  move(): void {
    for (;;) {
      const read = readSync(this.fd, this.buffer, 0, this.buffer.length, this.at);
      if (!read) break;
      this.at += read;
      this.lastMs = Date.now();
      this.give(this.mask.push(this.decoder.write(this.buffer.subarray(0, read))));
    }
    if (Date.now() - this.lastMs >= IDLE_MS) this.give(this.mask.idle());
  }

  finish(): void {
    this.move();
    this.give(this.mask.push(this.decoder.end()) + this.mask.end());
    closeSync(this.fd);
  }
}

function runShell(shell: string, args: readonly string[]): void {
  const out = fstatSync(1);
  const err = fstatSync(2);
  const stdout = new Copy(1);
  const stderr = out.ino === err.ino && out.dev === err.dev ? stdout : new Copy(2);
  const copies = new Set([stdout, stderr]);
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  if (env.SHELL && env.SHELL === env.CLAUDE_CODE_SHELL) env.SHELL = shell;
  const child = spawn(shell, [...args], { stdio: ['inherit', stdout.fd, stderr.fd], env });
  const timer = setInterval(() => { for (const copy of copies) copy.move(); }, POLL_MS);
  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
  for (const signal of signals) process.on(signal, () => { child.kill(signal); });
  const done = (code: number): void => {
    clearInterval(timer);
    for (const copy of copies) copy.finish();
    process.exit(code);
  };
  child.once('error', (error) => { writeSync(2, `${error.message}\n`); done(127); });
  // 'exit', not 'close': the shell is the command, and what it left running is not waited for.
  child.once('exit', (code, signal) => done(code ?? 128 + (signal ? constants.signals[signal] : 0)));
}

/** Claude Code's PostToolUse hook: its input on stdin, the masked result on stdout when there was something to mask. */
function runHook(): void {
  const input = JSON.parse(readFileSync(0, 'utf8')) as { hook_event_name?: string; tool_response?: unknown };
  const masked = maskSecretValue(input.tool_response, MARK);
  if (masked === input.tool_response) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: input.hook_event_name, updatedToolOutput: masked } }));
}

/** Codex's PreToolUse hook: the command, run by the masking shell. */
function runRewrite(wrapper: string): void {
  const input = JSON.parse(readFileSync(0, 'utf8')) as { tool_input?: { command?: unknown } };
  const command = input.tool_input?.command;
  if (typeof command !== 'string' || !command.trim()) return;
  const quoted = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { ...input.tool_input, command: `${quoted(wrapper)} --masked ${quoted(command)}` },
  } }));
}

const [mode, shell, ...rest] = process.argv.slice(2);
if (mode === 'shell' && shell) runShell(shell, rest);
else if (mode === 'hook') runHook();
else if (mode === 'rewrite' && shell) runRewrite(shell);
else { process.stderr.write('usage: output-guard.cjs shell <shell> <args...> | hook | rewrite <wrapper>\n'); process.exit(2); }
