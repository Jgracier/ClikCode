/** Text safe to put in JSON sent to a model vendor: no unpaired UTF-16 surrogate.
 *
 * A JS string can hold half of a surrogate pair -- produced by slicing between the halves of an
 * emoji or other astral character (a tool output cut at a char limit, a transcript capped per
 * line). JSON.stringify escapes such a half as `\ud83d`, which is not valid UTF-8 input: the
 * vendor's JSON parser rejects the whole request (HTTP 400), not just the run. This replaces
 * unpaired halves with U+FFFD at the wire boundary so no request can be refused for it. */
const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/** `text` with every unpaired surrogate replaced by U+FFFD. Valid pairs are left as they are. */
export function wellFormedText(text: string): string {
  return text.replace(UNPAIRED_SURROGATE, "\uFFFD");
}

/** Whether `text` contains an unpaired surrogate (what wellFormedText would change). */
export function hasUnpairedSurrogate(text: string): boolean {
  UNPAIRED_SURROGATE.lastIndex = 0;
  return UNPAIRED_SURROGATE.test(text);
}

/** Every string inside a JSON-like value made well-formed. Returns the same value when nothing changed. */
export function wellFormedValue<T>(value: T): T {
  if (typeof value === "string") return wellFormedText(value) as T;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = wellFormedValue(item);
      if (next !== item) changed = true;
      return next;
    });
    return (changed ? out : value) as T;
  }
  if (value && typeof value === "object") {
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

/** JSON text made well-formed; text that is not JSON is returned untouched (a binary or form body). */
export function wellFormedJsonText(text: string): string {
  const escaped = /\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(text);
  if (!escaped && !hasUnpairedSurrogate(text)) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return text;
  }
  const safe = wellFormedValue(parsed);
  return safe === parsed ? text : JSON.stringify(safe);
}

/** A fetch that makes every JSON request body well-formed on its way out (all provider lanes:
 *  AI SDK, raw HTTP and OAuth surfaces share the fetch option). Non-JSON bodies pass untouched. */
export function withWellFormedJsonBody(base?: typeof fetch): typeof fetch {
  // Resolved per call, not at wrap time: a caller or test may replace globalThis.fetch later.
  const send: typeof fetch = base ?? ((input, init) => globalThis.fetch(input, init));
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (typeof init?.body !== "string") return send(input, init);
    const body = wellFormedJsonText(init.body);
    return send(input, body === init.body ? init : { ...init, body });
  }) as typeof fetch;
}
