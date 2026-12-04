import { describe, expect, it } from 'vitest';
import { bannerButton, chooserOptions, keygrabWall, runKeygrab, startCandidates, type KeyView, type KeygrabPort } from './keygrab.js';

type Ctl = string | { name: string; leaf?: boolean; href?: string; footer?: boolean };
interface Page { text: string; captchaFrame?: boolean; untickedTerms?: string; controls?: Ctl[]; fields?: string[]; password?: boolean; on?: Record<string, string>; key?: boolean }

/** A scripted site: pages by address, a click moves to the page its name maps to, anything unlisted is a 404. */
function fakeSite(pages: Record<string, Page>, start = 'https://vendor.example/', extra: { login?: { ok: boolean; to?: string }; code?: string; email?: string; html?: Record<string, string>; status?: Record<string, number> } = {}) {
  let at = start;
  const log: string[] = [];
  const captures: Array<string | undefined> = [];
  const filled: Array<[string, string | undefined]> = [];
  const pageOf = (url: string): Page => pages[url] ?? { text: '404 page not found' };
  const port: KeygrabPort = {
    open: async url => { log.push(`open ${url}`); at = url; return undefined; },
    look: async (): Promise<KeyView> => { const p = pageOf(at); return { url: at, text: p.text, controls: (p.controls ?? []).map(c => typeof c === 'string' ? { name: c } : c), fields: p.fields ?? [], hasPassword: p.password === true, ...(p.untickedTerms ? { untickedTerms: p.untickedTerms } : {}), ...(p.captchaFrame ? { captchaFrame: true } : {}) }; },
    click: async name => {
      log.push(`click ${name}`);
      const to = pageOf(at).on?.[name];
      if (!to) return `Nothing on the page shows "${name}".`;
      at = to;
      return undefined;
    },
    fill: async (name, text) => { log.push(`fill ${name}`); filled.push([name, text]); return undefined; },
    login: async () => { log.push('login'); const l = extra.login ?? { ok: false }; if (l.ok && l.to) at = l.to; return { ok: l.ok, message: l.ok ? 'Signed in.' : 'no saved login' }; },
    emailCode: async () => { log.push('emailCode'); return extra.code; },
    emailLink: async () => { log.push('emailLink'); return false; },
    capture: async target => { captures.push(target); log.push(`capture ${target ?? '(page)'}`); return pageOf(at).key ? { ok: true, message: 'SAVED' } : { ok: false, message: 'Not saved: no key was found' }; },
    ...(extra.html ? { probe: async (url: string) => { log.push(`probe ${url}`); const final = extra.html![url]; return final ? { html: true, status: extra.status?.[url] ?? 200, url: final } : { html: false, status: 404, url }; } } : {}),
    screenshot: async () => '/tmp/shots/vendor.png',
    profileEmail: async () => extra.email ?? 'user@example.com',
  };
  return { port, log, captures, filled, at: () => at };
}
describe('an authenticator page', () => {
  const pages = {
    'https://vendor.example/': { text: 'Two-factor authentication. Enter the 6-digit code from your authenticator app', controls: ['Verify'], fields: ['Authentication code'], on: { Verify: 'https://vendor.example/keys' } },
    'https://vendor.example/keys': { text: 'API keys', controls: ['Create API key'], on: { 'Create API key': 'https://vendor.example/keys/made' } },
    'https://vendor.example/keys/made': { text: 'Your new key', controls: ['Copy'], key: true },
  };
  it('is passed with the code from the kept seed, typed once', async () => {
    const site = fakeSite(pages);
    let asked = 0;
    const done = await runKeygrab({ ...site.port, authenticatorCode: async () => { asked++; return '123456'; } }, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined });
    expect(site.filled).toContainEqual(['Authentication code', '123456']);
    expect(site.log).toContain('click Verify');
    expect(asked).toBe(1);
    expect(done).toMatchObject({ ok: true });
  });
  it('is still a wall for a person when no seed is kept, or the code was texted', async () => {
    const none = fakeSite(pages);
    expect(await runKeygrab({ ...none.port, authenticatorCode: async () => undefined }, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined })).toMatchObject({ ok: false, stop: { kind: 'mfa' } });
    const texted = fakeSite({ 'https://vendor.example/': { text: 'Two-factor authentication. We sent a code to your phone by text message', controls: ['Verify'], fields: ['Code'] } });
    let asked = 0;
    await runKeygrab({ ...texted.port, authenticatorCode: async () => { asked++; return '123456'; } }, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined });
    expect(asked).toBe(0);
    expect(texted.filled).toEqual([]);
  });
});

const run = (site: ReturnType<typeof fakeSite>, over: Partial<Parameters<typeof runKeygrab>[1]> = {}) => runKeygrab(site.port, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined, ...over });

const keysPage: Page = { text: 'API keys\nYou have no API keys yet.', controls: ['Create new secret key', 'Docs'], on: { 'Create new secret key': 'https://vendor.example/keys/new' } };
const newKey: Page = { text: 'Create key', fields: ['Name'], controls: ['Cancel', 'Create secret key'], on: { 'Create secret key': 'https://vendor.example/keys/made' } };
const madeKey: Page = { text: 'Your key was created. Save it now.', controls: ['Done'], key: true };

describe('keygrab sign-in order', () => {
  it('signs in with Google first, finds the API keys link, names the key ClikCode and captures it unseen', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Welcome', controls: ['Continue with Google', 'Continue with GitHub', 'Log in'], on: { 'Continue with Google': 'https://accounts.google.com/chooser', 'Continue with GitHub': 'https://github.com/login' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://accounts.google.com/consent' } },
      'https://accounts.google.com/consent': { text: 'Sign in to Acme', controls: ['Continue'], on: { Continue: 'https://vendor.example/dashboard' } },
      'https://vendor.example/dashboard': { text: 'Dashboard', controls: ['Overview', 'API Keys', 'Billing'], on: { 'API Keys': 'https://vendor.example/keys' } },
      'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    });
    const done = await run(site);
    expect(done).toMatchObject({ ok: true, route: 'google' });
    expect(site.log).not.toContain('login');
    expect(site.log.some(l => l.includes('github'))).toBe(false);
    expect(site.filled).toContainEqual(['Name', 'ClikCode']);
    expect(site.captures).toEqual([undefined]);
  });

  it('uses the saved Google login at a password screen before declaring a sign-in wall', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Welcome', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://accounts.google.com/password' } },
      'https://accounts.google.com/password': { text: 'Enter your password', password: true, fields: ['Password'] },
      'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    }, 'https://vendor.example/', { login: { ok: true, to: 'https://vendor.example/keys' } });
    expect(await run(site)).toMatchObject({ ok: true, route: 'google' });
    expect(site.log.filter(item => item === 'login')).toHaveLength(1);
  });

  it('does not repeat a saved provider login that returns to the same password screen', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Welcome', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://accounts.google.com/password' } },
      'https://accounts.google.com/password': { text: 'Enter your password', password: true, fields: ['Password'] },
    }, 'https://vendor.example/', { login: { ok: true, to: 'https://accounts.google.com/password' } });
    expect(await run(site)).toMatchObject({ ok: false, stop: { kind: 'password' } });
    expect(site.log.filter(item => item === 'login')).toHaveLength(1);
  });

  it('uses GitHub when Google is not offered, signing in to GitHub with the saved login', async () => {
    const pages: Record<string, Page> = {
      'https://github.com/login/oauth/authorize': { text: 'Authorize Acme', controls: ['Authorize acme-app'], on: { 'Authorize acme-app': 'https://vendor.example/developers' } },
      'https://vendor.example/developers': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    };
    const site2 = fakeSite({ 'https://vendor.example/': { text: 'Welcome', controls: ['Continue with GitHub'], on: { 'Continue with GitHub': 'https://github.com/login' } }, 'https://github.com/login': { text: 'Sign in to GitHub', password: true, fields: ['Password'] }, ...pages }, 'https://vendor.example/', { login: { ok: true, to: 'https://github.com/login/oauth/authorize' } });
    const done = await run(site2);
    expect(done).toMatchObject({ ok: true, route: 'github' });
    expect(site2.log).toContain('login');
  });

  it('falls back to the profile email: sign-up form filled from the profile, then the emailed code', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Create your account', fields: ['Email', 'Password'], password: true, controls: ['Sign up'], on: { 'Sign up': 'https://vendor.example/verify' } },
      'https://vendor.example/verify': { text: 'Check your email. Enter the verification code we sent.', fields: ['Code'], controls: ['Verify'], on: { Verify: 'https://vendor.example/keys' } },
      'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    }, 'https://vendor.example/', { code: '482913' });
    const done = await run(site);
    expect(done).toMatchObject({ ok: true, route: 'email' });
    expect(site.filled).toContainEqual(['Email', undefined]);
    expect(site.filled).toContainEqual(['Password', undefined]);
    expect(site.filled).toContainEqual(['Code', '482913']);
  });
});

describe('keygrab sign-in wording', () => {
  it('takes "Start free with Google" and does not capture a key-shaped word on a marketing page', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Trusted by 3M users. communication_api_v2_platform_1234 Start free', controls: ['Start free with Google', 'Start free with Email'], on: { 'Start free with Google': 'https://vendor.example/keys' }, key: true },
      'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    });
    const done = await run(site);
    expect(done).toMatchObject({ ok: true, route: 'google' });
    expect(site.log[1]).toBe('click Start free with Google');
  });
  it('finds a sign-up entry by its accessible name when the visible words are different', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Developer center. Show all products', controls: ['go to the sign up page in a new tab', 'View all'], on: { 'go to the sign up page in a new tab': 'https://vendor.example/signup' } },
      'https://vendor.example/signup': { text: 'Join', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://vendor.example/keys' } },
      'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    });
    expect((await run(site)).ok).toBe(true);
    expect(site.log).not.toContain('click View all');
  });
  it('signs in through a "Sign up for free" entry on a page that has no provider buttons', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Welcome to the developer center', controls: ['Sign up for free'], on: { 'Sign up for free': 'https://vendor.example/signup' } },
      'https://vendor.example/signup': { text: 'Join', controls: ['Continue with GitHub'], on: { 'Continue with GitHub': 'https://vendor.example/keys' } },
      'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    });
    expect(await run(site)).toMatchObject({ ok: true, route: 'github' });
  });
});

describe('keygrab and slow pages', () => {
  it("looks again at a page that says it is loading", async () => {
    const site = fakeSite({ 'https://vendor.example/': { text: 'Hi', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://vendor.example/keys' } }, 'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey });
    let looks = 0;
    const real = site.port.look;
    site.port.look = async () => { const v = await real(); return v.url.endsWith('/keys') && looks++ < 2 ? { url: v.url, text: "Just a minute, we're loading…", controls: [], fields: [], hasPassword: false } : v; };
    expect((await run(site)).ok).toBe(true);
    expect(looks).toBeGreaterThan(2);
  });
});

describe('keygrab email route on a log-in page', () => {
  it('goes to the sign-up link before filling when it lands on a log-in form it has no login for', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Log in', fields: ['E-mail', 'Password'], password: true, controls: ['Log in', 'Sign up here'], on: { 'Sign up here': 'https://vendor.example/signup' } },
      'https://vendor.example/signup': { text: 'Create your account', fields: ['E-mail', 'Password'], password: true, controls: ['Create account', 'Login here'], on: { 'Create account': 'https://vendor.example/keys' } },
      'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    });
    expect(await run(site)).toMatchObject({ ok: true, route: 'email' });
    const at = (needle: string) => site.log.indexOf(needle);
    expect(at('click Sign up here')).toBeGreaterThan(-1);
    expect(at('click Sign up here')).toBeLessThan(at('fill E-mail'));
  });
});

describe('keygrab email route when the form is not accepted', () => {
  it('stops with the form on screen instead of wandering', async () => {
    const form: Page = { text: 'Choose your plan. Please select a plan.', fields: ['Work email', 'Password'], password: true, controls: ['Create account'], on: { 'Create account': 'https://vendor.example/' } };
    const site = fakeSite({ 'https://vendor.example/': form });
    const done = await run(site);
    expect(done.ok).toBe(false);
    expect(site.log.some(l => l.startsWith('open ') && l !== 'open https://vendor.example/')).toBe(false);
    if (!done.ok) expect(done.stop.pageText).toContain('Please select a plan');
  });
  it('a terms box left unticked is a typed decision, never ticked (easyhire)', async () => {
    const form: Page = { text: 'Create your account', fields: ['Work email*', 'Password*'], password: true, controls: ['Sign up here'], untickedTerms: 'I agree to the Terms and Conditions *', on: { 'Sign up here': 'https://vendor.example/' } };
    const site = fakeSite({ 'https://vendor.example/': form });
    const done = await run(site);
    expect(done).toMatchObject({ ok: false, stop: { human: { kind: 'decision', reasonCode: 'terms-checkbox' } } });
    expect(site.log.some(l => /click I agree/.test(l))).toBe(false);
  });
  it("an app page after sign-in is not a sign-up form: its boxes are never filled (alias-url-shortener)", async () => {
    const login: Page = { text: 'Log in', fields: ['Email', 'Password'], password: true, controls: ['Log in'], on: { 'Log in': 'https://vendor.example/dashboard' } };
    const dash: Page = { text: 'My Links Dashboard', fields: ['Paste a URL and press Enter to shorten it…'], controls: ['Create', 'Settings'] };
    const site = fakeSite({ 'https://vendor.example/': login, 'https://vendor.example/dashboard': dash });
    site.port.login = async () => { site.log.push('login'); return { ok: false, message: 'no saved login' }; };
    const opened = site.port.look;
    let first = true;
    site.port.look = async () => { if (first && site.log.includes('login')) { first = false; await site.port.open('https://vendor.example/dashboard'); } return opened(); };
    await run(site);
    expect(site.log.some(l => /^fill Paste a URL/.test(l))).toBe(false);
    expect(site.log).not.toContain('click Create');
  });
  it('a free sign-up ticks its terms box before pressing sign up', async () => {
    const form: Page = { text: 'Create your account', fields: ['Work email*', 'Password*'], password: true, controls: ['Sign up here'], untickedTerms: 'I agree to the Terms and Conditions *', on: { 'Sign up here': 'https://vendor.example/' } };
    const site = fakeSite({ 'https://vendor.example/': form });
    site.port.tickTerms = async () => { delete form.untickedTerms; site.log.push('tick terms'); return true; };
    const done = await run(site);
    expect(done).not.toMatchObject({ stop: { reasonCode: 'terms-checkbox' } });
    expect(site.log.filter(l => l === 'tick terms')).toHaveLength(1);
    expect(site.log.indexOf('tick terms')).toBeLessThan(site.log.lastIndexOf('click Sign up here'));
  });
  it('a sign-up that asks for a card keeps its terms box for the person', async () => {
    const form: Page = { text: 'Start your trial', fields: ['Work email*', 'Password*', 'Card number'], password: true, controls: ['Sign up here'], untickedTerms: 'I agree to the Terms *', on: { 'Sign up here': 'https://vendor.example/' } };
    const site = fakeSite({ 'https://vendor.example/': form });
    let ticked = false;
    site.port.tickTerms = async () => { ticked = true; return true; };
    await run(site);
    expect(ticked).toBe(false);
  });
});

describe('keygrab finding the key page', () => {
  it('tries the common paths when no menu item reads like an API page', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Dashboard', controls: ['Home', 'Settings'] },
      'https://vendor.example/developers': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    });
    const done = await run(site);
    expect(done.ok).toBe(true);
    const opened = site.log.filter(l => l.startsWith('open '));
    expect(opened.slice(0, 4)).toEqual(['open https://vendor.example/', 'open https://vendor.example/settings/api-keys', 'open https://vendor.example/account/api', 'open https://vendor.example/dashboard/api']);
    expect(opened).toContain('open https://vendor.example/developers');
    expect(opened).not.toContain('open https://vendor.example/keys');
  });

  it('takes the link whose text matches API keys before the common paths', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Home', controls: ['Pricing', 'API credentials'], on: { 'API credentials': 'https://vendor.example/anything' } },
      'https://vendor.example/anything': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    });
    expect((await run(site)).ok).toBe(true);
    expect(site.log.filter(l => l.startsWith('open '))).toEqual(['open https://vendor.example/']);
  });

  it('accepts a plain name dialog, and captures with no dialog too', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'API keys page', controls: ['Generate API key'], on: { 'Generate API key': 'https://vendor.example/shown' } },
      'https://vendor.example/shown': { text: 'Here is your key', controls: ['Close'], key: true },
    });
    expect((await run(site)).ok).toBe(true);
    expect(site.filled).toEqual([]);
  });

  it('reveals a key that is hidden behind Show', async () => {
    const site = fakeSite({ 'https://vendor.example/': { text: 'Your API key is hidden', controls: ['Show', 'Revoke key'], key: true } });
    const done = await run(site);
    expect(done.ok).toBe(true);
    expect(site.log).not.toContain('click Revoke key');
  });

  it('never presses delete, revoke, rotate or regenerate', async () => {
    const site = fakeSite({ 'https://vendor.example/': { text: 'API keys: one key exists', controls: ['Regenerate API key', 'Delete key', 'Revoke token'] } });
    const done = await run(site);
    expect(done.ok).toBe(false);
    expect(site.log.some(l => /Regenerate|Delete|Revoke/.test(l))).toBe(false);
  });
});

describe('keygrab walls', () => {
  const wall = async (text: string, extra: Partial<Page> = {}) => {
    const site = fakeSite({ 'https://vendor.example/': { text, controls: ['Continue'], ...extra } });
    return run(site);
  };
  it.each([
    ['Please verify you are human. Complete the captcha', 'captcha'],
    ['Performing security verification. This website uses a security service to protect against malicious bots.', 'captcha'],
    ['Verify your phone number. We texted a code to your phone', 'sms'],
    ['Enter your credit card number to start. Card number', 'payment'],
    ['Identity verification required: upload a government-issued ID', 'identity'],
    ['Thanks for signing up. You are on the waitlist', 'vendor-contact'],
    ['Gmail addresses are not allowed. Use a work email.', 'decision'],
    ['Error 1016 Origin DNS error: Cloudflare is currently unable to resolve your requested domain', 'retire'],
    ['This domain is for sale. Make an offer. Buy now', 'retire'],
  ])('stops with a human step for %s', async (text, kind) => {
    const done = await wall(text);
    expect(done.ok).toBe(false);
    if (!done.ok) {
      expect(done.stop.human).toMatchObject({ kind, url: 'https://vendor.example/' });
      expect(done.stop.human!.instructions).toMatch(/nothing was paid|does not bypass/);
    }
  });
  it('does not mistake a billing link on a page with a Create key button for a payment wall', () => {
    expect(keygrabWall('Billing\nCard number on file ends 4242', true)).toBeUndefined();
    expect(keygrabWall('Billing\nCard number', false)?.kind).toBe('payment');
  });
  it('does not read pricing words on a landing page that offers sign-in as a payment wall', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Plans and pricing. Credit card required for paid plans. Start your free trial', controls: ['Log in', 'Sign up'], on: { 'Sign up': 'https://vendor.example/signup' } },
      'https://vendor.example/signup': { text: 'Create account', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://vendor.example/keys' } },
      'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    });
    expect((await run(site)).ok).toBe(true);
  });
  it('skips a friendly not-found page when trying the common paths', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Dashboard', controls: ['Home'] },
      'https://vendor.example/settings/api-keys': { text: "Oops... Sorry we couldn't find what you were looking for.", controls: ['Go to home'] },
      'https://vendor.example/developers': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    });
    expect((await run(site)).ok).toBe(true);
  });
  it('stops on a wall found after signing in, not only on the first page', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Hi', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://vendor.example/next' } },
      'https://vendor.example/next': { text: 'Almost there: enter your credit card number', controls: ['Pay'] },
    });
    const done = await run(site);
    expect(done.ok === false && done.stop.human?.kind).toBe('payment');
  });
});

describe('keygrab on a retired vendor and a Google chooser', () => {
  it('says the site retired its API when it says so and there is no key page', async () => {
    const site = fakeSite({ 'https://vendor.example/': { text: 'Visual Studio App Center was retired on March 31, 2025. Welcome.', controls: ['Learn more'] } });
    const done = await run(site);
    expect(done.ok === false && done.stop.human).toMatchObject({ kind: 'retire', reasonCode: 'vendor-retired' });
  });
  it("clicks the address when a Google chooser row's name runs the person and the address together", async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Hi', controls: ['Google'], on: { Google: 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['Justin Gracieruser@example.com', 'user@example.com'], on: { 'user@example.com': 'https://vendor.example/keys' } },
      'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    });
    expect((await run(site)).ok).toBe(true);
    expect(site.log).not.toContain('click Justin Gracieruser@example.com');
  });
});

describe('keygrab starting on an API host', () => {
  it('starts from the parent domain when the address is a bare API endpoint', async () => {
    const site = fakeSite({
      'https://api.vendor.example/': { text: '{"code":2004,"message":"Not Authorized"}' },
      'https://vendor.example/': { text: 'API keys', controls: ['Create new secret key'], on: { 'Create new secret key': 'https://vendor.example/keys/new' } },
      'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    }, 'https://api.vendor.example/');
    expect((await run(site, { url: 'https://api.vendor.example/' })).ok).toBe(true);
  });
});

describe('keygrab on a page it does not know', () => {
  it('stops with the page text (about 300 characters), the buttons and a screenshot', async () => {
    const site = fakeSite({ 'https://vendor.example/': { text: 'Pick a data center for your organisation. '.repeat(30), controls: ['EU', 'US'] } });
    const done = await run(site);
    expect(done.ok).toBe(false);
    if (!done.ok) {
      expect(done.stop.kind).toBe('unknown');
      expect(done.stop.pageText.length).toBeLessThanOrEqual(300);
      expect(done.stop.controls).toEqual(['EU', 'US']);
      expect(done.stop.screenshot).toBe('/tmp/shots/vendor.png');
      expect(done.stop.human).toBeUndefined();
      expect(done.stop.trail!.length).toBeGreaterThan(0);
    }
  });
  it('after Create, a key it could not capture is never in a screenshot, the buttons or the page text', async () => {
    const KEY = ['vk', 'demo', '9fA3kQ7xLmP2vR8tZ4wY1bN6'].join('_');
    const site = fakeSite({
      'https://vendor.example/': keysPage,
      'https://vendor.example/keys/new': newKey,
      // The dialog shows the new key as the label of its copy button; the capture fails (key: false).
      'https://vendor.example/keys/made': { text: `Your key was created. Save it now. ${KEY}`, controls: [KEY, 'Done'] },
    });
    const done = await run(site);
    expect(done.ok).toBe(false);
    if (!done.ok) {
      expect(done.stop.screenshot).toBeUndefined();
      expect(JSON.stringify(done.stop.controls)).not.toContain(KEY);
      expect(done.stop.controls).toContain('Done');
      expect(done.stop.pageText).not.toContain(KEY);
    }
  });
  it('stops at its step budget instead of wandering', async () => {
    const site = fakeSite({ 'https://vendor.example/': { text: 'Nothing here', controls: ['Home'] } });
    const done = await run(site, { maxSteps: 3 });
    expect(done.ok).toBe(false);
    if (!done.ok) expect(done.stop.message).toMatch(/step budget/);
  });
  it('says a key may exist when capture fails after Create', async () => {
    const site = fakeSite({
      'https://vendor.example/': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': { text: 'Created', controls: ['Done'] },
    });
    const done = await run(site);
    expect(done.ok === false && done.stop.message).toMatch(/may have been created/);
  });
});

const keyFlow: Record<string, Page> = { 'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey };

describe('keygrab cookie banners', () => {
  it('prefers the least permissive button', () => {
    expect(bannerButton({ text: 'We use cookies', controls: [{ name: 'Accept all' }, { name: 'Reject all' }, { name: 'Settings' }] })?.name).toBe('Reject all');
    expect(bannerButton({ text: 'We use cookies', controls: [{ name: 'Accept all' }, { name: 'Necessary only' }] })?.name).toBe('Necessary only');
    expect(bannerButton({ text: 'Cookie consent', controls: [{ name: 'Allow all' }, { name: 'Got it' }] })?.name).toBe('Allow all');
    expect(bannerButton({ text: 'Privacy policy updated', controls: [{ name: 'OK' }] })).toBeUndefined();
    expect(bannerButton({ text: 'Welcome', controls: [{ name: 'Accept all' }] })).toBeUndefined();
    expect(bannerButton({ text: 'We use cookies', controls: [{ name: 'Accept', leaf: true }] })).toBeUndefined();
  });

  it('dismisses a consent banner before looking for sign-in', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'We value your privacy. We use cookies. Welcome', controls: ['Accept all', 'Settings', 'Continue with Google'], on: { 'Accept all': 'https://vendor.example/home', 'Continue with Google': 'https://accounts.google.com/chooser' } },
      'https://vendor.example/home': { text: 'Welcome', controls: ['Continue with Google', 'Docs'], on: { 'Continue with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://vendor.example/keys' } },
      ...keyFlow,
    });
    expect(await run(site)).toMatchObject({ ok: true, route: 'google' });
    expect(site.log.indexOf('click Accept all')).toBeGreaterThan(-1);
    expect(site.log.indexOf('click Accept all')).toBeLessThan(site.log.indexOf('click Continue with Google'));
  });
});

describe('keygrab product chooser (Musixmatch)', () => {
  const chooser = "Discover Contribute Search Are you an artist? Make the most of your lyrics with Musixmatch Pro! Let's getin Choose the product and sign in. Community Contribute on your favourite songs Pro Distribute the lyrics of your verified artists Platform Musixmatch Pro Catalog Intelligence Royalties Sentinel";
  const controls: Ctl[] = ['Discover', 'Contribute', 'Search', { name: 'Community Contribute on your favourite songs', leaf: true }, { name: 'Pro Distribute the lyrics of your verified artists', leaf: true }, { name: 'Platform Musixmatch Pro Catalog Intelligence Royalties Sentinel', leaf: true }, 'API', 'Documentation', 'Pricing'];
  it('finds the options and picks the community one', () => {
    const found = chooserOptions({ text: chooser, controls: controls.map(c => typeof c === 'string' ? { name: c } : c) });
    expect(found?.options.length).toBeGreaterThanOrEqual(3);
    expect(found?.pick?.name).toMatch(/^Community/);
  });
  it('signs in from the chooser through the community option, then Google', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Music lyrics. We use cookies.', controls: ['Accept all', 'Login', 'API'], on: { 'Accept all': 'https://vendor.example/', Login: 'https://vendor.example/sign-in' } },
      'https://vendor.example/sign-in': { text: chooser, controls, on: { 'Community Contribute on your favourite songs': 'https://vendor.example/sign-in/community' } },
      'https://vendor.example/sign-in/community': { text: 'Sign in', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://vendor.example/keys' } },
      ...keyFlow,
    });
    expect(await run(site)).toMatchObject({ ok: true, route: 'google' });
    expect(site.log).toContain('click Community Contribute on your favourite songs');
  });
  it('hands off with the options when none is the API one', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Choose the product and sign in. Alpha thing Beta thing', controls: ['Login', { name: 'Alpha thing', leaf: true }, { name: 'Beta thing', leaf: true }], on: { Login: 'https://vendor.example/' } },
    });
    const done = await run(site);
    expect(done.ok).toBe(false);
    if (!done.ok) { expect(done.stop.kind).toBe('choice'); expect(done.stop.message).toContain('Alpha thing'); }
  });
});

describe('keygrab provider buttons that are plain boxes', () => {
  it('takes "Continue with Google" even when the page marks it as no button (Musixmatch auth)', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Welcome to Musixmatch Continue with Google Continue with Facebook Continue with email By continuing, you accept our Terms and Conditions and Privacy Policy.', controls: [{ name: 'Continue with Google', leaf: true }, { name: 'Continue with Facebook', leaf: true }, { name: 'Continue with email', leaf: true }, 'Terms and Conditions', 'Privacy Policy.'], on: { 'Continue with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://vendor.example/keys' } },
      ...keyFlow,
    });
    expect(await run(site)).toMatchObject({ ok: true, route: 'google' });
  });
});

describe('keygrab provider screens', () => {
  it('presses Continue on the consent screen that shows the chosen address again', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Sign in', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account to continue to Vendor user@example.com', controls: ['Justin Gracieruser@example.com'], on: { 'user@example.com': 'https://accounts.google.com/consent' } },
      'https://accounts.google.com/consent': { text: 'Sign in to Vendor user@example.com selected. Continue', controls: [{ name: 'user@example.com', leaf: true }, 'Cancel', 'Continue'], on: { 'user@example.com': 'https://accounts.google.com/consent', Continue: 'https://vendor.example/keys' } },
      ...keyFlow,
    });
    expect(await run(site)).toMatchObject({ ok: true, route: 'google' });
    expect(site.log.filter(l => l === 'click user@example.com').length).toBe(1);
  });
  it('stops instead of carrying on when it never leaves the provider', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Sign in', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Something unusual appears here', controls: ['Whatever'] },
    });
    const done = await run(site);
    expect(done.ok).toBe(false);
  });
});

describe('keygrab key page from the front page', () => {
  it('goes back to the vendor front page for its API link when sign-in ends in an account area', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Lyrics', controls: ['Sign in with Google', 'API', 'Documentation'], on: { 'Sign in with Google': 'https://accounts.google.com/chooser', API: 'https://developer.vendor.example/' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://account.vendor.example/' } },
      'https://account.vendor.example/': { text: 'Account Personal info', controls: ['Personal info'] },
      'https://developer.vendor.example/': { text: 'Developer portal', controls: ['Sign in with Google'], on: { 'Sign in with Google': 'https://accounts.google.com/chooser2' } },
      'https://accounts.google.com/chooser2': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://developer.vendor.example/keys' } },
      'https://developer.vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    });
    const done = await run(site);
    expect(done.ok).toBe(true);
    expect(site.log).toContain('click API');
  });
});

describe('keygrab first sign-in', () => {
  it('presses "Complete registration" on the terms page after a first Google sign-in (Snyk)', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Welcome back Log in with your last used login', controls: ['Continue with Google user@example.com Data hosting: US-01', 'Log in with a different account'], on: { 'Continue with Google user@example.com Data hosting: US-01': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://vendor.example/callback' } },
      'https://vendor.example/callback': { text: "Welcome to Snyk By proceeding, I agree to Snyk's Terms of Service and Privacy Policy Complete registration", controls: ['Terms of Service', 'Privacy Policy', 'Complete registration'], on: { 'Complete registration': 'https://vendor.example/keys' } },
      ...keyFlow,
    });
    expect(await run(site)).toMatchObject({ ok: true, route: 'google' });
    expect(site.log).toContain('click Complete registration');
  });
  it('takes a log-in link before a newsletter email box on a front page', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Scanner Subscribe to our newsletter', fields: ['Email'], controls: ['Log in', 'Subscribe'], on: { 'Log in': 'https://vendor.example/login' } },
      'https://vendor.example/login': { text: 'Sign in', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://vendor.example/keys' } },
      ...keyFlow,
    });
    expect(await run(site)).toMatchObject({ ok: true, route: 'google' });
    expect(site.filled).toEqual([['Name', 'ClikCode']]);
  });
});

describe('keygrab entries that go nowhere', () => {
  it('presses "Log in" when "Get started for free" only validates an email box', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Scanner Get started for free Email Required', fields: ['Email'], controls: ['Log in', 'Get started for free'], on: { 'Log in': 'https://vendor.example/login' } },
      'https://vendor.example/login': { text: 'Sign in', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://vendor.example/keys' } },
      ...keyFlow,
    });
    expect(await run(site)).toMatchObject({ ok: true, route: 'google' });
  });
});

describe('keygrab shells and API landing pages', () => {
  it('waits for a page that shows only its footer links (HERE sign-up shell)', async () => {
    let looks = 0;
    const site = fakeSite({ 'https://vendor.example/': { text: 'Service Terms Privacy Policy Cookie policy', controls: ['Service Terms', 'Privacy Policy', 'Cookie policy', 'Consent preferences'] } });
    const port = { ...site.port, look: async () => { looks++; return looks < 3 ? { url: 'https://vendor.example/', text: 'Service Terms Privacy Policy Cookie policy', controls: [{ name: 'Service Terms' }, { name: 'Privacy Policy' }], fields: [], hasPassword: false } : { url: 'https://vendor.example/', text: 'Create your account', controls: [{ name: 'Continue with Google' }], fields: [], hasPassword: false }; }, click: async () => { throw new Error('stop here'); } };
    await expect(runKeygrab(port, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined })).rejects.toThrow('stop here');
    expect(looks).toBeGreaterThanOrEqual(3);
  });
  it('signs in from an API landing page that offers "Start building", after the API link', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Lyrics', controls: ['API'], on: { API: 'https://vendor.example/api' } },
      'https://vendor.example/api': { text: 'The Music API Platform', controls: ['View documentation', 'Start building'], on: { 'Start building': 'https://vendor.example/signin' } },
      'https://vendor.example/signin': { text: 'Sign in', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://vendor.example/keys' } },
      ...keyFlow,
    });
    expect(await run(site)).toMatchObject({ ok: true, route: 'google' });
  });
});

describe('keygrab walls need strong evidence', () => {
  const aiception = "AIception Artificial Intelligence for Humankind LET'S TALK PROTOTYPE YOURSELF About Lessons learned: 1. KYC Remediation is challenging. 2. OCR is not a silver bullet. Discover how AI can streamline document verification, reduce customs delays, and improve compliance";
  const shipstation = 'ShipStation Talk to an Expert Your business is growing. We keep it moving. Start Shipping Now No credit card required Cancel anytime Pricing Plans Starter Growth Pro';
  const wordApi = 'Word Associations API Pricing Basic $10 Pro $50 Frequently Asked Questions Is my payment information secure? All payments are processed by PayPal. Our web site has no access to credit cards data. When will I be billed? PayPal will charge your credit card upon subscription to our API plan.';
  it.each([['aiception', aiception], ['shipengine (shipstation)', shipstation], ['wordassociations', wordApi], ['a tier table', 'Free $0 Starter $19 Business $99 Enterprise Contact us LET\'S TALK']])('%s is not a wall', (_name, text) => {
    expect(keygrabWall(text)).toBeUndefined();
  });
  it('still stops on a card form, identity verification, a real challenge and a captcha frame', () => {
    expect(keygrabWall('Add a card to continue. Card number Expiry date CVC')?.kind).toBe('payment');
    expect(keygrabWall('Payment', false, false, { fields: ['Card number'] })?.kind).toBe('payment');
    expect(keygrabWall('Please verify your identity: upload a photo of your passport')?.kind).toBe('identity');
    expect(keygrabWall('Business verification is required before you can create keys')?.kind).toBe('identity');
    expect(keygrabWall('Please verify you are human to continue')?.kind).toBe('captcha');
    expect(keygrabWall('Sign in', false, false, { captchaFrame: true })?.kind).toBe('captcha');
    expect(keygrabWall("Let's confirm you are human. Complete the security check before continuing. Begin")?.kind).toBe('captcha');
  });
  it('does not read the HERE sign-up form ("Verify your identity ... a verification email will follow") as a document check', () => {
    const text = 'Verify your identity Please submit the requested info. A verification email will follow. * Required field First name Last name Email';
    expect(keygrabWall(text, false, false, { fields: ['First name', 'Last name', 'Email address'] })).toBeUndefined();
    expect(keygrabWall(text)?.kind).toBe('identity');
  });
  it('does not call "protected by reCAPTCHA" a captcha', () => {
    expect(keygrabWall('Sign in. This site is protected by reCAPTCHA and the Google Privacy Policy apply.')).toBeUndefined();
  });
  it('continues from a pricing landing page to sign-up and the key', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: wordApi, controls: ['Pricing', 'Sign up'], on: { 'Sign up': 'https://vendor.example/signup' } },
      'https://vendor.example/signup': { text: 'Create your account', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://vendor.example/keys' } },
      ...keyFlow,
    });
    expect(await run(site)).toMatchObject({ ok: true });
  });
});

describe('keygrab sign-in targets', () => {
  it('ignores a footer or social GitHub link and uses the header sign-in', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Scanner', controls: [{ name: 'Log in' }, { name: 'github', href: 'https://github.com/vendor', footer: true }, { name: 'Google', href: 'https://google.com/search', footer: true }], on: { 'Log in': 'https://vendor.example/login', github: 'https://github.com/vendor' } },
      'https://vendor.example/login': { text: 'Sign in', controls: ['Sign in with Google'], on: { 'Sign in with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://vendor.example/keys' } },
      ...keyFlow,
    });
    expect(await run(site)).toMatchObject({ ok: true, route: 'google' });
    expect(site.log).not.toContain('click github');
  });
  it('tries the next candidate when a click goes nowhere', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Sign in', controls: ['Sign in with Google', 'Continue with GitHub'], on: { 'Sign in with Google': 'https://vendor.example/', 'Continue with GitHub': 'https://github.com/login/oauth/authorize' } },
      'https://github.com/login/oauth/authorize': { text: 'Authorize app', controls: ['Authorize acme-app'], on: { 'Authorize acme-app': 'https://vendor.example/keys' } },
      ...keyFlow,
    });
    expect(await run(site)).toMatchObject({ ok: true, route: 'github' });
    expect(site.log.indexOf('click Sign in with Google')).toBeLessThan(site.log.indexOf('click Continue with GitHub'));
  });
  it('ranks "Continue with Google" above a bare provider name', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Sign in', controls: ['Google', 'Continue with Google'], on: { Google: 'https://vendor.example/', 'Continue with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://vendor.example/keys' } },
      ...keyFlow,
    });
    await run(site);
    expect(site.log.filter(l => l.startsWith('click'))[0]).toBe('click Continue with Google');
  });
});

describe('keygrab start page', () => {
  it('builds candidates from the vendor domain', () => {
    const c = startCandidates('https://tracking.api.here.com', ['https://developer.here.com/']);
    expect(c.slice(0, 2)).toEqual(['https://tracking.api.here.com', 'https://developer.here.com/']);
    expect(c).toEqual(expect.arrayContaining(['https://api.here.com/', 'https://here.com/', 'https://developers.here.com/', 'https://here.com/signup', 'https://here.com/login', 'https://here.com/account', 'https://here.com/developers']));
  });
  it('skips an API host that answers JSON and starts at a real page, following redirects', async () => {
    const site = fakeSite({
      'https://developer.here.com/': { text: 'Developer', controls: ['Sign in with Google'], on: { 'Sign in with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://developer.here.com/keys' } },
      'https://developer.here.com/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    }, 'https://tracking.api.here.com/', { html: { 'https://developer.here.com/': 'https://developer.here.com/' } });
    const done = await run(site, { url: 'https://tracking.api.here.com/' });
    expect(done.ok).toBe(true);
    expect(site.log).toContain('open https://developer.here.com/');
    expect(site.log).not.toContain('open https://tracking.api.here.com/');
  });
  it('opens the final address after a redirect to the real app domain', async () => {
    const site = fakeSite({
      'https://www.shipstation.com/': { text: 'ShipStation No credit card required', controls: ['Sign in with Google'], on: { 'Sign in with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://www.shipstation.com/keys' } },
      'https://www.shipstation.com/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    }, 'https://shipengine.com/', { html: { 'https://shipengine.com/': 'https://www.shipstation.com/' } });
    await run(site, { url: 'https://shipengine.com/' });
    expect(site.log).toContain('open https://www.shipstation.com/');
  });
});

describe('keygrab start page behind a bot shield', () => {
  it('still starts at the front page when it answers 403 with HTML', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Scanner', controls: ['Log in'], on: { 'Log in': 'https://plus.vendor.example/' } },
      'https://plus.vendor.example/': { text: 'Sign in', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://plus.vendor.example/keys' } },
      'https://plus.vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    }, 'https://vendor.example/', { html: { 'https://vendor.example/': 'https://vendor.example/', 'https://developers.vendor.example/': 'https://developers.vendor.example/' }, status: { 'https://vendor.example/': 403 } });
    await run(site);
    expect(site.log[1]).toBe('open https://vendor.example/');
  });
});

describe('keygrab action count', () => {
  it('reports how many browser actions it took when it stops', async () => {
    const site = fakeSite({ 'https://vendor.example/': { text: 'Hello there, this is a plain page with nothing to press.', controls: ['Home'] } });
    const done = await run(site);
    expect(done.ok).toBe(false);
    if (!done.ok) expect(done.stop.actions).toBe(done.steps);
  });
});

describe('keygrab stops at a captcha box before filling anything', () => {
  it('HERE sign-up: "Type the characters you see" is a captcha wall, nothing is typed', async () => {
    const site = fakeSite({ 'https://vendor.example/': { text: 'Verify your identity\nPlease submit the requested info. A verification email will follow.', fields: ['First name', 'Last name', 'Email address', 'Company name', 'Type the characters you see'], controls: ['Verify email', 'Sign in instead'] } });
    const done = await run(site);
    expect(done).toMatchObject({ ok: false, stop: { kind: 'captcha', human: { kind: 'captcha' } } });
    expect(site.filled).toEqual([]);
  });
});

describe('keygrab API area links and where the tab is left', () => {
  const api: Page = { text: 'Word Associations API The API provides access to the service. To subscribe and manage your subscriptions please register or sign in to your Word Associations API Account. Start Free', controls: ['Dictionary', 'API', 'Word Associations API Developer\'s Guide', 'Word Associations API Account'], on: { 'Word Associations API Account': 'https://vendor.example/account/signin' } };
  it('follows "Word Associations API Account" to sign in, then finds the key', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Word Associations Network', controls: ['Dictionary', 'API'], on: { API: 'https://vendor.example/en/api' } },
      'https://vendor.example/en/api': api,
      'https://vendor.example/account/signin': { text: 'Sign in', controls: ['Continue with Google'], on: { 'Continue with Google': 'https://accounts.google.com/chooser' } },
      'https://accounts.google.com/chooser': { text: 'Choose an account', controls: ['user@example.com'], on: { 'user@example.com': 'https://vendor.example/portal' } },
      'https://vendor.example/portal': { text: 'Your API subscription', controls: ['API Keys'], on: { 'API Keys': 'https://vendor.example/portal/k' } },
      'https://vendor.example/portal/k': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    });
    expect(await run(site)).toMatchObject({ ok: true, route: 'google' });
  });
  it('leaves the browser on the most informative page, not on the last guessed 404 path', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Welcome', controls: ['API'], on: { API: 'https://vendor.example/en/api' } },
      'https://vendor.example/en/api': { text: 'The API is free to use, no key needed. Read the docs.', controls: ['Docs'] },
    });
    const done = await run(site);
    expect(done.ok).toBe(false);
    expect(site.at()).toBe('https://vendor.example/en/api');
  });
});

describe('keygrab picks the broadest access on a key form', () => {
  const form = (over: Partial<Page>): Page => ({ text: 'Add API key', fields: ['Name'], ...over });
  const probely = (): Record<string, Page> => ({
    'https://vendor.example/': { text: 'API keys', controls: ['Add API key'], on: { 'Add API key': 'https://vendor.example/add' } },
    'https://vendor.example/add': form({ controls: ['Select a team', 'Generate key'], on: { 'Select a team': 'https://vendor.example/add/team' } }),
    'https://vendor.example/add/team': form({ controls: ['Select a team', 'Team Alpha', 'Global (account)', 'Delete account', 'Generate key'], on: { 'Global (account)': 'https://vendor.example/add/global', 'Team Alpha': 'https://vendor.example/add/alpha' } }),
    'https://vendor.example/add/global': form({ controls: ['Global (account)', 'Select a role', 'Generate key'], on: { 'Select a role': 'https://vendor.example/add/role' } }),
    'https://vendor.example/add/role': form({ controls: ['Global (account)', 'Select a role', 'Developer', 'Admin', 'Generate key'], on: { Admin: 'https://vendor.example/add/admin', Developer: 'https://vendor.example/add/dev' } }),
    'https://vendor.example/add/admin': form({ controls: ['Global (account)', 'Admin', 'Generate key'], on: { 'Generate key': 'https://vendor.example/made' } }),
    'https://vendor.example/made': madeKey,
  });
  it('chooses Global (account) for the team and Admin for the role, and says so in the note', async () => {
    const site = fakeSite(probely());
    const done = await run(site);
    expect(done).toMatchObject({ ok: true });
    expect(site.log).toContain('click Global (account)');
    expect(site.log).toContain('click Admin');
    expect(site.log.some(l => /Developer|Team Alpha|Delete account/.test(l))).toBe(false);
    expect(site.log.indexOf('click Admin')).toBeLessThan(site.log.indexOf('click Generate key'));
    expect(done.ok && done.note).toMatch(/Select a team -> Global \(account\); Select a role -> Admin/);
  });
  it('leaves a selector alone when no option reads as broad, and never picks a destructive one', async () => {
    const pages = probely();
    pages['https://vendor.example/add/team'] = form({ controls: ['Select a team', 'Team Alpha', 'Delete account', 'Generate key'], on: { 'Generate key': 'https://vendor.example/made' } });
    const site = fakeSite(pages);
    expect((await run(site)).ok).toBe(true);
    expect(site.log.some(l => /Team Alpha|Delete account/.test(l))).toBe(false);
  });
  it('presses a grant-everything control', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'API keys', controls: ['Create API key'], on: { 'Create API key': 'https://vendor.example/new' } },
      'https://vendor.example/new': form({ controls: ['All scopes', 'Create'], on: { 'All scopes': 'https://vendor.example/new', Create: 'https://vendor.example/made' } }),
      'https://vendor.example/made': madeKey,
    });
    expect((await run(site)).ok).toBe(true);
    expect(site.log).toContain('click All scopes');
  });
});

it('says which wall it read in the reason code: a card or a plan, a work address or no free mail', () => {
  expect(keygrabWall('Enter your credit card number to start. Card number')?.reasonCode).toBe('card');
  expect(keygrabWall('Upgrade to the Pro plan to use the API. Enter your credit card number')?.reasonCode).toBe('paid-plan');
  expect(keygrabWall('Please use a work email to sign up.')?.reasonCode).toBe('work-email');
  expect(keygrabWall('Gmail addresses are not allowed.')?.reasonCode).toBe('free-mail');
});

describe('a saved password the site refuses', () => {
  const pages = {
    'https://vendor.example/': { text: 'Log in to your account', fields: ['Email', 'Password'], password: true, controls: ['Forgot password?', 'Log in'], on: { 'Forgot password?': 'https://vendor.example/forgot' } },
    'https://vendor.example/forgot': { text: 'Reset your password', fields: ['Email'], controls: ['Send reset link'], on: { 'Send reset link': 'https://vendor.example/sent' } },
    'https://vendor.example/sent': { text: 'Check your email for a reset link' },
    'https://vendor.example/reset': { text: 'Choose a new password', fields: ['New password'], password: true, controls: ['Save password'], on: { 'Save password': 'https://vendor.example/' } },
    'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
  };
  it('is reset through the site\'s own emailed link, then the sign-in is tried again', async () => {
    const site = fakeSite(pages);
    let logins = 0, links = 0;
    const port = { ...site.port,
      login: async () => { logins++; if (logins === 1) return { ok: false, message: 'The site did not accept the saved password. Run login again.' }; await site.port.open('https://vendor.example/keys'); return { ok: true, message: 'Signed in.' }; },
      resetLink: async () => { links++; await site.port.open('https://vendor.example/reset'); return true; },
    };
    const done = await runKeygrab(port, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined });
    expect(links).toBe(1);
    expect(logins).toBe(2);
    expect(site.filled).toContainEqual(['New password', undefined]);
    expect(site.log).toContain('click Save password');
    expect(done).toMatchObject({ ok: true });
  });
  const refused = { ok: false, message: 'The site did not accept the saved password. Run login again.' };
  it('ends with the typed mail-missing stop when the reset mail never comes, and never signs up', async () => {
    const site = fakeSite(pages);
    const port = { ...site.port, login: async () => refused, resetLink: async () => false };
    const done = await runKeygrab(port, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined });
    expect(done).toMatchObject({ ok: false, stop: { kind: 'unknown', human: { kind: 'worker-setup', reasonCode: 'mail-missing' } } });
    if (!done.ok) expect(done.stop.message).toMatch(/^mail-missing: /);
    expect(site.filled.some(([f]) => f === 'Password')).toBe(false);
  });
  it('ends with the typed login-refused stop when the new password is refused too', async () => {
    const site = fakeSite(pages);
    let logins = 0;
    const port = { ...site.port, login: async () => { logins++; return refused; }, resetLink: async () => { await site.port.open('https://vendor.example/reset'); return true; } };
    const done = await runKeygrab(port, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined });
    expect(logins).toBe(2);
    expect(done).toMatchObject({ ok: false, stop: { human: { kind: 'worker-setup', reasonCode: 'login-refused' } } });
    if (!done.ok) expect(done.stop.message).toMatch(/^login-refused: .*still refused after a reset/);
  });
});

describe('a sign-up that says the account already exists', () => {
  const pages = {
    'https://vendor.example/': { text: 'Create your account', fields: ['Email', 'Password'], password: true, controls: ['Create account'], on: { 'Create account': 'https://vendor.example/taken' } },
    'https://vendor.example/taken': { text: 'An account with this email already exists.', fields: ['Email', 'Password'], password: true, controls: ['Create account', 'Log in'], on: { 'Log in': 'https://vendor.example/login' } },
    'https://vendor.example/login': { text: 'Log in to your account', fields: ['Email', 'Password'], password: true, controls: ['Log in'] },
    'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
  };
  it('goes to sign-in with the saved login instead of signing up again', async () => {
    const site = fakeSite(pages);
    let logins = 0;
    const port = { ...site.port, login: async () => { logins++; if (logins === 1) return { ok: false, message: 'no saved login' }; await site.port.open('https://vendor.example/keys'); return { ok: true, message: 'Signed in.' }; } };
    const done = await runKeygrab(port, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined });
    expect(site.log).toContain('click Log in');
    expect(logins).toBe(2);
    expect(done).toMatchObject({ ok: true });
  });
  it('ends with the typed login-refused stop when no login is saved for it', async () => {
    const site = fakeSite(pages);
    const done = await runKeygrab(site.port, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined });
    expect(done).toMatchObject({ ok: false, stop: { human: { kind: 'worker-setup', reasonCode: 'login-refused' } } });
    if (!done.ok) expect(done.stop.message).toMatch(/already exists and no password for it is saved/);
  });
});

describe('a payment page', () => {
  const pages = {
    'https://vendor.example/': { text: 'Add a payment method. Enter your card. Card number. You won\'t be charged until you go over the free tier.', controls: ['Back', 'Continue'], fields: ['Card number', 'Expiry', 'CVC'], on: { Continue: 'https://vendor.example/keys' } },
    'https://vendor.example/keys': { text: 'API keys', controls: ['Create API key'], on: { 'Create API key': 'https://vendor.example/keys/made' } },
    'https://vendor.example/keys/made': { text: 'Your new key', controls: ['Copy'], key: true },
  };
  it('is filled from the saved card and passed when the standing rule allows it, once', async () => {
    const site = fakeSite(pages);
    let asked = 0;
    const done = await runKeygrab({ ...site.port, cardAllowed: async () => { asked++; return true; } }, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined });
    expect(site.filled).toEqual([['Card number', undefined], ['Expiry', undefined], ['CVC', undefined]]);
    expect(site.log).toContain('click Continue');
    expect(asked).toBe(1);
    expect(done).toMatchObject({ ok: true });
  });
  it('stays the person\'s step when the rule does not allow it, or there is no rule', async () => {
    const refused = fakeSite(pages);
    expect(await runKeygrab({ ...refused.port, cardAllowed: async () => false }, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined })).toMatchObject({ ok: false, stop: { kind: 'payment' } });
    expect(refused.filled).toEqual([]);
    const none = fakeSite(pages);
    expect(await runKeygrab(none.port, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined })).toMatchObject({ ok: false, stop: { kind: 'payment' } });
  });
});

describe('a phone check', () => {
  const pages = {
    'https://vendor.example/': { text: 'Verify your phone number to continue. We will text you a code.', controls: ['Send code'], fields: ['Phone number'], on: { 'Send code': 'https://vendor.example/code' } },
    'https://vendor.example/code': { text: 'Enter the code we texted to your phone', controls: ['Verify'], fields: ['Verification code'], on: { Verify: 'https://vendor.example/keys' } },
    'https://vendor.example/keys': { text: 'API keys', controls: ['Create API key'], on: { 'Create API key': 'https://vendor.example/keys/made' } },
    'https://vendor.example/keys/made': { text: 'Your new key', controls: ['Copy'], key: true },
  };
  it('types the profile phone, reads the texted code and types it, once', async () => {
    const site = fakeSite(pages);
    const asked: number[] = [];
    const began = Date.now();
    const done = await runKeygrab({ ...site.port, smsCode: async since => { asked.push(since); return '482913'; } }, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined });
    expect(site.filled).toEqual([['Phone number', undefined], ['Verification code', '482913']]);
    expect(site.log).toContain('click Send code');
    expect(asked).toHaveLength(1);
    // Only texts sent after the number was typed count.
    expect(asked[0]).toBeGreaterThanOrEqual(began);
    expect(done).toMatchObject({ ok: true });
  });
  it('hands a phone form it cannot work to an agent, as an unknown screen with no person step, when texts can be read', async () => {
    // No button that sends the code: the runner cannot work this form, but an agent with read_sms_code can.
    const odd = { ...pages, 'https://vendor.example/': { text: 'Verify your phone number to continue. We will text you a code.', controls: ['Back'], fields: ['Phone number'] } };
    const site = fakeSite(odd);
    const done = await runKeygrab({ ...site.port, smsCode: async () => '482913' }, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined });
    expect(done).toMatchObject({ ok: false, stop: { kind: 'unknown' } });
    expect((done as { stop: { human?: unknown } }).stop.human).toBeUndefined();
  });
  it('keeps "no code came" as the person\'s step: the vendor did not text this number', async () => {
    const silent = fakeSite(pages);
    const done = await runKeygrab({ ...silent.port, smsCode: async () => undefined }, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined });
    expect(done).toMatchObject({ ok: false, stop: { human: { kind: 'sms' } } });
  });
  it('is the person\'s step when no Mac reads the texts, or no code came', async () => {
    const none = fakeSite(pages);
    expect(await runKeygrab(none.port, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined })).toMatchObject({ ok: false });
    expect(none.filled).toEqual([]);
    const silent = fakeSite(pages);
    expect(await runKeygrab({ ...silent.port, smsCode: async () => undefined }, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined })).toMatchObject({ ok: false });
  });
});

describe('a vendor that refuses free email', () => {
  it('sends the sign-up again once with a connected business address', async () => {
    const pages = {
      'https://vendor.example/': { text: 'Create your account. Please use a work email to sign up.', controls: ['Sign up'], fields: ['Work email'], on: { 'Sign up': 'https://vendor.example/keys' } },
      'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    };
    const site = fakeSite(pages);
    await runKeygrab({ ...site.port, businessEmail: async () => 'me@company.example' }, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined });
    expect(site.log.slice(1, 3)).toEqual(['fill Work email', 'click Sign up']);
    expect(site.filled).toContainEqual(['Work email', 'me@company.example']);
    const none = fakeSite(pages);
    expect(await runKeygrab({ ...none.port, businessEmail: async () => undefined }, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined })).toMatchObject({ ok: false });
    expect(none.filled).toEqual([]);
  });
});

describe('keygrab and a checkbox-style human check', () => {
  const open: Record<string, Page> = {
    'https://vendor.example/': { text: 'Dashboard for your account and settings', controls: ['API Keys'], on: { 'API Keys': 'https://vendor.example/keys' } },
    'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
  };

  it('gets past the check once and carries on when it clears', async () => {
    const pages: Record<string, Page> = { 'https://vendor.example/': { text: 'Verify to continue to your account', captchaFrame: true } };
    const site = fakeSite(pages);
    let tries = 0;
    site.port.humanCheck = async () => { tries++; Object.assign(pages, open); return { outcome: 'cleared' }; };
    expect((await run(site)).ok).toBe(true);
    expect(tries).toBe(1);
  });

  it('answers a second check on the same page (a site that said "wrong code"), then stops', async () => {
    const pages: Record<string, Page> = { 'https://vendor.example/': { text: 'Verify to continue to your account', captchaFrame: true } };
    const site = fakeSite(pages);
    let tries = 0;
    // The first answer is taken but the page shows a new check; the second opens the site.
    site.port.humanCheck = async () => { if (++tries === 2) Object.assign(pages, open); return { outcome: 'cleared' }; };
    expect((await run(site)).ok).toBe(true);
    expect(tries).toBe(2);
  });

  it('carries on once a check is cleared, though its answered widget still reads like a captcha', async () => {
    // A cleared Turnstile keeps its frame and its words ("Success!", "verify you are human") on the page; the solver's detector no longer
    // sees a check. Quickbase and Instamojo stopped here as captcha walls after two clears each.
    const pages: Record<string, Page> = { 'https://vendor.example/': { text: 'Verify you are human. Dashboard for your account', controls: ['API Keys'], on: { 'API Keys': 'https://vendor.example/keys' }, captchaFrame: true },
      'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey };
    const site = fakeSite(pages);
    let tries = 0;
    site.port.humanCheck = async () => { tries++; pages['https://vendor.example/'] = { ...pages['https://vendor.example/']!, captchaFrame: false }; return { outcome: 'cleared' }; };
    expect(await run(site)).toMatchObject({ ok: true });
    expect(tries).toBe(1);
  });

  it('carries on when the check is answered twice and its frame stays (Twilio: Auth0 keeps the "Success!" widget up)', async () => {
    const pages: Record<string, Page> = { 'https://vendor.example/': { text: 'Verify you are human. Dashboard for your account', controls: ['API Keys'], on: { 'API Keys': 'https://vendor.example/keys' }, captchaFrame: true },
      'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey };
    const site = fakeSite(pages);
    let tries = 0;
    site.port.humanCheck = async () => { tries++; return { outcome: 'cleared' }; };
    expect(await run(site)).toMatchObject({ ok: true });
    expect(tries).toBe(2);
  });

  it('carries on when the solver finds no check behind the captcha words', async () => {
    const site = fakeSite({ 'https://vendor.example/': { text: 'Complete the security check before continuing. Dashboard for your account', controls: ['API Keys'], on: { 'API Keys': 'https://vendor.example/keys' } }, 'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey });
    let tries = 0;
    site.port.humanCheck = async () => { tries++; return { outcome: 'none' }; };
    expect((await run(site)).ok).toBe(true);
    expect(tries).toBe(1);
    // A real challenge frame is never waved through that way.
    const framed = fakeSite({ 'https://vendor.example/': { text: 'Verify to continue to your account', captchaFrame: true } });
    framed.port.humanCheck = async () => ({ outcome: 'none' });
    expect(await run(framed)).toMatchObject({ ok: false, stop: { kind: 'captcha' } });
  });

  it('stops once for a solver dependency outage without inventing a human captcha step', async () => {
    const site = fakeSite({ 'https://vendor.example/': { text: 'Verify to continue', captchaFrame: true } });
    let tries = 0;
    site.port.humanCheck = async () => { tries++; return { outcome: 'still-there', seen: 'no eligible voters', failure: 'solver-unavailable' }; };
    const result = await run(site);
    expect(result).toMatchObject({ ok: false, stop: { kind: 'unknown', failure: 'tool-unavailable', message: expect.stringContaining('no eligible voters') } });
    if (!result.ok) expect(result.stop.human).toBeUndefined();
    expect(tries).toBe(1);
  });

  it('ends as a captcha for a person when the check does not clear, without hammering it', async () => {
    const site = fakeSite({ 'https://vendor.example/': { text: 'Verify to continue to your account', captchaFrame: true } });
    let tries = 0;
    site.port.humanCheck = async () => { tries++; return { outcome: 'still-there', seen: 'the recaptcha check is still on the page' }; };
    const result = await run(site);
    expect(result).toMatchObject({ ok: false, stop: { kind: 'captcha' } });
    // A page whose first try missed gets its second try (a fresh challenge); one miss used to end the page.
    expect(tries).toBe(2);
    // The person's step says the solver was tried and why it stopped, not that keygrab "does not bypass it".
    const step = (result as { stop: { human?: { instructions: string } } }).stop.human!.instructions;
    expect(step).toContain('the human check was tried 2 times here and did not clear (the recaptcha check is still on the page)');
    expect(step).not.toContain('does not bypass');
  });

  it('does not try again on a page where Google refused the session ("try again later")', async () => {
    const site = fakeSite({ 'https://vendor.example/': { text: 'Verify to continue to your account', captchaFrame: true } });
    let tries = 0;
    site.port.humanCheck = async () => { tries++; return { outcome: 'still-there', seen: 'Google refused: try again later (automated queries)' }; };
    const result = await run(site);
    expect(result).toMatchObject({ ok: false, stop: { kind: 'captcha' } });
    expect(tries).toBe(1);
    expect((result as { stop: { human?: { instructions: string } } }).stop.human!.instructions).toContain('tried once here and did not clear (Google refused');
  });

  it('does not try again on a page whose reCAPTCHA the site set up wrong, and says so', async () => {
    const site = fakeSite({ 'https://vendor.example/': { text: 'Create your account', captchaFrame: true } });
    let tries = 0;
    site.port.humanCheck = async () => { tries++; return { outcome: 'still-there', seen: "the site's own reCAPTCHA is broken on the site (ERROR for site owner: Invalid site key): no answer can pass it" }; };
    const result = await run(site);
    expect(tries).toBe(1);
    expect((result as { stop: { human?: { instructions: string } } }).stop.human!.instructions).toContain('Invalid site key');
  });

  it('stops for a person at once when there is no way to answer a check', async () => {
    const site = fakeSite({ 'https://vendor.example/': { text: 'Checking your browser', captchaFrame: true } });
    expect(await run(site)).toMatchObject({ ok: false, stop: { kind: 'captcha', human: { instructions: expect.stringContaining('no human-check solver ran in this run') } } });
  });
});

describe('keygrab and a key page known for the site', () => {
  it('opens a recipe\'s account-specific key page before searching (Twilio: /account/<AC>/settings/us1/api-keys)', async () => {
    const pages: Record<string, Page> = {
      'https://vendor.example/': { text: 'Dashboard for your account and settings', controls: ['Home'] },
      'https://vendor.example/account/AC1/settings/api-keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    };
    const site = fakeSite(pages);
    expect(await run(site)).toMatchObject({ ok: false });
    expect(await run(fakeSite(pages), { knownKeyPages: ['https://vendor.example/account/AC1/settings/api-keys'] })).toMatchObject({ ok: true });
  });
});

describe('keygrab does not wander off', () => {
  it('opens the known key page before the front page\'s sign-up (a signed-in Twilio was taken into a new-account form)', async () => {
    const pages: Record<string, Page> = {
      'https://vendor.example/': { text: 'Build with our API', controls: ['Start for free'], on: { 'Start for free': 'https://vendor.example/signup' } },
      'https://vendor.example/signup': { text: 'Sign up for free', fields: ['First name', 'Email address', 'Password'], password: true, controls: ['Continue'] },
      'https://vendor.example/account/AC1/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    };
    const site = fakeSite(pages);
    expect(await run(site, { knownKeyPages: ['https://vendor.example/account/AC1/keys'] })).toMatchObject({ ok: true });
    expect(site.log).not.toContain('click Start for free');
  });
  it('does not follow a blog link, nor take a bare "GitHub" on a page that is not about signing in for a sign-in button', async () => {
    const site = fakeSite({
      'https://vendor.example/': { text: 'Communications APIs for developers', controls: ['Go to the API Developer Blog'], on: { 'Go to the API Developer Blog': 'https://vendor.example/blog' } },
      'https://vendor.example/blog': { text: 'Developer blog: articles about our APIs', controls: [{ name: 'GitHub' }], on: { GitHub: 'https://github.com/vendor' } },
    });
    await run(site);
    expect(site.log).not.toContain('click Go to the API Developer Blog');
    expect(site.log).not.toContain('click GitHub');
  });
});

describe('a phone check that refuses the VoIP sign-up number', () => {
  it('types the phone again (the fill gives the personal mobile) and sends the code once more', async () => {
    const pages: Record<string, Page> = {
      'https://vendor.example/': { text: 'Verify your phone. We will text you a code.', fields: ['Phone number'], controls: ['Send code'], on: { 'Send code': 'https://vendor.example/refused' } },
      'https://vendor.example/refused': { text: 'VoIP numbers are not supported. Please use a real mobile number.', fields: ['Phone number'], controls: ['Send code'], on: { 'Send code': 'https://vendor.example/code' } },
      'https://vendor.example/code': { text: 'Enter the code we texted', fields: ['Verification code'], controls: ['Verify'], on: { Verify: 'https://vendor.example/keys' } },
      'https://vendor.example/keys': keysPage, 'https://vendor.example/keys/new': newKey, 'https://vendor.example/keys/made': madeKey,
    };
    const site = fakeSite(pages);
    const done = await runKeygrab({ ...site.port, smsCode: async () => '482913' }, { id: 'acme', url: 'https://vendor.example/', sleep: async () => undefined });
    expect(site.log.filter(l => l === 'fill Phone number')).toHaveLength(2);
    expect(site.filled).toContainEqual(['Verification code', '482913']);
    expect(done).toMatchObject({ ok: true });
  });
});

describe('a key captured but not connected', () => {
  it('says the key is saved and gives the delivery reason, not "may have been created"', async () => {
    const { capturedButNotConnected } = await import('./keygrab.js');
    const msg = 'SAVED "rasayel/key" in ClikCode Secrets Manager (36 characters, a UUID, taken from the text of the target itself)\nNOT SENT - clikdeploy-connection (rasayel): NOT connected: Rasayel rejected this key (HTTP 401).';
    expect(capturedButNotConnected(msg)).toBe('a key was captured and saved as rasayel/key, but its destination did not take it: NOT SENT - clikdeploy-connection (rasayel): NOT connected: Rasayel rejected this key (HTTP 401).');
    expect(capturedButNotConnected('Not saved: no key was found')).toBeUndefined();
  });
});
