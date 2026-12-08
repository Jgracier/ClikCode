import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { mcpOAuthFile, readMcpOAuth } from './oauth.js';

let dir: string | undefined;
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); dir = undefined; });

describe('readMcpOAuth', () => {
  it('a missing record is none; a corrupt one is set aside whole, not read as none and left to be overwritten', async () => {
    dir = await mkdtemp(join(tmpdir(), 'cc-oauth-'));
    expect(await readMcpOAuth(dir, 'srv', 'https://x')).toBeUndefined();
    const file = mcpOAuthFile(dir, 'srv');
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '{"server":"https://x","tok');
    expect(await readMcpOAuth(dir, 'srv', 'https://x')).toBeUndefined();
    const names = await readdir(dirname(file));
    const aside = names.find((name) => name.includes('.corrupt-'));
    expect(aside).toBeDefined();
    expect(names).not.toContain(file.split('/').at(-1));
    expect(await readFile(join(dirname(file), aside!), 'utf8')).toBe('{"server":"https://x","tok');
  });
  it('a record for another URL is none and stays', async () => {
    dir = await mkdtemp(join(tmpdir(), 'cc-oauth-'));
    const file = mcpOAuthFile(dir, 'srv');
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ server: 'https://other' }));
    expect(await readMcpOAuth(dir, 'srv', 'https://x')).toBeUndefined();
    expect((await readdir(dirname(file))).some((name) => name.includes('.corrupt-'))).toBe(false);
  });
});
