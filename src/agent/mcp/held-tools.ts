/** What a chat's tool servers have already given it, kept for the chat's whole life.
 *
 * A harness lists a server's tools again whenever the server starts (a worker replaced for a newer build, a reconnect, a rebuilt
 * install) and drops any tool that listing leaves out ("no longer available"). The listing came out different for reasons that have
 * nothing to do with the chat: a platform release that moved a pin set, a turn key that expired between two turns so the machine's
 * sign-in answered instead, the platform unreachable for a moment, the computer tools loaded by a process that is gone. So the chat
 * remembers: a tool it was listed, loaded or used stays listed until the platform stops serving it to this chat.
 *
 * One small file per chat, `<state>/mcp-held/<chat>.json`, written under a lock and atomically (session/store/json-file.ts). */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { objectOrEmpty, updateJsonFile } from '../../session/store/json-file.js';
import { stateDirectory } from '../../session/store/paths.js';

type Json = Record<string, any>;

/** ClikDeploy's tools as this chat was last listed them by the platform. */
export interface HeldClikDeploy {
  /** The listing came from the key the chat was handed, not the machine's sign-in: only that key's answer replaces it. */
  keyed: boolean;
  /** The listing as given to the harness (definitions, `_meta` included), in order. */
  tools: Json[];
  /** Tools run through the dispatcher or by name, most recent last. */
  used: string[];
}

export interface HeldTools {
  /** The computer tools were loaded (load_computer_tools) or called by name: list them from the start. */
  computer?: true;
  clikdeploy?: HeldClikDeploy;
}

/** Chat ids are ClikCode's own; anything else never names a file. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** The most tools one chat remembers using beyond its listing. */
const MAX_USED = 32;

const pathFor = (chat: string): string | undefined => (SAFE_ID.test(chat) ? join(stateDirectory(), 'mcp-held', `${chat}.json`) : undefined);

export function readHeldTools(chat: string | undefined): HeldTools {
  const path = chat ? pathFor(chat) : undefined;
  if (!path) return {};
  try { return objectOrEmpty(readFileSync(path, 'utf8')) as HeldTools; } catch { /* fallback-ok: nothing held yet */ return {}; }
}

/** Change what the chat holds. `change` returns the new value, or undefined to leave it. A chat that cannot be named holds nothing. */
export async function holdTools(chat: string | undefined, change: (current: HeldTools) => HeldTools | undefined): Promise<void> {
  const path = chat ? pathFor(chat) : undefined;
  if (!path) return;
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(stateDirectory(), 'mcp-held'), { recursive: true, mode: 0o700 });
  await updateJsonFile<HeldTools>(path, (raw) => objectOrEmpty(raw) as HeldTools, change);
}

/** Add a used tool name, most recent last, bounded. */
export function withUsed(used: readonly string[], name: string): string[] {
  return [...used.filter((known) => known !== name), name].slice(-MAX_USED);
}
