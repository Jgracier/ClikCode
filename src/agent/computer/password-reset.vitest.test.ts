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
  it('fills the address, opens the mail, types a new password and saves it', async () => {
    const s = site({ login, forgot, sent, reset: { fields: ['New password', 'Confirm password'], controls: [{ name: 'Save password' }] } }, 'reset');
    expect(await resetThroughSite(s.port)).toBe('done');
    expect(s.log).toEqual(['click Forgot password?', 'fill Email', 'click Send reset link', 'mail', 'fill New password', 'fill Confirm password', 'click Save password']);
  });
});

it('reads a refused login and an existing account, not a sign-up page\'s own sign-in link', () => {
  expect(loginRefused('The site did not accept the saved password. Run login again.')).toBe(true);
  expect(loginRefused('no saved login')).toBe(false);
  expect(saysAccountExists('An account with this email already exists.')).toBe(true);
  expect(saysAccountExists('Already have an account? Log in')).toBe(false);
});
