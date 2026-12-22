/** Text that is safe to put in JSON sent to a model vendor: no unpaired UTF-16 surrogate.
 *
 * A JS string can hold half of a surrogate pair -- produced by slicing between the two halves of an
 * emoji or other astral character (a tool output cut at a byte/char limit, a transcript capped per
 * line). JSON.stringify escapes such a half as `\ud83d`, which is not valid UTF-8 input: the
 * vendor's JSON parser rejects the WHOLE request (HTTP 400), not just the run. The Gateway's own
 * and the model clients' wire boundary replaces unpaired halves with U+FFFD so no request can ever
 * be refused for this. */
const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** `text` with every unpaired surrogate replaced by U+FFFD. Valid pairs (🚀) are left as they are. */
export function wellFormedText(text: string): string {
  return text.replace(UNPAIRED_SURROGATE, '\uFFFD');
}

/** Whether `text` contains an unpaired surrogate (what wellFormedText would change). */
export function hasUnpairedSurrogate(text: string): boolean {
  UNPAIRED_SURROGATE.lastIndex = 0;
  return UNPAIRED_SURROGATE.test(text);
}

/** `text` without a leading low surrogate left by cutting between the halves of a pair. Use after slicing at the end. */
export function dropLeadingSurrogate(text: string): string {
  const code = text.charCodeAt(0);
  return code >= 0xdc00 && code <= 0xdfff ? text.slice(1) : text;
}

/** `text` without a trailing high surrogate left by cutting between the halves of a pair. Use after slicing at the start. */
export function dropTrailingSurrogate(text: string): string {
  const code = text.charCodeAt(text.length - 1);
  return code >= 0xd800 && code <= 0xdbff ? text.slice(0, -1) : text;
}

/** Every string inside a JSON-like value made well-formed. Returns the same value when nothing changed. */
export function wellFormedValue<T>(value: T): T {
  if (typeof value === 'string') return wellFormedText(value) as T;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = wellFormedValue(item);
      if (next !== item) changed = true;
      return next;
    });
    return (changed ? out : value) as T;
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const safeKey = wellFormedText(key);
      const next = wellFormedValue(item);
      if (safeKey !== key || next !== item) changed = true;
      out[safeKey] = next;
    }
    return (changed ? out : value) as T;
  }
  return value;
}

/** JSON of `value` with no unpaired surrogate, as JSON.stringify writes one (`\ud83d` is not valid UTF-8).
 *  The value is walked only when the stringified form carries an escaped unpaired surrogate. */
export function wellFormedJsonStringify(value: unknown): string {
  const text = JSON.stringify(value);
  if (text === undefined) return text;
  const escaped = /\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(text);
  return escaped || hasUnpairedSurrogate(text) ? JSON.stringify(wellFormedValue(value)) : text;
}
