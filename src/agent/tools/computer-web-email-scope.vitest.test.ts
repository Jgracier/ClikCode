import { describe, expect, it } from 'vitest';
import { emailSiteScope } from './computer-web.js';

describe('whose email a code or link read may take', () => {
  it('keeps the page\'s site with a subject: a subject alone fits every vendor\'s mail', () => {
    expect(emailSiteScope({}, 'https://app.acme.com/verify')).toEqual({ site: 'https://app.acme.com/verify' });
    expect(emailSiteScope({ subject: 'verification' } as { from?: string }, 'https://app.acme.com/verify')).toEqual({ site: 'https://app.acme.com/verify' });
  });
  it('drops the site only when the sender is named, or the page is no site', () => {
    expect(emailSiteScope({ from: 'acme.com' }, 'https://app.acme.com/verify')).toEqual({});
    expect(emailSiteScope({}, 'about:blank')).toEqual({});
  });
  it('carries the brand the page names itself when it shares a word with the host, never a generic title', () => {
    // dawnacademy.com is titled "Agilix Dawn" and mails from agilixdawn.com.
    expect(emailSiteScope({}, 'https://dawnacademy.com/signup', ['Agilix Dawn'])).toEqual({ site: 'https://dawnacademy.com/signup', brands: ['agilix dawn'] });
    expect(emailSiteScope({}, 'https://app.acme.com/login', ['Sign in | Acme Cloud', 'Dashboard'])).toEqual({ site: 'https://app.acme.com/login', brands: ['acme cloud'] });
    expect(emailSiteScope({}, 'https://app.acme.com/login', ['Sign in', 'Get started'])).toEqual({ site: 'https://app.acme.com/login' });
  });
});

it('keeps an explicit vendor scope when the browser is blank or on a different parallel site', () => {
  expect(emailSiteScope({ site: 'https://acme.example/verify' }, 'about:blank')).toEqual({ site: 'https://acme.example/verify' });
  expect(emailSiteScope({ site: 'https://acme.example/verify' }, 'https://other.example')).toEqual({ site: 'https://acme.example/verify' });
  expect(() => emailSiteScope({ site: 'about:blank' }, 'https://other.example')).toThrow();
  expect(() => emailSiteScope({ site: 'not a URL' }, 'https://other.example')).toThrow();
});
