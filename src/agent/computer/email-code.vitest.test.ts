import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EMAIL_CLIENT_SECRET, startConsent, type GoogleEndpoints } from './email-api.js';
import { codeFromMailbox, emailedCode, emailedPassword, passwordFromMailbox, holdForEmail, looksLikeCodeEmail, looksLikeLinkEmail } from './email-code.js';
import { emailVerificationCode, senderMatch, verificationCode } from './mail-extract.js';
import { saveNamedSecret } from './credential-vault.js';
import { LineRegistry } from './line-provider.js';
import { createLocalLineProvider } from './line-provider-local.js';
import { Parked, vendorOf } from './parking.js';
import { listTasks } from './work-queue.js';

let dir: string;
let server: http.Server;
let endpoints: GoogleEndpoints;
/** The registry with this machine's own provider alone, reading the test's stand-in for Gmail. */
const viaLocal = () => new LineRegistry().register(createLocalLineProvider({ endpoints }));
type Msg = { id: string; at: number; from: string; subject: string; html: string; spam?: boolean };
let messages: Msg[] = [];
const b64 = (text: string): string => Buffer.from(text).toString('base64url');
const mail = (id: string, from: string, code: string, extra: Partial<Msg> = {}): Msg => ({ id, at: Date.now(), from, subject: `Your code`, html: `<p>Your verification code is <b>${code}</b></p>`, ...extra });

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'email-code-'));
  messages = [];
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (value: unknown, status = 200): void => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value)); };
    if (url.pathname === '/token') { req.resume(); req.on('end', () => json({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 })); return; }
    if (url.pathname === '/gmail/profile') return json({ emailAddress: 'me@example.com' });
    if (url.pathname === '/gmail/messages') {
      const withSpam = url.searchParams.get('includeSpamTrash') === 'true';
      return json({ messages: messages.filter(m => withSpam || !m.spam).map(m => ({ id: m.id })) });
    }
    const match = /^\/gmail\/messages\/(.+)$/.exec(url.pathname);
    if (match) {
      const m = messages.find(x => x.id === match[1])!;
      return json({ internalDate: String(m.at), payload: { mimeType: 'multipart/alternative', headers: [{ name: 'From', value: m.from }, { name: 'Subject', value: m.subject }], parts: [{ mimeType: 'text/html', body: { data: b64(m.html) } }] } });
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  endpoints = { auth: `http://127.0.0.1:${port}/auth`, token: `http://127.0.0.1:${port}/token`, gmail: `http://127.0.0.1:${port}/gmail` };
  await saveNamedSecret(dir, EMAIL_CLIENT_SECRET, JSON.stringify({ clientId: 'cid', clientSecret: 'cs' }));
  const consent = await startConsent(dir, { endpoints });
  const auth = new URL(consent.url);
  const back = new URL(auth.searchParams.get('redirect_uri')!);
  back.searchParams.set('code', 'good'); back.searchParams.set('state', auth.searchParams.get('state')!);
  await fetch(back); await consent.done;
});
afterEach(async () => { server.closeAllConnections(); server.close(); await fs.rm(dir, { recursive: true, force: true }); });

const fast = { passMs: 250, pollMs: 40 };

describe('which email belongs to a site', () => {
  it('matches the sender domain or name first, then the subject, then the start of the body', () => {
    expect(senderMatch({ from: 'Acme <no-reply@mail.acme.io>', subject: 'x', text: 'x' }, [vendorOf('https://app.acme.io/signup')]).tier).toBe(1);
    expect(senderMatch({ from: 'Acme Team <hello@sendgrid.net>', subject: 'x', text: 'x' }, [vendorOf('https://acme.io')]).tier).toBe(1);
    expect(senderMatch({ from: 'noreply@sendgrid.net', subject: 'Your Acme code', text: 'x' }, [vendorOf('https://acme.io')]).tier).toBe(2);
    expect(senderMatch({ from: 'noreply@sendgrid.net', subject: 'Code', text: 'Welcome to Acme. Your code is 123456' }, [vendorOf('https://acme.io')]).tier).toBe(3);
    expect(senderMatch({ from: 'noreply@other.com', subject: 'Code', text: 'Your code is 123456' }, [vendorOf('https://acme.io')]).tier).toBe(0);
    expect(senderMatch({ from: 'Pipe <a@pipedrive.com>', subject: '', text: '' }, [vendorOf('https://oauth.pipedrive.com/x')]).tier).toBe(1);
    // A brand the page names: dawnacademy.com's mail comes from agilixdawn.com.
    const dawn = { from: 'Dawn <no-reply@agilixdawn.com>', subject: 'Create Dawn Website', text: 'x' };
    expect(senderMatch(dawn, [vendorOf('https://dawnacademy.com/')]).tier).toBe(0);
    expect(senderMatch(dawn, [vendorOf('https://dawnacademy.com/'), 'agilix dawn']).tier).toBe(1);
  });
});

describe('the emailed code', () => {
  it('gives each agent the code from its own site when two signups wait on one mailbox', async () => {
    messages = [mail('a', 'no-reply@acme.io', '111111'), mail('b', 'no-reply@globex.com', '222222')];
    const [acme, globex] = await Promise.all([
      emailedCode(dir, { site: 'https://acme.io/signup', since: Date.now() - 60_000, lines: viaLocal(), ...fast }),
      emailedCode(dir, { site: 'https://globex.com/join', since: Date.now() - 60_000, lines: viaLocal(), ...fast }),
    ]);
    expect(acme).toEqual({ code: '111111' });
    expect(globex).toEqual({ code: '222222' });
  });

  it('hands one email to one waiter only', async () => {
    messages = [mail('only', 'no-reply@acme.io', '333333')];
    const results = await Promise.all([1, 2].map(() => emailedCode(dir, { site: 'https://acme.io', since: Date.now() - 60_000, lines: viaLocal(), passes: 1, ...fast })));
    expect(results.filter(r => 'code' in r)).toHaveLength(1);
    expect(results.filter(r => 'hold' in r)).toHaveLength(1);
  });

  it('does not choose between two different senders that both fit', async () => {
    messages = [mail('x', 'no-reply@acme.io', '444444'), mail('y', 'Acme <support@lookalike.net>', '555555')];
    const result = await emailedCode(dir, { site: 'https://acme.io', since: Date.now() - 60_000, lines: viaLocal(), ...fast });
    expect(result).toMatchObject({ hold: expect.stringMatching(/not choosing between them/) });
  });

  it('takes the newest of a resend from the same sender', async () => {
    messages = [mail('old', 'no-reply@acme.io', '111111', { at: Date.now() - 20_000 }), mail('new', 'no-reply@acme.io', '999999')];
    expect(await emailedCode(dir, { site: 'https://acme.io', since: Date.now() - 60_000, lines: viaLocal(), ...fast })).toEqual({ code: '999999' });
  });

  it('ignores mail from before the page asked and mail with no code', async () => {
    messages = [mail('stale', 'no-reply@acme.io', '123123', { at: Date.now() - 600_000 }), { ...mail('hello', 'no-reply@acme.io', '000000'), html: '<p>Welcome to Acme!</p>' }];
    expect(await emailedCode(dir, { site: 'https://acme.io', since: Date.now() - 60_000, lines: viaLocal(), passes: 1, ...fast })).toMatchObject({ hold: expect.stringMatching(/no email with a code for acme/) });
  });

  it('looks in spam on a later pass, not the first', async () => {
    messages = [mail('spam', 'no-reply@acme.io', '777777', { spam: true })];
    expect(await emailedCode(dir, { site: 'https://acme.io', since: Date.now() - 60_000, lines: viaLocal(), passes: 1, ...fast })).toMatchObject({ hold: expect.any(String) });
    expect(await emailedCode(dir, { site: 'https://acme.io', since: Date.now() - 60_000, lines: viaLocal(), passes: 3, ...fast })).toEqual({ code: '777777' });
  });

  it('waits for mail that has not come yet, within the passes', async () => {
    setTimeout(() => { messages = [mail('late', 'no-reply@acme.io', '888888')]; }, 300);
    expect(await emailedCode(dir, { site: 'https://acme.io', since: Date.now() - 60_000, lines: viaLocal(), passes: 4, ...fast })).toEqual({ code: '888888' });
  });
});

describe('putting a signup on hold', () => {
  it('records a needs-human email task and stops the step with a plain message', async () => {
    await expect(holdForEmail(dir, 'https://app.acme.io/verify', 'nothing arrived')).rejects.toBeInstanceOf(Parked);
    const [task] = await listTasks(dir, { reason: 'email' });
    expect(task).toMatchObject({ vendor: 'acme', status: 'needs-human', reason: 'email' });
    expect(task!.note).toContain('nothing arrived');
  });

  it('returns nothing, and asks nobody, when no mailbox is connected', async () => {
    const lone = await fs.mkdtemp(path.join(os.tmpdir(), 'email-none-'));
    try { expect(await codeFromMailbox(lone, 'https://acme.io', Date.now(), undefined, viaLocal())).toBeUndefined(); } finally { await fs.rm(lone, { recursive: true, force: true }); }
  });

  it('reads codes the way the old reader did', () => {
    expect(verificationCode('Your verification code is 482913')).toBe('482913');
    expect(verificationCode('PIN: 6TPFBF is your code')).toBe('6TPFBF');
  });
});

describe('verification mail, not marketing', () => {
  it('rejects a newsletter that holds a number, accepts a code message', () => {
    expect(looksLikeCodeEmail({ subject: 'Security New Features in September 2026', text: 'Read the new features. Reference 123456 for the webinar.' })).toBe(false);
    expect(looksLikeCodeEmail({ subject: 'Your Acme verification code', text: 'Your verification code is 482913' })).toBe(true);
    expect(looksLikeCodeEmail({ subject: 'Welcome', text: 'Welcome. Your code: 482913' })).toBe(true);
    expect(looksLikeLinkEmail({ subject: 'Confirm your email', text: 'Click to confirm', links: ['https://acme.io/c?t=1'] })).toBe(true);
    expect(looksLikeLinkEmail({ subject: 'Our September newsletter', text: 'read more', links: ['https://acme.io/blog'] })).toBe(false);
  });

  it('does not type a newsletter that arrives after the page asked', async () => {
    messages = [{ ...mail('news', 'newsletter@info.acme.io', '123456'), subject: 'Security New Features in September', html: '<p>New features this month. Ref 123456.</p>' }];
    expect(await emailedCode(dir, { site: 'https://acme.io', since: Date.now() - 60_000, lines: viaLocal(), passes: 1, ...fast })).toMatchObject({ hold: expect.any(String) });
  });
});

describe('codes worded loosely', () => {
  it('reads a code a few words after the word "code" ("Enter this activation code on the website: 4501")', async () => {
    const { verificationCode } = await import('./mail-extract.js');
    expect(verificationCode('Welcome to Vincario! Activate Your Account Enter this activation code on the website: 4501 Or click here')).toBe('4501');
    expect(verificationCode('Your one-time passcode for sign in is 820417.')).toBe('820417');
    // Words after "code" are never the code, and a code-less mail stays code-less.
    expect(verificationCode('Use the discount code on the website today')).toBeUndefined();
    expect(verificationCode('Thanks for signing up. See you soon.')).toBeUndefined();
  });
});

it('does not let a word such as below hide a four-digit code', () => {
  expect(verificationCode("Let's verify your account by adding in the code below:\n\n1234\n\nContact support if needed.")).toBe('1234');
  expect(verificationCode('Your code follows: 5678')).toBe('5678');
});

it('reads a code after "code" in a script \\b does not bound (Jahzha writes Arabic)', () => {
  const mail = { subject: 'كود تفعيل البريد الإلكتروني!', text: 'تفاصيل تفعيل البريد الإلكتروني.. تم إرسال هذا البريد عن طريق منصتنا الإلكترونية. كود التفعيل 9386 جـهـزهـا' };
  expect(emailVerificationCode(mail)).toBe('9386');
  expect(looksLikeCodeEmail(mail)).toBe(true);
  expect(verificationCode('認証コード: 482913')).toBe('482913');
  expect(verificationCode('Ваш код подтверждения 5521')).toBe('5521');
  expect(looksLikeCodeEmail({ subject: 'رسالة ترحيب', text: 'شكرا لتسجيلك' })).toBe(false);
});

it('reads a subject-only code and refuses conflicting subject and body codes', () => {
  expect(emailVerificationCode({ subject: '1234 is your bubbles login code', text: 'Enter the code from the subject.' })).toBe('1234');
  expect(looksLikeCodeEmail({ subject: '1234 is your bubbles login code', text: 'Enter the code from the subject.' })).toBe(true);
  expect(emailVerificationCode({ subject: '1234 is your login code', text: 'Your code is 5678' })).toBeUndefined();
});

it('retrieves a Bubbles-style message through the mailbox code reader', async () => {
  messages = [mail('bubbles', 'code@mail.auth.usebubbles.com', '1234', { subject: '1234 is your bubbles login code', html: '<p>Let’s verify your account by adding in the code below:</p><p>1234</p>' })];
  expect(await emailedCode(dir, { site: 'https://www.usebubbles.com', since: Date.now() - 60000, lines: viaLocal(), ...fast })).toEqual({ code: '1234' });
});

describe('a password the site emailed', () => {
  it('reads the value after a password label and nothing that is only words, a link or a mask', () => {
    expect(emailedPassword({ subject: 'Welcome to TimeBuzzer', text: 'Your account is ready. Username: me@example.com Password: Xk7#pq2Lm' })).toBe('Xk7#pq2Lm');
    expect(emailedPassword({ subject: 'Account', text: 'Your temporary password is "aB3dE5fG".' })).toBe('aB3dE5fG');
    expect(emailedPassword({ subject: 'Reset', text: 'Click the link below to reset your password: https://acme.io/reset?t=abc123' })).toBeUndefined();
    expect(emailedPassword({ subject: 'Changed', text: 'Your password has been changed. Password: ********' })).toBeUndefined();
    expect(emailedPassword({ subject: 'Hi', text: 'This document is password protected.' })).toBeUndefined();
    expect(emailedPassword({ subject: 'Two', text: 'Password: Aa11bb22 and later password: Cc33dd44' })).toBeUndefined();
  });

  it('finds it in the mailbox from weeks ago, says which mailbox it came to, and leaves the email for a later sign-in', async () => {
    messages = [{ id: 'p', at: Date.now() - 10 * 86_400_000, from: 'TimeBuzzer <hello@timebuzzer.com>', subject: 'Your TimeBuzzer account', html: '<p>Password: <b>Q9x!mT4z</b></p>' }];
    const first = await passwordFromMailbox(dir, 'https://my.timebuzzer.com/login', { lines: viaLocal(), timeoutMs: 500 });
    expect(first).toEqual({ password: 'Q9x!mT4z', mailbox: 'me@example.com' });
    expect(await passwordFromMailbox(dir, 'https://my.timebuzzer.com/login', { lines: viaLocal(), timeoutMs: 500 })).toEqual(first);
    expect(await passwordFromMailbox(dir, 'https://acme.io/login', { lines: viaLocal(), timeoutMs: 300 })).toBeUndefined();
  });
});

describe('vendor mail the detectors used to miss', () => {
  it('reads a letters-only one-time password (Virifi)', () => {
    const text = '## Your One Time Password QLHVSL OTP is valid for 10 minutes.';
    expect(looksLikeCodeEmail({ subject: 'Your One Time Password', text })).toBe(true);
    expect(verificationCode(text)).toBe('QLHVSL');
    expect(verificationCode('Your code is below. Enter it to continue.')).toBeUndefined();
    expect(verificationCode('Use this one time password HERE to sign in')).toBeUndefined();
  });

  it('reads a one-time password of capitals and digits (Virifi)', () => {
    expect(verificationCode('## Your One Time Password FH0T7J OTP is valid for 10 minutes.')).toBe('FH0T7J');
  });

  it('reads a hyphenated code from the subject (Teamioo)', () => {
    const mail = { subject: 'Teamioo confirmation code: 2GN-YVE', text: 'This is your confirmation code - enter it in your open browser window 2GN-YVE' };
    expect(looksLikeCodeEmail(mail)).toBe(true);
    expect(emailVerificationCode(mail)).toBe('2GN-YVE');
  });

  it('reads a lone code of capitals and digits that no code word sits next to (Verificaremails)', () => {
    const text = 'Hola, para verificar tu cuenta introduce el siguiente PIN en "Verificaremails". 1488FE Éste código caducará en 10 minutos.';
    expect(looksLikeCodeEmail({ subject: 'Verifica tu cuenta', text })).toBe(true);
    expect(verificationCode(text)).toBe('1488FE');
    // A six-digit code still wins over a reference such as A1B2C3; two mixed tokens are not guessed between; words and colours are not codes.
    expect(verificationCode('Your code is 482913. Ref A1B2C3')).toBe('482913');
    expect(verificationCode('Order A1B2C3 and B2C3D4 shipped')).toBeUndefined();
    expect(verificationCode('Thanks HELLOS, color #1F2937 applied')).toBeUndefined();
  });

  it('sees a Dutch sign-in mail as a link email (Writify)', () => {
    const text = 'Klik op de onderstaande link en selecteer de juiste code. https://app.example.eu/authenticate?token=abc Uw persoonlijke code is 42';
    expect(looksLikeLinkEmail({ subject: 'Inloggen', text, links: ['https://app.example.eu/authenticate?token=abc'] })).toBe(true);
  });

  it('looks past a stylesheet dumped into the plain part (Simple Fatoora)', async () => {
    const { mailText } = await import('./email-api.js');
    const css = Array.from({ length: 40 }, (_, i) => `.dark-chip-${i} { background-color: #111827 !important; color: #f9fafb !important; }`).join('\n');
    const plain = `${css}\n@media (max-width: 600px) { .wrap { padding: 0 !important; } }\nComplete your Simple Fatoora registration using the secure link or code 482913`;
    const text = mailText(plain, '');
    expect(text).toBe('Complete your Simple Fatoora registration using the secure link or code 482913');
    expect(looksLikeCodeEmail({ subject: 'Complete Your Simple Fatoora Registration', text })).toBe(true);
    expect(emailVerificationCode({ subject: 'Complete Your Simple Fatoora Registration', text })).toBe('482913');
    expect(mailText('Your code is 1234. Reply: yes {or} no', '')).toBe('Your code is 1234. Reply: yes {or} no');
  });
});

describe('vendor codes the reader used to drop (mail arrived, the signup was held as mail-missing)', () => {
  it('reads a ten-digit code set off by a colon and a lock sign (Privio)', () => {
    const mail = { subject: 'Code inscription', text: 'Here is the verification code to include on the registration form : 🔒 2315720000 This is an autogenerated email.' };
    expect(looksLikeCodeEmail(mail)).toBe(true);
    expect(emailVerificationCode(mail)).toBe('2315720000');
  });

  it('reads a mixed-case code after "code is:" (FacilityBot), not a word there', () => {
    const mail = { subject: 'FacilityBot free trial verification code', text: 'Thanks for starting a free 14-day FacilityBot trial Your verification code is: UJHc This code is valid for 12 hours.' };
    expect(looksLikeCodeEmail(mail)).toBe(true);
    expect(emailVerificationCode(mail)).toBe('UJHc');
    expect(verificationCode('Your code is: Below the line')).toBeUndefined();
    expect(verificationCode('Your code is: here')).toBeUndefined();
  });

  it('reads a six-digit code printed as two groups of three (TimeHero), never a phone number', () => {
    const mail = { subject: 'TimeHero Verification Code', text: '96 Confirm your email address. Enter the following code in the window where you began creating your new TimeHero account: 616 500 This email contains private information.' };
    expect(looksLikeCodeEmail(mail)).toBe(true);
    expect(emailVerificationCode(mail)).toBe('616500');
    expect(verificationCode('Call us on 555 123 4567 any time')).toBeUndefined();
  });
});
