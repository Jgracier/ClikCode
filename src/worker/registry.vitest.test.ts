import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:net';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { watchHandoffRequest, conversationHandoffRequested, currentWorkerBuild, ensureWorkersDirectory, listWorkerRecords, readWorkerRecord, removeWorkerRecord, requestConversationHandoff, socketPathFor, takeConversation, workerIsReachable, writeWorkerRecord } from './registry.js';
import { mcpConfigFilePath } from '../agent/mcp/config.js';

const previousHome = process.env.CLIKCODE_HOME;
let root: string | undefined;

afterEach(async () => {
  if (previousHome === undefined) delete process.env.CLIKCODE_HOME;
  else process.env.CLIKCODE_HOME = previousHome;
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function isolatedHome(): Promise<string> {
  root = await mkdtemp(join(tmpdir(), 'clikcode-worker-registry-'));
  process.env.CLIKCODE_HOME = root;
  return root;
}

describe('worker registry', () => {
  it('round-trips a record through write/read/remove', async () => {
    await isolatedHome();
    const record = { pid: 1234, sessionId: 'abc', socketPath: socketPathFor('abc'), installationId: 'install', startedAt: new Date().toISOString(), token: 'secret' };
    await writeWorkerRecord(record);
    expect(await readWorkerRecord('abc')).toEqual(record);
    await removeWorkerRecord('abc', 'someone else');
    expect(await readWorkerRecord('abc'), 'a record that is not its own was removed').toEqual(record);
    await removeWorkerRecord('abc', 'secret');
    expect(await readWorkerRecord('abc')).toBeUndefined();
  });

  it('returns undefined for a session with no record at all', async () => {
    await isolatedHome();
    expect(await readWorkerRecord('never-written')).toBeUndefined();
  });

  it('changes the worker runtime fingerprint when the shared MCP config changes', async () => {
    await isolatedHome();
    const before = currentWorkerBuild();
    expect(before).toBeDefined();
    const config = mcpConfigFilePath(root!);
    await writeFile(config, JSON.stringify({ mcpServers: { brain: { url: 'http://localhost:4021/sse' } } }));
    expect(currentWorkerBuild()).not.toBe(before);
  });

  it('names the build by the entry\'s content: a rewrite of the same program is not a new build', async () => {
    // A reinstall, or a build of identical code from another checkout, rewrites the entry: its modification time
    // changes and nothing else. That used to replace every worker on the machine, repeatedly.
    await isolatedHome();
    const entry = join(root!, 'entry.js');
    const before = process.env.CLIKCODE_WORKER_ENTRY;
    process.env.CLIKCODE_WORKER_ENTRY = entry;
    try {
      await writeFile(entry, '// ClikCode (program aaaa). Written by scripts/build.mjs\nawait import("./cli.js");\n');
      const first = currentWorkerBuild();
      expect(first).toBeDefined();
      await writeFile(entry, '// ClikCode (program aaaa). Written by scripts/build.mjs\nawait import("./cli.js");\n');
      await utimes(entry, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
      expect(currentWorkerBuild(), 'same content, newer mtime').toBe(first);
      // The same size with different content is a different program.
      await writeFile(entry, '// ClikCode (program bbbb). Written by scripts/build.mjs\nawait import("./cli.js");\n');
      expect(currentWorkerBuild(), 'different content, same size').not.toBe(first);
    } finally {
      if (before === undefined) delete process.env.CLIKCODE_WORKER_ENTRY; else process.env.CLIKCODE_WORKER_ENTRY = before;
    }
  });

  it('a built process knows the build it runs from the entry it loaded, even while the install path cannot be read', async () => {
    await isolatedHome();
    const entry = join(root!, 'entry.js');
    const saved = process.env.CLIKCODE_WORKER_ENTRY;
    process.env.CLIKCODE_WORKER_ENTRY = entry;
    vi.resetModules();
    const global = globalThis as { __clikcodeProgram?: string };
    try {
      // Started between the install's two renames: nothing at the path, but the stub it ran named its program.
      global.__clikcodeProgram = 'aaaa';
      const fresh = await import('./registry.js');
      expect(fresh.currentWorkerBuild()).toBeUndefined();
      const running = fresh.runningBuild();
      expect(running).toMatch(/^program-aaaa:mcp-/);
      // The same program installed reads as the same build; the next one as a newer one.
      await writeFile(entry, '// ClikCode (program aaaa). Written by scripts/build.mjs\nawait import("./cli.js");\n');
      expect(fresh.currentWorkerBuild()).toBe(running);
      await writeFile(entry, '// ClikCode (program bbbb). Written by scripts/build.mjs\nawait import("./cli.js");\n');
      expect(fresh.currentWorkerBuild()).not.toBe(running);
      // And what it runs does not follow the install.
      expect(fresh.runningBuild()).toBe(running);
    } finally {
      delete global.__clikcodeProgram;
      if (saved === undefined) delete process.env.CLIKCODE_WORKER_ENTRY; else process.env.CLIKCODE_WORKER_ENTRY = saved;
      vi.resetModules();
    }
  });

  it('lists every worker record and skips owner files', async () => {
    await isolatedHome();
    const one = { pid: 1, sessionId: 'one', socketPath: socketPathFor('one'), installationId: 'install', startedAt: new Date().toISOString(), token: 'a', build: '1:1' };
    const two = { pid: 2, sessionId: 'two', socketPath: socketPathFor('two'), installationId: 'install', startedAt: new Date().toISOString(), token: 'b', build: '2:2' };
    await writeWorkerRecord(one);
    await writeWorkerRecord(two);
    const listed = await listWorkerRecords();
    expect(listed).toEqual(expect.arrayContaining([one, two]));
    expect(listed).toHaveLength(2);
  });

  it('keeps every socket path under the platform UDS length limit regardless of session id length', () => {
    const longId = 'a-very-long-session-identifier-that-is-not-a-plain-uuid-at-all-and-keeps-going';
    expect(socketPathFor(longId).length).toBeLessThan(100);
  });

  it('keeps the socket path under the limit when the state directory and TMPDIR are both deep', async () => {
    const deep = join('/tmp', 'x'.repeat(120));
    const saved = { home: process.env.CLIKCODE_HOME, tmp: process.env.TMPDIR };
    process.env.CLIKCODE_HOME = deep;
    process.env.TMPDIR = deep;
    vi.resetModules();
    try {
      const fresh = await import('./registry.js');
      expect(fresh.socketPathFor('abc').length).toBeLessThan(100);
    } finally {
      process.env.CLIKCODE_HOME = saved.home;
      process.env.TMPDIR = saved.tmp;
      vi.resetModules();
    }
  });

  it('two different session ids never collide on the same socket path', () => {
    expect(socketPathFor('session-one')).not.toBe(socketPathFor('session-two'));
  });

  it('signals a foreign worker to release the chat for the selected machine', async () => {
    const home = await isolatedHome();
    await ensureWorkersDirectory();
    const key = createHash('sha256').update('chat').digest('hex').slice(0, 20);
    await writeFile(join(home, 'workers', `${key}.owner`), JSON.stringify({
      pid: 42, host: 'remote-machine', kind: 'worker', nonce: 'remote', at: new Date().toISOString(),
    }));
    expect('holder' in await takeConversation('chat', 'worker')).toBe(true);
    expect(await requestConversationHandoff('chat')).toBe(true);
    expect(await conversationHandoffRequested('chat', 'remote-machine')).toBe(true);
    expect(await conversationHandoffRequested('chat', hostname())).toBe(false);
  });

  it('tells the worker of a handoff request as it is written, without waiting for its timer', async () => {
    const home = await isolatedHome();
    await ensureWorkersDirectory();
    const key = createHash('sha256').update('chat').digest('hex').slice(0, 20);
    await writeFile(join(home, 'workers', `${key}.owner`), JSON.stringify({
      pid: 42, host: 'remote-machine', kind: 'worker', nonce: 'remote', at: new Date().toISOString(),
    }));
    let told = 0;
    const stop = watchHandoffRequest('chat', () => { told += 1; });
    try {
      await writeFile(join(home, 'workers', 'other.handoff'), '{}');
      await requestConversationHandoff('chat');
      await vi.waitFor(() => expect(told).toBeGreaterThan(0));
    } finally { stop(); }
  });

  it('uses a named pipe on Windows, scoped to the state directory', async () => {
    const home = await isolatedHome();
    const pipe = socketPathFor('abc', 'win32');
    expect(pipe).toMatch(/^\\\\\.\\pipe\\clikcode-[0-9a-f]{12}-[0-9a-f]{20}$/);
    expect(socketPathFor('abc', 'win32')).toBe(pipe);
    expect(socketPathFor('abd', 'win32')).not.toBe(pipe);
    process.env.CLIKCODE_HOME = join(home, 'elsewhere');
    expect(socketPathFor('abc', 'win32')).not.toBe(pipe);
    expect(socketPathFor('abc', 'linux').startsWith('\\\\')).toBe(false);
  });

  describe('workerIsReachable', () => {
    it('is true for a socket that is actually listening', async () => {
      await isolatedHome();
      await ensureWorkersDirectory();
      const path = socketPathFor('reachable');
      const server = createServer();
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(path, resolveListen);
      });
      try {
        expect(await workerIsReachable(path)).toBe(true);
      } finally {
        server.close();
      }
    });

    it('is false for a socket path nothing is listening on', async () => {
      await isolatedHome();
      expect(await workerIsReachable(socketPathFor('nothing-here'))).toBe(false);
    });
  });
  it('falls back to the startup temp directory for a long state directory, even after TMPDIR moves', () => {
    const saved = { home: process.env.CLIKCODE_HOME, tmp: process.env.TMPDIR };
    try {
      process.env.CLIKCODE_HOME = `/${'a'.repeat(90)}`;
      const before = socketPathFor('abc');
      expect(before).toContain('/cc-');
      process.env.TMPDIR = '/moved/by/a/worker/into/its/state/directory';
      expect(socketPathFor('abc')).toBe(before);
      expect(before).not.toContain('/moved/by/a/worker');
    } finally {
      if (saved.home === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = saved.home;
      if (saved.tmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved.tmp;
    }
  });
});
