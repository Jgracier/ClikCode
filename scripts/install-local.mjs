#!/usr/bin/env node
/** Installs the current build as the `clikcode` on PATH, apart from the checkout.
 *
 * `~/.local/bin/clikcode` used to point straight at this checkout's dist/index.js, so every
 * `pnpm run build` -- by anyone, for any reason -- was a new build to every running worker: they
 * retired and the next turn in each conversation started its agent and all its MCP servers cold
 * again. Measured 2026-10-18: 575 of 601 worker exits in a week were "replaced by a newer
 * ClikCode build". Now a build changes nothing that is running; this script is the one step that
 * does, and it only installs a build of the tip of origin/main (an install from an older base once
 * reverted another session's fixes).
 *
 *   node scripts/install-local.mjs           build, check, install
 *   node scripts/install-local.mjs --force   install whatever dist holds (still refused when HEAD is
 *                                            behind origin/main; --even-if-behind overrides that too)
 *
 * Layout: ~/.local/share/clikcode/release/{dist,package.json,source.json,node_modules -> deps/<tree>/node_modules}, swapped
 * in whole by a rename, and ~/.local/bin/clikcode -> release/dist/index.js.
 *
 * On Windows the same layout, with what Windows has in place of what it lacks: node_modules is a directory junction (no
 * privilege needed, unlike a symlink), and ~/.local/bin/clikcode.cmd is a launcher that runs this Node on release/dist/index.js. */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, lstatSync, readlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chunksToCarry, liveStarts } from './release-chunks.mjs';

const windows = process.platform === 'win32';
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const force = process.argv.includes('--force');
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();

// --force skips the clean-tip rules below, never this one. A build whose HEAD lacks commits that are
// already on origin/main takes their features out of every running ClikCode: on 2026-10-21 a --force
// install from a checkout 134 commits behind removed /remote, /machine and /update from the installed
// build, twice.
try { git('fetch', '-q', 'origin', 'main'); } catch { /* offline: judged by the last fetch */ }
const behind = Number(git('rev-list', '--count', 'HEAD..origin/main'));
if (behind > 0 && !process.argv.includes('--even-if-behind')) {
  console.error(`not installing: HEAD is ${behind} commit${behind === 1 ? '' : 's'} behind origin/main, so this build would remove what they added. Merge or rebase onto origin/main first (or pass --even-if-behind to install it anyway).`);
  process.exit(1);
}

if (!force) {
  const head = git('rev-parse', 'HEAD');
  const tip = git('rev-parse', 'origin/main');
  if (head !== tip) {
    console.error(`not installing: HEAD ${head.slice(0, 8)} is not origin/main ${tip.slice(0, 8)} (git pull first, or --force)`);
    process.exit(1);
  }
  const dirty = git('status', '--porcelain', '--', 'src', 'packages', 'scripts/build.mjs');
  if (dirty) {
    console.error(`not installing: uncommitted source changes would be in the build:\n${dirty}`);
    process.exit(1);
  }
  execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: repo, stdio: 'inherit' });
}

const dist = join(repo, 'dist');
for (const file of ['index.js', 'cli.js']) if (!existsSync(join(dist, file))) { console.error(`dist/${file} is missing`); process.exit(1); }

const share = join(homedir(), '.local', 'share', 'clikcode');
const release = join(share, 'release');
const deps = join(share, 'deps');

/** The install's own copy of the checkout's packages, one per installed package tree (npm's hidden lockfile names it): hard
 * links where the filesystem allows, so a copy costs no space until the checkout changes or is deleted. */
function ownedModules(from) {
  const lock = [join(from, '.package-lock.json'), join(repo, 'package-lock.json')].find(existsSync);
  const key = createHash('sha256').update(lock ? readFileSync(lock) : readdirSync(from).join('\n')).digest('hex').slice(0, 16);
  const target = join(deps, key, 'node_modules');
  if (existsSync(join(target, 'playwright-core', 'package.json'))) return target;
  const temp = join(deps, `${key}.${process.pid}`);
  rmSync(temp, { recursive: true, force: true });
  mkdirSync(temp, { recursive: true });
  try { execFileSync('cp', ['-al', from, join(temp, 'node_modules')], { stdio: 'ignore' }); }
  catch {
    rmSync(join(temp, 'node_modules'), { recursive: true, force: true });
    cpSync(from, join(temp, 'node_modules'), { recursive: true, verbatimSymlinks: true });
  }
  rmSync(join(deps, key), { recursive: true, force: true });
  renameSync(temp, join(deps, key));
  return target;
}

/** Package copies no install uses: all but this install's and the one before it (a process still running that build may
 * yet load a package it resolved there). Anything else in deps went with the old shared-folder fallback. */
function pruneModules(keep) {
  const kept = new Set(keep.filter(Boolean).map(path => dirname(path)));
  if (!existsSync(deps)) return;
  for (const name of readdirSync(deps)) if (!kept.has(join(deps, name))) rmSync(join(deps, name), { recursive: true, force: true });
}
const next = join(share, `release.${process.pid}`);
rmSync(next, { recursive: true, force: true });
mkdirSync(next, { recursive: true });
cpSync(dist, join(next, 'dist'), { recursive: true });
cpSync(join(repo, 'package.json'), join(next, 'package.json'));
// The bundle leaves npm packages external: they resolve through the release's node_modules. Those are the install's own
// copy, never a link into a checkout or worktree, which can be deleted under it: on 2026-12-01 an install from the worktree
// ck-voice-tools, removed later, left every new command unable to load playwright-core, and browser_use failed for hours as
// "Chrome could not start". A ClikCode Remote clone (share/src) stays linked: only its own installer replaces it.
const checkoutModules = realpathSync(join(repo, 'node_modules'));
const clone = join(share, 'src');
const inside = (child, parent) => { const path = relative(parent, child); return path !== '' && !path.startsWith('..') && !isAbsolute(path); };
const modules = existsSync(clone) && inside(checkoutModules, realpathSync(clone)) ? checkoutModules : ownedModules(checkoutModules);
symlinkSync(modules, join(next, 'node_modules'), 'junction');
// Which checkout built it, for /update's advice (self-update.ts detectInstall): the node_modules link no longer says.
writeFileSync(join(next, 'source.json'), `${JSON.stringify({ repo })}\n`);
execFileSync(process.execPath, [join(next, 'dist', 'index.js'), '--version'], { stdio: 'ignore' });
// The browser and every page tool load playwright-core only when used: an install that cannot is refused here, not found later.
execFileSync(process.execPath, ['--input-type=module', '-e', "await import('playwright-core')"], { cwd: join(next, 'dist'), stdio: 'ignore' });
const previousModules = (() => { try { return realpathSync(join(release, 'node_modules')); } catch { return undefined; } })();

// Chunks of earlier builds stay while a process that may still load one runs (release-chunks.mjs).
const bin = join(homedir(), '.local', 'bin', windows ? 'clikcode.cmd' : 'clikcode');
const carriedFile = join(release, 'carried-chunks.json');
if (existsSync(join(release, 'dist'))) {
  const isChunk = (name) => /^chunk-[A-Z0-9]+\.js$/.test(name);
  let left = {};
  try { left = JSON.parse(readFileSync(carriedFile, 'utf8')); } catch { /* none carried yet */ }
  const carry = chunksToCarry({
    previous: readdirSync(join(release, 'dist')).filter(isChunk),
    next: new Set(readdirSync(join(next, 'dist')).filter(isChunk)),
    left,
    starts: liveStarts([bin, release]),
  });
  for (const name of Object.keys(carry)) cpSync(join(release, 'dist', name), join(next, 'dist', name));
  writeFileSync(join(next, 'carried-chunks.json'), `${JSON.stringify(carry)}\n`);
}

const old = join(share, `release.old.${process.pid}`);
if (existsSync(release)) renameSync(release, old);
renameSync(next, release);
rmSync(old, { recursive: true, force: true });
pruneModules([modules, previousModules]);
for (const stale of readdirSync(share)) if (/^release\.(old\.)?\d+$/.test(stale)) rmSync(join(share, stale), { recursive: true, force: true });

const target = join(release, 'dist', 'index.js');
if (windows) {
  // The launcher names the Node that built this release (ClikCode Remote's own, or the one on PATH), by full path: a cmd.exe
  // that finds no `node` on its PATH (ssh sessions) still runs it. CRLF, as cmd.exe reads.
  const launcher = `@echo off\r\n"${process.execPath}" "${target}" %*\r\n`;
  mkdirSync(dirname(bin), { recursive: true });
  if (!existsSync(bin) || readFileSync(bin, 'utf8') !== launcher) writeFileSync(bin, launcher);
} else {
  const current = existsSync(bin) || lstatSync(bin, { throwIfNoEntry: false }) ? (lstatSync(bin).isSymbolicLink() ? readlinkSync(bin) : undefined) : undefined;
  if (current !== target) {
    mkdirSync(dirname(bin), { recursive: true });
    if (lstatSync(bin, { throwIfNoEntry: false })) unlinkSync(bin);
    symlinkSync(target, bin);
  }
  // The launcher's shebang is `#!/usr/bin/env node`, and installing a harness runs `npm`. When the Node that built this release is
  // ClikCode's own (installed under share/node because the machine had none usable), a shell that finds `clikcode` on PATH (an ssh
  // session) finds neither: so node, npm and npx are linked beside the launcher, where `clikcode` already is. A link there that is
  // not ours is left alone.
  const ownNode = join(share, 'node') + sep;
  if (process.execPath.startsWith(ownNode)) {
    for (const name of ['node', 'npm', 'npx']) {
      const source = join(dirname(process.execPath), name);
      const link = join(dirname(bin), name);
      const have = lstatSync(link, { throwIfNoEntry: false });
      const ours = have?.isSymbolicLink() && readlinkSync(link).startsWith(ownNode);
      if (have && !ours) continue;
      if (have) unlinkSync(link);
      symlinkSync(source, link);
    }
  }
}
console.log(`installed ${git('rev-parse', '--short', 'HEAD')} -> ${target}`);
