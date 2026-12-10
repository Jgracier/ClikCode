/** `keygrab`: the deterministic policy for getting an API key from a vendor's site when no saved recipe fits. It signs in the way the user
 * prefers (Google, then GitHub, then the profile email with a made-up password and any emailed code), finds the API key page (menu links,
 * then common paths), presses Create/Generate (naming the key as the caller asks, ClikCode by default), and captures the key unseen with the browser's own capture and
 * delivery. Walls only a person clears (captcha, SMS, payment, identity, approval, a refused email) end it with a human step; a screen it
 * does not know ends it with what the page showed. It solves a captcha itself (the vision model answers
 * the puzzle, at a visitor's pace), never pays, and never reads or prints a key: it only drives
 * a `KeygrabPort`, so the policy is tested with a fake site. The ClikCode recorder saves the recipe as the real browser actions succeed. */
import { CAPTCHA_FIELD_WORDS, CAPTCHA_WORDS } from './human-check-words.js';
import { VOIP_REFUSED } from './phone-walls.js';
import { check, fallback, knownAs, quiet } from '../../runtime/lifecycle-log.js';
import type { HumanKind, HumanStep, StopInfo } from './keygrab-types.js';
import { nextPress, pageExcerpt, type Control } from './oauth-consent.js';
import { hideKeyLikeText, keyShaped } from './secret-finder.js';
import { scrubSecrets } from './secret-scrubber.js';
import { loginRefused, resetThroughSite, saysAccountExists, type ResetOutcome } from './password-reset.js';
import { detectBlocker } from './signup-recipes.js';
import { allAtOnce, broadestOption, revealedOptions, selectorsOf } from './keygrab-scope.js';
import { exploreForKeys, menuOpeners } from './keygrab-explore.js';
import { sleep as sleepFor } from '../../runtime/sleep.js';

export interface KeyControl { name: string; leaf?: boolean; href?: string; /** Inside the page footer (social and legal links live there, not sign-in). */ footer?: boolean; /** Inside a navigation or side bar. */ nav?: boolean; /** Opens a menu (aria-haspopup or aria-expanded). */ menu?: boolean; /** Found inside an iframe (same-origin or not). */ frame?: boolean }
/** What the page shows right now. `fields` are the visible text-like boxes (by label or placeholder), passwords included. */
export interface KeyView { url: string; text: string; controls: KeyControl[]; fields: string[]; hasPassword: boolean; /** A real, visible captcha challenge frame (not an invisible badge). */ captchaFrame?: boolean; /** The label of a visible terms/privacy checkbox left unticked on the page (an agent never ticks it). */ untickedTerms?: string }

/** The browser as keygrab sees it. Every method returns an error text (or ok: false) rather than throwing for an ordinary failure. */
export interface KeygrabPort {
  open(url: string): Promise<string | undefined>;
  look(): Promise<KeyView>;
  click(name: string): Promise<string | undefined>;
  /** `text` left out: the profile or a made-up password fills it. */
  fill(name: string, text?: string): Promise<string | undefined>;
  /** The browser's own sign-in: the saved login, or the profile email and password. */
  login(): Promise<{ ok: boolean; message: string }>;
  /** The code in the newest verification email, when a mailbox is connected. */
  emailCode(): Promise<string | undefined>;
  /** Ticks the sign-up form's unticked terms box; true when it is ticked. Absent: the box stays the person's. */
  tickTerms?(): Promise<boolean>;
  /** The current authenticator-app code for the open site, when its seed is kept for this account (undefined when none is). */
  authenticatorCode?(): Promise<string | undefined>;
  /** Whether the user's standing card rule lets a saved card into this payment page (its own words say nothing is charged until used,
   * and nothing recurs). The fill checks again and records the use; absent: a payment page is the person's. */
  cardAllowed?(pageText: string): Promise<boolean>;
  /** The code in a text sent to the profile phone after `since` (unix ms), when a Mac reads the user's texts (undefined when none does or none came). */
  smsCode?(since: number): Promise<string | undefined>;
  /** An address on a business domain whose mailbox is connected, for a vendor that refuses free email (undefined when there is none). */
  businessEmail?(): Promise<string | undefined>;
  /** Opens the link in the newest password-reset email in this tab (a connected mailbox). */
  resetLink?(): Promise<boolean>;
  /** Opens the link in the newest verification email in this tab. */
  emailLink(): Promise<boolean>;
  /** Captures the key unseen and sends it where the caller asked. `target` is a control that reveals it; none: the page already shows it. */
  capture(target?: string): Promise<{ ok: boolean; message: string }>;
  /** A cheap fetch (no browser): whether the address answers with an HTML page, and where it ended up after redirects. */
  probe?(url: string): Promise<{ html: boolean; status: number; url: string } | undefined>;
  /** Presses a key on the page (Escape closes a menu, Enter submits a search). */
  press?(key: string): Promise<string | undefined>;
  /** Gets past a human check as a visitor would: the one press on an "I'm not a robot" box, then (when captcha
   * solving is on) the answer to the puzzle, slider, hold button or code picture, worked out by the account's own
   * models and played at a visitor's pace in this tab. */
  humanCheck?(): Promise<{ outcome: 'cleared' | 'puzzle' | 'still-there' | 'none'; /** Why a check that did not clear stopped (the solver's own words). */ seen?: string; failure?: 'solver-unavailable' }>;
  screenshot(): Promise<string | undefined>;
  profileEmail(): Promise<string | undefined>;
}

interface KeygrabOptions { id: string; url: string; /** What the new key is named in the site's name box (default ClikCode). */ keyName?: string; /** Continue from the page the browser is on (a resumed run): no start page is opened. */ resume?: { visited?: string[]; menus?: string[]; signedIn?: boolean }; /** Most pages post-login exploration follows (default 8). */ exploreMax?: number; /** Other starting points to try when `url` is no web page (the spec's homepage, sign-up and docs addresses). */ alternates?: string[]; /** Key pages already known for this site (a saved recipe's key page, often account-specific like Twilio's /account/<AC>/settings/us1/api-keys): tried once signed in, before menus and guessed paths. */ knownKeyPages?: string[]; maxSteps?: number; maxMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void>; log?: (line: string) => void }
type KeygrabResult = { ok: true; note: string; steps: number; route: string; /** The page the key was captured on (no query). */ capturedOn?: string } | { ok: false; stop: StopInfo; steps: number };

const KEY_NAME = 'ClikCode';
const KEY_PATHS = ['/settings/api-keys', '/account/api', '/dashboard/api', '/developers', '/developer', '/api-keys', '/keys', '/settings/tokens'] as const;

const GOOGLE_BUTTON = /^(?:[\w ]{0,24}?\s)?(?:with|using|via)\s+google\b|^google$/i;
const GITHUB_BUTTON = /^(?:[\w ]{0,24}?\s)?(?:with|using|via)\s+github\b|^github$/i;
/** A social or share link to the provider's own site (a footer icon), not a sign-in button. */
const SOCIAL_HOST = /(^|\.)(github\.com|google\.com|plus\.google\.com)$/i;
/** "Continue with Google" style first, a bare provider name last. */
const providerRank = (c: KeyControl): number => /\b(continue|sign ?in|sign ?up|log ?in|login|register|connect|start)\b/i.test(c.name) ? 0 : /\b(with|using|via)\b/i.test(c.name) ? 1 : 2;
/** The brief's link test first; plain "Developers" and "API" menu items rank below it. */
const API_LINK = /api (keys?|tokens?|credentials|developers?)/i;
/** "Word Associations API Account", "API console": the way into the vendor's API area, ranked between the key links and the bare ones. */
const API_LINK_AREA = /\bapi\b[^.]{0,30}\b(?:account|portal|console|dashboard|access|sign ?up|register)\b|\b(?:developer|api) (?:portal|console|dashboard|account)\b/i;
/** Links that read like the API area but are reading matter: "Go to the API Developer Blog". */
/** A page refusing a VoIP or virtual number: the one definition the form filler uses too. */
const VOIP_WORDS = VOIP_REFUSED;
/** A capture that saved the key but whose delivery failed says so, with the delivery's own reason: "may have been created
 * but could not be captured" hid that the key was safe in the vault (Rasayel), and the reason was cut off behind the SAVED line. */
/** The names of what can be pressed, safe to hand back: a held secret is masked and a key-shaped value hidden, because a page
 * can show a key as a control's label (a copy button named by the key, a key row that is a link). */
export function safeControlNames(controls: readonly { name: string }[], max: number): string[] {
  return controls.slice(0, max).map(c => hideKeyLikeText(scrubSecrets(c.name)).text);
}

export function capturedButNotConnected(message: string): string | undefined {
  const saved = /SAVED "([^"]+)"/.exec(message)?.[1];
  if (!saved) return undefined;
  const failed = message.split('\n').map(l => l.trim()).find(l => /^(?:NOT SENT|NOT connected|FAILED|ERROR)\b|not connected|refused|rejected/i.test(l) && !/^SAVED/.test(l));
  return `a key was captured and saved as ${saved}, but its destination did not take it: ${(failed ?? 'the delivery failed').slice(0, 220)}`;
}
/** A page refusing a number from this country (keep in step with COUNTRY_REFUSED in tools/computer-web.ts). */
const COUNTRY_WORDS = /\b(?:(?:u\.?s\.?|united states|american) (?:phone |mobile )?numbers? (?:are |is )?not (?:supported|accepted|allowed)|country (?:is )?not (?:supported|available)|not available in your (?:country|region))\b/i;
const NOT_A_WAY_IN = /\b(?:blog|news|articles?|press|careers|webinars?|podcasts?|changelog|status)\b/i;
const API_LINK_WEAK = /^(developers?|api|api access|developer portal|for developers|credentials|keys|tokens?|developer settings)$/i;
const SIGN_IN_ENTRY = /^(log ?in|sign ?in)$/i;
const SIGN_UP_ENTRY = /^(sign ?up|get started|get (your )?api key|register|create (an )?account|try (it )?(for )?free|start (for )?free|start building)\b[\w ]{0,15}$/i;
const CREATE = /^\W*(create|generate|new|add|get|request|issue)\b[^.]{0,30}?\b(key|token|secret|credential)s?\b/i;
const CREATE_BARE = /^\W*(create|generate|new)\W*$/i;
const NEVER_KEY = /\b(delete|revoke|remove|rotate|regenerate|roll|cancel|deactivate)\b/i;
const REVEAL = /^(show|reveal|view|copy|display)\b(?:.{0,24}\b(?:key|token|secret)\b)?\W*$/i;
const CONFIRM = /^(create|generate|save|continue|ok|done|submit|add|confirm)\b/i;
const SIGN_IN_LOOSE = /\b(sign ?up|sign ?in|log ?in|register)\b/i;
const SUBMIT = /^(sign ?up|create( account)?|register|continue|next|get started|submit)\b/i;
/** The press that finishes a first sign-in with a provider: "By proceeding, I agree to the Terms" + "Complete registration", with nothing to type. */
const TERMS_NOTICE = /by (?:proceeding|continuing|clicking|signing up|registering)[^.\n]{0,60}\b(?:agree|accept)|\b(?:agree|accept)[^.\n]{0,40}(?:terms|privacy)/i;
const COMPLETE_SIGNUP = /^(?:complete (?:your )?(?:registration|sign ?up|account(?: setup)?|setup|profile)|finish(?: sign ?up| setup| registration)?|accept(?: and continue)?|agree(?: and continue)?|i agree|create (?:my )?account|continue)$/i;
const NAME_FIELD = /name|label|description|title/i;
/** The page says its code was emailed or texted: an authenticator code is the wrong thing to type there. */
const SENT_CODE = /(?:sent|emailed|texted)[^.\n]{0,60}\bcode\b|code[^.\n]{0,40}(?:sent|emailed|texted) to|check your (?:e-?mail|inbox|phone)|text message|\bsms\b/i;
const CODE_PAGE = /(?:enter|type|paste)[^.\n]{0,40}\bcode\b|verification code|check your (?:e-?mail|inbox)|we(?:'ve| have) sent[^.\n]{0,40}(?:e-?mail|code)/i;
const RETIRED = /[^.\n]{0,60}\b(?:was|has been|is being|were) (?:retired|discontinued|shut down|sunset|deprecated)\b[^.\n]{0,60}/i;
const NOT_FOUND = /\b404\b|page (?:not found|does(?:n't| not) exist)|not found|no such page|couldn'?t find|can'?t find|\boops\b|doesn'?t exist|does not exist/i;

/** Strong evidence only. A pricing page, a tier table, "No credit card required" or an FAQ about billing is marketing, not a wall. */
const CAPTCHA_TEXT = CAPTCHA_WORDS;
/** A box that asks to retype distorted characters or answer a human check is a captcha, whatever frame it is in. */
const CAPTCHA_FIELD = CAPTCHA_FIELD_WORDS;
const PAYMENT_TEXT = /enter your (?:credit |debit )?card|(?:credit |debit )?card (?:number|details) (?:is )?required|\bcard number\b|\bcvc\b|\bcvv\b|expir(?:y|ation) date|payment method (?:is )?required|(?:add|enter) (?:a )?(?:valid )?payment method to (?:continue|proceed|get)|(?<!\bno )(?<!\bwithout a )credit card (?:is )?required(?! for)|enter (?:a )?valid card/i;
const PAYMENT_FIELD = /card number|\bcvc\b|\bcvv\b|expir(?:y|ation)|name on card/i;
const IDENTITY_STRONG = /verify your (?:identity|id\b|business)|confirm your identity|(?:upload|scan|take|submit)[^.\n]{0,40}(?:passport|driver'?s licen[cs]e|government[- ]issued|id (?:card|document))|please (?:provide|submit)[^.\n]{0,30}(?:business|company) (?:verification|registration)/i;
const IDENTITY_WEAK = /identity verification|business verification|verify your business|\bKYC (?:check|verification|process|required|documents?)|know your customer (?:check|verification|process)/i;
/** The identity wall words the runner shares: the strong evidence only. */
export const IDENTITY_WALL = new RegExp(`${IDENTITY_STRONG.source}|${IDENTITY_WEAK.source}`, 'i');

/** A payment wall, typed from the page that showed it: a plan to buy, or a card to give. */
export const paymentWall = (text: string): 'paid-plan' | 'card' => /\bplan\b|pricing|upgrade|subscription|paid tier/i.test(text) ? 'paid-plan' : 'card';

/** A wall only a person clears, from the page; undefined for an ordinary page. `keyPage`: the page already offers key controls, so a stray mention of billing is not a wall. */
export function keygrabWall(text: string, keyPage = false, signInOffered = false, extra: { captchaFrame?: boolean; fields?: string[] } = {}): { kind: HumanKind; reasonCode: string; what: string } | undefined {
  const blocker = detectBlocker(text);
  if (/make an offer|buy this domain|domain(?: name)? is for sale|this domain (?:is|may be) for sale|domain for sale/i.test(text)) return { kind: 'retire', reasonCode: 'domain-for-sale', what: 'a domain-for-sale page (the vendor looks gone)' };
  if (/error 1016|origin dns error|server ip address could not be found|ERR_NAME_NOT_RESOLVED|DNS_PROBE_FINISHED|site can.t be reached|this domain (?:has )?expired/i.test(text)) return { kind: 'retire', reasonCode: 'host-dead', what: 'a site that no longer resolves (the vendor looks gone)' };
  if (extra.captchaFrame || CAPTCHA_TEXT.test(text) || (extra.fields ?? []).some(f => CAPTCHA_FIELD.test(f))) return { kind: 'captcha', reasonCode: 'captcha', what: 'a captcha' };
  // "Verify your identity ... a verification email will follow" over name and email boxes is a sign-up form (HERE), not a document check.
  const signUpForm = /verification e-?mail|we(?:'ll| will) e-?mail you/i.test(text) && (extra.fields ?? []).some(f => /e-?mail/i.test(f)) && !/passport|licen[cs]e|upload|government/i.test(text);
  if (!signUpForm && IDENTITY_STRONG.test(text) || (!keyPage && !signInOffered && IDENTITY_WEAK.test(text))) return { kind: 'identity', reasonCode: 'identity-check', what: 'identity or business verification' };
  if (/(?:e-?mail|address)[^.\n]{0,50}(?:not allowed|not accepted|not supported|is blocked|invalid domain|not permitted)|(?:personal|free|public|gmail)[^.\n]{0,30}(?:e-?mail|address)[^.\n]{0,30}(?:not|can(?:'|no)t)|(?:work|business|company) e-?mail (?:is )?(?:required|only)|use a (?:work|business|company) e-?mail/i.test(text)) return { kind: 'decision', reasonCode: /(?:work|business|company) e-?mail/i.test(text) ? 'work-email' : 'free-mail', what: 'a refusal of the email address' };
  // A card form (a card-number box, "enter your card") is a payment wall wherever it shows; pricing words never are.
  if (!keyPage && ((extra.fields ?? []).some(f => PAYMENT_FIELD.test(f)) || PAYMENT_TEXT.test(text))) return { kind: 'payment', reasonCode: paymentWall(text), what: 'a payment page' };
  if (keyPage || signInOffered) return undefined;
  if (/(?:verify|confirm|enter|add)[^.\n]{0,30}(?:phone|mobile)(?: number)?|(?:sms|text message)[^.\n]{0,40}code|code[^.\n]{0,30}(?:sent|texted)[^.\n]{0,20}(?:phone|number|\+\d)|phone verification/i.test(text) && /verif|code|confirm/i.test(text)) return { kind: 'sms', reasonCode: 'phone-verification', what: 'a phone (SMS) verification' };
  if (blocker === 'an SMS or authenticator code') return { kind: 'mfa', reasonCode: 'verification-code', what: 'an authenticator or SMS code' };
  if (blocker === 'a review page' || /waitlist|wait list|pending (?:manual )?approval|manual(?:ly)? (?:review|approv)|request access|invite[- ]only|by invitation|we(?:'ll| will) (?:review|be in touch)/i.test(text)) return { kind: 'vendor-contact', reasonCode: 'approval-needed', what: 'a manual approval or waitlist' };
  return undefined;
}

/** Cookie and consent banners: the least permissive button that exists. A bare "OK" or "Got it" counts only where the page speaks of cookies. */
const BANNER_TEXT = /cookie|consent|privacy|gdpr/i;
const BANNER_REJECT = /^(?:reject(?: all)?(?: cookies)?|decline(?: all)?(?: cookies)?|deny(?: all)?|refuse(?: all)?|(?:use |accept |allow )?(?:only )?(?:strictly )?(?:necessary|essential|required)(?: cookies)?(?: only)?|only (?:necessary|essential|required)(?: cookies)?|continue without accepting|no,? thanks)$/i;
const BANNER_ACCEPT = /^(?:accept(?: all)?(?: cookies)?|allow(?: all)?(?: cookies)?|i agree|agree(?: and (?:continue|close|proceed))?|got it|ok(?:ay)?|i understand|understood)$/i;
const BANNER_ACCEPT_BARE = /^(?:ok(?:ay)?|got it|agree|i understand|understood)$/i;
/** The banner button to press on this page, or undefined when there is no banner. */
export function bannerButton(view: Pick<KeyView, 'text' | 'controls'>): KeyControl | undefined {
  if (!BANNER_TEXT.test(view.text)) return undefined;
  const live = view.controls.filter(c => !c.leaf && c.name.length <= 40);
  const reject = live.find(c => BANNER_REJECT.test(c.name.trim()));
  if (reject) return reject;
  const cookies = /cookie|consent/i.test(view.text);
  return live.find(c => BANNER_ACCEPT.test(c.name.trim()) && (cookies || !BANNER_ACCEPT_BARE.test(c.name.trim())));
}

/** A "choose the product and sign in" page (Musixmatch: Community, Pro, Platform): the options and the one a key comes from. */
const CHOOSER_TEXT = /\b(?:choose|select|pick) (?:the |a |your )?(?:product|plan|account(?: type)?|option|portal|service)\b[^.\n]{0,30}(?:sign ?in|log ?in|continue)?/i;
const CHOOSER_PREFERRED = /\b(?:api|developers?)\b|^(?:community|free|developer|self[- ]serve|personal|individual|basic|starter|hobby)\b/i;
export function chooserOptions(view: Pick<KeyView, 'text' | 'controls'>): { options: KeyControl[]; pick?: KeyControl } | undefined {
  if (!CHOOSER_TEXT.test(view.text)) return undefined;
  // The options are the page's own cards: text pieces (buttons or plain boxes) that follow the heading in the page text.
  const after = view.text.slice(Math.max(0, view.text.search(CHOOSER_TEXT)));
  const options = view.controls.filter(c => c.name.length <= 80 && !c.footer && after.includes(c.name.slice(0, 20)) && !CHOOSER_TEXT.test(c.name) && !/^(?:sign ?in|log ?in|continue|discover|search|pricing|about|documentation|status)$/i.test(c.name));
  const pick = options.find(c => CHOOSER_PREFERRED.test(c.name) && !/^(?:pro|platform)\b/i.test(c.name));
  return { options, ...(pick ? { pick } : {}) };
}

/** Where to start when the given address is no web page: nearer candidates first. `test` is a cheap fetch. */
export function startCandidates(url: string, alternates: string[] = []): string[] {
  const out: string[] = [];
  const add = (u: string): void => { if (u && !out.includes(u)) out.push(u); };
  add(url);
  for (const alt of alternates) add(alt);
  let host = '';
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { return out; } // fallback-ok: not an address: no nearer candidates
  const labels = host.split('.');
  const second = new Set(['co', 'com', 'org', 'net', 'gov', 'ac']);
  const keep = labels.length > 2 && second.has(labels[labels.length - 2]!) && labels[labels.length - 1]!.length === 2 ? 3 : 2;
  for (let i = 1; labels.length - i >= keep; i++) add(`https://${labels.slice(i).join('.')}/`);
  const root = labels.slice(-keep).join('.');
  add(`https://developer.${root}/`);
  add(`https://developers.${root}/`);
  for (const path of ['/developers', '/signup', '/register', '/login', '/account']) add(`https://${root}${path}`);
  return out;
}

const HOSTS_OF_SIGN_IN = /(^|\.)(accounts\.google\.com|google\.com|github\.com)$/i;
/** The site a host belongs to (twilio.com for 1console.twilio.com, example.co.uk for app.example.co.uk). */
export function siteOf(host: string): string {
  const labels = host.toLowerCase().replace(/^www\./, '').split('.');
  const keep = labels.length > 2 && /^(?:co|com|org|net|gov|ac)$/.test(labels.at(-2)!) && labels.at(-1)!.length === 2 ? 3 : 2;
  return labels.slice(-keep).join('.');
}
/** The pages a sign-in passes through on another site: the vendor's key page is never on one of these. */
const SIGN_IN_PAGE = /^(?:accounts\.google\.com|github\.com|login\.microsoftonline\.com|appleid\.apple\.com)$/i;
const hostOf = (url: string): string => { try { return new URL(url).hostname; } catch { return ''; } }; // fallback-ok: not an address: no host
const originOf = (url: string): string => { try { return new URL(url).origin; } catch { return ''; } }; // fallback-ok: not an address: no origin
const pathOf = (url: string): string => { try { const u = new URL(url); return `${u.origin}${u.pathname}`; } catch { return ''; } }; // fallback-ok: not an address: no path
const pressable = (c: KeyControl): boolean => !c.leaf && c.name.length <= 80;

class Halt extends Error { constructor(readonly stop: StopInfo) { super(stop.message); } }

export async function runKeygrab(port: KeygrabPort, options: KeygrabOptions): Promise<KeygrabResult> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepFor;
  const maxSteps = options.maxSteps ?? 60, maxMs = options.maxMs ?? 240_000;
  const began = now();
  let steps = 0;
  let route = 'none';
  const trail: string[] = [];
  let authTries = 0;
  const visited: string[] = [...(options.resume?.visited ?? [])];
  const menus: string[] = [...(options.resume?.menus ?? [])];
  const triedNames = new Set<string>();
  const sink = options.log;
  const say = (line: string): void => sink?.(`keygrab ${options.id}: ${line}`);

  const act = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
    if (steps >= maxSteps) throw await stop('unknown', `keygrab used its ${maxSteps}-step budget (${what})`);
    if (now() - began > maxMs) throw await stop('unknown', `keygrab used its ${Math.round(maxMs / 1000)}s budget (${what})`);
    steps++;
    trail.push(what.slice(0, 80));
    say(`${steps}: ${what.slice(0, 80)}`);
    return run();
  };
  /** A Create or Reveal was pressed and the key it shows has not been captured: the screen may hold the key itself. */
  let keyOnScreen = false;
  const stop = async (kind: StopInfo['kind'], message: string, human?: HumanStep, view?: KeyView): Promise<Halt> => {
    const looked = view ? knownAs(view) : await check('agent/computer/keygrab', port.look());
    const seen: KeyView = looked.known ? looked.value : { url: '', text: '', controls: [], fields: [], hasPassword: false };
    // No picture of a page that may show an uncaptured key (a screenshot is read by the agent and kept on disk), nor of one
    // that could not be read: it may show one.
    const withhold = !looked.known || keyOnScreen || showsKey(seen) || hideKeyLikeText(seen.text).hidden > 0;
    const screenshot = withhold ? undefined : await port.screenshot().catch(quiet('agent/computer/keygrab'));
    return new Halt({ kind, message, url: pathOf(seen.url) || seen.url, pageText: pageExcerpt(hideKeyLikeText(seen.text).text), controls: safeControlNames(seen.controls.filter(c => !c.leaf), 12), ...(screenshot ? { screenshot } : {}), ...(human ? { human } : {}), trail: trail.slice(-30), actions: steps, ...(signedIn ? { signedIn: true } : {}), ...(visited.length ? { visited: visited.slice(-30) } : {}), ...(menus.length ? { menus: menus.slice(-12) } : {}) });
  };
  /** Ends the run on a wall with a human step: kind, the page, and what to do. */
  const wallStop = async (view: KeyView, wall: NonNullable<ReturnType<typeof keygrabWall>>): Promise<Halt> => {
    const host = hostOf(view.url) || 'the vendor';
    const url = pathOf(view.url);
    // A captcha says what the solver did with it: tried here and not cleared (with its reason), or never tried (no solver in this run).
    // "keygrab does not bypass it" was written on walls the solver had already been at, which read as though it was never called.
    const tried = wall.kind === 'captcha' ? solverTries.get(pathOf(view.url) || view.url) : undefined;
    const why = wall.kind !== 'captcha' ? 'keygrab does not bypass it'
      : tried ? `the human check was tried ${tried.tries === 1 ? 'once' : `${tried.tries} times`} here and did not clear${tried.seen ? ` (${tried.seen})` : ''}`
      : port.humanCheck ? (checks >= 6 ? 'the run had used its six human-check tries' : 'the human check was not tried on this page') : 'no human-check solver ran in this run';
    const human: HumanStep = { kind: wall.kind, ...(url.startsWith('https://') ? { url } : {}), reasonCode: wall.reasonCode, instructions: `${host} shows ${wall.what} before a key can be had for ${options.id}; ${why}, and nothing was paid.` };
    return stop(wall.kind === 'captcha' ? 'captcha' : wall.kind === 'payment' ? 'payment' : wall.kind === 'mfa' || wall.kind === 'sms' ? 'mfa' : 'unknown', `${wall.what} at ${host}`, human, view);
  };
  // A page that shows only its footer (legal links) is a shell still loading, not a page with nothing to offer.
  const bareShell = (v: KeyView): boolean => v.text.trim().length < 300 && !v.fields.length && !v.controls.some(c => !c.footer && !/terms|privacy|cookie|consent|status|contact|©|policy/i.test(c.name));
  let banners = 0;
  const dismissBanner = async (v: KeyView): Promise<KeyView> => {
    for (let round = 0; round < 2 && banners < 4; round++) {
      const button = bannerButton(v);
      if (!button) return v;
      banners++;
      const err = await act(`dismiss the cookie banner (${button.name})`, () => port.click(button.name));
      if (err) return v;
      await sleep(400);
      v = await port.look();
    }
    return v;
  };
  let authenticatorTried = false;
  /** An authenticator page is not a wall when the site's seed is kept: type its code once and carry on. */
  const pastAuthenticator = async (view: KeyView): Promise<boolean> => {
    if (authenticatorTried || !port.authenticatorCode || !view.fields.length || SENT_CODE.test(view.text)) return false;
    authenticatorTried = true;
    const code = await act('read the authenticator code', () => port.authenticatorCode!());
    if (!code) return false;
    const field = view.fields.find(f => /code|otp|token|2fa|mfa/i.test(f)) ?? view.fields[0]!;
    await act('type the authenticator code', () => port.fill(field, code));
    const go = [...view.controls].reverse().find(c => pressable(c) && /^(verify|confirm|continue|submit|next|log ?in|sign ?in)\b/i.test(c.name));
    if (go) await click(go.name);
    await sleep(800);
    return true;
  };
  let businessTried = false;
  /** "Use a work email": the sign-up is sent again once with a connected business mailbox's address in the email box. */
  const pastFreeMail = async (view: KeyView): Promise<boolean> => {
    if (businessTried || !port.businessEmail) return false;
    businessTried = true;
    const field = view.fields.find(f => /e-?mail/i.test(f));
    if (!field) return false;
    const address = await act('pick a business email address', () => port.businessEmail!());
    if (!address) return false;
    await act('type the business email', () => port.fill(field, address));
    const go = [...view.controls].reverse().find(c => pressable(c) && /^(sign ?up|create (?:my |an )?account|get started|continue|next|submit|start(?: free)?(?: trial)?|register|join)\b/i.test(c.name));
    if (!go) return false;
    await click(go.name);
    await sleep(1_500);
    return true;
  };
  let phoneTried = false;
  /** A phone check is not a wall when the user's texts can be read: the profile phone is typed (when the page asks for the number), the
   * code it texts is read and typed. Once per run; a page that still asks after that is the person's. */
  /** passed: the code was typed. no-code: the form was worked and no text came (a real wall: the vendor did not send to this number).
   * form: the form was not one this code can work (no send button, no code box): an agent with read_sms_code can, so it is no wall yet. */
  const pastPhone = async (view: KeyView): Promise<'passed' | 'no-code' | 'form' | 'none'> => {
    if (phoneTried || !port.smsCode) return 'none';
    phoneTried = true;
    let v = view;
    let since = Date.now() - 180_000;
    const phoneField = v.fields.find(f => /phone|mobile|\btel\b|cell/i.test(f));
    const codeField = (fields: string[]): string | undefined => fields.find(f => /code|otp|pin|digit|verif/i.test(f));
    if (phoneField && !codeField(v.fields)) {
      await act('type the profile phone', () => port.fill(phoneField));
      since = Date.now();
      const send = [...v.controls].reverse().find(c => pressable(c) && /^(send|text me|send (?:the )?code|get (?:a )?code|verify|continue|next|submit)\b/i.test(c.name));
      if (!send) { say('phone check: no button to send the code'); return 'form'; }
      await click(send.name);
      await sleep(2_000);
      v = await port.look();
      // Refused as VoIP (the Twilio sign-up number): typed again, the fill gives the user's own mobile, and the code is sent once more.
      const again = v.fields.find(f => /phone|mobile|\btel\b|cell/i.test(f));
      if (again && !codeField(v.fields) && (VOIP_WORDS.test(v.text) || COUNTRY_WORDS.test(v.text))) {
        await act('type the personal mobile (the site refused the VoIP number)', () => port.fill(again));
        since = Date.now();
        const resend = [...v.controls].reverse().find(c => pressable(c) && /^(send|text me|send (?:the )?code|get (?:a )?code|verify|continue|next|submit)\b/i.test(c.name));
        if (resend) { await click(resend.name); await sleep(2_000); v = await port.look(); }
      }
    }
    const field = codeField(v.fields) ?? (v.fields.length === 1 ? v.fields[0] : undefined);
    if (!field) { say('phone check: no box for the code'); return 'form'; }
    const code = await act('read the texted code', () => port.smsCode!(since));
    if (!code) return 'no-code';
    await act('type the texted code', () => port.fill(field, code));
    const go = [...v.controls].reverse().find(c => pressable(c) && /^(verify|confirm|continue|submit|next|done)\b/i.test(c.name));
    if (go) await click(go.name);
    await sleep(1_500);
    return 'passed';
  };
  let cardTried = false;
  /** A payment page the standing card rule allows: every box filled from the profile and the saved card, then its own continue button. Once. */
  const pastPayment = async (view: KeyView): Promise<boolean> => {
    if (cardTried || !port.cardAllowed || !view.fields.length) return false;
    cardTried = true;
    if (!await act('check the standing card rule against the payment page', () => port.cardAllowed!(view.text))) return false;
    for (const field of view.fields) await act(`fill ${field} from the profile or the saved card`, () => port.fill(field));
    const go = [...view.controls].reverse().find(c => pressable(c) && /^(?:continue|submit|save|next|add (?:card|payment(?: method)?)|start|create|verify|confirm|finish|complete)\b/i.test(c.name));
    if (go) await click(go.name);
    await sleep(1_500);
    return true;
  };
  const guard = async (view: KeyView): Promise<void> => {
    const wall = keygrabWall(view.text, view.controls.some(isCreate), offersSignIn(view), { ...(view.captchaFrame ? { captchaFrame: true } : {}), fields: view.fields });
    if (wall?.kind === 'captcha' && !view.captchaFrame && wordsOnly.has(pathOf(view.url) || view.url)) return;
    if (wall?.kind === 'captcha' && answered.has(pathOf(view.url) || view.url)) return;
    if (wall?.kind === 'mfa' && await pastAuthenticator(view)) return;
    if (wall?.kind === 'decision' && /work-email|free-mail/.test(wall.reasonCode) && await pastFreeMail(view)) return;
    if (wall?.kind === 'sms' || (wall?.kind === 'mfa' && /text|sms|phone|mobile/i.test(view.text))) {
      const phone = await pastPhone(view);
      if (phone === 'passed') return;
      // The texts can be read, but this form is not one the runner can work: an agent with read_sms_code gets it, as an unknown screen.
      if (phone === 'form') throw await stop('unknown', `a phone-code form at ${hostOf(view.url) || 'the vendor'} the runner cannot work; texted codes can be read (read_sms_code)`, undefined, view);
    }
    if (wall?.kind === 'payment' && await pastPayment(view)) return;
    if (wall) throw await wallStop(view, wall);
  };
  const captchaOn = (view: KeyView): boolean => keygrabWall(view.text, view.controls.some(isCreate), offersSignIn(view), { ...(view.captchaFrame ? { captchaFrame: true } : {}), fields: view.fields })?.kind === 'captcha';
  const checkedAt = new Map<string, number>();
  /** Pages whose "captcha" was words alone: the solver found no check there. */
  const wordsOnly = new Set<string>();
  /** Pages whose check the solver answered twice in a row: the widget's frame stays (showing "Success!") but holds an accepted answer. */
  const answered = new Set<string>();
  let checks = 0;
  /** Pages where the solver ran and did not clear: how often, and what it last said. */
  const solverTries = new Map<string, { tries: number; seen?: string }>();
  /** A captcha in the way is answered in this tab, which keeps its cookies and sign-in: up to twice per page (a
   * site that says "wrong code" shows a new one) and six times per run (one on the sign-up form, another after it
   * is sent, another at sign-in). A page still blocked after that ends as a human step. */
  const pastCaptcha = async (view: KeyView): Promise<KeyView> => {
    let v = view;
    while (captchaOn(v) && port.humanCheck && !answered.has(pathOf(v.url) || v.url)) {
      const here = pathOf(v.url) || v.url;
      const tries = checkedAt.get(here) ?? 0;
      if (tries >= 2 || checks >= 6) break;
      checkedAt.set(here, tries + 1); checks++;
      const { outcome, seen, failure } = await act('get past the human check', () => port.humanCheck!());
      if (failure === 'solver-unavailable') {
        const halted = await stop('unknown', `Human-check solver unavailable: ${seen ?? 'voting models could not answer'}`, undefined, v);
        halted.stop.failure = 'tool-unavailable';
        throw halted;
      }
      say(`human check: ${outcome}${seen ? ` (${seen})` : ''}`);
      // The solver, which knows every widget it can answer, found none on the page: what looked like a check was only its words
      // (a "security question" box, a page that mentions captchas). Those words no longer stop this page.
      if (outcome === 'none' && !v.captchaFrame) { wordsOnly.add(here); return v; }
      if (outcome !== 'cleared') {
        solverTries.set(here, { tries: tries + 1, ...(seen ? { seen } : {}) });
        // Google's "try again later" holds for the session: a second go only spends the run. Anything else gets the page's second
        // try on a new look (a fresh challenge); a single miss used to end the page at once.
        if (outcome === 'none' || /refused|try again later|broken on the site/i.test(seen ?? '')) break;
        await sleep(1_500);
        v = await dismissBanner(await port.look());
        continue;
      }
      // A second "cleared" on the same page is the accepted answer still there, not a new challenge: the page is past its check.
      if (tries >= 1) { answered.add(here); return v; }
      await sleep(800);
      v = await dismissBanner(await port.look());
      // Cleared, and the solver's own detector sees no check left: what still reads as a captcha is the answered widget's words
      // ("Success!", "verify you are human" in its frame). Pressing the solver again on them, then stopping at the second try, turned
      // two cleared Turnstiles (Quickbase, Instamojo) into captcha walls.
      if (!v.captchaFrame) { wordsOnly.add(pathOf(v.url) || v.url); return v; }
    }
    return v;
  };
  const look = async (): Promise<KeyView> => {
    let v = await port.look();
    // A page still loading shows nothing yet: give it a few seconds before judging it.
    for (let wait = 0; wait < 6 && ((!v.controls.length && v.text.trim().length < 40) || bareShell(v) || (/\b(?:loading|just a minute|please wait)\b/i.test(v.text) && v.text.length < 400 && v.controls.length < 6)); wait++) { await sleep(1_500); v = await port.look(); }
    v = await dismissBanner(v);
    v = await pastCaptcha(v);
    await guard(v);
    const here = pathOf(v.url);
    if (here && !visited.includes(here) && visited.length < 60) visited.push(here);
    return v;
  };
  const click = async (name: string): Promise<boolean> => { const err = await act(`click ${name}`, () => port.click(name)); if (err) say(`could not click "${name}"`); return !err; };

  const isCreate = (c: KeyControl): boolean => pressable(c) && !NEVER_KEY.test(c.name) && (CREATE.test(c.name) || CREATE_BARE.test(c.name));
  const createOf = (v: KeyView): KeyControl | undefined => {
    if (offersSignIn(v)) return undefined; // "Get API key" before signing in is a sign-up link
    const exact = v.controls.find(c => pressable(c) && !NEVER_KEY.test(c.name) && CREATE.test(c.name));
    if (exact) return exact;
    return /\b(api|key|token)/i.test(v.text) ? v.controls.find(c => pressable(c) && !NEVER_KEY.test(c.name) && CREATE_BARE.test(c.name)) : undefined;
  };
  const revealOf = (v: KeyView): KeyControl | undefined => offersSignIn(v) ? undefined : /\b(api|key|token|secret)/i.test(v.text) ? v.controls.find(c => pressable(c) && REVEAL.test(c.name)) : undefined;
  // A landing page that still offers sign-in shows no key of ours, whatever its text looks like.
  const offersSignIn = (v: KeyView): boolean => !v.hasPassword ? providerButtons(v, GOOGLE_BUTTON).length > 0 || providerButtons(v, GITHUB_BUTTON).length > 0 || v.controls.some(c => pressable(c) && !c.footer && (SIGN_IN_ENTRY.test(c.name) || SIGN_UP_ENTRY.test(c.name))) : true;
  const showsKey = (v: KeyView): boolean => !offersSignIn(v) && /\b(api[- ]?keys?|secret|token|access key)\b/i.test(v.text) && v.text.split(/\s+/).some(word => keyShaped(word.replace(/^[("'`]+|[)"'`,.;]+$/g, '')));
  const isKeyPage = (v: KeyView): boolean => !!createOf(v) || !!revealOf(v) || showsKey(v);
  const hasEntry = (v: KeyView): boolean => !!entryOf(v, SIGN_IN_ENTRY) || !!entryOf(v, SIGN_UP_ENTRY) || !!entryOf(v, SIGN_IN_LOOSE);
  const signEntry = (v: KeyView): boolean => !!entryOf(v, SIGN_IN_ENTRY) || !!entryOf(v, SIGN_UP_ENTRY);
  const authWall = (v: KeyView): boolean => !isKeyPage(v) && (v.hasPassword || !!chooserOptions(v) || providerButtons(v, GOOGLE_BUTTON).length > 0 || providerButtons(v, GITHUB_BUTTON).length > 0 || (v.fields.some(f => /e-?mail/i.test(f)) && v.controls.some(c => pressable(c) && SUBMIT.test(c.name))));

  /** Press through a provider's own screens (Google account chooser and consent, GitHub authorize) until back on the vendor. */
  const providerScreens = async (): Promise<void> => {
    const email = await port.profileEmail().catch(quiet('agent/computer/keygrab'));
    let idle = 0, chosen = false;
    const loginTried = new Set<string>();
    for (let round = 0; round < 10; round++) {
      await sleep(600);
      const v = await look();
      const host = hostOf(v.url);
      if (!HOSTS_OF_SIGN_IN.test(host)) return;
      if (v.hasPassword) {
        const provider = /github\.com$/i.test(host) ? 'GitHub' : 'Google';
        if (loginTried.has(host)) throw await stop('password', `${provider} still asks for a password after the saved login attempt`, { kind: 'worker-setup', url: `https://${host}/`, reasonCode: 'sign-in-needed', instructions: `The saved ${provider} login did not complete sign-in; check its saved account or verification requirement.` }, v);
        loginTried.add(host);
        const done = await act(`sign in to ${provider} with the saved login`, () => port.login());
        if (!done.ok) throw await stop('password', `${provider} needs a sign-in the runner cannot do: ${done.message}`, { kind: 'worker-setup', url: `https://${host}/`, reasonCode: 'sign-in-needed', instructions: `The saved ${provider} login could not complete sign-in; check its saved account or verification requirement.` }, v);
        continue;
      }
      const controls: Control[] = v.controls.map(c => ({ name: c.name, leaf: c.leaf === true }));
      const next = nextPress(host, controls, v.text, { ...(email ? { email } : {}), skipAccount: chosen });
      const target = next && controls[next.index];
      if (!target || !next) { if (++idle >= 3) throw await stop('unknown', `a ${host} screen the runner does not know`, undefined, v); continue; }
      idle = 0;
      if (next.note === 'Chose the account.') chosen = true;
      // A chooser row is the name run into the address; the address alone is what the page's text matches.
      if (next.note === 'Chose the account.' && email && target.name.toLowerCase().includes(email.toLowerCase())) await click(email);
      else await click(target.name);
    }
    // Ten screens and still at the provider: say so rather than carrying on as if signed in.
    const last = await look();
    if (HOSTS_OF_SIGN_IN.test(hostOf(last.url))) throw await stop('unknown', `still on a ${hostOf(last.url)} screen after pressing through it`, undefined, last);
  };

  const verifyEmail = async (): Promise<void> => {
    for (let round = 0; round < 2; round++) {
      const v = await look();
      if (!CODE_PAGE.test(v.text)) return;
      const code = await act('read the emailed code', () => port.emailCode());
      if (code) {
        const field = v.fields.find(f => /code|otp|token/i.test(f)) ?? v.fields[0];
        if (field) await act('type the emailed code', () => port.fill(field, code));
        const go = [...v.controls].reverse().find(c => pressable(c) && /^(verify|confirm|continue|submit|next)\b/i.test(c.name));
        if (go) await click(go.name);
        await sleep(800);
        continue;
      }
      if (!(await act('open the emailed link', () => port.emailLink()))) throw await stop('unknown', 'the vendor wants an emailed code or link and none could be read', undefined, v);
      await sleep(800);
    }
  };

  let resetTried = false;
  /** The site refused the saved password: one reset through its own emailed link per run (password-reset.ts). No mailbox port is the
   * same as a reset mail that never came. */
  const resetPassword = async (): Promise<ResetOutcome | 'already-tried'> => {
    if (resetTried) return 'already-tried';
    resetTried = true;
    if (!port.resetLink) return 'mail-missing';
    return resetThroughSite({
      look, click, sleep,
      fill: field => act(`fill ${field}`, () => port.fill(field)),
      resetLink: () => act('open the emailed password-reset link', () => port.resetLink!()),
    });
  };

  /** The typed stop for a saved login the site will not take: 'mail-missing' when the reset mail never came, else 'login-refused'. */
  const refusedStop = async (why: string, outcome?: ResetOutcome | 'already-tried'): Promise<Halt> => {
    const v = await look();
    const code = outcome === 'mail-missing' ? 'mail-missing' : 'login-refused';
    const host = hostOf(v.url) || 'the vendor';
    const url = pathOf(v.url);
    const step = outcome === undefined ? '' : outcome === 'done' ? '; still refused after a reset through its emailed link'
      : outcome === 'already-tried' ? '; the one reset this run was already used' : `; the reset could not be done (${outcome})`;
    const message = `${code}: ${host} ${why}${step}`.slice(0, 300);
    return stop('unknown', message, { kind: 'worker-setup', ...(url.startsWith('https://') ? { url } : {}), reasonCode: code, instructions: message }, v);
  };

  /** Sign in with the saved login. A refused password gets one reset and one more try, else the typed stop: never a new sign-up for an
   * account that exists. Returns the login's answer when it is not a refusal (no saved login). */
  const signInSaved = async (what: string): Promise<{ ok: boolean; message: string }> => {
    const done = await act(what, () => port.login());
    if (done.ok || !loginRefused(done.message)) return done;
    const outcome = await resetPassword();
    if (outcome === 'done') {
      const again = await act('sign in with the new password', () => port.login());
      if (again.ok) return again;
    }
    throw await refusedStop('did not accept the saved password', outcome);
  };

  const emailRoute = async (v: KeyView): Promise<void> => {
    route = 'email';
    const done = await signInSaved('sign in with the profile email');
    if (done.ok) return;
    // No saved login: no account yet. On a log-in page the way forward is its sign-up link; then the form is filled from the profile, with a made-up password.
    let here = await look();
    const onLogin = here.controls.some(c => pressable(c) && SIGN_IN_ENTRY.test(c.name));
    const toSignUp = onLogin ? here.controls.find(c => pressable(c) && /sign ?up|create (an )?account|register|get started/i.test(c.name) && !SIGN_IN_ENTRY.test(c.name)) : undefined;
    if (toSignUp && await click(toSignUp.name)) { await sleep(800); here = await look(); }
    // No sign-up form here (a provider sign-in already landed on the app): its boxes are the product's, never filled as a sign-up
    // (alias-url-shortener's "Paste a URL" box and Create, 2026-11-28). The key search carries on from this page.
    if (!here.hasPassword && !here.fields.some(f => /e-?mail/i.test(f))) return;
    for (const field of here.fields) await act(`fill ${field}`, () => port.fill(field));
    // A free sign-up's required "I agree to the Terms" box is ticked, as its "By continuing you agree" button is pressed (the user's yes,
    // 2026-12-01). Only a free one: a form that asks for a card keeps its box for the person.
    if (here.untickedTerms && port.tickTerms && keygrabWall(here.text, false, false, { fields: here.fields })?.kind !== 'payment') await act('tick the terms box', async () => await port.tickTerms!() ? undefined : 'the terms box did not tick');
    const submit = [...here.controls].reverse().find(c => pressable(c) && /^(sign ?up|create( account)?|register|continue|next|get started|submit)$/i.test(c.name)) ?? [...here.controls].reverse().find(c => pressable(c) && SUBMIT.test(c.name) && c.name.length <= 30);
    if (!submit) throw await stop('unknown', `the sign-in form has no button the runner knows (${done.message})`, undefined, here);
    await click(submit.name);
    await sleep(800);
    // "This account already exists": nothing was made. Sign in to it with its saved login (the sign-up put that back), resetting it if refused.
    const answered = await look();
    if (saysAccountExists(answered.text)) {
      const toSignIn = answered.controls.find(c => pressable(c) && !c.footer && SIGN_IN_ENTRY.test(c.name.trim()));
      if (toSignIn && await click(toSignIn.name)) await sleep(800);
      const existing = await signInSaved('sign in to the existing account with the saved login');
      if (existing.ok) return;
      throw await refusedStop(`says the account already exists and no password for it is saved (${existing.message.slice(0, 80)})`);
    }
    await verifyEmail();
    // Still on a form with a password box: the site did not accept it (a required choice, a rejected address). The page says why.
    const after = await look();
    // A terms box still unticked (it would not tick, or this browser cannot): the person's to tick (easyhire's termAgree, 2026-11-30).
    if (after.hasPassword && after.fields.length && after.untickedTerms) {
      const host = hostOf(after.url) || 'the vendor';
      throw await stop('unknown', `the sign-up form wants its terms box ticked ("${after.untickedTerms.slice(0, 120)}") and it could not be ticked`, { kind: 'decision', reasonCode: 'terms-checkbox', url: pathOf(after.url) || after.url, instructions: `Decide whether to accept ${host}'s terms: tick the box and press sign up, or retire the connector.` }, after);
    }
    if (after.hasPassword && after.fields.length) throw await stop('unknown', 'the sign-up form was not accepted (it is still showing)', undefined, after);
  };

  /** A first sign-in often ends on a page that only wants the terms accepted: press it (nothing to type, nothing bought). */
  const completeRegistration = async (): Promise<void> => {
    for (let round = 0; round < 2; round++) {
      const v = await look();
      if (v.hasPassword || v.fields.length || !TERMS_NOTICE.test(v.text)) return;
      const go = v.controls.find(c => pressable(c) && !c.footer && COMPLETE_SIGNUP.test(c.name.trim()));
      if (!go || !(await click(go.name))) return;
      await sleep(900);
    }
  };

  /** Controls that mean sign-in, outside the footer, a provider's own link excluded: "Continue with Google" style first. */
  // A bare "GitHub" or "Google" is a sign-in button only on a page that is about signing in; elsewhere (a blog's social links) it led
  // keygrab off to github.com (three Vonage sites).
  const authContext = (v: KeyView): boolean => v.hasPassword || v.fields.some(f => /e-?mail|user ?name|login/i.test(f)) || /\b(?:sign|log) ?(?:in|up) (?:with|using)\b|\bcontinue with\b/i.test(v.text.slice(0, 3000));
  const providerButtons = (v: KeyView, re: RegExp): KeyControl[] => v.controls
    .filter(c => c.name.length <= 80 && (!c.leaf || providerRank(c) < 2) && (providerRank(c) < 2 || authContext(v)) && !c.footer && re.test(c.name) && !(c.href && SOCIAL_HOST.test(hostOf(c.href))))
    .sort((a, b) => providerRank(a) - providerRank(b));
  const entryOf = (v: KeyView, re: RegExp): KeyControl | undefined => v.controls.find(c => pressable(c) && !c.footer && re.test(c.name.replace(/\s*last used\s*$/i, '').trim()));

  /** A "choose the product and sign in" page: the self-serve option, else a hand-off naming the options. */
  const choose = async (v: KeyView): Promise<boolean> => {
    const chooser = chooserOptions(v);
    if (!chooser) return false;
    if (!chooser.pick) throw await stop('choice', `the site asks which product to sign in to and none is plainly the API one: ${chooser.options.map(o => o.name).join(' | ').slice(0, 200)}`, undefined, v);
    if (!(await click(chooser.pick.name))) throw await stop('choice', `could not press the "${chooser.pick.name}" option (the others: ${chooser.options.filter(o => o !== chooser.pick).map(o => o.name).join(' | ').slice(0, 160)})`, undefined, v);
    await sleep(700);
    return true;
  };

  /** Sign in to the vendor from whatever sign-in or sign-up screen is showing. */
  let signedIn = options.resume?.signedIn === true;
  const authenticate = async (): Promise<void> => { await signIn(); signedIn = true; };
  const signIn = async (): Promise<void> => {
    authTries++;
    const pressed = new Set<string>(); // each entry once: "Get started" that only validates an email box is followed by "Log in"
    const fresh = (re: RegExp, page: KeyView): KeyControl | undefined => page.controls.find(c => pressable(c) && !c.footer && !pressed.has(c.name) && re.test(c.name.replace(/\s*last used\s*$/i, '').trim()));
    for (let attempt = 0; attempt < 4; attempt++) {
      const v = await look();
      if (await choose(v)) continue;
      // Each provider button is verified: the click must take the page to the provider or change it, else the next candidate is tried.
      for (const [name, re] of [['google', GOOGLE_BUTTON], ['github', GITHUB_BUTTON]] as const) {
        for (const button of providerButtons(v, re).slice(0, 3)) {
          if (!(await click(button.name))) continue;
          await sleep(700);
          const after = await port.look();
          if (!HOSTS_OF_SIGN_IN.test(hostOf(after.url)) && pathOf(after.url) === pathOf(v.url) && after.text === v.text) { say(`"${button.name}" did not go anywhere`); continue; }
          route = name;
          await providerScreens();
          await verifyEmail();
          await completeRegistration();
          return;
        }
      }
      if (v.hasPassword) { await emailRoute(v); return; }
      // A log-in or sign-up entry comes before an email box: a lone email box on a front page is a newsletter, not a sign-in form.
      const entry = fresh(SIGN_UP_ENTRY, v) ?? fresh(SIGN_IN_ENTRY, v) ?? fresh(SIGN_IN_LOOSE, v);
      if (!entry && v.fields.some(f => /e-?mail/i.test(f))) { await emailRoute(v); return; }
      // Nothing left to press and no sign-in screen showing: an entry already pressed signed us in (the vendor's session, or a provider's one-click login).
      if (!entry && pressed.size && !authWall(v) && !providerButtons(v, GOOGLE_BUTTON).length && !providerButtons(v, GITHUB_BUTTON).length) { say('signed in by the last press'); return; }
      if (!entry) break;
      pressed.add(entry.name);
      await click(entry.name);
      await sleep(600);
    }
    throw await stop('unknown', 'no way to sign in was found on the page');
  };

  let lastOpenError = '';
  const openAt = async (url: string): Promise<KeyView | undefined> => {
    const err = await act(`open ${pathOf(url).replace(/^https:\/\//, '')}`, () => port.open(url));
    if (err) { say(`could not open ${pathOf(url)}: ${err.slice(0, 160)}`); lastOpenError = err.slice(0, 200); return undefined; }
    return look();
  };

  let shown: KeyView = { url: '', text: '', controls: [], fields: [], hasPassword: false }; // the last page that was a real page, for the report if nothing is found
  /** Signed in: read the account and avatar menus, workspace switchers, settings pages, the site's search and the side navigation for a key page. */
  let exploredRuns = 0;
  /** On the vendor's own site (its start, home and alternate addresses, any subdomain), or on a sign-in page it sends you through.
   * A walk that follows a social or partner link (repliq's YouTube link, then developers.google.com) reports that other site's wall
   * as the vendor's. */
  const onSite = (url: string): boolean => {
    const host = hostOf(url);
    if (!host || SIGN_IN_PAGE.test(host)) return true;
    const sites = new Set([options.url, homeUrl, ...(options.alternates ?? [])].flatMap(u => hostOf(u) ? [siteOf(hostOf(u))] : []));
    return !sites.size || sites.has(siteOf(host));
  };
  const exploreSignedIn = async (v: KeyView): Promise<{ found?: KeyView; last: KeyView } | undefined> => {
    if (exploredRuns >= 2 || isKeyPage(v)) return undefined;
    const email = await port.profileEmail().catch(quiet('agent/computer/keygrab'));
    // Signed in: this run signed in, or the page looks like an app (an account menu or the signed-in address, no sign-in entry).
    const looksSignedIn = !offersSignIn(v) && menuOpeners(v, email).some(c => c.menu === true || (!!email && c.name.toLowerCase().includes(email.toLowerCase())));
    if (!((signedIn || looksSignedIn) && !authWall(v))) return undefined;
    exploredRuns++;
    const explored = await exploreForKeys({
      look, click, open: openAt, sleep, say,
      fill: (name, text) => act(`fill ${name}`, () => port.fill(name, text)),
      ...(port.press ? { press: (key: string) => act(`press ${key}`, () => port.press!(key)) } : {}),
      isKeyPage, needsSignIn: authWall, onSite,
    }, v, { maxPages: options.exploreMax ?? 8, ...(email ? { email } : {}), seen: visited, seenMenus: menus });
    visited.splice(0, visited.length, ...explored.visited);
    menus.splice(0, menus.length, ...explored.menus);
    for (const name of explored.tried) triedNames.add(name);
    shown = explored.last;
    return { ...(explored.found ? { found: explored.found } : {}), last: explored.last };
  };

  /** Walks to the API key page: menu items that read like one, then the common paths. Returns the view of the page that offers a key. */
  let homeUrl = '';
  const findKeyPage = async (start: KeyView): Promise<KeyView> => {
    let v = start;
    shown = start;
    if (isKeyPage(v)) return v;
    // A key page this site is known to use comes before any search: the generic paths never reach an account-specific address,
    // which sent ~40 Twilio runs to "no API key page was found" although a recipe held the exact page.
    for (const known of (options.knownKeyPages ?? []).slice(0, 3)) {
      let page = await openAt(known);
      if (!page) continue;
      if (authWall(page) && authTries < 2) { await authenticate(); page = await openAt(known); if (!page) continue; }
      if (isKeyPage(page)) return page;
      // A key LIST page offers the create control a click away; the normal walk from here finds it.
      v = page; shown = page;
    }
    const explored = await exploreSignedIn(v);
    if (explored?.found) return explored.found;
    if (explored) { v = explored.last; shown = v; }
    const linksOf = (page: KeyView): KeyControl[] => ([
      ...page.controls.filter(c => pressable(c) && !NEVER_KEY.test(c.name) && API_LINK.test(c.name)),
      ...page.controls.filter(c => pressable(c) && !NEVER_KEY.test(c.name) && !API_LINK.test(c.name) && API_LINK_AREA.test(c.name) && c.name.length <= 60),
      ...page.controls.filter(c => pressable(c) && !NEVER_KEY.test(c.name) && !API_LINK.test(c.name) && API_LINK_WEAK.test(c.name)),
    ] as KeyControl[]).filter(c => !triedNames.has(c.name) && !NOT_A_WAY_IN.test(c.name) && !(c.href && !onSite(c.href))).filter((c, i, all) => all.findIndex(o => o.name === c.name) === i).slice(0, 3);
    // The page we are on after signing in (an account area, a sign-in host) may have no API menu: the vendor's own front page does.
    const sources: Array<{ at?: string; page: KeyView }> = [{ page: v }];
    if (homeUrl && pathOf(homeUrl) !== pathOf(v.url)) sources.push({ at: homeUrl, page: v });
    for (const source of sources) {
      if (source.at) {
        const home = await openAt(source.at);
        if (!home) continue;
        if (isKeyPage(home)) return home;
        source.page = home;
        shown = home;
      }
      for (const link of linksOf(source.page)) {
        if (!(await click(link.name))) continue;
        await sleep(700);
        v = await look();
        if (!onSite(v.url)) { say(`"${link.name}" left the vendor's site for ${hostOf(v.url)}: not followed`); const back = await openAt(source.at ?? pathOf(source.page.url)); if (!back) break; v = back; continue; }
        if ((authWall(v) || (!isKeyPage(v) && signEntry(v))) && authTries < 2) { await authenticate(); v = await look(); const got = await exploreSignedIn(v); if (got?.found) return got.found; }
        if (isKeyPage(v)) return v;
        shown = v;
        // An API landing page names the way in ("Word Associations API Account"): follow the strong links on it, one level deeper.
        const deeper = v.controls.filter(c => pressable(c) && !c.footer && !NEVER_KEY.test(c.name) && c.name !== link.name && (API_LINK.test(c.name) || API_LINK_AREA.test(c.name)) && c.name.length <= 60).slice(0, 2);
        for (const next of deeper) {
          if (!(await click(next.name))) continue;
          await sleep(700);
          let w = await look();
          if (!onSite(w.url)) { say(`"${next.name}" left the vendor's site for ${hostOf(w.url)}: not followed`); break; }
          if ((authWall(w) || (!isKeyPage(w) && signEntry(w))) && authTries < 2) { await authenticate(); w = await look(); const got = await exploreSignedIn(w); if (got?.found) return got.found; }
          if (isKeyPage(w)) return w;
          shown = w;
          if (source.at) break;
          const back = await openAt(pathOf(v.url)); if (!back) break;
        }
        // The link led somewhere that is no key page: the next link starts from the same front page again.
        if (source.at && pathOf(v.url) !== pathOf(source.at)) { const back = await openAt(source.at); if (!back) break; }
      }
    }
    const origins = [...new Set([originOf(options.url), originOf(v.url)].filter(o => o && onSite(o) && !HOSTS_OF_SIGN_IN.test(hostOf(o)) && !/^(?:auth|login|accounts|sso|idp|ui\.idp)\b/i.test(hostOf(o))))];
    for (const origin of origins) {
      for (const path of KEY_PATHS) {
        let page = await openAt(`${origin}${path}`);
        if (!page || NOT_FOUND.test(page.text.slice(0, 400))) continue;
        if (authWall(page) && authTries < 2) { await authenticate(); page = await openAt(`${origin}${path}`); if (!page) continue; const got = await exploreSignedIn(page); if (got?.found) return got.found; }
        if (isKeyPage(page)) return page;
        shown = page;
      }
    }
    // Leave the browser on the most useful page seen, not on the last guessed path (a 404): the tab is kept for a resumed run.
    if (pathOf(shown.url) && pathOf(shown.url) !== pathOf(await port.look().then(l => l.url).catch(fallback('agent/computer/keygrab', '')))) { trail.push(`go back to ${pathOf(shown.url).replace(/^https:\/\//, '')}`); await port.open(shown.url).catch(quiet('agent/computer/keygrab')); }
    const gone = RETIRED.exec(start.text)?.[0];
    const human: HumanStep | undefined = gone ? { kind: 'retire', ...(pathOf(start.url).startsWith('https://') ? { url: pathOf(start.url) } : {}), reasonCode: 'vendor-retired', instructions: `${hostOf(start.url)} says "${gone.slice(0, 120)}" and has no API key page.` } : undefined;
    throw await stop('unknown', 'no API key page was found (menu links and the common paths were tried)', human, shown);
  };

  /** A key form that offers a role, scope, team or permission selector: choose the broadest on offer (the user's own test account), record each choice in the trail. */
  const chosen: string[] = [];
  const chooseBroadest = async (form: KeyView): Promise<KeyView> => {
    const done = new Set<string>();
    for (let round = 0; round < 6; round++) {
      const all = allAtOnce(form.controls, done);
      if (all && pressable(all)) {
        done.add(all.name);
        if (await click(all.name)) { chosen.push(all.name); say(`chose "${all.name}"`); await sleep(300); form = await look(); continue; }
      }
      const selector = selectorsOf(form.controls, done)[0];
      if (!selector) break;
      done.add(selector.name);
      const before = form.controls;
      if (!(await click(selector.name))) continue;
      await sleep(300);
      const opened = await look();
      const options = revealedOptions(before, opened.controls);
      const pick = broadestOption(options);
      if (!pick) { trail.push(`${selector.name}: no broad option among ${options.slice(0, 6).join(', ') || 'none'}; left as it is`.slice(0, 120)); form = opened; continue; }
      if (await click(pick)) { chosen.push(`${selector.name} -> ${pick}`); trail.push(`broadest for "${selector.name}": ${pick} (of ${options.slice(0, 6).join(', ')})`.slice(0, 120)); await sleep(300); }
      form = await look();
    }
    return form;
  };
  const captured = async (target?: string): Promise<{ ok: boolean; message: string }> => {
    const got = await act('capture the key', () => port.capture(target));
    if (got.ok) keyOnScreen = false;
    return got;
  };

  try {
    // Start where a web page answers: the address given, else the spec's other addresses and the vendor's usual ones, tested with a cheap fetch first.
    let startUrl = options.url;
    if (port.probe && !options.resume) {
      for (const candidate of startCandidates(options.url, options.alternates).slice(0, 14)) {
        const got = await port.probe(candidate).catch(quiet('agent/computer/keygrab'));
        if (got?.html && got.status !== 404 && got.status !== 410 && got.status < 500) { startUrl = got.url || candidate; break; }
      }
    }
    const first = options.resume ? await look() : await openAt(startUrl);
    if (!first) throw await stop('unknown', `could not open ${pathOf(startUrl)}${lastOpenError ? `: ${lastOpenError}` : ''}`);
    let v = first;
    homeUrl = options.resume ? startUrl : first.url;
    // An API host (no controls at all, a bare JSON error) is not the vendor's site: start from its parent domain.
    const labels = hostOf(v.url).split('.');
    if (!options.resume && !v.controls.length && !v.fields.length && labels.length > 2) {
      const apex = await openAt(`https://${labels.slice(1).join('.')}/`);
      if (apex) v = apex;
    }
    // A key page known for this site comes first: signed in already, it IS the key page; signed out, it is the account's own sign-in
    // (not the front page's "Start for free" sign-up, which took a signed-in Twilio into a new-account form).
    if (!options.resume && options.knownKeyPages?.length) {
      const known = await openAt(options.knownKeyPages[0]!);
      if (known && (isKeyPage(known) || authWall(known))) v = known;
    }
    // A page that offers sign-in and no key controls (or asks which product to sign in to): sign in first, then look for the key page.
    if (authWall(v) || (!isKeyPage(v) && hasEntry(v))) { await authenticate(); v = await look(); }
    let page = await findKeyPage(v);
    for (let retry = 0; retry < 2; retry++) {
      if (showsKey(page) && !createOf(page)) { const got = await captured(); if (got.ok) return { ok: true, note: `key captured from ${pathOf(page.url)} and delivered; it was not shown`, steps, route, capturedOn: pathOf(page.url) }; }
      const create = createOf(page);
      if (create) {
        keyOnScreen = true;
        await click(create.name);
        await sleep(700);
        let dialog = await look();
        const nameBox = dialog.fields.find(f => NAME_FIELD.test(f)) ?? (dialog.fields.length === 1 && !dialog.hasPassword ? dialog.fields[0] : undefined);
        if (nameBox && !showsKey(dialog)) {
          await act(`name the key ${options.keyName ?? KEY_NAME}`, () => port.fill(nameBox, options.keyName ?? KEY_NAME));
          dialog = await chooseBroadest(dialog);
          const confirm = [...dialog.controls].reverse().find(c => pressable(c) && CONFIRM.test(c.name) && !NEVER_KEY.test(c.name));
          if (confirm) { await click(confirm.name); await sleep(900); dialog = await look(); }
        }
        let got = await captured();
        if (!got.ok) {
          const reveal = revealOf(dialog);
          if (reveal) { keyOnScreen = true; got = await captured(reveal.name); }
        }
        if (got.ok) return { ok: true, note: `key created (named ${options.keyName ?? KEY_NAME}${chosen.length ? `; broadest access chosen: ${chosen.join('; ')}` : ''}), captured unseen and delivered`, steps, route, capturedOn: pathOf(dialog.url) };
        throw await stop('unknown', capturedButNotConnected(got.message) ?? `a key may have been created but could not be captured: ${got.message.slice(0, 200)}`, undefined, dialog);
      }
      const reveal = revealOf(page);
      if (reveal) {
        keyOnScreen = true;
        const got = await captured(reveal.name);
        if (got.ok) return { ok: true, note: `key revealed with "${reveal.name}", captured unseen and delivered`, steps, route, capturedOn: pathOf(page.url) };
        throw await stop('unknown', `the key could not be captured: ${got.message.slice(0, 200)}`, undefined, page);
      }
      page = await look();
    }
    throw await stop('unknown', 'the key page offers nothing the runner knows to press', undefined, page);
  } catch (error) {
    if (error instanceof Halt) return { ok: false, stop: error.stop, steps };
    throw error;
  }
}
