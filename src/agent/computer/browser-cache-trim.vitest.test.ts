import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { trimBrowserCaches } from './browser-cache-trim.js';
import { chromeHoldsProfile } from './browser-host.js';

async function profileWith(files: Record<string, number>): Promise<string> {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'clikcode-trim-'));
  for (const [rel, bytes] of Object.entries(files)) {
    const file = path.join(profile, rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, Buffer.alloc(bytes, 1));
  }
  return profile;
}
const exists = (p: string) => fs.stat(p).then(() => true, () => false);
const idle = async () => false;

describe('the browser profile\'s web caches', () => {
  it('removes a cache over the bound and leaves what signs the agent in, and caches under the bound', async () => {
    const profile = await profileWith({
      'Default/Service Worker/CacheStorage/a/1': 600, 'Default/Service Worker/CacheStorage/b/2': 600,
      'Default/Service Worker/Database/000003.log': 5_000, 'Default/Service Worker/ScriptCache/x': 400,
      'Default/Cache/Cache_Data/f': 300, 'Default/Code Cache/js/g': 900,
      'Default/Cookies': 2_000, 'Default/Local Storage/leveldb/h': 2_000, 'Default/IndexedDB/i/j': 2_000,
    });
    const removed = await trimBrowserCaches(profile, idle, 1000);
    expect(removed.map((r) => r.dir)).toEqual(['Service Worker/CacheStorage']);
    expect(removed[0]!.atLeastBytes).toBeGreaterThan(1000);
    expect(await exists(path.join(profile, 'Default/Service Worker/CacheStorage'))).toBe(false);
    for (const kept of ['Default/Service Worker/Database', 'Default/Service Worker/ScriptCache', 'Default/Cache', 'Default/Code Cache', 'Default/Cookies', 'Default/Local Storage', 'Default/IndexedDB']) {
      expect(await exists(path.join(profile, kept))).toBe(true);
    }
    await fs.rm(profile, { recursive: true, force: true });
  });

  it('touches nothing while a Chrome holds the profile', async () => {
    const profile = await profileWith({ 'Default/Service Worker/CacheStorage/a/1': 5_000 });
    expect(await trimBrowserCaches(profile, async () => true, 1000)).toEqual([]);
    expect(await exists(path.join(profile, 'Default/Service Worker/CacheStorage/a/1'))).toBe(true);
    await fs.rm(profile, { recursive: true, force: true });
  });

  it('a profile with no caches, or none yet, is left as it is', async () => {
    const profile = await profileWith({ 'Default/Cookies': 10 });
    expect(await trimBrowserCaches(profile, idle, 1000)).toEqual([]);
    expect(await trimBrowserCaches(path.join(profile, 'missing'), idle, 1000)).toEqual([]);
    await fs.rm(profile, { recursive: true, force: true });
  });

  it('sees a running Chrome through the profile\'s own SingletonLock', async () => {
    const profile = await profileWith({ 'Default/Service Worker/CacheStorage/a/1': 5_000 });
    await fs.symlink(`host-${process.pid}`, path.join(profile, 'SingletonLock'));
    expect(await trimBrowserCaches(profile, chromeHoldsProfile, 1000)).toEqual([]);
    await fs.rm(path.join(profile, 'SingletonLock'));
    await fs.symlink('host-999999999', path.join(profile, 'SingletonLock'));
    expect((await trimBrowserCaches(profile, chromeHoldsProfile, 1000)).map((r) => r.dir)).toEqual(['Service Worker/CacheStorage']);
    await fs.rm(profile, { recursive: true, force: true });
  });
});
