import { describe, expect, it } from 'vitest';
import { buildTrace, credentialsOf, fitJson, hasPasswordField, isAppCall, isFirstParty, multipartFields, registrableDomain, requestBodyValue, scrubJson, secretLooking, traceHeaders, traceUrl, trimJson, type RawCall } from './network-trace.js';

const call = (over: Partial<RawCall>): RawCall => ({ method: 'GET', url: 'https://app.acme.test/api', kind: 'fetch', headers: {}, status: 200, responseHeaders: {}, setCookies: [], ...over });
const at = new Date('2026-11-29T00:00:00Z');

describe('first party', () => {
  it('compares registrable domains', () => {
    expect(registrableDomain('api.app.acme.com')).toBe('acme.com');
    expect(registrableDomain('shop.acme.co.uk')).toBe('acme.co.uk');
    expect(registrableDomain('one.vercel.app')).toBe('one.vercel.app');
    expect(registrableDomain('127.0.0.1')).toBe('127.0.0.1');
    expect(registrableDomain('localhost')).toBe('localhost');
    expect(isFirstParty('https://app.acme.com', 'https://api.acme.com/v1')).toBe(true);
    expect(isFirstParty('https://one.vercel.app', 'https://two.vercel.app/x')).toBe(false);
    expect(isFirstParty('https://app.acme.com', 'https://acme.com.evil.test/')).toBe(false);
  });
});

describe('credentials and their sources', () => {
  it('reads bearer, basic, named headers, session cookies and token-like query values; skips tracking cookies and plain headers', () => {
    const found = credentialsOf(call({ url: 'https://a.test/x?api_key=k123456&page=2', headers: { authorization: 'Basic dXNlcjpwYXNz', 'x-csrf-token': 'abc', accept: 'application/json', 'x-request-id': 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig', cookie: '_ga=GA1.1.1; partnero_session_uuid=9f2c1d7e-4b3a-4c2d-9e8f-1a2b3c4d5e6f; __hstc=12345678.abcdef0123456789abcdef0123456789.1700000000000.1700000000000.1700000000000.1; session_id=s1; theme=dark' } }));
    expect(found.map(item => `${item.in}:${item.name}:${item.scheme}`)).toEqual(['header:Authorization:basic', 'header:x-csrf-token:null', 'cookie:session_id:null', 'query:api_key:null']);
  });

  it('a credential-named header holding a plain word (st-auth-mode: cookie) hides no structure: the cookie credential stays in: cookie', () => {
    const trace = buildTrace({
      origin: 'https://app.acme.test', startedAt: at, stoppedAt: at, storage: new Map(),
      calls: [call({ url: 'https://app.acme.test/api/me', headers: { 'st-auth-mode': 'cookie', cookie: 'sAccessToken=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl' }, body: { note: 'cookie banner' } })],
    });
    expect(trace.calls[0]!.auth.map(auth => `${auth.in}:${auth.name}`)).toEqual(['header:st-auth-mode', 'cookie:sAccessToken']);
    expect(trace.calls[0]!.responseBody).toEqual({ note: 'cookie banner' });
  });

  it('a record id the app sends back (x-business-id: an ObjectId) keeps its source but stays visible in paths and answers; tokens stay hidden', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl';
    const business = '656f1c2e9b1e8a3f4c2d1e0a';
    const trace = buildTrace({
      origin: 'https://app.acme.test', startedAt: at, stoppedAt: at, storage: new Map(),
      calls: [
        call({ method: 'POST', url: 'https://app.acme.test/api/login', postData: '{"email":"a@b.co","password":"hunter2pass"}', headers: { 'content-type': 'application/json' }, body: { data: { accessToken: jwt, business: { _id: business } } }, leaves: new Map([[jwt, 'data.accessToken'], [business, 'data.business._id']]) }),
        call({ url: `https://app.acme.test/api/businesses/${business}/store`, headers: { authorization: `Bearer ${jwt}`, 'x-business-id': business, 'x-api-key': 'k_8ZpQ2mX9vT4rL7wN3bY6cH1dJ5fG0sA' }, body: { id: business } }),
      ],
    });
    const read = trace.calls[1]!;
    expect(read.url).toBe(`https://app.acme.test/api/businesses/${business}/store`);
    expect(read.responseBody).toEqual({ id: business });
    expect(read.auth.find(auth => auth.name === 'x-business-id')?.from).toEqual({ call: 0, path: 'data.business._id' });
    expect(read.requestHeaders).toMatchObject({ authorization: '[secret]', 'x-api-key': '[secret]', 'x-business-id': business });
    expect(trace.calls[0]!.responseBody).toEqual({ data: { accessToken: '[secret]', business: { _id: business } } });
  });

  it('traces a token to an earlier answer, to storage, to a cookie, or to nothing', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJlLXZhbHVl';
    const stored = 'st_1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d';
    const trace = buildTrace({
      origin: 'https://app.acme.test', startedAt: at, stoppedAt: at,
      storage: new Map([[stored, { storage: 'localStorage' as const, key: 'apiToken' }]]),
      calls: [
        call({ method: 'POST', url: 'https://app.acme.test/oauth/token', body: { data: { jwt } }, leaves: new Map([[jwt, 'data.jwt']]) }),
        call({ url: 'https://app.acme.test/api/a', headers: { authorization: `Bearer ${jwt}` } }),
        call({ url: 'https://app.acme.test/api/b', headers: { 'x-api-key': stored } }),
        call({ url: 'https://app.acme.test/api/c', headers: { 'x-xsrf-token': 'xsrf-value-123', cookie: 'XSRF-TOKEN=xsrf-value-123' } }),
        call({ url: 'https://app.acme.test/api/d', headers: { authorization: 'Token unknown-token-value-1234' } }),
      ],
    });
    expect(trace.calls.map(item => item.auth[0]?.from)).toEqual([undefined, { call: 0, path: 'data.jwt' }, { storage: 'localStorage', key: 'apiToken' }, { cookie: 'XSRF-TOKEN' }, null]);
    expect(trace.calls[4]!.auth[0]!.scheme).toBe('token');
    expect(trace.calls[0]!.login).toBe(true);
    expect(trace.calls[0]!.responseBody).toEqual({ data: { jwt: '[secret]' } });
    expect(JSON.stringify(trace)).not.toMatch(/eyJhbGci|st_1a2b|xsrf-value|unknown-token/);
  });

  it('marks the call that set a session cookie later sent as the login', () => {
    const trace = buildTrace({
      origin: 'https://acme.test', startedAt: at, stoppedAt: at, storage: new Map(),
      calls: [call({ url: 'https://acme.test/session', method: 'POST', setCookies: [{ name: 'connect.sid', value: 's%3Aabcdef123456' }] }), call({ headers: { cookie: 'connect.sid=s%3Aabcdef123456' } })],
    });
    expect(trace.calls[0]).toMatchObject({ login: true, setsCookies: ['connect.sid'] });
    expect(trace.calls[1]!.auth).toEqual([{ in: 'cookie', name: 'connect.sid', scheme: null, from: { cookie: 'connect.sid' } }]);
    expect(trace.calls[1]!.requestHeaders.cookie).toBe('[secret]');
  });
});

describe('scrubbing', () => {
  it('keeps plain query values and hides secret ones', () => {
    expect(traceUrl('https://u:p@a.test/x?limit=5&token=abc&q=ab', new Set(['ab']))).toBe('https://a.test/x?limit=5&token=[secret]&q=[secret]');
    expect(traceUrl('https://a.test/hooks/k_8ZpQ2mX9vT4rL7wN3bY6cH1dJ5fG0sA/run', new Set())).toBe('https://a.test/hooks/[secret]/run');
    // An opaque address has the origin "null": it is named by its scheme, never rebuilt into something that is not an address (ezycommunity).
    expect(traceUrl('data:application/json,{"a":1}', new Set())).toBe('data:…');
    expect(traceUrl('blob:https://a.test/9f1c', new Set())).toBe('blob:…');
    const web = 'AIzaSyA1b2C3d4E5f6G7h8I9j0KlMnOpQrStUvW';
    expect(traceUrl(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${web}`, new Set())).toBe(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${web}`);
  });

  it('keeps every header name, hiding secret values', () => {
    expect(traceHeaders({ accept: 'application/json', authorization: 'Bearer x', 'x-team': 'blue', 'x-session': 'one', cookie: 'a=b' }, new Set())).toEqual({ accept: 'application/json', authorization: '[secret]', cookie: '[secret]', 'x-session': '[secret]', 'x-team': 'blue' });
  });

  it('hides secret-named fields and known or secret-looking values, keeping ids and descriptions', () => {
    const scrubbed = scrubJson({ id: '3f2b6c1e-8a4d-4b7e-9c2a-1d5e6f7a8b9c', password: 'x', tokens: { access: 'a', expires_in: 3600 }, author: 'Jane Doe', note: 'has known-secret-1 inside', key2: 'ghp_aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5' }, new Set(['known-secret-1']));
    expect(scrubbed).toEqual({ id: '3f2b6c1e-8a4d-4b7e-9c2a-1d5e6f7a8b9c', password: '[secret]', tokens: { access: '[secret]', expires_in: 3600 }, author: 'Jane Doe', note: 'has [secret] inside', key2: '[secret]' });
    expect(secretLooking('hello world this is long')).toBe(false);
  });
  it('hides a bracketed form field by its last part (Rails user[password], user[authenticity_token])', () => {
    expect(scrubJson({ 'user[email]': 'a@b.co', 'user[password]': 'Hunter2!pass', 'user[remember_me]': ['0', '1'], authenticity_token: 'abc' }, new Set()))
      .toEqual({ 'user[email]': 'a@b.co', 'user[password]': '[secret]', 'user[remember_me]': ['0', '1'], authenticity_token: '[secret]' });
  });
  it('hides a named field by its own name (SuperTokens formFields: [{id: "password", value}]) and counts it as a sign-in', () => {
    const body = { formFields: [{ id: 'email', value: 'a@b.co' }, { id: 'password', value: 'nK*K!jyey_6wkZB' }] };
    expect(scrubJson(body, new Set())).toEqual({ formFields: [{ id: 'email', value: 'a@b.co' }, { id: 'password', value: '[secret]' }] });
    expect(hasPasswordField(body)).toBe(true);
    expect(hasPasswordField({ formFields: [{ id: 'email', value: 'a@b.co' }] })).toBe(false);
  });
  it('keeps a small count under a signature or token name, but hides numeric PINs, codes and long numbers', () => {
    expect(scrubJson({ dynamicTables: { Signature: 0, AuthConfig: 2, Note: 0 }, pin: 12, code: 123456, session_id: 48213977, token: 'abcdef' }, new Set()))
      .toEqual({ dynamicTables: { Signature: 0, AuthConfig: 2, Note: 0 }, pin: '[secret]', code: '[secret]', session_id: '[secret]', token: '[secret]' });
  });
});

describe('caps', () => {
  it('cuts arrays to 3 and depth to 6', () => {
    expect(trimJson([1, 2, 3, 4])).toEqual([1, 2, 3]);
    expect(trimJson({ a: { b: { c: { d: { e: { f: { g: 1 } } } } } } })).toEqual({ a: { b: { c: { d: { e: { f: {} } } } } } });
  });

  it('fits a body under its byte cap', () => {
    const big = { rows: Array.from({ length: 3 }, () => ({ text: 'x'.repeat(5_000) })) };
    expect(Buffer.byteLength(JSON.stringify(fitJson(big, 8_192)))).toBeLessThanOrEqual(8_192);
  });

  it('keeps 400 calls at most and 3 of each method + path + query names, and drops third parties', () => {
    const calls = [
      ...Array.from({ length: 5 }, (_, i) => call({ url: `https://acme.test/api/item?id=${i}` })),
      call({ url: 'https://acme.test/api/item?id=1&x=2' }),
      call({ url: 'https://tracker.test/collect' }),
      ...Array.from({ length: 500 }, (_, i) => call({ url: `https://acme.test/api/n${i}` })),
    ];
    const trace = buildTrace({ origin: 'https://acme.test', startedAt: at, stoppedAt: at, storage: new Map(), calls });
    expect(trace.calls).toHaveLength(400);
    expect(trace.calls.filter(item => item.url.startsWith('https://acme.test/api/item?id=') && !item.url.includes('&'))).toHaveLength(3);
    expect(trace.calls.some(item => item.url.includes('tracker'))).toBe(false);
    expect(trace).toMatchObject({ version: 1, origin: 'https://acme.test', startedAt: at.toISOString() });
  });

  it('keeps an app\'s calls to its backend on another site (a Supabase project) when they send a credential, and drops trackers', () => {
    const anon = 'eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.c2lnbmF0dXJlLXZhbHVlLTEyMzQ';
    const calls = [
      call({ method: 'POST', url: 'https://abc123.supabase.co/auth/v1/token?grant_type=password', headers: { apikey: anon, 'content-type': 'application/json' }, postData: '{"email":"a@b.test","password":"hunter22"}' }),
      call({ url: 'https://abc123.supabase.co/rest/v1/opportunities?select=*', headers: { apikey: anon, authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.dXNlci1zZXNzaW9uLXRva2Vu' } }),
      call({ url: 'https://tracker.test/collect?v=1', headers: { cookie: '_ga=GA1.2.3' } }),
    ];
    const trace = buildTrace({ origin: 'https://app.acme.test', startedAt: at, stoppedAt: at, storage: new Map(), calls });
    expect(trace.calls.map(item => [item.url.split('?')[0], item.firstParty])).toEqual([['https://abc123.supabase.co/auth/v1/token', false], ['https://abc123.supabase.co/rest/v1/opportunities', false]]);
    expect(isAppCall('https://app.acme.test', calls[2]!)).toBe(false);
    // A tracker's id in the query, and a sign-in provider's own header, are not the app's backend.
    // A sign-in on another site (Cognito) carries the password: it is the app's sign-in, kept with its token answer.
    expect(isAppCall('https://app.acme.test', call({ method: 'POST', url: 'https://cognito-idp.us-east-1.amazonaws.com/', headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'AWSCognitoIdentityProviderService.InitiateAuth' }, postData: '{"AuthFlow":"USER_PASSWORD_AUTH","ClientId":"abc","AuthParameters":{"USERNAME":"a@b.co","PASSWORD":"pw-123456"}}' }))).toBe(true);
    expect(isAppCall('https://app.acme.test', call({ method: 'POST', url: 'https://www.google-analytics.com/g/collect?v=2&tid=G-E0J0J41ZRF&gtm=45je5bq0v9208935690za200zd9208935690' }))).toBe(false);
    expect(isAppCall('https://app.acme.test', call({ method: 'POST', url: 'https://accounts.google.com/v3/signin/_/AccountsSignInUi/browserinfo', headers: { 'x-browser-validation': 'Xk3vQ9mZp2LrT8wYc5NbH1dJ7fG0sA4e' } }))).toBe(false);
    expect(isAppCall('https://app.acme.test', call({ method: 'POST', url: 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=AIzaSyA1b2C3d4E5f6G7h8I9j0KlMnOpQrStUvW' }))).toBe(true);
    expect(isAppCall('https://app.acme.test', call({ url: 'https://api.other.test/v1/items', headers: { 'x-auth-token': 'Xk3vQ9mZp2LrT8wYc5NbH1dJ7fG0sA4e' } }))).toBe(true);
    // The anon key is given to every visitor: kept as is; the user's own token is never.
    expect(trace.calls[1]!.auth.find(item => item.name.toLowerCase() === 'apikey')).toMatchObject({ publishable: anon });
    expect(trace.calls[1]!.auth.find(item => item.name.toLowerCase() === 'authorization')?.publishable).toBeUndefined();
  });
});

describe('browser noise and request bodies', () => {
  it('takes browser-added headers and analytics cookies for noise, not credentials', () => {
    const creds = credentialsOf(call({ headers: {
      'x-browser-validation': 'qJ8zT2kV9mN4pL7wR1sX5yB3cF6hG0dE', 'x-client-data': 'CIa2yQEIpbbJAQipncoBCOKTywEIlKHLAQ==',
      cookie: 'AMP_1a2b3c=eyJkZXZpY2VJZCI6ImFiYzEyMyJ9AbCdEfGhIjKlMnOp; _twpid=tw.1732838400.9876543210abcdef; _lfa=LF1.1.a9b8c7d6e5f4a3b2.1732838400000',
    } }));
    expect(creds).toEqual([]);
  });

  it('keeps the text fields of a multipart body and leaves files out', () => {
    const body = ['------WebKitFormBoundaryAbC123', 'Content-Disposition: form-data; name="email"', '', 'a@b.test',
      '------WebKitFormBoundaryAbC123', 'Content-Disposition: form-data; name="password"', '', 'hunter22',
      '------WebKitFormBoundaryAbC123', 'Content-Disposition: form-data; name="avatar"; filename="a.png"', 'Content-Type: image/png', '', '\u0089PNG',
      '------WebKitFormBoundaryAbC123--', ''].join('\r\n');
    expect(multipartFields(body)).toEqual({ email: 'a@b.test', password: 'hunter22' });
    expect(requestBodyValue(body, 'multipart/form-data')).toEqual({ email: 'a@b.test', password: 'hunter22' });
    expect(requestBodyValue('not a multipart body', 'multipart/form-data')).toBeNull();
  });
});
