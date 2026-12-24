/** Where an installed harness can be, beyond the PATH ClikCode started with.
 *
 * A vendor installer adds its directory (~/.local/bin, %LOCALAPPDATA%\agy\bin)
 * to a shell profile, which a ClikCode already running -- or started by an
 * editor that read the profile before the install -- never sees. An npm
 * global prefix the user set for themselves (`prefix=~/.npm-global`) is on
 * their shell's PATH only, and a ClikCode started by a service (the ClikDeploy
 * agent's bridge) has none of it: the ACP agent installed there looked missing,
 * and every new worker ran `npm install` again before its first turn. And when
 * npm's global prefix is not writable, ClikCode installs into a prefix of its
 * own that no profile names at all. So all of these are appended to this
 * process's PATH: every lookup (binaryOnPath) and every spawn of a harness, and of what
 * that harness spawns in turn, then finds them. Appended, never prepended: a
 * binary the user put on PATH themselves still wins. */

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { AiHarnessInstallStep, AiHarnessInstaller } from '../../definition.js';
import { stateDirectory } from '../../../session/store/paths.js';
import { toolboxBinDir } from '../../../runtime/toolbox.js';

/** The npm prefix ClikCode installs into when the global one is not
 * writable: under ClikCode's own state directory, so it needs no sudo and
 * goes wherever CLIKCODE_HOME does. */
export function managedNpmPrefix(): string {
  return join(stateDirectory(), 'tools', 'npm');
}

/** Where `npm install --global --prefix <prefix>` puts executables: npm
 * writes the .cmd shims straight into the prefix on Windows. */
export function npmPrefixBinDir(prefix: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? prefix : join(prefix, 'bin');
}

/** The installer step for this OS, if the vendor ships one. */
export function installStepFor(installer: AiHarnessInstaller | undefined, platform: NodeJS.Platform = process.platform): AiHarnessInstallStep | undefined {
  return platform === 'win32' ? installer?.windows : installer?.posix;
}

/** `~/…` and `${NAME}/…` as a real path. Undefined when the variable is
 * unset: a directory that cannot be named is not searched. */
export function expandInstallDir(dir: string, env: NodeJS.ProcessEnv = process.env, home = homedir()): string | undefined {
  let unresolved = false;
  const expanded = dir.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    const value = env[name] ?? Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
    if (!value) unresolved = true;
    return value ?? '';
  });
  if (unresolved) return undefined;
  if (expanded === '~') return home;
  if (expanded.startsWith('~/')) return join(home, expanded.slice(2));
  return expanded;
}

/** The user's own `npm install --global` prefix, as npm resolves it: the
 * environment, else their npmrc, else (Windows) %APPDATA%\npm. Read rather
 * than asked of npm: this runs in every ClikCode process as it starts. */
export function userNpmPrefix(
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string } = {},
): string | undefined {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const setting = (name: string): string | undefined => Object.entries(env).find(([key]) => key.toLowerCase() === name)?.[1] || undefined;
  const fromEnv = setting('npm_config_prefix');
  if (fromEnv) return expandInstallDir(fromEnv, env, home);
  let npmrc = '';
  try { npmrc = readFileSync(expandInstallDir(setting('npm_config_userconfig') ?? '~/.npmrc', env, home) ?? '', 'utf8'); } catch { /* fail-open-ok: no npmrc sets no prefix. */ }
  const configured = [...npmrc.matchAll(/^[ \t]*prefix[ \t]*=[ \t]*(.+?)[ \t\r]*$/gm)].pop()?.[1]?.replace(/^(["'])(.*)\1$/, '$2');
  if (configured) return expandInstallDir(configured, env, home);
  const appData = (options.platform ?? process.platform) === 'win32' ? setting('appdata') : undefined;
  return appData ? join(appData, 'npm') : undefined;
}

interface InstallableHarness { installer?: AiHarnessInstaller }

/** Every directory a catalog harness can be installed into on this OS: the
 * vendors' own, the user's npm prefix, this Node's, then ClikCode's own. */
export function harnessInstallDirs(
  harnesses: readonly InstallableHarness[],
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string } = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const dirs = new Set<string>();
  for (const harness of harnesses) {
    for (const dir of installStepFor(harness.installer, platform)?.binDirs ?? []) {
      const expanded = expandInstallDir(dir, options.env, options.home);
      if (expanded) dirs.add(expanded);
    }
  }
  // The toolbox's curl/unzip/git (runtime/toolbox.ts) and, on Windows, the git
  // ClikCode's own install put beside it, which a vendor installer such as
  // Hermes's calls.
  if (platform === 'win32') dirs.add(join(options.home ?? homedir(), '.local', 'share', 'clikcode', 'git', 'cmd'));
  else dirs.add(toolboxBinDir());
  // npm's global prefix is the one set (environment, npmrc, %APPDATA%\npm), else Node's own, whose executables sit beside it -- never
  // both: with a prefix set, what sits beside Node is not npm's, and a scenario that sets its own prefix would reach the machine's.
  const userPrefix = userNpmPrefix(options);
  dirs.add(userPrefix ? npmPrefixBinDir(userPrefix, platform) : dirname(process.execPath));
  dirs.add(npmPrefixBinDir(managedNpmPrefix(), platform));
  return [...dirs];
}

function pathKey(env: NodeJS.ProcessEnv): string {
  return Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
}

/** `pathValue` with each of `dirs` not already on it appended. */
export function withPathDirs(pathValue: string, dirs: readonly string[], platform: NodeJS.Platform = process.platform): string {
  const separator = platform === 'win32' ? ';' : ':';
  const normalize = (dir: string): string => {
    const trimmed = dir.replace(/^"|"$/g, '').replace(/[\\/]+$/, '');
    return platform === 'win32' ? trimmed.toLowerCase() : trimmed;
  };
  const entries = pathValue ? pathValue.split(separator) : [];
  const present = new Set(entries.map(normalize));
  for (const dir of dirs) {
    if (!dir || present.has(normalize(dir))) continue;
    entries.push(dir);
    present.add(normalize(dir));
  }
  return entries.join(separator);
}

/** Append directories to this process's PATH (and so every child's). */
export function addToProcessPath(dirs: readonly string[], env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): void {
  const key = pathKey(env);
  env[key] = withPathDirs(env[key] ?? '', dirs, platform);
}

let augmented = false;

/** Once per process, when the catalog is first read: every directory a harness
 * can have been installed into goes on the end of PATH. */
export function augmentProcessPath(harnesses: readonly InstallableHarness[]): void {
  if (augmented) return;
  augmented = true;
  addToProcessPath(harnessInstallDirs(harnesses));
}
