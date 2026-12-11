/** Secrets taken out of what a vendor CLI's tools print, before the model or the transcript holds them.
 *
 * ClikCode's own agent masks its tools' output (agent/security.ts). A vendor's CLI runs its own tools and writes its own transcript, and
 * nothing stood in between: on 2026-12-10 `docker exec <app> env` on a server, and a `cat` of a key file, each put live credentials into
 * a Claude transcript on disk and into the context sent to the vendor. Claude Code has two places to stand, and needs both:
 *
 *  - CLAUDE_CODE_SHELL, the shell its Bash tool runs. MEASURED (2.1.322): it runs `<shell> -c <command>` with stdout and stderr on the
 *    command's output file, for foreground, background and sub-agent commands alike, and runs its hooks and its environment snapshot
 *    without one. So the wrapper masks only when stdout is a file, and is the real shell otherwise.
 *  - A PostToolUse hook's `updatedToolOutput` for the tools that are no command (Read, Grep, Edit's copy of the file, MCP). It cannot do
 *    the Bash tool's work: a command that exits non-zero is PostToolUseFailure, whose output no hook can replace.
 *
 * Codex picks its shell from the user's account and lets no hook replace a result (2026-12-11, 0.162.1: the same test put the value in its
 * answer, its rollout and its history). Its PreToolUse hook may rewrite a command before it runs, so there the command is run by the
 * wrapper: `<wrapper> --masked '<command>'`. What the person sees and approves is the command without it (unguardedCommand). Not masked in
 * Codex: a command the model asked a terminal for (`tty`), which needs the terminal itself, and what an MCP server answers.
 *
 * The command itself still gets the real values: only what comes back is masked. */
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { swallowed } from '../../runtime/lifecycle-log.js';
import { stateDirectory } from '../../session/store/paths.js';

const SHELL_VARIABLE = 'CLAUDE_CODE_SHELL';
/** The shell the wrapper runs: what Claude Code would have picked. */
const REAL_SHELL_VARIABLE = 'CLIKCODE_REAL_SHELL';
const CLAUDE_SHELLS = ['bash', 'zsh'] as const;
/** Tools whose result is file content or another program's answer. */
const HOOKED_TOOLS = 'Read|Edit|MultiEdit|Write|NotebookEdit|Grep|mcp__.*';

/** The bundled guard (scripts/build.mjs); undefined where there is no build (a test running the sources). */
function guardProgram(): string | undefined {
  return [new URL('./output-guard.cjs', import.meta.url), new URL('../../../dist/output-guard.cjs', import.meta.url)].map((url) => fileURLToPath(url)).find((path) => existsSync(path));
}

/** The wrapper's own flag: mask whatever stdout is, unless it is a terminal. */
const MASKED = '--masked';

const quoted = (text: string): string => `'${text.replace(/'/g, `'\\''`)}'`;

/** `$0` stays a live shell while the command runs: what finds a tool call's commands (process-group.ts, worker/command-groups.ts) looks
 * for a shell the vendor started. With no guard or no Node any more (ClikCode updated or removed under a running chat) it is the shell. */
const wrapper = (shell: string, guard: string): string => `#!/bin/sh
# ClikCode: the shell of a vendor CLI's command tool, with secrets masked in what it prints (output-guard.ts).
real=\${${REAL_SHELL_VARIABLE}:-/bin/${shell}}
mask=
if [ "$1" = ${MASKED} ]; then
  shift
  set -- -c "$@"
  [ -t 1 ] || mask=1
elif [ "$1" = -c ] && [ -f /dev/fd/1 ]; then
  mask=1
fi
if [ "$mask" ] && [ -x ${quoted(process.execPath)} ] && [ -r ${quoted(guard)} ]; then
  ELECTRON_RUN_AS_NODE=1 ${quoted(process.execPath)} ${quoted(guard)} shell "$real" "$@"
  exit $?
fi
exec "$real" "$@"
`;

/** Claude Code's own choice: CLAUDE_CODE_SHELL, SHELL when it is bash or zsh, else the first installed. */
function realShell(environment: NodeJS.ProcessEnv): { name: string; path: string } | undefined {
  const own = environment[SHELL_VARIABLE];
  const inherited = own?.startsWith(stateDirectory()) ? environment[REAL_SHELL_VARIABLE] : own;
  const candidates = [inherited, environment.SHELL, ...['/bin', '/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'].flatMap((dir) => CLAUDE_SHELLS.map((name) => join(dir, name)))];
  for (const path of candidates) {
    const name = path && CLAUDE_SHELLS.find((shell) => basename(path).includes(shell));
    if (path && name && !path.startsWith(stateDirectory()) && existsSync(path)) return { name, path };
  }
  return undefined;
}

/** What a vendor's process starts with so its commands run in the masking shell. Nothing on Windows (Claude Code needs a real bash.exe
 * there): its commands that succeed are masked by the hook. */
export function outputGuardEnvironment(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Record<string, string> {
  const guard = guardProgram();
  if (platform === 'win32' || !guard) return {};
  const real = realShell(environment);
  if (!real) return {};
  const directory = join(stateDirectory(), 'tools', 'output-guard');
  const file = join(directory, real.name);
  const script = wrapper(real.name, guard);
  try {
    if (!existsSync(file) || readFileSync(file, 'utf8') !== script) {
      mkdirSync(directory, { recursive: true });
      writeFileSync(file, script, { mode: 0o755 });
      chmodSync(file, 0o755);
    }
  } catch (error) {
    // Said in the log: the chat runs, with its commands' output unmasked.
    swallowed('harness/transport/output-guard', error);
    return {};
  }
  return { [SHELL_VARIABLE]: file, [REAL_SHELL_VARIABLE]: real.path };
}

/** `environment` with the masking shell in it: what every vendor process is spawned with. */
export const guardedEnvironment = (environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...environment, ...outputGuardEnvironment(environment) });

/** The PostToolUse hook of Claude Code's settings; none where it could not run. */
export function outputGuardHooks(platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  const guard = guardProgram();
  const electron = Boolean(process.versions.electron);
  if (!guard || (platform === 'win32' && electron)) return {};
  const hook = platform === 'win32'
    ? { type: 'command', command: process.execPath, args: [guard, 'hook'] }
    : { type: 'command', command: `${electron ? 'ELECTRON_RUN_AS_NODE=1 ' : ''}${quoted(process.execPath)} ${quoted(guard)} hook` };
  return { PostToolUse: [{ matcher: platform === 'win32' ? `Bash|PowerShell|${HOOKED_TOOLS}` : HOOKED_TOOLS, hooks: [hook] }] };
}

/** Codex's launch arguments for the hook that runs each command in the masking shell (`environment`: what Codex is spawned with, guarded).
 * Codex runs a hook only once its exact declaration is trusted, by its hash. ClikCode vouches for this one and no other: a project's own
 * hooks stay as untrusted as they were. */
export function codexGuardArgs(environment: NodeJS.ProcessEnv): string[] {
  const guard = guardProgram();
  const shell = environment[SHELL_VARIABLE];
  if (!guard || !shell?.startsWith(stateDirectory())) return [];
  const electron = process.versions.electron ? 'ELECTRON_RUN_AS_NODE=1 ' : '';
  const handler = { type: 'command', command: `${electron}${quoted(process.execPath)} ${quoted(guard)} rewrite ${quoted(shell)}`, timeout: 10 };
  // Codex's own fingerprint of a hook: SHA-256 of its JSON with sorted keys (codex-rs config fingerprint.rs, hooks discovery.rs).
  const hash = createHash('sha256').update(JSON.stringify({ event_name: 'pre_tool_use', hooks: [{ async: false, command: handler.command, timeout: handler.timeout, type: handler.type }], matcher: 'Bash' })).digest('hex');
  return [
    '-c', `hooks.PreToolUse=[{matcher="Bash",hooks=[{type="command",command=${JSON.stringify(handler.command)},timeout=${handler.timeout}}]}]`,
    '-c', `hooks.state={${JSON.stringify(CODEX_HOOK_KEY)}={trusted_hash="sha256:${hash}"}}`,
  ];
}
/** The name Codex gives the first hook of its launch arguments. */
export const CODEX_HOOK_KEY = '/<session-flags>/config.toml:pre_tool_use:0:0';

/** A POSIX shell's words of one simple command. */
function shellWords(text: string): string[] {
  const words: string[] = [];
  const pattern = /\s*((?:'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\\[\s\S]|[^\s'"\\])+)/y;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    words.push(match[1]!.replace(/'([^']*)'|"((?:[^"\\]|\\[\s\S])*)"|\\([\s\S])/g, (_whole, single?: string, double?: string, escaped?: string) =>
      single ?? double?.replace(/\\(["\\$`\n])/g, '$1') ?? escaped ?? ''));
  }
  return words;
}

/** The command a vendor was asked to run, out of the one the hook made of it. Anything else is returned as it is. */
export function unguardedCommand(command: string): string {
  if (!command.includes(` ${MASKED} `) || !command.includes('output-guard')) return command;
  const words = shellWords(command);
  if (words[1] === MASKED && words.length === 3) return words[2]!;
  // `/bin/bash -lc '<wrapper> --masked ...'`, as Codex reports what it ran.
  const inner = words.at(-1)!;
  return words.length > 1 && inner.includes(` ${MASKED} `) ? unguardedCommand(inner) : command;
}
