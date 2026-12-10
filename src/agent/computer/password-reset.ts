/** A site's own password reset, one deterministic path for every caller (keygrab, the login action): its "Forgot password" link, the
 * emailed reset link, and a new password typed into the reset form. `fill` with no text types a saved value: on a new-password box that
 * is a generated password, saved under the site and account before it is submitted. Pure: the browser and the mailbox come in as a port. */

/** The login action's answer when the site refused the saved password. */
export const LOGIN_REFUSED = /did not accept the saved password|password (?:was )?(?:refused|rejected|incorrect)|incorrect password|wrong password|invalid (?:email or )?password/i;
export const loginRefused = (message: string): boolean => LOGIN_REFUSED.test(message);

// "Already registered?" and "Already have an account?" are sign-in links on every sign-up form, not an answer to it.
const ACCOUNT_EXISTS = /\balready (?:exists?|registered(?!\s*\?)|taken|in use|been (?:registered|taken|used)|(?:associated|linked) with (?:an|another) account)|\b(?:is|was|are) already (?:taken|in use|registered|used|associated|linked)(?!\s*\?)|\b(?:e-?mail(?: address)?|address|account|company(?: name)?)\s+(?:is\s+)?(?:already\s+)?(?:taken|in use)\b|\baccount (?:with|for) (?:this|that|the) (?:e-?mail|address)[^.]{0,30}\bexists\b/i;
/** A sign-up answered "this account already exists": the way on is signing in, not another sign-up. */
export function saysAccountExists(text: string): boolean { return ACCOUNT_EXISTS.test(text.replace(/\s+/g, ' ')); }

export interface ResetControl { name: string; leaf?: boolean; href?: string }
export interface ResetView { fields: string[]; controls: ResetControl[] }
export interface ResetPort {
  look(): Promise<ResetView>;
  /** True when the press went through. */
  click(name: string): Promise<boolean>;
  /** Types a saved value into the box (an address, or a new generated password on a reset form). */
  fill(field: string): Promise<unknown>;
  /** Opens the emailed reset link in this tab; false when no such mail came. */
  resetLink(): Promise<boolean>;
  sleep(ms: number): Promise<void>;
}

/** How a reset ended. Every outcome but 'done' names the step that was missing, for the typed stop. */
export type ResetOutcome = 'done' | 'no-forgot-link' | 'no-send-button' | 'mail-missing' | 'no-new-password-box';

const pressable = (c: ResetControl): boolean => !c.leaf && c.name.length <= 80;
const FORGOT = /forgot|reset (?:your )?password|can.?t (?:sign|log) in|trouble (?:signing|logging) in/i;
/** Where a forgot-password link goes, for a link whose words say nothing ("Reset it here." after "Forgot your password?" on
 * auth.userlist.com, to /passwords/new): Rails' /password(s)/new request form, and the forgot/reset/recover paths. Path only. */
const FORGOT_PATH = /\/passwords?\/new\b|forgot|(?:reset|recover)[-_]?(?:your[-_]?)?password|password[-_]?(?:reset|recovery)|(?:^|\/)(?:reset|recover)(?:$|[/_-])/i;
const forgotPath = (href: string | undefined): boolean => { try { return !!href && FORGOT_PATH.test(new URL(href, 'https://x.invalid').pathname); } catch { /* fallback-ok: not a URL is not a forgot path */ return false; } };
// The button that asks for the reset email, however the site words it: "Send", "Email password reset link" (emailvalidation.io),
// "Email me a link", "Get a reset link", "Recover password", "Request reset". Sign-in buttons and the other ways in never match.
const SEND = /^(?:send|reset|recover|continue|submit|next|email|e-mail|mail|request|get)\b|\b(?:reset|recovery|magic) link\b/i;
const NOT_SEND = /\b(?:log ?in|sign ?in|sign ?up|register|google|github|gitlab|microsoft|apple|facebook|cancel|back)\b/i;
const SAVE = /^(?:reset|save|change|update|set|submit|continue|confirm)\b/i;

export async function resetThroughSite(port: ResetPort): Promise<ResetOutcome> {
  let v = await port.look();
  const forgot = v.controls.find(c => pressable(c) && FORGOT.test(c.name)) ?? v.controls.find(c => pressable(c) && forgotPath(c.href));
  if (!forgot || !await port.click(forgot.name)) return 'no-forgot-link';
  await port.sleep(800);
  v = await port.look();
  for (const field of v.fields.filter(f => /e-?mail|user/i.test(f))) await port.fill(field);
  const send = [...v.controls].reverse().find(c => pressable(c) && SEND.test(c.name) && !NOT_SEND.test(c.name));
  if (!send || !await port.click(send.name)) return 'no-send-button';
  await port.sleep(1_500);
  if (!await port.resetLink()) return 'mail-missing';
  await port.sleep(1_500);
  v = await port.look();
  const boxes = v.fields.filter(f => /password/i.test(f));
  if (!boxes.length) return 'no-new-password-box';
  for (const field of boxes) await port.fill(field);
  const save = [...v.controls].reverse().find(c => pressable(c) && SAVE.test(c.name));
  if (save) await port.click(save.name);
  await port.sleep(1_500);
  return 'done';
}

