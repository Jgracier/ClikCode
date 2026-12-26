/** Chrome's own regenerable web caches in ClikCode's browser profile, kept to a bound.
 *
 * The agent's browser keeps one profile for months, and a site that works offline keeps its files in the profile's CacheStorage
 * without limit (12 GB of it in one profile, 2026-12-26, beside 1.3 GB of HTTP cache). Those files are copies of pages and scripts
 * the site serves again: removing them costs a download on the next visit and signs nothing out. Cookies, local storage, IndexedDB
 * and the service-worker registrations stay where they are. Done only while no Chrome holds the profile. */

import fs from 'node:fs/promises';
import path from 'node:path';
import { lifecycle, quiet } from '../../runtime/lifecycle-log.js';

/** What a cache directory may hold before it is removed at the next start of the browser. */
export const BROWSER_CACHE_BOUND_BYTES = 1024 ** 3;

/** Under `Default/`: the web caches, each safe to rebuild. */
const CACHE_DIRS: ReadonlyArray<readonly string[]> = [['Service Worker', 'CacheStorage'], ['Cache'], ['Code Cache']];

/** Whether `dir` holds more than `bound` bytes, stopping as soon as it does (a 12 GB tree is not counted to the end). */
async function exceeds(dir: string, bound: number): Promise<number | undefined> {
  let total = 0;
  const walk = async (current: string): Promise<boolean> => {
    const entries = await fs.readdir(current, { withFileTypes: true }).catch(quiet('agent/computer/browser-cache-trim'));
    for (const entry of entries ?? []) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) { if (await walk(full)) return true; continue; }
      total += (await fs.lstat(full).catch(quiet('agent/computer/browser-cache-trim')))?.size ?? 0;
      if (total > bound) return true;
    }
    return false;
  };
  return (await walk(dir)) ? total : undefined;
}

/** Removes each web cache of `profile` that holds more than `bound` bytes, unless `inUse` says a Chrome holds the profile. Returns
 * what it removed, with at least how large each was. */
export async function trimBrowserCaches(
  profile: string,
  inUse: (profile: string) => Promise<boolean>,
  bound = BROWSER_CACHE_BOUND_BYTES,
): Promise<Array<{ dir: string; atLeastBytes: number }>> {
  if (await inUse(profile)) return [];
  const removed: Array<{ dir: string; atLeastBytes: number }> = [];
  for (const parts of CACHE_DIRS) {
    const dir = path.join(profile, 'Default', ...parts);
    const bytes = await exceeds(dir, bound);
    if (bytes === undefined) continue;
    await fs.rm(dir, { recursive: true, force: true });
    removed.push({ dir: parts.join('/'), atLeastBytes: bytes });
    lifecycle('browser.cache-trimmed', { cache: parts.join('/'), atLeastBytes: bytes, bound });
  }
  return removed;
}
