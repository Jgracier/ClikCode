/** The OS sandbox around the bash tool's commands, after Claude Code
 * (bubblewrap / Seatbelt) and Codex (workspace-write). `workspace` lets a
 * command READ everything and reach the network, and WRITE only the
 * workspace, the temp dir and the caches builds and installs use. On by
 * default; `off` is the user's explicit choice. It never blocks work: a
 * missing sandbox binary runs the command unsandboxed with one notice a
 * session, and the model may run one command with `sandbox: false`, under
 * the session's own permission mode. The argv builders are pure. */
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stateDirectory } from '../session/store/paths.js';

export type SandboxMode = 'off' | 'workspace';

/** A session's stored setting: unset (and any legacy value) is the default,
 * `workspace`; only an explicit `off` turns it off. */
export function sessionSandboxMode(value: unknown): SandboxMode {
  return value === 'off' ? 'off' : 'workspace';
}

/** `on` is what /sandbox takes; `workspace` is the mode's name. */
export function parseSandboxMode(value: string): SandboxMode | undefined {
  const word = value.trim().toLowerCase();
  if (word === 'on' || word === 'workspace') return 'workspace';
  if (word === 'off') return 'off';
  return undefined;
}

/** One line for /sandbox and its confirmation. */
export function sandboxModeText(mode: SandboxMode): string {
  return mode === 'workspace'
    ? 'Sandbox on · shell commands write only the workspace, the temp dir and tool caches; they read everything except ClikCode\'s stored sign-ins and secrets, and keep the network'
    : 'Sandbox off · shell commands run with your full permissions';
}

/** Under home: the package-manager and toolchain caches an install or a
 * build writes. Read-only caches would fail most real work. Binaries
 * (~/.local/bin) and config (~/.gitconfig, ~/.config) stay readable, not
 * writable: changing them is what `sandbox: false` is for. The docker CLI
 * needs no entry: connecting to its socket is not a file write; only buildx
 * keeps state under ~/.docker. */
const HOME_CACHE_DIRS = [
  '.cache', '.npm', '.pnpm-store', '.local/share/pnpm', '.local/share/uv', '.local/state', '.yarn', '.bun', '.deno',
  '.cargo', '.rustup', 'go', '.gradle', '.m2', '.ivy2', '.sbt', '.nuget', '.dotnet', '.composer', '.gem', '.bundle',
  '.node-gyp', '.pub-cache', '.cabal', '.stack', '.docker/buildx', 'Library/Caches',
];
/** Variables that move those caches somewhere else. */
const CACHE_ENV_VARS = [
  'TMPDIR', 'XDG_CACHE_HOME', 'npm_config_cache', 'PNPM_HOME', 'CARGO_HOME', 'RUSTUP_HOME', 'GOPATH', 'GOMODCACHE', 'GOCACHE',
  'GRADLE_USER_HOME', 'PIP_CACHE_DIR', 'UV_CACHE_DIR', 'YARN_CACHE_FOLDER', 'BUN_INSTALL', 'DENO_DIR',
];

interface WritableInput {
  cwd: string;
  addDirs: readonly string[];
  homeDir: string;
  tmpDir: string;
  env: Readonly<Record<string, string | undefined>>;
  /** The platform's own per-user temp and cache dirs, wherever TMPDIR points
   * (macOS: `getconf DARWIN_USER_TEMP_DIR` / `DARWIN_USER_CACHE_DIR`). */
  platformDirs?: readonly string[];
}

/** Every directory a sandboxed command may write, absolute and deduplicated.
 * Pure: the caller resolves symlinks (Seatbelt matches real paths). */
export function sandboxWritableDirs(input: WritableInput): string[] {
  const dirs = [
    input.cwd, ...input.addDirs, input.tmpDir, '/tmp', ...(input.platformDirs ?? []),
    ...HOME_CACHE_DIRS.map((dir) => path.join(input.homeDir, dir)),
    ...CACHE_ENV_VARS.flatMap((name) => { const value = input.env[name]; return value && path.isAbsolute(value) ? [value] : []; }),
  ];
  return [...new Set(dirs.map((dir) => path.resolve(dir)))];
}

/** What a sandboxed command must never read: ClikCode's own stored sign-ins and secrets. A shell command a model runs can be steered by
 * text it read (a web page, an email, a repo), and with the network open anything it can read it can send. ClikCode's own tools read these
 * outside the sandbox, so hiding them costs a command nothing it should need. */
interface HiddenPaths { dirs: string[]; files: string[] }
export function sandboxHiddenPaths(stateDir: string): HiddenPaths {
  return {
    dirs: ['profiles', 'computer', 'mcp-oauth'].map((name) => path.join(stateDir, name)),
    files: ['api-key', 'secrets.json'].map((name) => path.join(stateDir, name)),
  };
}

interface Invocation { file: string; args: string[] }

/** The system's ssh drop-in directory. The sandbox's user namespace maps only the caller's own uid, so every
 * root-owned file reads as owned by `nobody`, and ssh refuses an included config it does not trust
 * ("Bad owner or permissions on /etc/ssh/ssh_config.d/..."): every `ssh`, `scp`, `git` over ssh and
 * `tailscale ssh` then failed inside the sandbox. An empty private directory has no such file to refuse, and
 * the system's own ssh_config still applies; what is lost is only the distribution's drop-ins (on Ubuntu, the
 * systemd `vsock/` and `unix/` host proxies). */
const SSH_CONFIG_DROPINS = '/etc/ssh/ssh_config.d';

function maskedDirs(request: WrapRequest): string[] {
  return request.exists?.(SSH_CONFIG_DROPINS) ? [SSH_CONFIG_DROPINS] : [];
}

/** bwrap: the whole filesystem read-only, the writable dirs bound back
 * read-write (`--bind-try`: a cache that does not exist is skipped, not an
 * error), a private /dev and /proc. `masked` directories are replaced by an
 * empty private one: see SSH_CONFIG_DROPINS. No --new-session and no pid namespace:
 * the command stays in the process group a timeout or cancel signals. */
export function bwrapInvocation(command: Invocation, writable: readonly string[], cwd: string, masked: readonly string[] = [], readOnly: readonly string[] = [], hidden: HiddenPaths = { dirs: [], files: [] }): Invocation {
  return {
    file: 'bwrap',
    args: [
      '--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc',
      ...masked.flatMap((dir) => ['--tmpfs', dir]),
      ...writable.flatMap((dir) => ['--bind-try', dir, dir]),
      ...readOnly.flatMap((entry) => ['--ro-bind-try', entry, entry]),
      // Last, so a writable or read-only bind above can never put a secret back in view.
      ...hidden.dirs.flatMap((dir) => ['--tmpfs', dir]),
      ...hidden.files.flatMap((file) => ['--ro-bind', '/dev/null', file]),
      '--die-with-parent', '--chdir', cwd, '--', command.file, ...command.args,
    ],
  };
}

/** Seatbelt: everything allowed but file writes, which go only to the
 * writable dirs and /dev (null, tty, fds). Paths travel as -D parameters, so
 * none has to be quoted into the profile text. */
export function seatbeltProfile(writableCount: number, hiddenDirs = 0, hiddenFiles = 0): string {
  const allowed = Array.from({ length: writableCount }, (_, index) => ` (subpath (param "W${index}"))`).join('');
  const dirs = Array.from({ length: hiddenDirs }, (_, index) => ` (subpath (param "HD${index}"))`).join('');
  const files = Array.from({ length: hiddenFiles }, (_, index) => ` (literal (param "HF${index}"))`).join('');
  const hide = hiddenDirs + hiddenFiles ? `(deny file-read* file-write*${dirs}${files})\n` : '';
  return `(version 1)\n(allow default)\n(deny file-write*)\n(allow file-write* (subpath "/dev")${allowed})\n${hide}`;
}

export function sandboxExecInvocation(command: Invocation, writable: readonly string[], hidden: HiddenPaths = { dirs: [], files: [] }): Invocation {
  return {
    file: '/usr/bin/sandbox-exec',
    args: ['-p', seatbeltProfile(writable.length, hidden.dirs.length, hidden.files.length), ...writable.flatMap((dir, index) => ['-D', `W${index}=${dir}`]), ...hidden.dirs.flatMap((dir, index) => ['-D', `HD${index}=${dir}`]), ...hidden.files.flatMap((file, index) => ['-D', `HF${index}=${file}`]), command.file, ...command.args],
  };
}

interface WrapRequest {
  mode: SandboxMode;
  platform: NodeJS.Platform;
  command: Invocation;
  writable: readonly string[];
  cwd: string;
  /** Whether a sandbox binary is installed (an injected lookup, for tests). */
  available(binary: string): boolean;
  /** Whether a path exists on this machine (an injected lookup, for tests); absent: nothing is masked. */
  exists?(path: string): boolean;
  /** Paths inside a writable dir that stay read-only (bwrap only): see linkedWorktreeGit. */
  readOnly?: readonly string[];
  /** ClikCode's stored secrets, hidden from the command: see sandboxHiddenPaths. Only paths that exist are hidden. */
  hidden?: HiddenPaths;
}

type SandboxWrap =
  | { sandboxed: true; invocation: Invocation }
  | { sandboxed: false; invocation: Invocation; missing?: string };

/** The command as it should be spawned. `missing` names the sandbox tool
 * that was wanted and is not there: the caller says so once and runs the
 * command as it is. */
/** The hidden paths that exist (bwrap cannot mount over a path that is not there). */
function presentHidden(request: WrapRequest): HiddenPaths {
  const hidden = request.hidden ?? { dirs: [], files: [] };
  const exists = request.exists ?? (() => false);
  return { dirs: hidden.dirs.filter(exists), files: hidden.files.filter(exists) };
}

export function wrapForSandbox(request: WrapRequest): SandboxWrap {
  if (request.mode !== 'workspace') return { sandboxed: false, invocation: request.command };
  if (request.platform === 'linux') {
    return request.available('bwrap')
      ? { sandboxed: true, invocation: bwrapInvocation(request.command, request.writable, request.cwd, maskedDirs(request), request.readOnly, presentHidden(request)) }
      : { sandboxed: false, invocation: request.command, missing: 'bubblewrap (bwrap)' };
  }
  if (request.platform === 'darwin') {
    return request.available('/usr/bin/sandbox-exec')
      ? { sandboxed: true, invocation: sandboxExecInvocation(request.command, request.writable, presentHidden(request)) }
      : { sandboxed: false, invocation: request.command, missing: 'sandbox-exec' };
  }
  return { sandboxed: false, invocation: request.command, missing: `a sandbox for ${request.platform}` };
}

export function sandboxMissingNotice(missing: string): string {
  return `[sandbox: ${missing} is not installed or cannot run here, so commands in this session run unsandboxed]`;
}

export const SANDBOX_DENIAL_HINT = "[sandbox: this looks like the workspace sandbox refusing a write outside the workspace (it may write only the workspace, the temp dir and tool caches). If the command genuinely needs that write, run it again with sandbox: false; the session's permission mode still applies.]";

const DENIAL = /Read-only file system|EROFS|Operation not permitted|EPERM/;
/** Absolute paths named on a line, quoted or not. */
const PATHS = /(?:^|[\s'"`‘’:(])(\/[^\s'"`‘’:)]+)/g;

function inside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/** A one-line hint when a sandboxed command's failure reads like the sandbox
 * refusing a write: a denial message that does not name a path the sandbox
 * lets it write. Undefined for anything else. */
export function sandboxDenialHint(output: string, writable: readonly string[]): string | undefined {
  const denied = output.split('\n').some((line) => {
    if (!DENIAL.test(line)) return false;
    const named = [...line.matchAll(PATHS)].map((match) => match[1]!);
    return !named.length || named.some((entry) => !writable.some((root) => inside(entry, root)));
  });
  return denied ? SANDBOX_DENIAL_HINT : undefined;
}

// ── impure helpers for the bash tool ─────────────────────────────────────────

function onPath(binary: string): boolean {
  const candidates = path.isAbsolute(binary) ? [binary] : (process.env.PATH ?? '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, binary));
  return candidates.some((candidate) => { try { accessSync(candidate, constants.X_OK); return true; } catch { /* fallback-ok: not executable here: the next candidate is tried */ return false; } });
}

/** bwrap can be installed and still unable to run: no user namespaces in a
 * container, or a distro policy against them. Tried once a process, so such
 * a machine gets the notice instead of every command failing. */
let bwrapRuns: boolean | undefined;
function sandboxAvailable(binary: string): boolean {
  if (!onPath(binary)) return false;
  if (binary !== 'bwrap') return true;
  bwrapRuns ??= spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--', '/bin/true'], { stdio: 'ignore', timeout: 5000 }).status === 0;
  return bwrapRuns;
}

/** The real path of `dir`: Seatbelt matches resolved paths (macOS /tmp and
 * /var are links into /private). A dir that does not exist yet (a cache made
 * by the first install) resolves through its nearest existing ancestor, so a
 * home reached through a link still matches. */
function realOrSame(dir: string): string {
  const missing: string[] = [];
  for (let at = dir; ; at = path.dirname(at)) {
    try { return path.join(realpathSync.native(at), ...missing.reverse()); } catch { /* fail-open-ok: go up */ }
    if (path.dirname(at) === at) return dir;
    missing.push(path.basename(at));
  }
}

/** macOS gives every user a temp dir and a cache dir under /var/folders that
 * its tools use whether or not TMPDIR is set: mktemp and confstr-based temp
 * files fall back to the first (a shell over ssh has no TMPDIR), and clang's
 * module cache, swift and xcrun write the second. Asked once a process. */
let darwinDirs: string[] | undefined;
function platformDirs(): string[] {
  if (process.platform !== 'darwin') return [];
  darwinDirs ??= ['DARWIN_USER_TEMP_DIR', 'DARWIN_USER_CACHE_DIR'].flatMap((name) => {
    const result = spawnSync('/usr/bin/getconf', [name], { encoding: 'utf8', timeout: 5000 });
    const dir = result.status === 0 ? result.stdout.trim() : '';
    return dir && path.isAbsolute(dir) ? [dir] : [];
  });
  return darwinDirs;
}

/** A linked worktree's git dir (<repo>/.git/worktrees/<name>) and the repo's shared git dir lie outside the
 * worktree root, so under the read-only root `git commit`, `git fetch` and `git apply --3way` failed. For a cwd
 * in a linked worktree both are made writable (HEAD, index and FETCH_HEAD live in the first; objects, refs and
 * packed-refs lock files in the second), but the shared `config` and `hooks` stay read-only, so a sandboxed
 * command cannot plant a hook or rewrite config that later runs unsandboxed. A plain repo (git dir == common
 * dir, inside the workspace) and a non-repo yield nothing. */
function linkedWorktreeGit(cwd: string): { writable: string[]; readOnly: string[] } {
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { cwd, encoding: 'utf8', timeout: 5000 });
  if (result.status !== 0) return { writable: [], readOnly: [] };
  const [gitDir, common] = result.stdout.trim().split('\n');
  if (!gitDir || !common || gitDir === common) return { writable: [], readOnly: [] };
  return { writable: [gitDir, common], readOnly: [path.join(common, 'hooks'), path.join(common, 'config')] };
}

/** wrapForSandbox with this machine's facts filled in. `writable` is every
 * dir as named and as resolved, for the denial hint: a message names a path
 * the way the command spelled it (/tmp/x, not /private/tmp/x). */
export function sandboxCommand(mode: SandboxMode, command: Invocation, scope: { cwd: string; addDirs: readonly string[]; homeDir: string }): SandboxWrap & { writable: string[] } {
  const git = mode === 'workspace' ? linkedWorktreeGit(scope.cwd) : { writable: [], readOnly: [] };
  const named = sandboxWritableDirs({ ...scope, addDirs: [...scope.addDirs, ...git.writable], tmpDir: os.tmpdir(), env: process.env, platformDirs: platformDirs() });
  const resolved = [...new Set(named.map(realOrSame))];
  return { ...wrapForSandbox({ mode, platform: process.platform, command, writable: resolved, cwd: scope.cwd, available: sandboxAvailable, exists: existsSync, readOnly: git.readOnly.map(realOrSame), hidden: sandboxHiddenPaths(realOrSame(stateDirectory())) }), writable: [...new Set([...resolved, ...named])] };
}
