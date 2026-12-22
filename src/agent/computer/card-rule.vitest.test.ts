/** The standing card rule: a page that names a charge is never offered a card; nothing on a page approves one. */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cardRule, cardUses, chargeTerms, recordCardUse, setCardRule } from './card-rule.js';

describe('what a payment page says it charges', () => {
  it.each([
    'Add a payment method. You won\'t be charged.',
    'Your card is only to verify your account. No charge today and we will not charge your card.',
    'Due today: $0.00. You will not be charged unless you upgrade.',
    'A temporary authorization of $1 is placed on your card and refunded.',
  ])('allows "%s"', text => {
    const terms = chargeTerms(text);
    expect(terms.allowed).toBe(true);
    expect(terms.quote).toEqual(expect.stringMatching(/\w/));
  });

  it.each([
    ['Start your 14-day free trial. After your trial, $29/month.', /recurring/],
    ['Pro plan $49 per month, billed annually. You won\'t be charged today.', /recurring/],
    ['Subscribe to continue. Cancel anytime.', /recurring/],
    ['Total due today: $19.00', /charges/],
    ['Add a card to continue.', /does not say/],
    ['We need a card to verify your identity and to prevent abuse.', /does not say/],
    ['Verify Payment Method', /does not say/],
    ['Pay as you go: only pay for what you use. You won\'t be charged today.', /follow use/],
    ['You won\'t be charged until you go over the free tier.', /follow use/],
    ['Free credits: $5. Usage-based billing after your credits. No charge today.', /follow use/],
    ['Free for 14 days, then your card will be charged $20. You won\'t be charged today.', /trial|recurring|follow use|charges/],
    ['Your card will be charged automatically when your balance runs low (auto top-up).', /follow use/],
  ])('refuses "%s"', (text, why) => {
    const terms = chargeTerms(text);
    expect(terms.allowed).toBe(false);
    expect(terms.why).toMatch(why);
  });
});

describe('the standing rule', () => {
  it('is off until set; the page\'s words never approve a card, they only rule one out', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'clikcode-card-rule-'));
    try {
      expect(await cardRule(dir)).toBe('off');
      await setCardRule(dir, 'usage-only');
      expect(await cardRule(dir)).toBe('usage-only');
      await recordCardUse(dir, { at: '2026-11-16T12:00:00.000Z', host: 'a.example', card: 'Visa', why: 'approved by the user' });
      expect(await cardUses(dir)).toEqual([{ at: '2026-11-16T12:00:00.000Z', host: 'a.example', card: 'Visa', why: 'approved by the user' }]);
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
});
