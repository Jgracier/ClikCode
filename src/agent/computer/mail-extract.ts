/**
 * ONE reading of a one-time code, for every line an agent holds: an email's subject and body, a text, a spoken (transcribed) call.
 * Pure and import-free, so it is carried byte for byte into ClikDeploy (packages/clikagents/src/mail-extract.ts, a generated copy:
 * scripts/sync-mail-extract.mjs) and the platform's `read_line_inbox`, the connector worker's inbox and ClikCode's read_email_code
 * all read a code with this one function; the same goes for the links of a message and whose message it is (linksIn, anchorsOf,
 * isFrom, senderMatch). Edit it HERE; the copy is checked against its recorded hash.
 */

/** "Code" in scripts whose letters \b does not bound: Arabic, Persian, Hebrew, Cyrillic, Chinese, Japanese, Korean, Thai, Greek. */
export const SCRIPT_CODE_WORDS = /كود|رمز|کد|קוד|код|验证码|驗證碼|认证码|確認コード|認証コード|コード|인증\s?번호|인증\s?코드|코드|รหัส|κωδικ/u;
const SCRIPT_CODE = new RegExp(`(?:${SCRIPT_CODE_WORDS.source})\\D{0,30}?(\\d{4,10})(?!\\d)`, 'u');
const LETTER_CODE = /\b(?:one[- ]time (?:password|passcode|code|pin)|otp|passcode|verification code|security code|login code|sign[- ]?in code)\b[^A-Za-z0-9]{1,20}([A-Za-z0-9]{4,8})\b/gi;
const NOT_A_CODE = /^(?:CODE|OTP|PIN|HERE|BELOW|ABOVE|THIS|THAT|YOUR|WILL|EXPIRES?|VALID|ENTER|PLEASE|USE|SENT|FROM|WITH|ONLY|ONCE|NEVER|DEAR|HELLO|HI|SHARE|TEAM|IS)$/;
/** The one-time code in an email: a 4-8 character code (or a 4-10 digit number) that the text calls a code, else a lone 6-digit
 * number (or one printed as "123 456"), else a lone 6-character code of capitals and digits. */
export function verificationCode(text: string): string | undefined {
  // A link's own pieces are never the code (vonage: "verification%2Fflow" read as 3Fflow).
  const flat = text.replace(/https?:\/\/\S+/g, ' ').replace(/\s+/g, ' ');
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
  const sixes = [...new Set(flat.match(/(?<![\w.#$-])\d{6}(?![\w%-])/g) ?? [])];
  if (sixes.length) return sixes.length === 1 ? sixes[0] : undefined;
  // A six-digit code printed as two groups of three ("616 546", TimeHero), typed without the space. Never part of a longer run of groups.
  const grouped = [...new Set([...flat.matchAll(/(?<![\w.-]|\d )(\d{3}) (\d{3})(?![\w-]| \d)/g)].map(m => m[1]! + m[2]!))];
  if (grouped.length) return grouped.length === 1 ? grouped[0] : undefined;
  // A code in groups, set apart from its label ("Your login code ... It works once. ZC4-MW9"): upper-case groups holding a digit and a letter.
  if (/\bcode\b|passcode|\botp\b/i.test(flat)) {
    const groups = /(?<![A-Za-z0-9-])(?=[A-Z0-9-]*\d)(?=[A-Z0-9-]*[A-Z])[A-Z0-9]{2,6}(?:-[A-Z0-9]{2,6})+(?![A-Za-z0-9-])/.exec(flat)?.[0];
    if (groups) return groups;
  }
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

/** The code in a text: the email rule, then the forms texts use ("G-123456 is your Google verification code"). */
export function textedCode(text: string): string | undefined {
  return verificationCode(text)
    // "verification code is: 3250", "Your verification PIN is 5824", "OTP: 4410" (CallHub's and others' texts, missed on 2026-11-18).
    ?? /\b(?:code|otp|passcode|pin)\s*(?:is\s*)?[:#-]?\s*(?:[A-Z]{1,3}-)?(\d{4,8})\b/i.exec(text)?.[1]
    ?? /(?:^|[^\w])(?:[A-Z]{1,3}-)?(\d{4,8})\b[^.\n]{0,50}\b(?:code|otp|passcode|pin)\b/i.exec(text)?.[1];
}

// ── Links ───────────────────────────────────────────────────────────────────

const ACTION_LINK = /verif|confirm|activat|magic|reset|invit|token|sign-?in|log-?in|accept|complete|onboard|key/i;
/** The links of a message a sign-up would follow, those that read like an action first. Never images, unsubscribes or trackers' pixels. */
export function linksIn(text: string): string[] {
  const found = [...text.replace(/&amp;/g, '&').matchAll(/https?:\/\/[^\s"'<>\\)\]]+/g)].map(m => m[0].replace(/[.,;]+$/, ''))
    .filter(u => !/unsubscribe|\.(?:png|jpe?g|gif|svg|css|woff2?)(?:\?|$)|w3\.org|fonts\.g|\/open\?|pixel/i.test(u));
  const unique = [...new Set(found)];
  return [...unique.filter(u => ACTION_LINK.test(u)), ...unique.filter(u => !ACTION_LINK.test(u))].slice(0, 4);
}

/** A link of an HTML mail with its words, for choosing among them. */
export interface MailAnchor { href: string; text: string; button?: boolean; image?: boolean }

/** An HTML mail as words. */
export function htmlToText(html: string): string {
  return html.replace(/<(?:style|script)[\s\S]*?<\/(?:style|script)>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
}

/** An href's value, quoted or not: Twilio's reset button is `href=https://...` with no quotes, and reading only quoted values left
 * every agent with the support-docs link alone (the reset "had no link"). */
const HREF = /href\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>"']+))/gi;
const hrefValue = (m: RegExpMatchArray): string => (m[1] ?? m[2] ?? m[3] ?? '').replace(/&amp;/g, '&');

/** Every http(s) href of an HTML mail. */
export function hrefsOf(html: string): string[] {
  return [...html.matchAll(HREF)].map(hrefValue).filter(href => /^https?:/.test(href));
}

/** The links a plain-text part spells out ("Reset your password ( https://... )"); plain http too: Insiteful's confirm link is an
 * http:// click-tracking link, and dropping it left a verification mail with no link. */
export function textLinksOf(plain: string): string[] {
  return [...plain.matchAll(/https?:\/\/[^\s<>()"']+/g)].map(m => m[0].replace(/[.,;:!?]+$/, ''));
}

/** The anchors of an HTML mail: href, words, and whether it is styled as a button or holds only a picture. */
export function anchorsOf(html: string): MailAnchor[] {
  return [...html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)].flatMap(m => {
    const found = [...m[1]!.matchAll(HREF)][0];
    const href = found ? hrefValue(found) : undefined;
    if (!href || !/^https?:/.test(href)) return [];
    const text = htmlToText(m[2]!.replace(/<img\b[^>]*alt\s*=\s*["']([^"']*)["'][^>]*>/gi, ' $1 '));
    return [{ href, text, ...(/button|btn|padding\s*:\s*\d|border-radius|background(?:-color)?\s*:/i.test(m[1]!) ? { button: true } : {}), ...(/<img\b/i.test(m[2]!) && !htmlToText(m[2]!.replace(/<img\b[^>]*>/gi, '')) ? { image: true } : {}) }];
  });
}

// ── Whose message ───────────────────────────────────────────────────────────

/** Twilio's own filter (30038, on a Full account too) strips the code; it is per sender, so a resend never brings it. A call to one of the agent's
 * number lines that takes calls is recorded and transcribed by the platform (Cartesia) and read here like a text. */
export const BLOCKED = 'filtered by Twilio (error 30038): this sender\'s codes never arrive on this number by text, however often resent. Choose the vendor\'s call to your call number if it offers one (a number list_lines shows that takes calls; its spoken code is read here), else verify by email';

/** A text rarely names its sender; one this fresh that names nobody is the code just asked for. */
const JUST_TEXTED_MS = 3 * 60_000;

/** The sender's one word. A connector id carries a suffix its mail never does (polotno-studio, mail from polotno): its first part is the name. */
const wholeName = (sender: string): string => sender.toLowerCase().replace(/^https?:\/\/(?:www\.)?/, '').split(/[./]/)[0]!.replace(/[^a-z0-9]/g, '');
/** The one word a sender is known by, as a sender, a subject or a link would carry it. */
export const nameOf = (sender: string): string => {
  const first = sender.toLowerCase().replace(/^https?:\/\/(?:www\.)?/, '').split(/[./]/)[0]!.split(/[-_ ]/)[0]!.replace(/[^a-z0-9]/g, '');
  return first.length >= 4 ? first : wholeName(sender);
};

/** Whether a message is the sender's: its name in the sender, the subject, a link or a text's words; or a code just texted. */
export function isFrom(message: { kind: 'email' | 'text'; at: number; from: string; subject?: string; says?: string; links?: string[]; code?: string }, sender: string, now: number): boolean {
  const name = nameOf(sender);
  if (!name) return true;
  const names = [...new Set([name, wholeName(sender)])].filter(Boolean);
  const named = [message.from, message.subject ?? '', message.says ?? '', ...(message.links ?? [])].some(x => { const text = x.toLowerCase().replace(/[^a-z0-9]/g, ''); return names.some(n => text.includes(n)); });
  return named || (message.kind === 'text' && (message.code !== undefined || message.subject === BLOCKED) && now - message.at <= JUST_TEXTED_MS);
}

/** The start of the body that names the vendor: 400 characters, or 1500 when `widen` (a lone email after the request, sent by an unrelated mail service). */
const BODY_START = 400;
const BODY_START_WIDE = 1500;

/** Does this email belong to a vendor (`names`: the vendor's name as its site gives it, and any brands the page names)? Sender domain or
 * display name, else the subject, else the start of the body. Returns the strongest tier (0 = no). */
export function senderMatch(mail: { from: string; subject: string; text: string }, names: readonly string[], options: { widen?: boolean } = {}): { tier: 0 | 1 | 2 | 3; domain: string } {
  const forms = [...new Set(names.flatMap(name => [name, name.replace(/[-\s]+/g, ''), name.replace(/-/g, ' ')]))].filter(form => form.length >= 3 && form !== 'unknown');
  const from = mail.from.toLowerCase();
  const domain = /@([^>\s]+)/.exec(from)?.[1] ?? '';
  const display = from.replace(/<.*$/, '');
  const flat = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, ' ');
  const inDomain = forms.some(form => domain.replace(/[^a-z0-9]/g, '').includes(form.replace(/[^a-z0-9]/g, '')));
  if (inDomain || forms.some(form => flat(display).includes(flat(form)))) return { tier: 1, domain };
  if (forms.some(form => flat(mail.subject).includes(flat(form)))) return { tier: 2, domain };
  if (forms.some(form => flat(mail.text.slice(0, options.widen ? BODY_START_WIDE : BODY_START)).includes(flat(form)))) return { tier: 3, domain };
  return { tier: 0, domain };
}

const letters = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
/** Does the sender header fit what was asked: a part of the sender's name or address, spaces and punctuation ignored, so "Diginius"
 * fits "Diginius Insight <noreply@diginiusinsight.com>". */
export function fromMatches(header: string, from: string | undefined): boolean {
  if (!from) return true;
  const want = letters(from);
  return !want || letters(header).includes(want);
}
/** Every word asked for is in the subject (any case, any order). */
export function subjectMatches(subject: string, words: string | undefined): boolean {
  if (!words) return true;
  const have = letters(subject);
  return words.split(/\s+/).map(letters).filter(Boolean).every(word => have.includes(word));
}
