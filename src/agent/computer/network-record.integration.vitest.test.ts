/** A session-long network recording in real Chrome against a local app: sign in with a password, get a token, call a bearer API, over
 * separate browser_use calls; the trace names where the token came from and holds none of the secrets. */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { expect, it } from 'vitest';
import { closeComputerBrowser } from './browser.js';
import { computerWebTool } from '../tools/computer-web.js';
import { setComputerEnabled } from './settings.js';
import type { ToolContext } from '../tool-contract.js';
import type { Trace } from './network-trace.js';

const TOKEN = 'at_7Hq2LmN9pR4sT6vX8zB1cD3fG5jK0wY2';
const PAGE = `<!doctype html><title>App</title><input id=email value=a@b.test><input id=pw type=password value=pass-word-99><button id=go>Sign in</button><pre id=out></pre>
<script>
localStorage.setItem('apiKey', 'ak_P3qR5sT7uV9wX1yZ2aB4cD6eF8gH0iJ1');
document.getElementById('go').onclick = async () => {
  const login = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: email.value, password: pw.value }) }).then(r => r.json());
  const me = await fetch('/api/me?fields=name', { headers: { authorization: 'Bearer ' + login.access_token } }).then(r => r.json());
  await fetch('/api/keyed', { headers: { 'x-api-key': localStorage.getItem('apiKey') } });
  out.textContent = 'hello ' + me.name;
};
</script>`;

it.skipIf(process.env.CLIKCODE_COMPUTER_SMOKE !== '1')('records sign-in, token and bearer calls across browser_use calls', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'nr-')); // short: the host's socket path must fit a unix socket name
  const server = createServer((request, response) => {
    const json = (status: number, body: unknown, headers: Record<string, string> = {}): void => { response.writeHead(status, { 'content-type': 'application/json', ...headers }); response.end(JSON.stringify(body)); };
    if (request.url === '/api/login') { json(200, { access_token: TOKEN, token_type: 'Bearer', user: { id: 1 } }, { 'set-cookie': 'sid=srv-session-abcdef123456; Path=/; HttpOnly' }); return; }
    if (request.url?.startsWith('/api/me')) { json(request.headers.authorization === `Bearer ${TOKEN}` ? 200 : 401, { name: 'Ada', items: [1, 2, 3, 4, 5] }); return; }
    if (request.url === '/api/keyed') { json(200, { ok: true }); return; }
    response.writeHead(200, { 'content-type': 'text/html' }); response.end(PAGE);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await setComputerEnabled(stateDir, true);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No local HTTP port');
    const ctx = { stateDir, acceptsImages: false } as ToolContext;
    const run = (args: Record<string, unknown>) => computerWebTool.run({ tab: 'netrec-it', ...args }, ctx);
    await run({ action: 'open', url: `http://127.0.0.1:${address.port}/` });
    expect((await run({ action: 'network_record', op: 'start' })).output).toContain('Recording');
    await run({ action: 'click', target: 'Sign in' });
    expect((await run({ action: 'wait', text: 'hello Ada', seconds: 10 })).output).not.toContain('Still not showing');
    expect((await run({ action: 'network_record', op: 'status' })).output).toContain('runs since');
    const out = join(stateDir, 'trace.json');
    const stopped = await run({ action: 'network_record', op: 'stop', out });
    expect(stopped.output).toContain(out);
    const text = await readFile(out, 'utf8');
    const trace = JSON.parse(text) as Trace;
    expect(trace.origin).toBe(`http://127.0.0.1:${address.port}`);
    const byPath = (part: string) => trace.calls.find(call => call.url.includes(part))!;
    expect(byPath('/api/login')).toMatchObject({ method: 'POST', status: 200, resourceType: 'fetch', firstParty: true, login: true, setsCookies: ['sid'], requestBody: { email: 'a@b.test', password: '[secret]' } });
    expect(byPath('/api/me').auth).toContainEqual({ in: 'header', name: 'Authorization', scheme: 'bearer', from: { call: trace.calls.indexOf(byPath('/api/login')), path: 'access_token' } });
    expect(byPath('/api/me').url).toContain('fields=name');
    expect(byPath('/api/me').responseBody).toEqual({ name: 'Ada', items: [1, 2, 3] });
    expect(byPath('/api/keyed').auth).toContainEqual({ in: 'header', name: 'x-api-key', scheme: null, from: { storage: 'localStorage', key: 'apiKey' } });
    for (const secret of [TOKEN, 'pass-word-99', 'srv-session-abcdef123456', 'ak_P3qR5sT7']) expect(text).not.toContain(secret);
    expect((await run({ action: 'network_record', op: 'status' })).output).toContain('No recording');
    // sign_out forgets the site's session before the next sign-in, and says so: a host that did not do it is an error, never silence.
    expect((await run({ action: 'network_record', op: 'start', sign_out: true })).output).toMatch(/Signed \S+ out first \(1 cookie/);
    await run({ action: 'network_record', op: 'stop', out: join(stateDir, 'trace2.json') });
  } finally {
    await closeComputerBrowser(stateDir);
    server.close();
    await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 90_000);
