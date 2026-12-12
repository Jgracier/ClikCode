/** The user's standing rule for a card in an unattended sign-up (2026-11-16, made exact 2026-12-12: "if a vendor needs a card only to sign up
 * and no money will be spent, fill it in; if it is not clear, or a charge is possible at any point, do not enter it"). A saved card is typed
 * with no prompt only when the page itself SAYS nothing is charged, and names nothing that could charge later: no subscription or renewal, no
 * trial that turns into a plan, no usage, overage or pay-as-you-go billing, no automatic upgrade or top-up, no amount due today. A page that
 * only says "verify your card" says nothing about later charges, so it is not enough. Anything else is the person's to approve. A few uses a
 * day at most; each is written down with the page's own wording and never with the card's number, expiry or last digits. */
import { check, swallowed, type Check } from '../../runtime/lifecycle-log.js';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { objectOrEmpty, updateJsonFile } from '../../session/store/json-file.js';
import { computerSettingsPath } from './settings.js';

export type CardRule = 'usage-only' | 'off';
/** Most rule-approved card uses in one day. Raised from 6 to 60 on 2026-12-06 (owner: a card on file is what many free sign-ups want, and a
 * connector line publishing at volume met the cap within hours); the wording rules still decide each use, and every use is logged. */
export const MAX_RULE_USES_PER_DAY = 60;

export async function cardRule(stateDir: string): Promise<CardRule> {
  try { return (JSON.parse(await readFile(computerSettingsPath(stateDir), 'utf8')) as { cardRule?: unknown }).cardRule === 'usage-only' ? 'usage-only' : 'off'; }
  catch (error) { swallowed('agent/computer/card-rule', error); return 'off'; } // unreadable: off, the side that never uses a card
}

export async function setCardRule(stateDir: string, rule: CardRule): Promise<void> {
  await updateJsonFile(computerSettingsPath(stateDir), objectOrEmpty, current => ({ ...current, cardRule: rule }));
}

/** Words that say the card pays for something that repeats, or is charged now. */
const RECURRING = /(?:\/|\bper |\ba )\s?(?:month|mo|year|yr|annum|user\/mo)\b|\bmonthly\b|\bannual(?:ly)?\b|\byearly\b|\bsubscri(?:be|ption)\b|\bauto[- ]?renew|\brenew(?:s|al)\b|\btrial (?:ends|expires|period ends)|\bafter (?:your|the) (?:\d+[- ]day )?(?:free )?trial\b|\bbilled (?:every|each|monthly|annually|yearly)\b|\brecurring\b|\bcancel (?:any ?time|before)\b|\buntil (?:you|you've) cancel/i;
/** "Billed monthly for what you use" is how pay-as-you-go invoices; it is not a plan. Taken out before RECURRING is read. */
const USAGE_INVOICE = /\b(?:billed|invoiced|charged) monthly (?:for|based on) (?:your |what you )?(?:usage|use)\b|\bmonthly (?:usage|invoice for usage)\b/gi;
/** Words that say money can be taken because of use, not only because of a plan: pay-as-you-go, metered or per-call prices, going over a free
 * allowance, an automatic upgrade or top-up. Any of them blocks the card (2026-12-12: the owner's rule is no usage that bills on its own). */
const USAGE_BILLING = /\bpay[- ]as[- ]you[- ]go\b|\bpay(?:ing)? (?:only )?for (?:what|only what|the) (?:you )?(?:use|used)\b|\bonly pay for\b|\busage[- ]based\b|\bmetered\b|\boverages?\b|\bexceed(?:s|ing)?\b|\b(?:go|going|goes|over) (?:over|beyond) (?:the |your )?(?:free|included|monthly)\b|\bbeyond (?:the |your )?(?:free|included)\b|\bafter (?:your |the )?(?:free )?(?:credits?|quota|allowance|limit)s?\b|\bauto(?:matic(?:ally)?)?[- ]?(?:upgrade|top[- ]?up|recharge|reload|charged|billed)\b|\bautomatically (?:charged|billed|upgrade)|\bcharged (?:only )?(?:for|when) (?:what )?you use\b|\bper (?:request|api call|call|message|1,?000|seat)\b|\bbilled (?:at|on|after|when|for)\b|\bwill be (?:charged|billed)\b|\bwe(?:'ll| will) charge\b/i;
/** A trial that turns into a plan, or a later price after a first period. */
const TRIAL_TURNS = /\btrial\b[^.]{0,120}\b(?:then|after|convert|charge|billed|begins?|starts?|ends?)\b|\b(?:then|after|from day \d+)\b[^.]{0,60}[$€£]\s?\d/i;
/** Words that say, in so many words, that nothing is charged. One of them must be on the page; a verification notice is not one. */
const NO_CHARGE = /\b(?:won'?t|will not|never|do not|don'?t) (?:be )?(?:charged|billed|charge you|bill you)\b(?! (?:until|unless|if|before|after|when))|\bnot be (?:charged|billed)\b(?! (?:until|unless|if|before|after|when))|\b(?:won'?t|will not) be (?:charged|billed) (?:until|unless) you (?:upgrade|choose|select|confirm|opt in|subscribe|buy|purchase|switch|decide)\b|\bno charges? (?:today|now|will be made|to your card|is made|are made)\b|\bnothing (?:is )?(?:due|charged|billed) (?:today|now)\b|[$€£]\s?0(?:\.00)? (?:due|today|now)\b|\bdue today:?\s*[$€£]\s?0(?:\.00)?\b|\bcard (?:is )?not (?:be )?charged\b|\btemporary (?:authori[sz]ation|hold)[^.]{0,60}(?:refund(?:ed)?|released|reversed|not charged)\b/i;
/** An amount the page says is charged now. */
const DUE_NOW = /(?:\b(?:due|total|charged?|pay(?:ing)?)\b(?: (?:today|now))?)[^.\n]{0,25}?[$€£]\s?(\d+(?:[.,]\d{1,2})?)|[$€£]\s?(\d+(?:[.,]\d{1,2})?)[^.\n]{0,15}?\b(?:due|charged) (?:today|now)\b/gi;

/** `why`: the sentence for a person. `quote`: the page's own words that allowed the card (about a line), kept on the run as the evidence. */
export interface ChargeTerms { allowed: boolean; why: string; quote?: string }

const around = (text: string, at: number, length: number): string => text.slice(Math.max(0, at - 60), Math.min(text.length, at + length + 60)).trim();

/** What a payment page says it will charge, read from its own words. Pure. */
export function chargeTerms(pageText: string): ChargeTerms {
  const text = pageText.replace(/\s+/g, ' ').slice(0, 20_000);
  const recurring = RECURRING.exec(text.replace(USAGE_INVOICE, ' '));
  if (recurring) return { allowed: false, why: `the page speaks of a recurring charge ("${recurring[0].trim()}")` };
  const usage = USAGE_BILLING.exec(text);
  if (usage) return { allowed: false, why: `the page speaks of a charge that can follow use ("${usage[0].trim()}")` };
  const trial = TRIAL_TURNS.exec(text);
  if (trial) return { allowed: false, why: `the page speaks of a trial that can turn into a charge ("${trial[0].trim().slice(0, 80)}")` };
  for (const due of text.matchAll(DUE_NOW)) {
    const amount = Number((due[1] ?? due[2] ?? '0').replace(',', '.'));
    if (amount > 0) return { allowed: false, why: `the page charges ${due[0].trim()} now` };
  }
  const free = NO_CHARGE.exec(text);
  if (!free) return { allowed: false, why: 'the page does not say, in so many words, that nothing is charged' };
  return { allowed: true, why: `the page says "${free[0].trim()}" and names no recurring, usage, trial or upgrade charge`, quote: around(text, free.index, free[0].length).slice(0, 220) };
}

/** One rule-approved use. `card` is the brand only (never digits or expiry); `why` is the page's own wording, the evidence for this use. */
export interface CardUse { at: string; host: string; card: string; why: string }
const usesPath = (stateDir: string): string => path.join(stateDir, 'computer', 'card-uses.jsonl');

/** How many rule-approved uses today (UTC): none when no use was ever recorded; unknown when the record cannot be read. */
export async function ruleUsesToday(stateDir: string, now = Date.now()): Promise<Check<number>> {
  const day = new Date(now).toISOString().slice(0, 10);
  return check('agent/computer/card-rule', readFile(usesPath(stateDir), 'utf8').then(text => text.split('\n').filter(line => line.includes(`"at":"${day}`)).length), { absentAs: 0 });
}

export async function recordCardUse(stateDir: string, use: CardUse): Promise<void> {
  await mkdir(path.dirname(usesPath(stateDir)), { recursive: true, mode: 0o700 });
  await appendFile(usesPath(stateDir), `${JSON.stringify(use)}\n`, { mode: 0o600 });
}

export async function cardUses(stateDir: string): Promise<CardUse[]> {
  // None recorded: []. One that cannot be read is not 'never used': its error stands.
  const text = await readFile(usesPath(stateDir), 'utf8').catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return ''; throw error; });
  return text.split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line) as CardUse]; } catch { return []; } }); // fallback-ok: a torn line is skipped
}

/** May a card go into this payment page with no prompt? Only with the rule on, under today's cap, and when the page's own words allow it. */
export async function ruleAllowsCard(stateDir: string, pageText: string, now = Date.now()): Promise<ChargeTerms> {
  if (await cardRule(stateDir) !== 'usage-only') return { allowed: false, why: 'no standing card rule is set' };
  // Today's uses unknown: no card, since the cap cannot be checked.
  const used = await ruleUsesToday(stateDir, now);
  if (!used.known) return { allowed: false, why: `today's card uses cannot be read (${used.reason}), so the standing rule's cap cannot be checked` };
  if (used.value >= MAX_RULE_USES_PER_DAY) return { allowed: false, why: `the standing rule's ${MAX_RULE_USES_PER_DAY} card uses for today are spent` };
  return chargeTerms(pageText);
}
