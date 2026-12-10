/** Session-long recordings held by the browser host: they live across separate requests (each one a separate connection, as from
 * separate tool calls or CLI processes), pick up pages opened after the start, and end with a scrubbed trace. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { serveEgress, type BrowserCdp, type CdpEventListener } from './egress-host.js';
import { HostRecordings, joinRecording, recordingRunning, recordingStatus, startRecording, stopRecording, summarizeTrace } from './network-recordings.js';

/** A browser-level CDP connection with pages T1 and T2; the test sends their network events. */
function fakeBrowser() {
  const listeners = new Set<CdpEventListener>();
  const sessions = new Map<string, string>();
  const bodies = new Map<string, string>();
  const sent: Array<{ method: string; params?: Record<string, unknown>; sessionId?: string }> = [];
  const cdp: BrowserCdp = {
    send: async (method, params, sessionId) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: params?.targetId, type: 'page', url: 'https://app.acme.test/home' } };
      if (method === 'Target.attachToTarget') { const id = `S-${String(params?.targetId)}`; sessions.set(String(params?.targetId), id); return { sessionId: id }; }
      if (method === 'Network.getResponseBody') return { body: bodies.get(`${sessionId}/${String(params?.requestId)}`) ?? '', base64Encoded: false };
      if (method === 'Runtime.evaluate') return { result: { value: String(params?.expression).includes('indexedDB.deleteDatabase') ? { databases: 2, hosts: ['app.acme.test', 'api.acme.cloud', 'api.stripe.com'] } : { localStorage: {}, sessionStorage: {} } } };
      if (method === 'Network.getAllCookies') return { cookies: [{ name: 'sid', domain: '.acme.test', path: '/' }, { name: 'api_sid', domain: 'api.acme.test', path: '/' }, { name: 'SID', domain: '.google.com', path: '/' }, { name: 'refresh', domain: 'api.acme.cloud', path: '/' }, { name: '__stripe_sid', domain: '.stripe.com', path: '/' }] };
      sent.push({ method, ...(params ? { params } : {}), ...(sessionId ? { sessionId } : {}) });
      return {};
    },
    onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  const emit = (target: string, method: string, params: Record<string, unknown>): void => { for (const listener of listeners) listener(method, params, sessions.get(target)); };
  /** One finished JSON call on a page. */
  const call = (target: string, id: string, url: string, answer: unknown, headers: Record<string, string> = {}, method = 'GET', postData?: string): void => {
    bodies.set(`S-${target}/${id}`, JSON.stringify(answer));
    emit(target, 'Network.requestWillBeSent', { requestId: id, type: 'Fetch', frameId: target, request: { url, method, headers, ...(postData ? { postData } : {}) } });
    emit(target, 'Network.responseReceived', { requestId: id, response: { status: 200, headers: { 'content-type': 'application/json' }, mimeType: 'application/json' } });
    emit(target, 'Network.loadingFinished', { requestId: id });
  };
  return { cdp, call, sessions, sent };
}

let dir: string;
let stopServer: (() => Promise<void>) | undefined;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'netrec-')); await fs.mkdir(path.join(dir, 'computer'), { recursive: true }); });
afterEach(async () => { await stopServer?.(); stopServer = undefined; await fs.rm(dir, { recursive: true, force: true }); });

async function host(browser: ReturnType<typeof fakeBrowser>, pid = 4242): Promise<HostRecordings> {
  const recordings = new HostRecordings(dir, async () => browser.cdp, pid);
  const socket = path.join(dir, 'computer', `egress-${pid}.sock`);
  const served = await serveEgress(socket, { ensure: async () => { throw new Error('no egress'); } }, undefined, asked => recordings.handle(asked));
  stopServer = served.stop;
  await fs.writeFile(path.join(dir, 'computer', 'host.json'), JSON.stringify({ pid, egressSocket: socket }));
  return recordings;
}

describe('a recording held by the browser host', () => {
  it('rejects a failed explicit target and rolls back the recording so retry starts cleanly', async () => {
    const browser = fakeBrowser();
    let fail = true;
    const recordings = new HostRecordings(dir, async target => {
      if (target === 'T2' && fail) throw new Error('target disappeared');
      return browser.cdp;
    });
    await expect(recordings.start('vendor', ['T1', 'T2'])).rejects.toThrow('target disappeared');
    expect(browser.sent).toContainEqual({ method: 'Target.detachFromTarget', params: { sessionId: 'S-T1' } });
    await expect(fs.access(path.join(dir, 'computer', 'netrec', 'vendor.json'))).rejects.toThrow();
    fail = false;
    expect(await recordings.start('vendor', ['T2'])).toMatchObject({ attached: 1 });
    await recordings.stop('vendor');
  });

  it('preserves an existing recording when an additional explicit target fails', async () => {
    const browser = fakeBrowser();
    const recordings = new HostRecordings(dir, async target => {
      if (target === 'T2') throw new Error('target disappeared');
      return browser.cdp;
    });
    await recordings.start('vendor', ['T1']);
    await expect(recordings.start('vendor', ['T2'])).rejects.toThrow('target disappeared');
    browser.call('T1', 'r1', 'https://app.acme.test/api/projects', { id: 1 });
    expect((await recordings.stop('vendor')).calls).toHaveLength(1);
  });

  it('attaches and detaches each target through its own browser connection', async () => {
    const main = fakeBrowser();
    const profile = fakeBrowser();
    const hosts = new HostRecordings(dir, async target => target === 'T2' ? profile.cdp : main.cdp);
    expect((await hosts.start('mixed', ['T1', 'T2'])).attached).toBe(2);
    main.call('T1', 'r1', 'https://app.acme.test/api/first', { id: 1 });
    profile.call('T2', 'r2', 'https://app.acme.test/api/second', { id: 2 });
    const trace = await hosts.stop('mixed');
    expect(trace.calls.map(call => call.url).sort()).toEqual(['https://app.acme.test/api/first', 'https://app.acme.test/api/second']);
    expect(main.sent.filter(item => item.method === 'Target.detachFromTarget').map(item => item.params?.sessionId)).toEqual(['S-T1']);
    expect(profile.sent.filter(item => item.method === 'Target.detachFromTarget').map(item => item.params?.sessionId)).toEqual(['S-T2']);
  });

  it('signs the open site out first when asked (its own API site on another ending too), so the sign-in made next is recorded; never another site', async () => {
    const browser = fakeBrowser();
    await host(browser);
    const started = await startRecording(dir, 'vendor', ['T1'], 'T1');
    expect(started.signedOut).toEqual({ site: 'acme.test', cookies: 3, databases: 2 });
    expect(browser.sent.filter(item => item.method === 'Network.deleteCookies').map(item => item.params)).toEqual([{ name: 'sid', domain: '.acme.test', path: '/' }, { name: 'api_sid', domain: 'api.acme.test', path: '/' }, { name: 'refresh', domain: 'api.acme.cloud', path: '/' }]);
    expect(browser.sent.at(-1)).toMatchObject({ method: 'Page.reload', sessionId: 'S-T1' });
    await stopRecording(dir, 'vendor');
  });

  it('lasts across separate requests, takes in a page opened later, and stops with a trace that hides the token', async () => {
    const browser = fakeBrowser();
    await host(browser);
    // The tab's page is in the registry under its label (a CLI start holds no page of its own).
    await fs.mkdir(path.join(dir, 'computer', 'tabs'), { recursive: true });
    await fs.writeFile(path.join(dir, 'computer', 'tabs', 'T1.json'), JSON.stringify({ id: 'T1', tab: 'vendor', ownerPid: 1, owner: 'worker 1', openedAt: 1, lastUsedAt: 1 }));

    const started = await startRecording(dir, 'vendor');
    expect(started.attached).toBe(1);
    expect((await recordingStatus(dir, 'vendor')).running).toBe(true);
    const token = 'tk_4f3e2d1c0b9a8f7e6d5c4b3a29181716';
    browser.call('T1', '1', 'https://app.acme.test/api/login', { session: { token } }, { 'content-type': 'application/json' }, 'POST', JSON.stringify({ email: 'a@b.test', password: 'pw-123456' }));

    // A later tool call opens a second page for the same label: it joins.
    await joinRecording(dir, 'T2', 'vendor');
    browser.call('T2', '7', 'https://api.acme.test/v2/projects?limit=10', { projects: [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }] }, { authorization: `Bearer ${token}` });
    browser.call('T2', '8', 'https://cdn.tracker.test/pixel', {});

    const trace = await stopRecording(dir, 'vendor');
    expect(trace).toMatchObject({ version: 1, origin: 'https://app.acme.test' });
    expect(trace.calls.map(item => `${item.method} ${item.url}`)).toEqual(['POST https://app.acme.test/api/login', 'GET https://api.acme.test/v2/projects?limit=10']);
    expect(trace.calls[0]!.login).toBe(true);
    expect(trace.calls[1]!.auth).toEqual([{ in: 'header', name: 'Authorization', scheme: 'bearer', from: { call: 0, path: 'session.token' } }]);
    expect(trace.calls[1]!.responseBody).toEqual({ projects: [{ id: 1 }, { id: 2 }, { id: 3 }] });
    expect(JSON.stringify(trace)).not.toMatch(/tk_4f3e|pw-123456/);
    // Stopped: gone from the host and its marker removed.
    expect(await recordingStatus(dir, 'vendor')).toEqual({ running: false });
    await expect(stopRecording(dir, 'vendor')).rejects.toThrow(/No network recording is running/);
  });

  it('does not join when no recording runs, and a new host clears an old host\'s markers', async () => {
    const browser = fakeBrowser();
    await fs.mkdir(path.join(dir, 'computer', 'netrec'), { recursive: true });
    await fs.writeFile(path.join(dir, 'computer', 'netrec', 'vendor.json'), JSON.stringify({ hostPid: 1, startedAt: 'x' }));
    const recordings = await host(browser);
    expect(await recordingStatus(dir, 'vendor')).toEqual({ running: false });
    await recordings.clearStale();
    expect(await fs.readdir(path.join(dir, 'computer', 'netrec'))).toEqual([]);
    await joinRecording(dir, 'T2', 'vendor');
    expect(browser.sessions.size).toBe(0);
  });

  it('leaves a marker it cannot read (it may be a running host\'s), and asks the host rather than answer "not running"', async () => {
    const browser = fakeBrowser();
    const folder = path.join(dir, 'computer', 'netrec');
    await fs.mkdir(folder, { recursive: true });
    const marker = path.join(folder, 'vendor.json');
    await fs.writeFile(marker, JSON.stringify({ hostPid: 1, startedAt: 'x' }));
    const recordings = await host(browser);
    await fs.chmod(marker, 0o200);
    try {
      await recordings.clearStale();
      expect(await fs.readdir(folder)).toEqual(['vendor.json']);
      expect(await recordingRunning(dir, 'vendor')).toBe(false);
    } finally { await fs.chmod(marker, 0o600); }
  });

  it('tells an older host apart', async () => {
    const socket = path.join(dir, 'computer', 'egress-old.sock');
    const served = await serveEgress(socket, { ensure: async () => { throw new Error('no'); } });
    stopServer = served.stop;
    await fs.writeFile(path.join(dir, 'computer', 'host.json'), JSON.stringify({ pid: 9, egressSocket: socket }));
    await expect(startRecording(dir, 'vendor')).rejects.toThrow(/older than network recording/);
  });
});

describe('summarizeTrace', () => {
  it('names a sign-in call whose address is not a URL instead of throwing', () => {
    const trace = { origin: 'https://a.test', calls: [{ method: 'POST', url: 'capacitor:…', login: true, auth: [] }, { method: 'POST', url: 'https://a.test/api/login', login: true, auth: [] }] } as never;
    expect(summarizeTrace(trace)).toBe('2 calls on https://a.test; sign-in: #0 POST capacitor:…, #1 POST /api/login.');
  });
});
