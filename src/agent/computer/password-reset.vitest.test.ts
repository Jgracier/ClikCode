import { describe, expect, it } from 'vitest';
import { loginRefused, resetThroughSite, saysAccountExists, type ResetView } from './password-reset.js';

/** A site as screens; a press moves to the screen it names. */
function site(screens: Record<string, ResetView & { on?: Record<string, string> }>, mail?: string) {
  let at = 'login';
  const log: string[] = [];
  return {
    log,
    port: {
      look: async () => screens[at]!,
      click: async (name: string) => { log.push(`click ${name}`); const to = screens[at]!.on?.[name]; if (to) at = to; return true; },
      fill: async (field: string) => { log.push(`fill ${field}`); },
      resetLink: async () => { log.push('mail'); if (!mail) return false; at = mail; return true; },
      sleep: async () => undefined,
    },
  };
}
const login = { fields: ['Email', 'Password'], controls: [{ name: 'Forgot password?' }, { name: 'Log in' }], on: { 'Forgot password?': 'forgot' } };
const forgot = { fields: ['Email'], controls: [{ name: 'Send reset link' }], on: { 'Send reset link': 'sent' } };
const sent = { fields: [], controls: [] };

describe('a reset through the site', () => {
  it('names the step that was missing', async () => {
    expect(await resetThroughSite(site({ login: { fields: ['Email', 'Password'], controls: [{ name: 'Log in' }] } }).port)).toBe('no-forgot-link');
    expect(await resetThroughSite(site({ login, forgot: { fields: ['Email'], controls: [] } }).port)).toBe('no-send-button');
    expect(await resetThroughSite(site({ login, forgot, sent }).port)).toBe('mail-missing');
    expect(await resetThroughSite(site({ login, forgot, sent, reset: { fields: [], controls: [] } }, 'reset').port)).toBe('no-new-password-box');
  });
  it('presses the button however the site words it, never a sign-in button', async () => {
    for (const label of ['Email password reset link', 'Email me a link', 'Get a reset link', 'Recover password', 'Request reset', 'Send instructions']) {
      const own = { fields: ['Email'], controls: [{ name: 'Log in' }, { name: 'Continue with Google' }, { name: label }], on: { [label]: 'sent' } };
      const s = site({ login, forgot: own, sent }, undefined);
      expect(await resetThroughSite(s.port), label).toBe('mail-missing');
      expect(s.log, label).toContain(`click ${label}`);
      expect(s.log.some(l => l === 'click Log in' || l === 'click Continue with Google'), label).toBe(false);
    }
  });
  it('fills the address, opens the mail, types a new password and saves it', async () => {
    const s = site({ login, forgot, sent, reset: { fields: ['New password', 'Confirm password'], controls: [{ name: 'Save password' }] } }, 'reset');
    expect(await resetThroughSite(s.port)).toBe('done');
    expect(s.log).toEqual(['click Forgot password?', 'fill Email', 'click Send reset link', 'mail', 'fill New password', 'fill Confirm password', 'click Save password']);
  });
  it('finds a forgot link by where it goes when its words say nothing', async () => {
    // auth.userlist.com: "Forgot your password? Reset it here." with the link only "Reset it here." to /passwords/new.
    const userlist = { fields: ['Email address', 'Password'], controls: [{ name: 'Reset it here.', href: '/passwords/new' }, { name: 'Create one here.', href: 'https://app.userlist.com/sign-up' }], on: { 'Reset it here.': 'forgot' } };
    const s = site({ login: userlist, forgot, sent });
    expect(await resetThroughSite(s.port)).toBe('mail-missing');
    expect(s.log[0]).toBe('click Reset it here.');
    // A link whose path is not a reset is not taken for one.
    expect(await resetThroughSite(site({ login: { fields: ['Email', 'Password'], controls: [{ name: 'Here', href: '/pricing/new' }, { name: 'Sign up', href: '/register' }] } }).port)).toBe('no-forgot-link');
  });
});

it('reads a refused login and an existing account, not a sign-up page\'s own sign-in link', () => {
  expect(loginRefused('The site did not accept the saved password. Run login again.')).toBe(true);
  expect(loginRefused('no saved login')).toBe(false);
  expect(saysAccountExists('An account with this email already exists.')).toBe(true);
  expect(saysAccountExists('Already have an account? Log in')).toBe(false);
});
