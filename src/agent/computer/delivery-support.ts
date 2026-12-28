/** What every secret destination shares: filling a command's slots, reading what it printed, and the words of a plain delivery.
 * No platform is named here; a platform that delivers its own destinations (platform/platform.ts SecretRoutes) uses the same pieces. */
import type { CliStdinSupport } from './cli-stdin-support.js';
import type { Template } from './secret-destinations.js';
import { scrubSecrets } from './secret-scrubber.js';

/** A slot value goes into a command line: no quotes, no leading dash that a program could read as a flag. */
export const SAFE_VALUE = /^[A-Za-z0-9_][\w.@:/ -]{0,119}$/;
/** `secret:<saved name>`, for every name the vault saves (credential-vault.ts SECRET_NAME): a name led by its owner's address, such as
 * person+tag@example.com@acme/key, was not read as a reference and went out as the literal text. */
export const VAULT_REF = /^secret:([A-Za-z0-9+][\w./@+-]{0,127})$/;
const VALUE_NAME = /^[A-Za-z_][\w-]{0,40}$/;
/** A connection value as ClikDeploy's connect route takes it (short plain text: an id, a region, an account email for a header), and never
 * a web address pasted where an id belongs. The narrower old rule (letters, digits, dot, dash, underscore) refused account emails, which
 * vendors such as ZoomConnect send in a header; a value that fills the API host is checked again by ClikDeploy against its host rule. */
export const VALUE_TEXT = /^(?!https?:\/\/)[^\s\u0000-\u001f\u007f]{1,256}$/i;
export const VALUE_FORMAT = 'short plain text with no spaces (an id, a region, an account email), not a web address';

/** The connection values as a plain map, or the problem with them. A harness may hand the map over as JSON text. */
export function readConnectionValues(raw: unknown): { values?: Record<string, string>; problem?: string } {
  if (raw === undefined || raw === null || raw === '') return {};
  let map: unknown = raw;
  if (typeof map === 'string') { try { map = JSON.parse(map) as unknown; } catch { return { problem: 'connectionValues must be a map such as {"app_id":"WJUQDEJ3SG"}.' }; } }
  if (!map || typeof map !== 'object' || Array.isArray(map)) return { problem: 'connectionValues must be a map such as {"app_id":"WJUQDEJ3SG"}.' };
  const values: Record<string, string> = {};
  for (const [name, value] of Object.entries(map as Record<string, unknown>)) {
    if (!VALUE_NAME.test(name)) return { problem: `connectionValues has a name "${name.slice(0, 41)}" that is not a plain identifier.` };
    if (typeof value === 'string' && VAULT_REF.test(value.trim())) { values[name] = value.trim(); continue; } // read from the vault when sent
    // Never sent as the text "secret:...": a reference that cannot be read is a mistake to say, not a value.
    if (typeof value === 'string' && /^secret:/i.test(value.trim())) return { problem: `connectionValues.${name} names a saved secret, but "${value.trim().slice(7, 80)}" is not a saved-secret name.` };
    if (typeof value !== 'string' || !VALUE_TEXT.test(value.trim())) return { problem: `connectionValues.${name} must be ${VALUE_FORMAT}, or secret:<saved name> for a value saved earlier (read_value, capture_secret).` };
    values[name] = value.trim();
  }
  return { values };
}
export const takesConnectionValues = (template: Template): boolean => template.verify === 'connection' || (!!template.request && (template.stdin ?? '').includes('{{values}}'));

export const SLOT = /\{\{([a-z][a-z0-9_]*)(\|json)?\}\}/g;

/** One pass, so a key that happens to contain {{...}} text is never read as a slot. */
export function fill(text: string, params: Record<string, string>, secret: string, raw: Record<string, string> = {}): string {
  return text.replace(SLOT, (_all, slot: string, json?: string) => slot === 'secret' ? (json ? JSON.stringify(secret).slice(1, -1) : secret) : slot in raw ? raw[slot]! : params[slot] ?? '');
}

export type Delivery = { label: string; ok: boolean; message: string; cause?: string };

export const say = (text: string): string => {
  const start = text.indexOf('{');
  if (start >= 0) {
    try {
      const parsed = JSON.parse(text.slice(start)) as { message?: string; error?: string | { message?: string; code?: string }; data?: { message?: string; error?: string | { message?: string }; appliedToWebProcess?: boolean; reloadReason?: string } };
      const failure = typeof parsed.error === 'object' ? parsed.error.message ?? parsed.error.code : parsed.error;
      const inner = typeof parsed.data?.error === 'object' ? parsed.data.error.message : parsed.data?.error;
      const line = [parsed.message ?? failure ?? parsed.data?.message ?? inner, parsed.data?.appliedToWebProcess !== undefined ? `appliedToWebProcess=${parsed.data.appliedToWebProcess}` : '', parsed.data?.reloadReason].filter(Boolean).join(' · ');
      return line; // valid JSON that says nothing: nothing, not the last lines of the object (`} } }`)
    } catch { /* fail-open-ok: not JSON: use the last lines */ }
  }
  return text.trim().split('\n').slice(-3).join(' ').slice(0, 300);
};

/** The first JSON object in a command's output, whatever the command printed around it (a warning before it, a hint after it). */
export function firstJsonObject<T>(text: string): T | undefined {
  for (let at = text.indexOf('{'); at >= 0; at = text.indexOf('{', at + 1)) {
    if (at > 0 && text[at - 1] !== '\n') continue; // a real object starts a line; braces inside a sentence do not
    try { const value = JSON.parse(text.slice(at)) as unknown; if (value && typeof value === 'object') return value as T; } catch { /* fail-open-ok: try the next line start */ }
    // Output followed by more text: take up to the last closing brace.
    const end = text.lastIndexOf('}');
    if (end > at) { try { const value = JSON.parse(text.slice(at, end + 1)) as unknown; if (value && typeof value === 'object') return value as T; } catch { /* fail-open-ok: keep looking */ } }
  }
  return undefined;
}

/** Why a key was not sent: the CLI could not take it on stdin, and the command line is no place for it. */
export function noStdinMessage(program: string, support: Exclude<CliStdinSupport, 'yes'>): string {
  if (support === 'missing') return `The ${program} command is not installed on this computer.`;
  const why = support === 'old'
    ? `the installed ${program} is older than 1.0.35 and cannot read --args-json from stdin`
    : `\`${program} --version\` did not answer (timed out, failed, or printed no version), so it is not known to read --args-json from stdin`;
  return `${why}; the key is never put on the command line, where other processes can read it. Update ${program} (or retry once it answers), then send it again with send_secret. The key is still saved.`;
}


/** A delivery from a command that ran: its exit and what it printed, never an empty word. */
export function plainDelivery(label: string, result: { code: number | null; text: string }): Delivery {
  const ok = result.code === 0;
  return { label, ok, message: scrubSecrets(say(result.text)).trim() || (ok ? 'delivered (the command succeeded and printed nothing)' : `failed (exit ${result.code ?? 'none'}, the command printed nothing)`) };
}
