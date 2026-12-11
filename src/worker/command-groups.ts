/** A cgroup for each command shell the worker can observe, inside its
 * conversation's scope. Stopping one ends its processes only.
 *
 * The worker's scope (own-scope.ts) is delegated to it. The worker, the
 * vendor and MCP servers live in `agent/`; each command in a `cmd-<pid>/` of
 * its own. A command is a shell the agent started -- a vendor's Bash tool,
 * ClikCode's own shell tool, a background shell -- moved there by the sweep
 * within a second of starting, with every process it had started by then;
 * whatever it starts afterwards is born there. Memory allocated before the
 * move stays charged to the old group, so resource-probes.ts reads process
 * PSS as well. A job a command detached (`setsid`, `nohup ... &`) whose shell
 * was gone before the sweep has left the shell's tree; it is known by what the
 * vendor marks its shell tool's processes with, and gets a group of its own.
 * Shells that exec or finish before the sweep otherwise are not grouped
 * and are never automatic stop candidates. Its group goes once empty.
 * Measured instead of guessed because guessing failed: 2026-10-13, a
 * guard summing per-process RSS over /proc trees stopped 70 agents' `sleep`s
 * while the memory sat in processes it could not see. */
import { mkdirSync, readdirSync, readFileSync, readlinkSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const AGENT_GROUP = 'agent';
export const COMMAND_GROUP = /^cmd-\d+$/;
const SHELLS = new Set(['bash', 'sh', 'dash', 'zsh', 'fish', 'ksh', 'mksh', 'busybox', 'cmd', 'powershell', 'pwsh']);
/** A shell that only starts an MCP server (`sh -c npx some-mcp`): agent machinery, not a command. */
const MCP = /(?:^|[\s/@_-])mcp(?:$|[\s/._-])|-mcp\b|\bmcp-/i;

/** Set by a vendor on what its shell tool runs, and not on its MCP servers: Claude Code, Codex. */
const SHELL_TOOL_MARKS = ['CLAUDE_CODE_CHILD_SESSION', 'CODEX_THREAD_ID'];
/** ClikCode's own long-lived processes, whoever started them. */
const OWN_SERVICE = /\b(?:session-worker|computer-host|local-model-supervisor)\b/;

export interface ProcInfo { pid: number; ppid: number; exe: string; command: string }
export type ProcReader = (pid: number) => ProcInfo | undefined;

export const readProc: ProcReader = (pid) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
    let exe = '';
    try { exe = readlinkSync(`/proc/${pid}/exe`).split('/').pop()!.replace(/ \(deleted\)$/, ''); } catch { /* fail-open-ok: a zombie has no exe, and is no shell */ }
    const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
    return { pid, ppid, exe, command };
  } catch { /* fallback-ok: a process or group gone mid-read reads as absent; the guard stops nothing it cannot read */ return undefined; }
};

export function readProcessEnv(pid: number): string | undefined {
  try { return readFileSync(`/proc/${pid}/environ`, 'utf8'); } catch { /* fallback-ok: a process or group gone mid-read reads as absent; the guard stops nothing it cannot read */ return undefined; }
}

export function groupPids(dir: string): number[] {
  try { return readFileSync(join(dir, 'cgroup.procs'), 'utf8').split('\n').filter(Boolean).map(Number); } catch { /* fallback-ok: a process or group gone mid-read reads as absent; the guard stops nothing it cannot read */ return []; }
}

/** Puts this process in the scope's agent group and lets the worker give each
 * command a group of its own. False when the scope cannot be divided (not
 * delegated, a systemd without it): its commands then stay in one group. */
export function divideScope(scopeDir: string, pid: number = process.pid): boolean {
  try {
    mkdirSync(join(scopeDir, AGENT_GROUP), { recursive: true });
    writeFileSync(join(scopeDir, AGENT_GROUP, 'cgroup.procs'), String(pid));
    // Enable only controllers actually delegated by the parent. Requiring a
    // missing optional controller would disable all command accounting.
    const available = readFileSync(join(scopeDir, 'cgroup.controllers'), 'utf8').trim().split(/\s+/);
    const controllers = ['memory', 'pids', 'cpu', 'io'].filter(controller => available.includes(controller));
    if (controllers.length) writeFileSync(join(scopeDir, 'cgroup.subtree_control'), controllers.map(controller => `+${controller}`).join(' '));
    return true;
  } catch { /* fallback-ok: the scope cannot be divided: its commands stay in one group (documented) */ return false; }
}

/** The commands among the agent group's processes: each shell whose parent is
 * not a shell (the agent's own process started it), with every process below it. */
export function findCommands(entries: readonly ProcInfo[]): { root: ProcInfo; pids: number[] }[] {
  const byPid = new Map(entries.map((entry) => [entry.pid, entry]));
  const commands: { root: ProcInfo; pids: number[] }[] = [];
  for (const entry of entries) {
    const parent = byPid.get(entry.ppid);
    if (!SHELLS.has(entry.exe) || (parent && SHELLS.has(parent.exe)) || MCP.test(entry.command)) continue;
    // An MCP server may itself launch a shell. Its work is agent machinery,
    // not a command the model asked to run.
    let ancestor = parent;
    let fromMcp = false;
    while (ancestor) {
      if (MCP.test(ancestor.command)) { fromMcp = true; break; }
      ancestor = byPid.get(ancestor.ppid);
    }
    if (fromMcp) continue;
    commands.push({ root: entry, pids: treeOf(entry, entries) });
  }
  return commands;
}

/** Jobs a command detached and left: in the agent's group, their parent not (it ended, and systemd took them over), and
 * marked by the vendor as its shell tool's. MEASURED 2026-12-10: `setsid nohup python3 - &` left its shell in under the
 * sweep's second, so it stayed in the agent's group, where nothing is ever read as a command; one such ran two days
 * and used about 50 CPU hours unseen. */
export function findDetached(entries: readonly ProcInfo[], readEnv: (pid: number) => string | undefined = readProcessEnv, own: NodeJS.ProcessEnv = process.env): { root: ProcInfo; pids: number[] }[] {
  // A worker itself started from a vendor's shell hands the mark to everything it starts: there it tells nothing.
  const marks = SHELL_TOOL_MARKS.filter((name) => own[name] === undefined);
  const pids = new Set(entries.map((entry) => entry.pid));
  const detached: { root: ProcInfo; pids: number[] }[] = [];
  for (const entry of entries) {
    if (pids.has(entry.ppid) || OWN_SERVICE.test(entry.command) || MCP.test(entry.command)) continue;
    const env = readEnv(entry.pid)?.split('\0');
    if (!env?.some((value) => marks.some((mark) => value.startsWith(`${mark}=`)))) continue;
    detached.push({ root: entry, pids: treeOf(entry, entries) });
  }
  return detached;
}

function treeOf(root: ProcInfo, entries: readonly ProcInfo[]): number[] {
  const tree = [root.pid];
  for (let i = 0; i < tree.length; i += 1) for (const entry of entries) if (entry.ppid === tree[i]) tree.push(entry.pid);
  return tree;
}

/** What the agent ran, as it wrote it: the shell's script without the
 * wrappers a vendor puts around it (`bash -c`, a shell snapshot, `eval '...'`). */
export function commandLabel(command: string): string {
  let text = command.replace(/^\S*\b(?:ba|z|da|k|mk)?sh\s+(?:-\w+\s+)*-c\s+/, '');
  text = text.replace(/^source\s+\S+\s*(?:2>\/dev\/null\s*)?(?:\|\|\s*true\s*)?&&\s*/, '');
  const evaled = /^(?:shopt[^&]*&&\s*)?eval\s+'((?:[^']|'\\'')*)'/.exec(text);
  if (evaled) text = evaled[1]!.replace(/'\\''/g, "'");
  text = text.replace(/\s*<\s*\/dev\/null\s*&&\s*pwd -P\s*>\|?\s*\S+\s*$/, '').trim();
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

const WRAPPER = /__grok_user_cmd|builtin read -r/;

/** The program the agent started, not the vendor's shell wrapper and not a
 * cgroup id. A child program wins; a remembered label covers a shell that
 * has already exited. */
export function bestLabel(root: ProcInfo | undefined, descendants: readonly ProcInfo[], remembered?: string): string {
  const program = descendants.find((entry) => !SHELLS.has(entry.exe) && entry.command && !MCP.test(entry.command));
  if (program) return commandLabel(program.command);
  const fromRoot = root ? commandLabel(root.command) : '';
  if (fromRoot && !WRAPPER.test(fromRoot)) return fromRoot;
  if (remembered && !WRAPPER.test(remembered)) return remembered;
  return '';
}

interface CommandSweep {
  /** What each command group's agent ran, by group name. */
  readonly labels: ReadonlyMap<string, string>;
  sweep(): void;
}

export function createCommandSweep(scopeDir: string, read: ProcReader = readProc): CommandSweep {
  const labels = new Map<string, string>();
  return {
    labels,
    sweep() {
      const entries = groupPids(join(scopeDir, AGENT_GROUP)).map(read).filter((entry): entry is ProcInfo => !!entry);
      for (const command of [...findCommands(entries), ...findDetached(entries)]) {
        const name = `cmd-${command.root.pid}`;
        try { mkdirSync(join(scopeDir, name), { recursive: true }); } catch { /* fallback-ok: the group cannot be made: this command stays in the agent group, retried next sweep */ continue; }
        for (const pid of command.pids) {
          try { writeFileSync(join(scopeDir, name, 'cgroup.procs'), String(pid)); } catch { /* fail-open-ok: it exited between listing and moving */ }
        }
        labels.set(name, commandLabel(command.root.command));
      }
      let groups: string[] = [];
      try { groups = readdirSync(scopeDir).filter((name) => COMMAND_GROUP.test(name)); } catch { /* fail-open-ok: the scope is going away with the worker */ }
      for (const name of groups) {
        if (!/^populated 0$/m.test(readFileSync(join(scopeDir, name, 'cgroup.events'), 'utf8'))) continue;
        try { rmdirSync(join(scopeDir, name)); labels.delete(name); } catch { /* fail-open-ok: a process arrived meanwhile; next sweep */ }
      }
    },
  };
}
