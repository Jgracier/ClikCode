import { describe, expect, it, vi } from 'vitest';
import { describeCalls, findInStorage, jsonShape, MAX_EARLY_HEADERS, NetworkRecorder, RESPONSE_READ_MS, safeUrl, type CdpLike } from './network-capture.js';
import type { TraceCall } from './network-trace.js';

describe('network capture helpers', () => {
  it('drops query values and keeps their names', () => {
    expect(safeUrl('https://api.x.test/v1/items?access_token=abc123&limit=5&limit=6')).toBe('https://api.x.test/v1/items?access_token=…&limit=…');
    expect(safeUrl('https://api.x.test/v1/items')).toBe('https://api.x.test/v1/items');
  });

  it('shows an answer\'s shape without its data', () => {
    expect(jsonShape({ data: [{ id: 'a1', name: 'x', owner: { email: 'e' } }], next: null, total: 3 })).toBe('{data: [{id: string, name: string, owner: {…}}], next: null, total: number}');
    expect(jsonShape([])).toBe('[]');
  });

  it('describes calls with header names only, bodies when asked', () => {
    const call: TraceCall = { method: 'GET', url: 'https://a.test/x', status: 200, resourceType: 'fetch', firstParty: true, requestHeaders: { accept: '*/*', authorization: '[secret]' }, requestContentType: null, requestBody: null, responseContentType: 'application/json', responseBody: { id: 'a' }, setsCookies: [], auth: [{ in: 'header', name: 'Authorization', scheme: 'bearer', from: null }], login: false };
    const text = describeCalls([call], 2);
    expect(text).toContain('1 API call (2 more not shown)');
    expect(text).toContain('GET https://a.test/x → 200 application/json');
    expect(text).toContain('answer: {id: string}');
    expect(text).toContain('auth: header Authorization (bearer)');
    expect(text).toContain('header names: accept, authorization');
    expect(text).not.toContain('body:');
    expect(describeCalls([call], 0, true)).toContain('body: {"id":"a"}');
    expect(describeCalls([])).toContain('No API calls');
  });

  it('finds a credential in storage, whole or inside a stored JSON value', () => {
    expect(findInStorage({ localStorage: { other: 'x', token: 'abcdefgh12345678' } }, 'abcdefgh12345678')).toEqual({ storage: 'localStorage', key: 'token' });
    expect(findInStorage({ sessionStorage: { auth: '{"access":"abcdefgh12345678"}' } }, 'abcdefgh12345678')).toEqual({ storage: 'sessionStorage', key: 'auth' });
    expect(findInStorage({}, 'abcdefgh12345678')).toBeUndefined();
  });
});

/** A fake CDP session the test drives by emitting events. */
function fakeSession(bodies: Record<string, string>, storage: Record<string, string> = {}): CdpLike & { emit(event: string, params: unknown): void } {
  const listeners = new Map<string, Array<(params: never) => void>>();
  return {
    on: (event, listener) => { listeners.set(event, [...listeners.get(event) ?? [], listener]); },
    emit: (event, params) => { for (const listener of listeners.get(event) ?? []) listener(params as never); },
    send: async (method, params) => {
      if (method === 'Network.getResponseBody') return { body: bodies[String(params?.requestId)] ?? '', base64Encoded: false };
      if (method === 'Runtime.evaluate') return { result: { value: { localStorage: storage, sessionStorage: {} } } };
      return {};
    },
  };
}

describe('NetworkRecorder', () => {
  it('releases an intercepted response when reading its body never answers', async () => {
    vi.useFakeTimers();
    try {
      const session = fakeSession({});
      const original = session.send;
      const sent: string[] = [];
      session.send = async (method, params) => {
        sent.push(method);
        return method === 'Fetch.getResponseBody' ? new Promise(() => undefined) : original(method, params);
      };
      const recorder = new NetworkRecorder({ origin: 'https://a.test' });
      await recorder.attach(session);
      session.emit('Network.requestWillBeSent', { requestId: '1', type: 'Fetch', request: { url: 'https://a.test/api/items', method: 'GET', headers: {} } });
      session.emit('Fetch.requestPaused', { requestId: 'paused', networkId: '1', responseStatusCode: 200, responseHeaders: [{ name: 'content-type', value: 'application/json' }] });
      expect(sent).not.toContain('Fetch.continueResponse');
      await vi.advanceTimersByTimeAsync(RESPONSE_READ_MS);
      expect(sent).toContain('Fetch.continueResponse');
      await recorder.settle();
    } finally { vi.useRealTimers(); }
  });

  it('discards completed or failed wire headers and bounds orphan events', async () => {
    const session = fakeSession({});
    const recorder = new NetworkRecorder();
    await recorder.attach(session);
    const early = (recorder as unknown as { early: Map<string, unknown> }).early;
    for (const order of ['before', 'after']) {
      for (let id = 0; id < 300; id++) {
        const requestId = `${order}-${id}`;
        const headers = () => session.emit('Network.requestWillBeSentExtraInfo', { requestId, headers: { cookie: 'private-cookie' } });
        if (order === 'before') headers();
        session.emit('Network.requestWillBeSent', { requestId, type: 'Image', request: { url: 'https://a.test/pixel.png', method: 'GET', headers: {} } });
        if (order === 'after') headers();
        session.emit(id % 2 ? 'Network.loadingFinished' : 'Network.loadingFailed', { requestId });
      }
      expect(early.size).toBe(0);
    }
    for (let id = 0; id < MAX_EARLY_HEADERS + 20; id++) session.emit('Network.requestWillBeSentExtraInfo', { requestId: String(id), headers: { cookie: 'orphan' } });
    expect(early.size).toBe(MAX_EARLY_HEADERS);
    expect(recorder.trace().calls).toHaveLength(0);
  });

  it('keeps first-party API calls, follows a token from a login answer and through storage, and never writes it', async () => {
    const token = 'tok_9f8e7d6c5b4a39281706f5e4d3c2b1a0';
    const session = fakeSession({ '1': JSON.stringify({ user: { id: 7 }, access_token: token }), '2': JSON.stringify({ items: [1, 2, 3, 4, 5] }) }, { auth: JSON.stringify({ token }) });
    const recorder = new NetworkRecorder();
    await recorder.attach(session, 'T1');
    session.emit('Network.requestWillBeSent', { requestId: '0', type: 'Document', frameId: 'T1', request: { url: 'https://app.acme.test/login', method: 'GET', headers: {} } });
    session.emit('Network.requestWillBeSent', { requestId: '1', type: 'Fetch', frameId: 'T1', request: { url: 'https://api.acme.test/auth/login', method: 'POST', headers: { 'Content-Type': 'application/json' }, postData: JSON.stringify({ email: 'a@b.test', password: 'hunter22' }) } });
    session.emit('Network.responseReceived', { requestId: '1', response: { status: 200, headers: { 'content-type': 'application/json' }, mimeType: 'application/json' } });
    session.emit('Network.responseReceivedExtraInfo', { requestId: '1', headers: { 'set-cookie': 'sid=s3cr3tsession1234; Path=/; HttpOnly' } });
    session.emit('Network.loadingFinished', { requestId: '1' });
    session.emit('Network.requestWillBeSent', { requestId: '2', type: 'XHR', frameId: 'T1', request: { url: 'https://api.acme.test/v1/items?limit=5', method: 'GET', headers: { Authorization: `Bearer ${token}` } } });
    session.emit('Network.requestWillBeSentExtraInfo', { requestId: '2', headers: { cookie: 'sid=s3cr3tsession1234; _ga=GA1.2.3' } });
    session.emit('Network.responseReceived', { requestId: '2', response: { status: 200, headers: {}, mimeType: 'application/json' } });
    session.emit('Network.loadingFinished', { requestId: '2' });
    session.emit('Network.requestWillBeSent', { requestId: '3', type: 'Fetch', frameId: 'T1', request: { url: 'https://www.google-analytics.com/collect', method: 'POST', headers: {} } });
    session.emit('Network.requestWillBeSent', { requestId: '4', type: 'Fetch', frameId: 'T1', request: { url: 'https://app.acme.test/main.js', method: 'GET', headers: {} } });
    await recorder.settle();
    const trace = recorder.trace();
    expect(trace.origin).toBe('https://app.acme.test');
    expect(trace.calls.map(call => call.url)).toEqual(['https://api.acme.test/auth/login', 'https://api.acme.test/v1/items?limit=5']);
    const [login, items] = trace.calls;
    expect(login!.login).toBe(true);
    expect(login!.setsCookies).toEqual(['sid']);
    expect(login!.requestBody).toEqual({ email: 'a@b.test', password: '[secret]' });
    expect(login!.responseBody).toEqual({ user: { id: 7 }, access_token: '[secret]' });
    expect(items!.auth).toEqual([
      { in: 'header', name: 'Authorization', scheme: 'bearer', from: { call: 0, path: 'access_token' } },
      { in: 'cookie', name: 'sid', scheme: null, from: { cookie: 'sid' } },
    ]);
    expect(items!.requestHeaders).toMatchObject({ authorization: '[secret]', cookie: '[secret]' });
    expect(items!.responseBody).toEqual({ items: [1, 2, 3] });
    const text = JSON.stringify(trace);
    for (const secret of [token, 's3cr3tsession1234', 'hunter22']) expect(text).not.toContain(secret);
  });

  it('marks a same-site form POST as document-form and keeps the per-shape cap', async () => {
    const session = fakeSession({});
    const recorder = new NetworkRecorder({ origin: 'https://shop.test/' });
    await recorder.attach(session, 'T');
    session.emit('Network.requestWillBeSent', { requestId: 'f', type: 'Document', frameId: 'T', request: { url: 'https://shop.test/session', method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, postData: 'user=a&password=b' } });
    for (let i = 0; i < 5; i++) session.emit('Network.requestWillBeSent', { requestId: `p${i}`, type: 'Fetch', request: { url: `https://shop.test/api/ping?n=${i}`, method: 'GET', headers: {} } });
    const trace = recorder.trace();
    expect(trace.calls[0]).toMatchObject({ resourceType: 'document-form', login: true, requestBody: { user: 'a', password: '[secret]' } });
    expect(trace.calls.filter(call => call.url.includes('/api/ping'))).toHaveLength(3);
    expect(recorder.dropped).toBe(2);
  });

  it('keeps a sign-in answer read while paused at the response stage, after the page navigated away from it, and always continues', async () => {
    const sent: string[] = [];
    const listeners = new Map<string, Array<(params: never) => void>>();
    const session: CdpLike & { emit(event: string, params: unknown): void } = {
      on: (event, listener) => { listeners.set(event, [...listeners.get(event) ?? [], listener]); },
      emit: (event, params) => { for (const listener of listeners.get(event) ?? []) listener(params as never); },
      send: async (method) => {
        sent.push(method);
        if (method === 'Network.getResponseBody') throw new Error('No resource with given identifier found');
        if (method === 'Fetch.getResponseBody') return { body: Buffer.from(JSON.stringify({ data: { token: 'tok_abcdefgh12345678' } })).toString('base64'), base64Encoded: true };
        return {};
      },
    };
    const recorder = new NetworkRecorder({ origin: 'https://app.acme.test' });
    await recorder.attach(session, 'T1');
    expect(sent).toContain('Fetch.enable');
    session.emit('Network.requestWillBeSent', { requestId: '1', type: 'XHR', frameId: 'T1', request: { url: 'https://app.acme.test/api/auth/login', method: 'POST', headers: { 'Content-Type': 'application/json' }, postData: JSON.stringify({ email: 'a@b.test', password: 'hunter22' }) } });
    session.emit('Fetch.requestPaused', { requestId: 'interception-1', networkId: '1', responseStatusCode: 201, responseHeaders: [{ name: 'Content-Type', value: 'application/json' }] });
    await recorder.settle();
    session.emit('Network.responseReceived', { requestId: '1', response: { status: 201, headers: { 'content-type': 'application/json' }, mimeType: 'application/json' } });
    session.emit('Network.loadingFinished', { requestId: '1' });
    session.emit('Fetch.requestPaused', { requestId: 'interception-2', networkId: '9', responseStatusCode: 200, responseHeaders: [] });
    await recorder.settle();
    expect(sent.filter(method => method === 'Fetch.continueResponse')).toHaveLength(2);
    expect(sent).not.toContain('Network.getResponseBody');
    expect(recorder.trace().calls[0]).toMatchObject({ login: true, responseBody: { data: { token: '[secret]' } } });
  });
});

describe('NetworkRecorder sign-in kind', () => {
  it('records a Google sign-in when the tab itself goes to Google, not when a frame loads Google', async () => {
    const framed = fakeSession({});
    const onPage = new NetworkRecorder();
    await onPage.attach(framed, 'T1');
    framed.emit('Network.requestWillBeSent', { requestId: '0', type: 'Document', frameId: 'T1', request: { url: 'https://app.acme.test/login', method: 'GET', headers: {} } });
    framed.emit('Network.requestWillBeSent', { requestId: '1', type: 'Document', frameId: 'F2', request: { url: 'https://accounts.google.com/gsi/iframe/select', method: 'GET', headers: {} } });
    await onPage.settle();
    expect(onPage.trace().signIn).toBeUndefined();

    const top = fakeSession({});
    const google = new NetworkRecorder();
    await google.attach(top, 'T1');
    top.emit('Network.requestWillBeSent', { requestId: '0', type: 'Document', frameId: 'T1', request: { url: 'https://app.acme.test/login', method: 'GET', headers: {} } });
    top.emit('Network.requestWillBeSent', { requestId: '1', type: 'Document', frameId: 'T1', request: { url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x', method: 'GET', headers: {} } });
    await google.settle();
    expect(google.trace().signIn).toBe('google');
  });
});
