/**
 * The emailed one-time code for the site a page is on, found without the agent: the right sender, after the page asked,
 * never an email another agent already took, inbox first and then spam, a few passes. When it does not come, the signup is
 * put on hold in the queue (reason email) so the run goes on and a person or a later retry finishes it.
 */
import { emailConnected, EmailAmbiguous, MARKETING, findEmail, loginAddresses, type GoogleEndpoints } from './email-api.js';
import { Parked, vendorOf } from './parking.js';
import { saveTask } from './work-queue.js';

/** "Code" in scripts whose letters \b does not bound: Arabic, Persian, Hebrew, Cyrillic, Chinese, Japanese, Korean, Thai, Greek. */
const SCRIPT_CODE_WORDS = /كود|رمز|کد|קוד|код|验证码|驗證碼|认证码|確認コード|認証コード|コード|인증\s?번호|인증\s?코드|코드|รหัส|κωδικ/u;
const SCRIPT_CODE = new RegExp(`(?:${SCRIPT_CODE_WORDS.source})\\D{0,30}?(\\d{4,10})(?!\\d)`, 'u');
const LETTER_CODE = /\b(?:one[- ]time (?:password|passcode|code|pin)|otp|passcode|verification code|security code|login code|sign[- ]?in code)\b[^A-Za-z0-9]{1,20}([A-Za-z0-9]{4,8})\b/gi;
const NOT_A_CODE = /^(?:CODE|OTP|PIN|HERE|BELOW|ABOVE|THIS|THAT|YOUR|WILL|EXPIRES?|VALID|ENTER|PLEASE|USE|SENT|FROM|WITH|ONLY|ONCE|NEVER|DEAR|HELLO|HI|SHARE|TEAM|IS)$/;
/** The one-time code in an email: a 4-8 character code (or a 4-10 digit number) that the text calls a code, else a lone 6-digit
 * number (or one printed as "123 456"), else a lone 6-character code of capitals and digits. */
export function verificationCode(text: string): string | undefined {
  const flat = text.replace(/\s+/g, ' ');
  const patterns = [
    /\b(?:verification|security|confirmation|activation|login|sign[- ]?in|one[- ]time|access)?\s*code\b[^A-Za-z0-9]{0,20}([A-Z0-9]{3,4}-[A-Z0-9]{3,4}|[A-Z0-9]{4,8})\b/gi,
    /\b(?:verification|security|confirmation|activation|login|sign[- ]?in|one[- ]time|access|otp)?\s*(?:code|otp|passcode|pin)\b[^.\d]{0,60}?[:\s](\d{4,10})\b/gi,
    /\b([A-Z0-9]{4,8})\b[^.]{0,30}\bis your (?:\w+ ){0,3}code\b/gi,
  ];
  // A match such as "code below" is not a code. Keep looking rather than letting that word hide a later numeric match.
  for (const pattern of patterns) for (const match of flat.matchAll(pattern)) if (/\d/.test(match[1]!)) return match[1];
  // A number after "code" in a script \b does not see ("كود التفعيل 9386", Jahzha).
  const scriptCode = SCRIPT_CODE.exec(flat)?.[1];
  if (scriptCode) return scriptCode;
  // A code of capitals, or capitals and digits ("Your One Time Password QLHVSL OTP is valid", "... FH0T7J OTP is valid", Virifi):
  // written right after a one-time-code phrase, and not a capitalised word such as CODE or BELOW.
  for (const match of flat.matchAll(LETTER_CODE)) if (match[1] === match[1]!.toUpperCase() && !NOT_A_CODE.test(match[1]!)) return match[1];
  // A mixed-case code right after "code:" / "code is:" ("Your verification code is: UJHc", FacilityBot); a capitalised word is not one.
  for (const match of flat.matchAll(/\bcode\s*(?:is)?\s*:\s*([A-Za-z]{4,8})\b/gi)) {
    const value = match[1]!;
    if (/[A-Z]/.test(value) && !/^[A-Z][a-z]+$/.test(value) && !NOT_A_CODE.test(value)) return value;
  }
  const sixes = [...new Set(flat.match(/(?<![\w.-])\d{6}(?![\w-])/g) ?? [])];
  if (sixes.length) return sixes.length === 1 ? sixes[0] : undefined;
  // A six-digit code printed as two groups of three ("616 546", TimeHero), typed without the space. Never part of a longer run of groups.
  const grouped = [...new Set([...flat.matchAll(/(?<![\w.-]|\d )(\d{3}) (\d{3})(?![\w-]| \d)/g)].map(m => m[1]! + m[2]!))];
  if (grouped.length) return grouped.length === 1 ? grouped[0] : undefined;
  // No number: a lone six-character code of capitals and digits that no code word sits next to ("... PIN en \"Verificaremails\".
  // 1488FE Éste código caducará", Verificaremails). Case-sensitive, so words and hex colours (#1F2937) are not codes.
  const mixed = [...new Set(flat.match(/(?<![\w.#-])(?=[A-Z]*\d)(?=\d*[A-Z])[A-Z0-9]{6}(?![\w-])/g) ?? [])];
  return mixed.length === 1 ? mixed[0] : undefined;
}

/** Both MIME body and subject can hold the code. Conflicting answers are not guessed between. */
export function emailVerificationCode(mail: { subject: string; text: string }): string | undefined {
  const body = verificationCode(mail.text), subject = verificationCode(mail.subject);
  return body && subject && body !== subject ? undefined : body ?? subject;
}

// English first; then the same words in the languages vendor mail most often comes in (Writify's sign-in mail is "Inloggen ... Klik
// op de onderstaande link", which no English word matched, so its link was never opened).
const CODE_WORDS = /\b(?:code|otp|passcode|pin|verify|verification|confirm(?:ation)?|one[- ]time|sign[- ]?in|log[- ]?in|security alert|c[oó]digo|codice|kod|inloggen|anmeld\w*|connexion|verifi\w+|best[aä]tig\w*|bevestig\w*|confirm\w*)\b/i;
const LINK_WORDS = /\b(?:verify|verification|confirm(?:ation)?|activate|activation|sign[- ]?in|log[- ]?in|magic|reset|set (?:your )?password|welcome|complete (?:your )?(?:sign|regist)|inloggen|aanmelden|bevestig\w*|anmeld\w*|best[aä]tig\w*|passwort|connexion|confirmer|r[ée]initialis\w*|iniciar sesi[oó]n|confirmar|restablecer|accedi|conferma|reimposta)/i;
/** An email that is a verification message with a code in it, not a newsletter that happens to hold a six-digit number. */
export function looksLikeCodeEmail(mail: { subject: string; text: string }): boolean {
  if (MARKETING.test(mail.subject) || MARKETING.test(mail.text.slice(0, 200))) return false;
  const head = `${mail.subject} ${mail.text.slice(0, 300)}`;
  return emailVerificationCode(mail) !== undefined && (CODE_WORDS.test(head) || SCRIPT_CODE_WORDS.test(head));
}
/** An email that is a verification or sign-in message with a link to follow. */
export function looksLikeLinkEmail(mail: { subject: string; text: string; links: string[] }): boolean {
  if (MARKETING.test(mail.subject) || MARKETING.test(mail.text.slice(0, 200))) return false;
  return mail.links.length > 0 && LINK_WORDS.test(`${mail.subject} ${mail.text.slice(0, 300)}`);
}

type EmailedCode = { code: string } | { hold: string };

export async function emailedCode(stateDir: string, options: { site: string; since: number; signal?: AbortSignal; passes?: number; passMs?: number; pollMs?: number; endpoints?: GoogleEndpoints }): Promise<EmailedCode> {
  const passes = options.passes ?? 3, passMs = options.passMs ?? 30_000;
  // The mailbox the site's account was made with (its saved login) is read first; the others after it.
  const hints = await loginAddresses(stateDir, options.site);
  for (let pass = 0; pass < passes; pass++) {
    try {
      // The first pass reads the inbox; later passes also look in spam, where a new sender's first email often lands.
      const mail = await findEmail(stateDir, { hints, site: options.site, since: options.since, timeoutMs: passMs, pollMs: options.pollMs, spam: pass > 0, consume: true, accept: looksLikeCodeEmail, signal: options.signal, endpoints: options.endpoints });
      return { code: emailVerificationCode(mail)! };
    } catch (error) {
      if (error instanceof EmailAmbiguous) return { hold: error.message };
      if (options.signal?.aborted) throw error;
      if (!/^No email matched|did not finish within/.test((error as Error).message)) return { hold: (error as Error).message };
    }
  }
  return { hold: `no email with a code for ${vendorOf(options.site)} arrived in ${Math.round(passes * passMs / 1000)} seconds (inbox, then spam, ${passes} passes)` };
}

/** Puts the signup on hold in the queue and stops the step, telling the agent to go on to the next vendor. */
export async function holdForEmail(stateDir: string, site: string, why: string): Promise<never> {
  const vendor = vendorOf(site);
  await saveTask(stateDir, { vendor, kind: 'other', status: 'needs-human', reason: 'email', note: `verification email: ${why}`.slice(0, 300) });
  throw new Parked(`On hold: ${vendor} verification email did not come (${why}). It is recorded in the queue as needs-human (email). Do not ask the user; go on to the next vendor.`);
}

/** The emailed code when a mailbox is connected, else undefined (the caller asks as before). A code that does not come puts the signup on hold. */
export async function codeFromMailbox(stateDir: string, site: string, since: number, signal?: AbortSignal): Promise<string | undefined> {
  if (!(await emailConnected(stateDir))) return undefined;
  const found = await emailedCode(stateDir, { site, since, signal });
  if ('code' in found) return found.code;
  return holdForEmail(stateDir, site, found.hold);
}

/** Words a "password:" label is followed by that are not the password itself ("Password: reset it here", "password below"). */
const NOT_A_PASSWORD = /^(?:reset|change|below|here|link|button|click|set|create|choose|update|required|is|was|will|you|your|the|a|an)$/i;
/**
 * The password a site emailed for a new account ("Your password: Xk7#pq2", "Temporary password is ..."), else undefined.
 * Only a value that looks generated counts (6-64 characters with a digit or a symbol), so a sentence after the word is never
 * typed into a box, and two different values are not guessed between.
 */
export function emailedPassword(mail: { subject: string; text: string }): string | undefined {
  if (MARKETING.test(mail.subject) || MARKETING.test(mail.text.slice(0, 200))) return undefined;
  const flat = mail.text.replace(/\s+/g, ' ');
  const found = new Set<string>();
  const pattern = /\b(?:temporary |initial |one[- ]time |new |generated |your )?(?:password|passwort|mot de passe|contraseña)\b(?:\s+is)?(?:\s*[:=]\s*|\s+)["'“]?([^\s"'”<>]{6,64})/gi;
  for (const match of flat.matchAll(pattern)) {
    const value = match[1]!.replace(/[.,;)]+$/, '');
    if (value.length < 6 || NOT_A_PASSWORD.test(value) || /^https?:/i.test(value) || value.includes('@')) continue;
    // A masked "********" or a word with no digit or symbol ("protected") is not a password.
    if (!/[\p{L}\p{N}]/u.test(value) || !/\d|[^\p{L}\p{N}]/u.test(value)) continue;
    found.add(value);
  }
  return found.size === 1 ? [...found][0] : undefined;
}

/** How far back a site's emailed password is looked for: account emails are kept, and the account may be days old. */
const PASSWORD_EMAIL_DAYS = 30;

/**
 * The password this site emailed when the account was made, from a connected mailbox (inbox and spam, one quick look, not
 * claimed: it stays the account's password), with the mailbox it came to, which is the account's sign-in address. Undefined when
 * no mailbox is connected or none was sent.
 */
export async function passwordFromMailbox(stateDir: string, site: string, options: { signal?: AbortSignal; timeoutMs?: number; endpoints?: GoogleEndpoints } = {}): Promise<{ password: string; mailbox: string } | undefined> {
  if (!(await emailConnected(stateDir))) return undefined;
  try {
    const mail = await findEmail(stateDir, { hints: await loginAddresses(stateDir, site), site, since: Date.now() - PASSWORD_EMAIL_DAYS * 86_400_000, timeoutMs: options.timeoutMs ?? 8_000, pollMs: 2_000, spam: true, accept: mail => emailedPassword(mail) !== undefined, signal: options.signal, endpoints: options.endpoints });
    return { password: emailedPassword(mail)!, mailbox: mail.mailbox };
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return undefined;
  }
}
