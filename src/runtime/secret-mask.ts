/** Credentials taken out of text a model or a transcript is about to receive: a command's output, a file that was read, a tool's
 * answer, a search snippet, an event line. The ONE masker (search/secrets.ts and agent/security.ts are this with their own mark).
 *
 * A coding chat reads source code all day, so a name alone never masks: `token: tokenFor(user)`, `MAX_TOKENS=4096` and a git hash stay
 * as they are, or the agent could not edit the file it read. What is masked is
 *  - a value with a vendor's own key shape (secret-shapes.ts), a credential in a URL, a bearer credential;
 *  - the value of an environment assignment whose NAME is a credential's (`DB_PASSWORD=...`), anywhere in a line: `env`, a .env file,
 *    `docker inspect`. Such values have no shape of their own, so the name is all there is to go by (2026-12-10: `docker exec <app> env`,
 *    run to learn a commit, put production credentials into a transcript this way);
 *  - a literal in code, JSON or YAML under a credential's name, when the literal itself looks random.
 * A value that only refers to one (`$TOKEN`, `<token>`, a path) is left. */
import { SECRET_SHAPES } from './secret-shapes.js';

/** A value that names or stands for a secret rather than being one. */
const REFERENCE = /^(?:\$|%[A-Za-z_]\w*%|\{\{|<[^>]*>?$|\*{3,}|\[?(?:redacted|secret|hidden)\b|(?:\.{0,2}|~)\/|process\.env|os\.environ|(?:true|false|null|none|undefined|yes|no|required|optional|missing|unset|empty|set|string|number|bearer|basic|example|placeholder|changeme|change[-_]me)$|your[-_]|x{4,}$)/i;

/** Environment names that hold a credential: a whole word of the name says so... */
const ENV_SECRET = /(?:^|_)(?:[A-Z0-9]*(?:APIKEY|SECRETKEY)|KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|PASS|PWD|CREDENTIALS?|SALT|DSN)(?=_|\d*$)/;
/** ...unless the rest says it is about one (`TOKEN_TTL`), or the key is not a credential (`CACHE_KEY`, `PUBLIC_KEY`, the shell's own PWD). */
const ENV_ABOUT = /(?:^(?:OLD)?PWD$|(?:^|_)(?:PUBLIC|CACHE|SORT|PRIMARY|FOREIGN|PARTITION|IDEMPOTENCY|GIT_CONFIG)_KEY|_(?:ID|FILE|PATH|DIR|URL|URI|HOST|NAME|TYPE|TTL|EXPIRY|EXPIRES\w*|LENGTH|LIMIT|BUDGET|COUNT|SIZE|TIMEOUT|MS|SECONDS|VERSION|ENABLED|HEADER|PREFIX|ALGORITHM|HELPER)$)/;
/** `NAME=value`, wherever it stands; the value ends at a space, a quote, a NUL (/proc/<pid>/environ) or its own closing quote. */
const ENV_ASSIGNED = /(?<![A-Za-z0-9_$.{])([A-Z][A-Z0-9_]{0,80})=("(?:[^"\\\n]|\\.)*"|'[^'\n]*'|[^\s"'`\\\0]+)/g;

/** Names that hold a credential in code, JSON, YAML, a header or a flag. */
const NAME = String.raw`[\w.-]{0,64}?(?:api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|signing[_-]?key|encryption[_-]?key|auth[_-]?key|service[_-]?key|license[_-]?key|[a-z]-key|secret|token|password|passwd|passphrase|pwd|credential|authorization)`;
const LITERAL = new RegExp(String.raw`((?<![\w$])(?:\\*["'])?${NAME}(?:\\*["'])?\s{0,4}(?::|=|=>|\s)\s{0,4})((?:\\*["'\`])?)([^\s"'\`\\,;()<>{}\[\]\0]{8,})`, 'gi');

const URL_CREDENTIAL = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'\0]*:)([^\s/@"'\0]+)(?=@)/gi;
const AUTH_SCHEME = /\b(Bearer|Basic|Token)(\s+)([A-Za-z0-9._~+/=-]{8,})/g;

const digit = /\d/;
const letter = /[A-Za-z]/;

/** Whether a literal looks generated rather than written: digits and letters together, varied, and long enough to be no word. */
function looksRandom(value: string): boolean {
  if (value.length < 12 || !digit.test(value) || !letter.test(value)) return false;
  // A path, a dotted reference (`config.auth.token2`), a kebab or snake phrase with a number in it.
  if (/^[A-Za-z][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value) || /^(?:[a-z]+[-_]){2,}[a-z0-9]+$/i.test(value) || value.includes('://')) return false;
  return new Set(value).size >= 8;
}

/** `text` with every credential in it replaced by `mark`. */
export function maskSecretText(text: string, mark = '[secret]'): string {
  if (!text) return text;
  let out = text;
  for (const shape of SECRET_SHAPES) out = out.replace(shape, (match) => match.startsWith('-----') || digit.test(match) || match.length >= 30 ? mark : match);
  if (out.includes('://')) out = out.replace(URL_CREDENTIAL, (match, head: string, value: string) => REFERENCE.test(value) ? match : `${head}${mark}`);
  out = out.replace(AUTH_SCHEME, (match, scheme: string, gap: string, value: string) =>
    digit.test(value) || (scheme === 'Bearer' && value.length >= 20) ? `${scheme}${gap}${mark}` : match);
  out = out.replace(ENV_ASSIGNED, (match, name: string, value: string) => {
    if (!ENV_SECRET.test(name) || ENV_ABOUT.test(name)) return match;
    const quote = /^["']/.exec(value)?.[0] ?? '';
    const inner = quote ? value.slice(1, -1) : value;
    if (inner.length < 4 || inner.includes(mark) || REFERENCE.test(inner) || inner.includes('$(') || /^[A-Za-z_.]+\(/.test(inner)) return match;
    return `${name}=${quote}${mark}${quote}`;
  });
  return out.replace(LITERAL, (match, head: string, quote: string, value: string) =>
    REFERENCE.test(value) || value.includes(mark) || !looksRandom(value) ? match : `${head}${quote}${mark}`);
}

/** Every string inside `value` masked; the same object when nothing was. */
export function maskSecretValue<T>(value: T, mark?: string): T {
  if (typeof value === 'string') return maskSecretText(value, mark) as T;
  if (Array.isArray(value)) {
    const next = value.map((item) => maskSecretValue(item, mark));
    return next.some((item, index) => item !== value[index]) ? next as T : value;
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const masked = maskSecretValue(item, mark);
      // `{"password": "..."}` held as an object: the name is not in the string beside it.
      next[key] = typeof masked === 'string' && masked === item && maskSecretText(`"${key}": "${masked}"`, mark) !== `"${key}": "${masked}"` ? (mark ?? '[secret]') : masked;
      if (next[key] !== item) changed = true;
    }
    return changed ? next as T : value;
  }
  return value;
}

/** Output masked as it arrives. Text is given back a whole line at a time, because a secret can be cut anywhere; `idle` gives back an
 * unfinished line (a prompt, a progress bar) that has waited, and what follows on that line is then judged with what came before it.
 * A private key spans lines, so from its first line to its last nothing is given back until it is whole. */
export class StreamMask {
  private line = '';
  private given = '';
  constructor(private readonly mark?: string) {}

  push(text: string): string {
    this.line += text;
    const end = this.line.lastIndexOf('\n');
    if (end < 0) return '';
    let whole = this.line.slice(0, end + 1);
    const key = whole.lastIndexOf('-----BEGIN ');
    if (key >= 0 && /^-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(whole.slice(key)) && !/-----END [A-Z0-9 ]*PRIVATE KEY-----/.test(whole.slice(key)) && whole.length - key < 20_000) {
      whole = whole.slice(0, whole.lastIndexOf('\n', key) + 1);
      if (!whole) return '';
    }
    this.line = this.line.slice(whole.length);
    return this.rest(whole);
  }

  /** The unfinished line, when it has waited long enough to be shown as it is. */
  idle(): string {
    if (!this.line || this.line.includes('PRIVATE KEY-----')) return '';
    const shown = maskSecretText(this.line, this.mark);
    if (shown === this.given || !shown.startsWith(this.given)) return '';
    const more = shown.slice(this.given.length);
    this.given = shown;
    return more;
  }

  end(): string {
    const whole = this.line;
    this.line = '';
    return this.rest(whole);
  }

  private rest(whole: string): string {
    const shown = maskSecretText(whole, this.mark);
    const given = this.given;
    this.given = '';
    if (!given) return shown;
    if (shown.startsWith(given)) return shown.slice(given.length);
    // What was shown unfinished turned out to be the start of a secret: the line is said again, masked.
    return shown ? `\n${shown}` : '';
  }
}
