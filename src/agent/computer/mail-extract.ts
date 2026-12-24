/**
 * ONE reading of a one-time code, for every line an agent holds: an email's subject and body, a text, a spoken (transcribed) call.
 * Pure and import-free, so it is carried byte for byte into ClikDeploy (packages/clikagents/src/mail-extract.ts, a generated copy:
 * scripts/sync-mail-extract.mjs) and the platform's `read_line_inbox`, the connector worker's inbox and ClikCode's read_email_code
 * all read a code with this one function. Edit it HERE; the copy is checked against its recorded hash.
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
