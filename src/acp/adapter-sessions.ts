import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { atomicWriteFile, ensurePrivateDirectory } from '../session/store/files.js';
import { stateDirectory } from '../session/store/paths.js';
import { withFileLock } from '../session/store/locks.js';

export const ACP_SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface AdapterSessionRecord {
  cwd: string;
  nativeId?: string;
  used: boolean;
}

/** The vendor owns the transcript. Keep only the binding needed to resume it.
 * The profile is part of the namespace, since vendor session IDs can overlap. */
export function adapterSessions(harness: { command: string; profileEnv?: string; nativeStateDir?: string }) {
  const profile = resolve((harness.profileEnv && process.env[harness.profileEnv]) || homedir());
  const key = createHash('sha256').update(JSON.stringify([harness.command, profile, process.env.XDG_DATA_HOME, harness.nativeStateDir])).digest('hex');
  const root = join(stateDirectory(), 'acp-threads', key);
  const directory = (id: string): string => {
    if (!ACP_SESSION_ID.test(id)) throw new Error('Invalid ACP session ID');
    return join(root, id);
  };
  const file = (id: string) => join(directory(id), 'session.json');
  return {
    async load(id: string): Promise<AdapterSessionRecord | undefined> {
      try {
        const record = JSON.parse(await readFile(file(id), 'utf8')) as Partial<AdapterSessionRecord>;
        if (typeof record.cwd !== 'string' || typeof record.used !== 'boolean'
            || (record.nativeId !== undefined && typeof record.nativeId !== 'string')) {
          throw new Error('ACP session record is invalid');
        }
        return record as AdapterSessionRecord;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
    },
    async create(id: string, cwd: string): Promise<void> {
      await ensurePrivateDirectory(directory(id));
      await atomicWriteFile(file(id), JSON.stringify({ cwd, used: false }));
    },
    async save(id: string, record: AdapterSessionRecord): Promise<void> {
      await atomicWriteFile(file(id), JSON.stringify(record));
    },
    lock: <T>(id: string, run: () => Promise<T>): Promise<T> => withFileLock(join(directory(id), 'turn.lock'), run),
  };
}
