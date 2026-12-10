/** Which workspaces the user has said may run their own hooks.
 *
 * A project's `.claude/settings*.json` can declare commands that run on
 * every turn with no approval -- anyone who can put a file in a repository
 * could run code on this machine the moment it is opened. So, like Claude
 * Code's workspace trust, a project's hooks run only once the user has said
 * yes for that folder. The record lives in the state directory, which the
 * agent can neither read nor write (security.ts), so a model cannot trust a
 * workspace on the user's behalf. */
import { fallback, quiet } from '../runtime/lifecycle-log.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import { objectOrEmpty, updateJsonFile } from '../session/store/json-file.js';

const TRUST_FILE = 'trusted-workspaces.json';

/** The workspace's resolved real path: the key every per-workspace record in the state directory uses. */
export async function canonicalWorkspace(dir: string): Promise<string> {
  const absolute = path.resolve(dir);
  return fs.realpath(absolute).catch(fallback('agent/workspace-trust', absolute));
}

function trustedIn(raw: string | undefined): string[] {
  const workspaces = objectOrEmpty(raw).workspaces;
  return Array.isArray(workspaces) ? workspaces.filter((entry): entry is string => typeof entry === 'string') : [];
}

async function readTrusted(stateDir: string): Promise<string[]> {
  // fail-open-ok: no record (or an unreadable one) trusts nothing, the safe answer.
  return trustedIn(await fs.readFile(path.join(stateDir, TRUST_FILE), 'utf8').catch(quiet('agent/workspace-trust')));
}

/** True when `cwd` is a trusted folder or inside one. */
export async function isWorkspaceTrusted(stateDir: string, cwd: string): Promise<boolean> {
  const target = await canonicalWorkspace(cwd);
  return (await readTrusted(stateDir)).some((root) => {
    const relative = path.relative(root, target);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  });
}

export async function trustWorkspace(stateDir: string, cwd: string): Promise<void> {
  const target = await canonicalWorkspace(cwd);
  await updateJsonFile(path.join(stateDir, TRUST_FILE), (raw) => ({ workspaces: trustedIn(raw) }),
    ({ workspaces }) => workspaces.includes(target) ? undefined : { workspaces: [...workspaces, target] });
}
