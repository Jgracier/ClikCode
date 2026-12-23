/** A coding subagent's own git worktree: a fresh checkout of HEAD on a new
 * branch, so several agents can edit at once without touching each other or
 * the user's working tree.
 *
 * It lives in a unique directory under the system temp dir (writes inside
 * .git are refused to the agent) and only while the agent runs: on finish
 * its work is committed to its branch, the checkout is removed, and the
 * branch stays only if it holds a change. */
import { fallback, swallowed } from '../runtime/lifecycle-log.js';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export interface AgentWorktree {
  /** The checkout's root. */
  root: string;
  /** Where the agent works: the same subdirectory of the checkout as the parent's cwd. */
  cwd: string;
  branch: string;
  /** The commit the branch started from. */
  base: string;
  /** The repository's own work tree, where git runs once the checkout is gone. */
  repo: string;
  /** Whether the parent's dependency install was safe to reuse. */
  /** Older persisted worktree records predate dependency provisioning. */
  dependencies?: 'shared' | 'separate';
}

/** Inputs that define a repo-root JavaScript dependency install. Only share
 * node_modules when the fresh checkout and parent have exactly the same inputs. */
const DEPENDENCY_INPUTS = [
  'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc',
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'bun.lock', 'bun.lockb',
] as const;

async function equalFile(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([
    fs.readFile(a).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : Promise.reject(error)),
    fs.readFile(b).catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? null : Promise.reject(error)),
  ]);
  if (left === null || right === null) return left === right;
  return left.equals(right);
}

async function shareDependencies(repo: string, root: string): Promise<boolean> {
  const source = path.join(repo, 'node_modules');
  const target = path.join(root, 'node_modules');
  const installed = await fs.stat(source).then((info) => info.isDirectory(), fallback('agent/worktree', false));
  if (!installed || !await fs.stat(path.join(repo, 'package.json')).then(() => true, fallback('agent/worktree', false))) return false;
  for (const file of DEPENDENCY_INPUTS) {
    if (!await equalFile(path.join(repo, file), path.join(root, file))) return false;
  }
  try {
    await fs.symlink(await fs.realpath(source), target, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch (error) {
    swallowed('agent/worktree', error);
    // Sharing is an optimization. A permission or filesystem limitation leaves
    // a clean worktree where the agent can install its own dependencies.
    return false;
  }
}

function git(args: readonly string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', [...args], {
      cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr).trim() || error.message));
      else resolve(String(stdout));
    });
  });
}

/** Whether cwd is inside a git work tree with at least one commit. */
export async function canCreateAgentWorktree(cwd: string): Promise<boolean> {
  return git(['rev-parse', '--verify', 'HEAD^{commit}'], cwd).then(() => true, () => false); // fallback-ok: probe: git's failing exit is the answer (no repo, no commit)
}

/** Repositories (with a commit) among a directory's immediate children: what a session rooted in a folder
 * of repositories can name as `repo`. Bounded: a huge folder is not scanned whole. */
async function findChildRepositories(parent: string, limit = 12): Promise<string[]> {
  let names: string[];
  try {
    names = (await fs.readdir(parent, { withFileTypes: true })).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).map((entry) => entry.name).sort();
  } catch {
    // fail-open-ok: an unreadable directory has no repositories to suggest.
    return [];
  }
  const found: string[] = [];
  for (const name of names.slice(0, 400)) {
    const dir = path.join(parent, name);
    if (!await fs.stat(path.join(dir, '.git')).then(() => true, () => false)) continue; // fallback-ok: display: a suggestion list
    if (await canCreateAgentWorktree(dir)) found.push(dir);
    if (found.length >= limit) break;
  }
  return found;
}

/** Why a worktree cannot be made from `dir`, and what to do about it. */
export async function noWorktreeMessage(dir: string, explicit: boolean): Promise<string> {
  const inRepo = await git(['rev-parse', '--show-toplevel'], dir).then((top) => top.trim(), () => undefined); // fallback-ok: probe: git's failing exit is the answer
  const why = explicit
    ? `${dir} is not inside a git repository with a commit`
    : inRepo ? `${dir} is in a git repository (${inRepo}) that has no commits yet`
      : `${dir} is not inside a git repository`;
  // A folder of repositories: name the ones in it, since one of them is most likely what was meant.
  const children = inRepo ? [] : await findChildRepositories(dir);
  const within = children.length ? ` Repositories in ${dir}: ${children.map((child) => path.basename(child)).join(', ')}; pass the one the task is about as repo.` : '';
  return `Git worktree isolation requires the intended repository with a commit, and ${why}.${within} Pass that repository as repo, or omit isolation to use the current directory. Background execution does not require Git. Do not choose an unrelated repository just to create a worktree.`;
}

/** Undefined when cwd is not inside a git work tree with at least one commit. */
export async function createAgentWorktree(cwd: string, label = 'agent'): Promise<AgentWorktree | undefined> {
  let top: string;
  let base: string;
  try {
    top = (await git(['rev-parse', '--show-toplevel'], cwd)).trim();
    base = (await git(['rev-parse', '--verify', 'HEAD^{commit}'], cwd)).trim();
  } catch { /* fallback-ok: not a git work tree with a commit: no worktree, as documented */
    return undefined;
  }
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'agent';
  const name = `${slug}-${randomUUID().slice(0, 8)}`;
  const branch = `clikcode/${name}`;
  const holder = await fs.mkdtemp(path.join(os.tmpdir(), 'clikcode-agent-'));
  const root = path.join(holder, path.basename(top) || 'repo');
  try {
    await git(['worktree', 'add', '-q', '-b', branch, root, base], top);
  } catch (error) {
    await fs.rm(holder, { recursive: true, force: true });
    throw error;
  }
  const relative = path.relative(await fs.realpath(top), await fs.realpath(path.resolve(cwd)));
  // An untracked subdirectory is not in the checkout; the agent still starts there.
  const agentCwd = path.join(root, relative);
  await fs.mkdir(agentCwd, { recursive: true });
  const dependencies = await shareDependencies(top, root) ? 'shared' : 'separate';
  return { root, cwd: agentCwd, branch, base, repo: top, dependencies };
}

/** Commits what the agent left uncommitted onto its branch, removes the
 * checkout, and says where the work is. A branch with no change goes too. */
export async function finishAgentWorktree(worktree: AgentWorktree, message: string): Promise<string> {
  const { root, branch, base } = worktree;
  try {
    if ((await git(['status', '--porcelain'], root)).trim()) {
      await git(['add', '-A'], root);
      // A scratch branch: the repository's hooks are for the user's own commits.
      await git(['commit', '--no-verify', '-q', '-m', message], root).catch(async () => {
        // No identity configured: still a commit, clearly the agent's.
        await git(['-c', 'user.name=ClikCode agent', '-c', 'user.email=agent@clikcode.invalid', 'commit', '--no-verify', '-q', '-m', message], root);
      });
    }
    const commits = (await git(['log', '--oneline', `${base}..HEAD`], root)).trim();
    const stat = commits ? (await git(['diff', '--stat', `${base}..HEAD`], root)).trim() : '';
    await removeAgentWorktree(worktree, !commits);
    if (!commits) return '[Worktree: no changes were made; its worktree and branch were removed.]';
    const short = base.slice(0, 12);
    return [
      `[Worktree: the changes are on branch ${branch} (from ${short}), not in this working tree.`,
      `Commits:\n${commits}`,
      `Diff summary:\n${stat}`,
      `Review with \`git diff ${short}..${branch}\`; bring them in with \`git merge ${branch}\` or cherry-pick; discard with \`git branch -D ${branch}\`.]`,
    ].join('\n');
  } catch (error) {
    return `[Worktree ${root} on branch ${branch} was left as is: ${error instanceof Error ? error.message : String(error)}]`;
  }
}

async function removeAgentWorktree(worktree: AgentWorktree, deleteBranch: boolean): Promise<void> {
  await git(['worktree', 'remove', '--force', worktree.root], worktree.repo);
  await fs.rm(path.dirname(worktree.root), { recursive: true, force: true });
  if (deleteBranch) await git(['branch', '-D', worktree.branch], worktree.repo);
}
