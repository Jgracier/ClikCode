import { describe, expect, it } from 'vitest';
import { anchorsOf, BLOCKED, fromMatches, hrefsOf, isFrom, linksIn, senderMatch, subjectMatches, textedCode, textLinksOf, verificationCode } from './mail-extract.js';

// The cases ClikDeploy's own reader (its lines.ts codeIn, deleted when this became the one reading) was tested with: a code read
// on the platform, in the connector worker and in ClikCode is read by this one function.
describe('the one code reading, for every line', () => {
  it.each([
    ['Your verification code is: 482163', '482163'],
    ['Your verification code is 482163.', '482163'],
    ['Your code is A1B2C3', 'A1B2C3'],
    ["Your Login Code Here is your one-time login code: 48215 This code will expire in 10 minutes. If you didn't request this code", '48215'],
    ["Your login code Enter it on the page you came from. It works once, for 10 minutes. ZC4-MW9 Didn't ask for this?", 'ZC4-MW9'],
    ['color:#112233; width 600', undefined],
    ['Verify new email address: https://ui.idp.vonage.com/mailVerify/abc?continue_to=https%3A%2F%2Fiam%2Fself-service%2Fverification%2Fflow%3Dxyz Regards', undefined],
  ])('%s', (text, code) => { expect(verificationCode(text)).toBe(code); });

  it('reads a spoken code the transcript wrote as digits, like a text', () => {
    expect(textedCode('Your verification code is 4 8 2 1 6 3. Again, 482163.')).toBe('482163');
  });
});

// The cases ClikDeploy's own `linksIn` and `isFrom` (packages/clikagents/src/lines.ts) work by, so those two are replaceable by these.
describe('links of a message', () => {
  it('puts action links first, drops images, unsubscribes and pixels, and keeps four', () => {
    const text = 'Hi https://acme.test/home https://acme.test/logo.png https://acme.test/unsubscribe?x=1 https://acme.test/verify?token=abc.'
      + ' https://acme.test/open?pixel=1 https://acme.test/a https://acme.test/b https://acme.test/c &amp; https://acme.test/d&amp;e=1';
    expect(linksIn(text)).toEqual(['https://acme.test/verify?token=abc', 'https://acme.test/home', 'https://acme.test/a', 'https://acme.test/b']);
  });
  it('reads an unquoted href and the words and button style of an anchor', () => {
    const html = '<a href=https://x.test/reset style="padding:8px">Reset password</a><a href="https://x.test/"><img src="l.png"></a>';
    expect(hrefsOf(html)).toEqual(['https://x.test/reset', 'https://x.test/']);
    expect(anchorsOf(html)).toEqual([{ href: 'https://x.test/reset', text: 'Reset password', button: true }, { href: 'https://x.test/', text: '', image: true }]);
    expect(textLinksOf('Reset ( https://x.test/r?a=1&b=2 ).')).toEqual(['https://x.test/r?a=1&b=2']);
  });
});

describe('whose message', () => {
  const now = 1_000_000_000;
  const mail = { kind: 'email' as const, at: now, from: 'Acme <no-reply@mail.acme.io>', subject: 'Sign in' };
  it('names the sender in the header, subject, words or links', () => {
    expect(isFrom(mail, 'acme', now)).toBe(true);
    expect(isFrom({ ...mail, from: 'x@y.test', subject: 'Your Acme code' }, 'acme.io', now)).toBe(true);
    expect(isFrom({ ...mail, from: 'x@y.test', links: ['https://login.acme.io/t'] }, 'acme', now)).toBe(true);
    expect(isFrom({ ...mail, from: 'x@y.test' }, 'acme', now)).toBe(false);
    expect(isFrom({ ...mail, from: 'x@y.test' }, '', now)).toBe(true);
  });
  it('knows a connector id by its first part', () => {
    expect(isFrom({ ...mail, from: 'hi@polotno.com' }, 'polotno-studio', now)).toBe(true);
  });
  it('takes a code texted just now from a sender that names nobody, and not an old one', () => {
    const text = { kind: 'text' as const, at: now - 60_000, from: '+15555550900', code: '482163' };
    expect(isFrom(text, 'acme', now)).toBe(true);
    expect(isFrom({ ...text, at: now - 4 * 60_000 }, 'acme', now)).toBe(false);
    expect(isFrom({ ...text, code: undefined, subject: BLOCKED }, 'acme', now)).toBe(true);
    expect(isFrom({ ...text, code: undefined }, 'acme', now)).toBe(false);
  });
  it('scores a vendor match by sender, subject, then body, and widens only when asked', () => {
    const lone = { from: 'noreply@sendgrid.net', subject: 'Code', text: `${'x'.repeat(500)} Acme` };
    expect(senderMatch({ from: 'Acme <a@mail.acme.io>', subject: '', text: '' }, ['acme']).tier).toBe(1);
    expect(senderMatch({ ...lone, subject: 'Your Acme code' }, ['acme']).tier).toBe(2);
    expect(senderMatch(lone, ['acme']).tier).toBe(0);
    expect(senderMatch(lone, ['acme'], { widen: true }).tier).toBe(3);
  });
  it('matches a header and a subject loosely', () => {
    expect(fromMatches('Diginius Insight <noreply@diginiusinsight.com>', 'Diginius')).toBe(true);
    expect(fromMatches('x@y.test', undefined)).toBe(true);
    expect(subjectMatches('Your Verification Code', 'code verification')).toBe(true);
    expect(subjectMatches('Welcome', 'code')).toBe(false);
  });
});
