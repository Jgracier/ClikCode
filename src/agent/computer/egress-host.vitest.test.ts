/** The browser host's egress contexts: made with raw CDP so they outlive the worker that asked, reused, remade when the tunnel moved,
 * and served to workers over a local socket. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { COOKIE_KEEP_S, EgressContexts, EgressNotServed, cookiesToRestore, fileCookieStore, type CookieStore, type SavedCookie, egressSocketPath, requestHostedContext, requestSeparateProfile, serveEgress, type BrowserCdp } from './egress-host.js';

function fakeCdp() {
  const calls: Array<[string, Record<string, unknown> | undefined]> = [];
  const live = new Set<string>();
  let made = 0;
  const cdp: BrowserCdp = {
    send: async (method, params) => {
      calls.push([method, params]);
      if (method === 'Target.createBrowserContext') { const id = `ctx-${++made}`; live.add(id); return { browserContextId: id }; }
      if (method === 'Target.disposeBrowserContext') { live.delete(String(params?.browserContextId)); return {}; }
      if (method === 'Target.getBrowserContexts') return { browserContextIds: [...live] };
      if (method === 'Target.createTarget') return { targetId: `target-in-${String(params?.browserContextId)}` };
      return {};
    },
  };
  return { cdp, calls, live };
}

describe('the host\'s egress contexts', () => {
  it('are made once with disposeOnDetach false and the egress proxy, and reused', async () => {
    const f = fakeCdp();
    const contexts = new EgressContexts(async () => f.cdp, async () => 'socks5://127.0.0.1:41000');
    const [a, b] = await Promise.all([contexts.ensure('prod'), contexts.ensure('prod')]);
    expect(a).toEqual({ id: 'ctx-1', server: 'socks5://127.0.0.1:41000' });
    expect(b).toEqual(a);
    expect(await contexts.ensure('prod')).toEqual(a);
    expect(f.calls.filter(([m]) => m === 'Target.createBrowserContext')).toEqual([['Target.createBrowserContext', { disposeOnDetach: false, proxyServer: 'socks5://127.0.0.1:41000' }]]);
  });

  it('are remade when the tunnel came back on another port (the old one disposed) or Chrome lost them', async () => {
    const f = fakeCdp();
    let server = 'socks5://127.0.0.1:41000';
    const contexts = new EgressContexts(async () => f.cdp, async () => server);
    await contexts.ensure('prod');
    server = 'socks5://127.0.0.1:42000';
    expect(await contexts.ensure('prod')).toEqual({ id: 'ctx-2', server });
    expect(f.calls).toContainEqual(['Target.disposeBrowserContext', { browserContextId: 'ctx-1' }]);
    f.live.clear();
    expect((await contexts.ensure('prod')).id).toBe('ctx-3');
  });

  it('open a restored tab in the egress context', async () => {
    const f = fakeCdp();
    const contexts = new EgressContexts(async () => f.cdp, async () => 'socks5://127.0.0.1:41000');
    expect(await contexts.openPage('prod', 'https://vendor.example/keys')).toBe('target-in-ctx-1');
    expect(f.calls).toContainEqual(['Target.createTarget', { url: 'https://vendor.example/keys', browserContextId: 'ctx-1' }]);
  });

  it('say so for home, and fail when the egress cannot open, trying again next time', async () => {
    const f = fakeCdp();
    let fail = true;
    const contexts = new EgressContexts(async () => f.cdp, async name => { if (name === 'home') return undefined; if (fail) throw new Error('The ssh tunnel to prod-host ended before it was ready.'); return 'socks5://127.0.0.1:1'; });
    await expect(contexts.ensure('home')).rejects.toThrow(/own connection/);
    await expect(contexts.ensure('prod')).rejects.toThrow(/ended before it was ready/);
    fail = false;
    expect((await contexts.ensure('prod')).id).toBe('ctx-1');
  });
});

describe('asking the host over its socket', () => {
  let dir: string;
  beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cc-egh-')); await fs.mkdir(path.join(dir, 'computer'), { recursive: true }); });
  afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  it('answers a worker with the context id, or the reason it could not', async () => {
    const socket = egressSocketPath(dir, 4242);
    const served = await serveEgress(socket, { ensure: async name => { if (name === 'gone') throw new Error('No egress is named "gone".'); return { id: `ctx-${name}`, server: 'socks5://127.0.0.1:41000' }; } });
    try {
      const hostFile = async () => JSON.stringify({ pid: 4242, egressSocket: socket });
      expect(await requestHostedContext(dir, 'prod', hostFile)).toEqual({ id: 'ctx-prod', server: 'socks5://127.0.0.1:41000' });
      await expect(requestHostedContext(dir, 'gone', hostFile)).rejects.toThrow('No egress is named "gone".');
      expect((await fs.stat(socket)).mode & 0o777).toBe(0o600);
    } finally { await served.stop(); }
    await expect(fs.stat(socket)).rejects.toThrow();
  });

  it('answers one request per connection: a second line is not read', async () => {
    const socket = egressSocketPath(dir, 4343);
    const asked: string[] = [];
    const served = await serveEgress(socket, { ensure: async name => { asked.push(name); await new Promise(resolve => setTimeout(resolve, 40)); return { id: `ctx-${name}`, server: 'socks5://127.0.0.1:41000' }; } });
    try {
      const { connect } = await import('node:net');
      const reply = await new Promise<string>((resolve, reject) => {
        const client = connect(socket);
        let got = '';
        // The second line comes in a chunk of its own, while the first is still being answered.
        client.once('connect', () => { client.write(`${JSON.stringify({ egress: 'prod' })}\n`); setTimeout(() => client.write(`${JSON.stringify({ egress: 'other' })}\n`), 10); });
        client.on('data', chunk => { got += String(chunk); });
        client.once('end', () => resolve(got));
        client.once('error', reject);
      });
      expect(reply.trim().split('\n')).toEqual([JSON.stringify({ id: 'ctx-prod', server: 'socks5://127.0.0.1:41000' })]);
      expect(asked).toEqual(['prod']);
    } finally { await served.stop(); }
  });

  it('opens a separate profile on request and answers its port; a host without profiles says so', async () => {
    const socket = egressSocketPath(dir, 4444);
    const opened: string[] = [];
    const ensure = async () => { throw new Error('not an egress request'); };
    const served = await serveEgress(socket, { ensure }, async (name, egress) => { opened.push(egress ? `${name}@${egress}` : name); if (name === 'broken') throw new Error('Chrome did not start.'); return { port: 9333, ...(egress && egress !== 'home' ? { egress } : {}) }; });
    const hostFile = async () => JSON.stringify({ pid: 4444, egressSocket: socket });
    try {
      expect(await requestSeparateProfile(dir, 'signup', hostFile)).toBe(9333);
      expect(await requestSeparateProfile(dir, 'signup', hostFile, 5_000, 'prod')).toBe(9333);
      expect(await requestSeparateProfile(dir, 'signup', hostFile, 5_000, 'home')).toBe(9333);
      await expect(requestSeparateProfile(dir, 'signup', hostFile, 5_000, 'Bad Name')).rejects.toThrow('An egress name is lower-case letters');
      await expect(requestSeparateProfile(dir, 'broken', hostFile)).rejects.toThrow('Chrome did not start.');
      await expect(requestSeparateProfile(dir, '../chrome', hostFile)).rejects.toThrow('A profile name is lower-case letters');
      expect(opened).toEqual(['signup', 'signup@prod', 'signup@home', 'broken']);
    } finally { await served.stop(); }
    const plain = await serveEgress(socket, { ensure });
    try { await expect(requestSeparateProfile(dir, 'signup', hostFile)).rejects.toThrow('does not open separate profiles'); }
    finally { await plain.stop(); }
    // A host from before profile egress opens the profile on home and does not say so: the worker refuses that answer.
    const older = await serveEgress(socket, { ensure }, async () => ({ port: 9333 }));
    try { await expect(requestSeparateProfile(dir, 'signup', hostFile, 5_000, 'prod')).rejects.toThrow('older than profiles on an egress'); }
    finally { await older.stop(); }
  });

  it('a host that serves no egress (an older one, or none) is told apart from a failure', async () => {
    await expect(requestHostedContext(dir, 'prod', async () => JSON.stringify({ pid: 1 }))).rejects.toBeInstanceOf(EgressNotServed);
    await expect(requestHostedContext(dir, 'prod', async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); })).rejects.toBeInstanceOf(EgressNotServed);
    // host.json there but unreadable is not 'not served': its error stands.
    await expect(requestHostedContext(dir, 'prod', async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); })).rejects.toThrow(/EACCES/);
    await expect(requestHostedContext(dir, 'prod', async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); })).rejects.not.toBeInstanceOf(EgressNotServed);
    await expect(requestHostedContext(dir, 'prod', async () => JSON.stringify({ pid: 1, egressSocket: path.join(dir, 'computer', 'nobody.sock') }))).rejects.toBeInstanceOf(EgressNotServed);
  });
});


describe('the cookies an egress context keeps across Chrome restarts', () => {
  const now = 1_800_000_000;
  const cookie = (name: string, over: Partial<SavedCookie> = {}): SavedCookie => ({ name, value: 'v', domain: '.google.com', path: '/', ...over });
  const memory = (kept: Record<string, SavedCookie[]> = {}): CookieStore & { kept: Record<string, SavedCookie[]> } => ({ kept, load: async name => kept[name] ?? [], save: async (name, cookies) => { kept[name] = cookies; } });

  it('puts the kept ones into a new context, dropping the expired and giving session cookies a month', () => {
    const got = cookiesToRestore([cookie('NID', { expires: now + 100 }), cookie('old', { expires: now - 5 }), cookie('session', { expires: -1 }), cookie('bare')], now);
    expect(got.map(c => c.name)).toEqual(['NID', 'session', 'bare']);
    expect(got.find(c => c.name === 'session')!.expires).toBe(now + COOKIE_KEEP_S);
  });

  it('restores them as the context is made, and writes the live context\'s cookies down on a flush', async () => {
    const f = fakeCdp();
    const store = memory({ prod: [cookie('NID', { expires: Date.now() / 1000 + 1_000 })] });
    const calls = f.calls;
    const cdp: BrowserCdp = { send: async (method, params) => { if (method === 'Storage.getCookies') { calls.push([method, params]); return { cookies: [cookie('NID', { expires: Date.now() / 1000 + 2_000 }), cookie('cf_clearance', { domain: 'vendor.example' })] }; } return f.cdp.send(method, params); } };
    const contexts = new EgressContexts(async () => cdp, async () => 'socks5://127.0.0.1:41000', store);
    await contexts.ensure('prod');
    const set = calls.find(([m]) => m === 'Storage.setCookies');
    expect(set?.[1]).toMatchObject({ browserContextId: 'ctx-1', cookies: [expect.objectContaining({ name: 'NID' })] });
    await contexts.flush();
    expect(store.kept.prod!.map(c => c.name)).toEqual(['NID', 'cf_clearance']);
  });

  it('never writes an empty jar over what was kept', async () => {
    const f = fakeCdp();
    const kept = { prod: [cookie('NID')] };
    const store = memory(kept);
    const cdp: BrowserCdp = { send: async (method, params) => method === 'Storage.getCookies' ? { cookies: [] } : f.cdp.send(method, params) };
    const contexts = new EgressContexts(async () => cdp, async () => 'socks5://127.0.0.1:41000', store);
    await contexts.ensure('prod');
    await contexts.flush();
    expect(store.kept.prod!.map(c => c.name)).toEqual(['NID']);
  });

  it('are kept in a private file per egress', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'egress-cookies-'));
    try {
      const store = fileCookieStore(dir);
      expect(await store.load('prod')).toEqual([]);
      await store.save('prod', [cookie('NID')]);
      expect((await store.load('prod')).map(c => c.name)).toEqual(['NID']);
      const file = path.join(dir, 'computer', 'egress-cookies', 'prod.json');
      expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
      expect((await fs.stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
});
