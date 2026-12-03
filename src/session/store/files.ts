/** Writing a file so that a crash cannot leave a half-written one, into a
 * directory only this user can read. */

import { quiet } from '../../runtime/lifecycle-log.js';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const hardenedDirectories = new Set<string>();

/** Creates the directory 0700 and also repairs the mode of one that already
 * existed: `mkdir`'s mode is ignored for an existing directory, which is how a
 * state directory created by an older build or by hand stayed world-readable. */
export async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (hardenedDirectories.has(directory)) return;
  await chmod(directory, 0o700).catch(quiet('session/store/files'));
  hardenedDirectories.add(directory);
}

/** Whose directory a file is written into, which decides what may be done to it.
 * - `private` (the default): ClikCode's own; created 0700, and an existing one's mode repaired.
 * - `vendor`: a vendor's (~/.claude, an account profile); created 0700 when missing, an existing one left as it is.
 * - `user`: the user's project; created with the default mode, never changed. */
type WriteDirectory = 'private' | 'vendor' | 'user';

interface AtomicWriteOptions {
  /** `false` skips the two fsyncs (file and directory) and keeps the rename: readers still never
   * see a torn file, and a crash can only lose this last write. For data that is rewritten every
   * few hundred ms, a cache, or a file the user's agent edits. Measured 2026-10-18 on this machine:
   * 70-700 ms per fsync under disk load, taken while every other window waited on the state lock. */
  durable?: boolean;
  /** The file's permission bits, set exactly. Unset: 0600, or 0644 less the umask in a `user` directory. */
  mode?: number;
  directory?: WriteDirectory;
}

/** Temp file, fsync, rename, then fsync of the directory. Without the first
 * fsync a power loss shortly after the rename can leave a zero-length file
 * under the final name on some filesystems; without the last, the rename
 * itself may not have reached the disk. The temporary's name is unique, so
 * two writers of one path never share one. */
export async function atomicWriteFile(path: string, data: string | Uint8Array, options: AtomicWriteOptions = {}): Promise<void> {
  const durable = options.durable !== false;
  const kind = options.directory ?? 'private';
  const directory = dirname(path);
  if (kind === 'private') await ensurePrivateDirectory(directory);
  else await mkdir(directory, { recursive: true, ...(kind === 'vendor' ? { mode: 0o700 } : {}) });
  const unique = `${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  // Outside ClikCode's own directory the temporary is a dotfile: a project's
  // file watcher or a vendor listing its sessions does not take it for one.
  const temporary = kind === 'private' ? `${path}.${unique}` : join(directory, `.${basename(path)}.${unique}`);
  let renamed = false;
  try {
    const handle = await open(temporary, 'wx', options.mode ?? (kind === 'user' ? 0o644 : 0o600));
    try {
      await handle.writeFile(data);
      // The create mode passes through the umask; an exact mode is set exactly.
      if (options.mode !== undefined) await handle.chmod(options.mode);
      if (durable) await handle.sync();
    } finally {
      await handle.close();
    }
    await replaceWith(temporary, path);
    renamed = true;
  } finally {
    if (!renamed) await unlink(temporary).catch(quiet('session/store/files'));
  }
  if (durable) await syncDirectory(directory);
}

/** How long a Windows rename waits out a reader holding the target open. */
const REPLACE_TRIES_MS = [10, 30, 60, 120, 250, 500];

/** Renames `temporary` over `path`. On Windows a rename onto a file another
 * process has open (another window reading it, an antivirus scan) fails with
 * EPERM/EACCES/EBUSY for as long as that handle lives -- milliseconds -- and
 * the write was lost. It is tried again for about a second. */
export async function replaceWith(temporary: string, path: string, platform: NodeJS.Platform = process.platform, rename_ = rename): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try { await rename_(temporary, path); return; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const busy = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (platform !== 'win32' || !busy || attempt >= REPLACE_TRIES_MS.length) throw error;
      await new Promise((resolve) => { setTimeout(resolve, REPLACE_TRIES_MS[attempt]); });
    }
  }
}

/** Windows cannot open a directory to sync it, and does not need to. */
async function syncDirectory(directory: string): Promise<void> {
  if (process.platform === 'win32') return;
  const handle = await open(directory, 'r').catch(quiet('session/store/files'));
  if (!handle) return;
  try { await handle.sync(); } catch { /* fail-open-ok: some filesystems refuse a directory fsync; the file itself is synced */ } finally { await handle.close(); }
}
