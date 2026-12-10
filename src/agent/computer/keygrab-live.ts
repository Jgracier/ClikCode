/** The real port of keygrab: ClikCode's hidden browser through the `browser_use` tool (so its recorder saves the recipe as the actions
 * succeed) and a plain look at the page for what it shows. Nothing here prints or logs a key: capture is the tool's own unseen capture. */
import { check, quiet, swallowed } from '../../runtime/lifecycle-log.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from 'playwright-core';
import type { DriveOutcome, KeygrabDelivery } from './keygrab-types.js';
import { siteOf, type KeyControl, type KeyView, type KeygrabPort } from './keygrab.js';
export { siteOf };
import type { ParkedRecord } from './keygrab-park.js';
import { OPENS_ANOTHER_APP, PRESSABLE_SITE, withPageControls, type PageControl } from './page-controls.js';
import { scrubSecrets } from './secret-scrubber.js';

export const DEFAULT_TAB = 'keygrab';
const clean = (text: string): string => scrubSecrets(text).replace(/\s+/g, ' ').trim().slice(0, 300);

type PageView = { text: string; controls: KeyControl[]; fields: string[]; hasPassword: boolean };
/** Runs in the page (and in each frame): the visible text, what can be pressed and the visible boxes by label. */
function collectView(readControls: () => PageControl[]): PageView {
  const doc = (globalThis as unknown as { document: { body?: { innerText?: string }; querySelectorAll(s: string): ArrayLike<Record<string, unknown>> } }).document;
  type El = { closest(s: string): unknown; matches(s: string): boolean; getClientRects(): { length: number }; children: { length: number }; textContent: string | null; getAttribute(n: string): string | null; value?: string; href?: string; labels?: ArrayLike<{ textContent: string | null }>; type?: string; tagName: string };
  const norm = (t: string | null | undefined): string => (t ?? '').replace(/\s+/g, ' ').trim();
  // Open shadow roots (web-component forms) are part of the page: every query below reaches into them.
  const all = (selector: string): El[] => {
    const found: El[] = [];
    const walk = (root: { querySelectorAll(s: string): ArrayLike<unknown> }): void => {
      for (const n of Array.from(root.querySelectorAll(selector))) found.push(n as El);
      for (const host of Array.from(root.querySelectorAll('*')) as unknown as Array<{ shadowRoot?: { querySelectorAll(s: string): ArrayLike<unknown> } | null }>) if (host.shadowRoot) walk(host.shadowRoot);
    };
    walk(doc as unknown as { querySelectorAll(s: string): ArrayLike<unknown> });
    return found;
  };
  const controls: KeyControl[] = readControls();
  const fields: string[] = [];
  let hasPassword = false;
  for (const n of all('input, textarea')) {
    if (!n.getClientRects().length || /^(hidden|checkbox|radio|submit|button|file|image)$/.test(n.type ?? '')) continue;
    if (n.type === 'password') hasPassword = true;
    const name = norm(n.getAttribute('aria-label')) || norm(n.labels?.[0]?.textContent) || norm(n.getAttribute('placeholder'));
    if (name && !fields.includes(name)) fields.push(name);
  }
  // innerText stops at a shadow root: add the text of each one.
  let text = doc.body?.innerText ?? '';
  for (const host of Array.from(doc.querySelectorAll('*')).slice(0, 4000) as unknown as Array<{ shadowRoot?: { children: ArrayLike<{ tagName: string; innerText?: string }> } | null }>) {
    if (host.shadowRoot) for (const child of Array.from(host.shadowRoot.children)) if (!/^(STYLE|SCRIPT|LINK)$/.test(child.tagName) && child.innerText) text += `\n${child.innerText}`;
  }
  return { text: text.slice(0, 6000), controls, fields, hasPassword };
}

/** collectView with the shared control reader in front of it, as one page function. */
const VIEW_SOURCE = withPageControls(collectView, { pressable: PRESSABLE_SITE, otherApp: OPENS_ANOTHER_APP.source, cap: 2500, shadow: true, detail: true });

/** Frames that are the page's own forms and widgets (a sign-up form, a sign-in button) are read; captcha challenges, ads and trackers are not. */
const SKIP_FRAME = /recaptcha|hcaptcha|challenges\.cloudflare|turnstile|arkoselabs|funcaptcha|doubleclick|googletagmanager|googlesyndication|facebook\.com\/tr|youtube\.com|vimeo\.com|google\.com\/maps|stripe\.com\/(?:v3|elements-inner-(?:fraud|controller))|intercom|crisp\.chat|hotjar|clarity\.ms/i;
const MAX_FRAMES = 6;

/** What the page shows: its text, what can be pressed (with the address of a link), and the visible boxes by their label. The visible
 * controls and text of iframes (same-origin or not) are read too, so a sign-up form inside a frame is seen like any other. */
export async function lookAt(page: Page): Promise<KeyView> {
  // A page that cannot be read (mid-navigation) is looked at again, then the error stands: an empty view reads as a page with nothing
  // on it, and keygrab would decide (no key page, nothing to press) on a page it never saw.
  let read0 = await check('agent/computer/keygrab-live', page.evaluate<PageView>(VIEW_SOURCE));
  for (let tries = 1; !read0.known && tries < 3 && !page.isClosed(); tries++) {
    await page.waitForTimeout(500).catch(quiet('agent/computer/keygrab-live'));
    read0 = await check('agent/computer/keygrab-live', page.evaluate<PageView>(VIEW_SOURCE));
  }
  if (!read0.known) throw new Error(`The page could not be read (${read0.reason.slice(0, 160)}).`);
  const seen = read0.value;
  const controls = [...seen.controls];
  const fields = [...seen.fields];
  let text = seen.text, hasPassword = seen.hasPassword;
  let read = 0;
  for (const frame of page.frames()) {
    if (frame === page.mainFrame() || read >= MAX_FRAMES) continue;
    const src = frame.url();
    if (!src || src === 'about:blank' || SKIP_FRAME.test(src)) continue;
    try {
      const element = await frame.frameElement();
      const box = await element.boundingBox();
      if (!box || box.width < 40 || box.height < 24) continue;
      const inside = await Promise.race([frame.evaluate<PageView>(VIEW_SOURCE), new Promise<undefined>(resolve => setTimeout(() => resolve(undefined), 3_000))]);
      if (!inside) continue;
      read++;
      const have = new Set(controls.map(c => `${c.leaf ? 'l' : 'p'}|${c.name}`));
      for (const c of inside.controls) if (!have.has(`${c.leaf ? 'l' : 'p'}|${c.name}`)) controls.push({ ...c, frame: true });
      for (const f of inside.fields) if (!fields.includes(f)) fields.push(f);
      if (inside.hasPassword) hasPassword = true;
      if (inside.text.trim()) text = `${text}\n${inside.text}`.slice(0, 8000);
    } catch { /* fail-open-ok: a frame that went away or cannot be read is skipped */ }
  }
  // Whether a human check is in the way is the solver's own answer (every family it knows), not a second guess here.
  const humanCheck = await (await import('./human-check.js')).detectHumanCheck(page).catch(quiet('agent/computer/keygrab-live'));
  const untickedTerms = hasPassword ? (await page.evaluate<TermsBox>(UNTICKED_TERMS_FIND).catch(quiet('agent/computer/keygrab-live')))?.text : undefined;
  return { url: page.url(), text, controls, fields, hasPassword, ...(humanCheck ? { captchaFrame: true } : {}), ...(untickedTerms ? { untickedTerms } : {}) };
}

/** The first visible, unticked checkbox that speaks of terms or privacy (or a required one with no label): its index among the page's
 * checkboxes and its label, else null. */
const TERMS_BOXES = 'input[type="checkbox"],[role="checkbox"]';
const UNTICKED_TERMS_FIND = `(() => {
  const TERMS = /terms|privacy|condicion|politica|terminos|acepto|agree|accept|termos|aceito|conditions|accepte|datenschutz|agb|akzept|termini|accetto/i;
  const label = el => ((el.labels && el.labels[0] && el.labels[0].textContent) || el.getAttribute('aria-label') || (el.closest('label') && el.closest('label').textContent) || (el.parentElement && el.parentElement.textContent) || '').replace(/\\s+/g, ' ').trim();
  const all = Array.from(document.querySelectorAll(${JSON.stringify(TERMS_BOXES)}));
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    const ticked = el.tagName === 'INPUT' ? el.checked : el.getAttribute('aria-checked') === 'true';
    if (ticked) continue;
    const box = el.getBoundingClientRect(), near = el.parentElement ? el.parentElement.getBoundingClientRect() : box;
    if (!(box.width || near.width)) continue;
    const text = label(el).slice(0, 200);
    if (TERMS.test(text + ' ' + (el.name || '')) || (el.required && !text)) return { i, text: text || el.name || 'a required checkbox' };
  }
  return null;
})()`;
type TermsBox = { i: number; text: string } | null;

/** Ticks the page's unticked terms box (a free sign-up's "I agree to the Terms": the user's standing yes, 2026-12-01). True when it is
 * ticked afterwards. */
export async function tickTermsBox(page: Page): Promise<boolean> {
  const found = await page.evaluate<TermsBox>(UNTICKED_TERMS_FIND).catch(quiet('agent/computer/keygrab-live'));
  if (!found) return false;
  const box = page.locator(TERMS_BOXES).nth(found.i);
  // A styled checkbox hides its input under a label: a forced check reaches the input itself; a role=checkbox is clicked.
  await (await box.evaluate(el => el.tagName === 'INPUT') ? box.check({ force: true, timeout: 3_000 }) : box.click({ force: true, timeout: 3_000 })).catch(quiet('agent/computer/keygrab-live'));
  const after = await page.evaluate<TermsBox>(UNTICKED_TERMS_FIND).catch(quiet('agent/computer/keygrab-live'));
  return !after || after.i !== found.i;
}

interface LiveKeygrabOptions { stateDir: string; id: string; /** Where the key goes and what it is named. */ delivery?: KeygrabDelivery; signal?: AbortSignal; screenshotDir?: () => Promise<string>; /** The named tab this run works in (default 'keygrab'). */ tab?: string; /** Leave the browser connection open when done: other vendors' tabs share it. */ keepBrowser?: boolean }

export async function liveKeygrabPort(options: LiveKeygrabOptions): Promise<KeygrabPort> {
  const { computerWebTool } = await import('../tools/computer-web.js');
  const { computerPage } = await import('./browser.js');
  const { profileEmail } = await import('./profiles.js');
  const ctx = { stateDir: options.stateDir, ...(options.signal ? { signal: options.signal } : {}) } as Parameters<typeof computerWebTool.run>[1];
  // A call that never comes back (a sign-in waiting for something that will not happen) must not eat the vendor's whole budget: each call has its own limit.
  const run = async (args: Record<string, unknown>, ms = args.action === 'login' || args.action === 'read_email_code' || args.action === 'open_email_link' ? 120_000 : 60_000): Promise<{ output: string; isError?: boolean }> => {
    const timeout = AbortSignal.timeout(ms);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<{ output: string; isError: boolean }>(resolve => { timer = setTimeout(() => resolve({ output: `${String(args.action)} did not finish within ${Math.round(ms / 1000)}s`, isError: true }), ms + 2_000); });
    try { return await Promise.race([computerWebTool.run({ tab: options.tab ?? DEFAULT_TAB, ...args } as never, { ...ctx, signal }), late]); }
    finally { if (timer) clearTimeout(timer); }
  };
  const page = (): Promise<Page> => computerPage(options.stateDir, options.tab ?? DEFAULT_TAB);
  const shots = options.screenshotDir ?? (() => mkdtemp(join(tmpdir(), 'clikcode-keygrab-shots-')));
  const failed = (r: { output: string; isError?: boolean }): string | undefined => r.isError ? clean(r.output) : undefined;
  return {
    open: async url => failed(await run({ action: 'open', url })),
    look: async () => lookAt(await page()),
    click: async name => failed(await run({ action: 'click', target: name })),
    tickTerms: async () => tickTermsBox(await page()),
    press: async key => failed(await run({ action: 'press', key })),
    fill: async (name, text) => failed(await run({ action: 'fill', target: name, ...(text !== undefined ? { text } : {}) })),
    login: async () => { const r = await run({ action: 'login' }); return { ok: !r.isError, message: clean(r.output.split('\n')[0] ?? '') }; },
    cardAllowed: async (pageText: string) => (await (await import('./card-rule.js')).ruleAllowsCard(options.stateDir, pageText)).allowed,
    authenticatorCode: async () => {
      const { vendorMfaAccounts, vendorMfaAccountFor, vendorMfaCode } = await import('./secret-destinations.js');
      const account = vendorMfaAccountFor((await page()).url(), await vendorMfaAccounts());
      if (!account) return undefined;
      const code = await vendorMfaCode(account);
      return 'error' in code ? undefined : code.code;
    },
    emailCode: async () => {
      for (const subject of ['verification', 'code', 'confirm']) {
        const r = await run({ action: 'read_email_code', subject, seconds: 45 });
        const code = r.isError ? undefined : /Code:\s*([A-Za-z0-9-]{4,10})\b/.exec(r.output)?.[1];
        if (code) return code;
      }
      return undefined;
    },
    businessEmail: async () => {
      const { emailStatus } = await import('./email-api.js');
      const free = /@(?:gmail|googlemail|yahoo|ymail|outlook|hotmail|live|msn|icloud|me|mac|aol|proton(?:mail)?|gmx|mail|yandex|zoho)\./i;
      return (await emailStatus(options.stateDir)).mailboxes.map(m => m.email).find(address => !free.test(address));
    },
    smsCode: async (since: number) => {
      const { smsSource, twilioSms, waitForTextedCode } = await import('./sms-code.js');
      if (!await smsSource(options.stateDir) && !await twilioSms(options.stateDir)) return undefined;
      // The text must name this vendor: two keygrabs on the one sign-up number must not take each other's codes.
      const found = await waitForTextedCode(options.stateDir, { since, seconds: 90, site: (await page()).url(), ...(options.signal ? { signal: options.signal } : {}) });
      return 'error' in found ? undefined : found.code;
    },
    resetLink: async () => {
      for (const subject of ['password', 'reset']) if (!(await run({ action: 'open_email_link', subject, seconds: 60 })).isError) return true;
      return false;
    },
    emailLink: async () => {
      for (const subject of ['verify', 'confirm', 'welcome']) if (!(await run({ action: 'open_email_link', subject, seconds: 45 })).isError) return true;
      return false;
    },
    capture: async target => {
      const sendTo = options.delivery?.sendTo;
      const r = await run({ action: 'capture_secret', ...(target ? { target } : {}), secret_name: options.delivery?.secretName ?? `${options.id}/key`, vendor: options.id, ...(sendTo?.length ? { send_to: sendTo } : {}) });
      return { ok: !r.isError, message: clean(r.output) };
    },
    probe: async url => {
      try {
        const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(8_000), headers: { 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124 Safari/537.36', accept: 'text/html,application/xhtml+xml' } });
        const type = res.headers.get('content-type') ?? '';
        await res.body?.cancel().catch(quiet('agent/computer/keygrab-live'));
        return { html: /html/i.test(type), status: res.status, url: res.url || url };
      } catch { return undefined; } // fallback-ok: unknown: undefined is "could not be reached"
    },
    humanCheck: async () => {
      const { captchaSolvingAllowed } = await import('./settings.js');
      const { passHumanCheck } = await import('./human-check.js');
      return passHumanCheck(await page(), { stateDir: options.stateDir, solve: await captchaSolvingAllowed(options.stateDir), ...(options.signal ? { signal: options.signal } : {}) });
    },
    screenshot: async () => {
      try { const p = await page(); if (p.isClosed()) return undefined; const path = join(await shots(), `${options.id}.png`); await p.screenshot({ path, timeout: 10_000 }); return path; } catch { return undefined; } // fallback-ok: display: a stop without a picture
    },
    profileEmail: async () => (await profileEmail(options.stateDir)),
  };
}

interface KeygrabBudget { maxMs: number; alternates?: string[]; maxSteps?: number; /** A resumed run: the tab is already attached; carry on with what the parked record knew. */ resume?: ParkedRecord }

/** The `keygrab` driver method: runs the policy, then says whether a recipe was recorded for the host. A run that cannot finish leaves its
 * hidden tab open on the last page (parked, with a record of the trail) so `clikcode computer keygrab-resume <name>` can carry on from there. */
export async function liveKeygrab(options: { stateDir: string; signal?: AbortSignal; screenshotDir?: () => Promise<string>; tab?: string; keepBrowser?: boolean; delivery?: KeygrabDelivery }, id: string, url: string, budget: KeygrabBudget): Promise<DriveOutcome> {
  const [{ runKeygrab }, { listRecipes }, browser, recorder, park] = await Promise.all([import('./keygrab.js'), import('./signup-recipes.js'), import('./browser.js'), import('./recipe-recorder.js'), import('./keygrab-park.js')]);
  const { closeComputerPage, releaseComputerBrowser } = browser;
  // Recipes that cannot be listed are unknown: not "none" (every host would read as newly recorded), so the note does not say.
  const stamp = async (): Promise<string | undefined> => {
    const recipes = await check('agent/computer/keygrab-live', listRecipes(options.stateDir));
    return recipes.known ? recipes.value.map(r => `${r.host}:${r.loginRoute}:${r.verifiedAt}`).sort().join('|') : undefined;
  };
  /** The hosts whose recipe changed between two stamps (the key page is often on another host than the vendor's front page). */
  const changed = (a: string, b: string): string[] => b.split('|').filter(x => x && !a.split('|').includes(x)).map(x => x.split(':')[0]!);
  const before = await stamp();
  const TAB = options.tab ?? DEFAULT_TAB;
  const journalKey = `${options.stateDir}#${TAB}`;
  let parked = false;
  try {
    const marker = park.markerFor(id);
    // The user finished this vendor's check on the handoff desk: carry on in that same tab, from where the last run stopped.
    if (!budget.resume) {
      const desk = await import('./handoff-desk-store.js');
      const finished = (await desk.listDeskItems(options.stateDir)).filter(item => item.resume === id && item.status !== 'waiting');
      if (finished.some(item => item.status === 'done')) {
        const record = await park.loadParked(options.stateDir, id);
        if (record && await browser.reattachParkedPage(options.stateDir, TAB, marker)) {
          if (record.journal) recorder.importJournal(journalKey, record.journal);
          budget = { ...budget, resume: record };
        }
      }
      for (const item of finished) await desk.removeDeskItem(options.stateDir, item.id);
    }
    // A resumed run delivers where the first run was asked to, unless this caller says otherwise.
    const delivery = options.delivery ?? budget.resume?.delivery;
    const port = await liveKeygrabPort({ ...options, id, ...(delivery ? { delivery } : {}) });
    const knownKeyPages = await knownKeyPagesFor(options.stateDir, [url, ...(budget.alternates ?? [])]);
    const { computerTunable } = await import('./settings.js');
    const log = await computerTunable(options.stateDir, 'keygrabLog') ? (line: string): void => void process.stderr.write(`${line}\n`) : undefined;
    const done = await runKeygrab(port, {
      id, url, ...(log ? { log } : {}), ...(delivery?.keyName ? { keyName: delivery.keyName } : {}), maxMs: budget.maxMs, ...(knownKeyPages.length ? { knownKeyPages } : {}), ...(budget.maxSteps ? { maxSteps: budget.maxSteps } : {}), ...(budget.alternates?.length ? { alternates: budget.alternates } : {}),
      ...(budget.resume ? { resume: { visited: budget.resume.visited, menus: budget.resume.menus, ...(budget.resume.signedIn ? { signedIn: true } : {}) } } : {}),
    });
    if (done.ok) {
      await park.clearParked(options.stateDir, id);
      await browser.closeParkedPage(options.stateDir, marker).catch(quiet('agent/computer/keygrab-live'));
      const after = await stamp();
      const hosts = before === undefined || after === undefined ? undefined : [...new Set(changed(before, after))];
      const recipeNote = !hosts ? 'whether a recipe was recorded is not known (the recipes could not be read)' : hosts.length ? `a recipe for ${hosts.join(', ')} was recorded` : 'no new recipe was recorded';
      return { ok: true, note: `${done.note} (${done.steps} browser actions, signed in via ${done.route}; ${recipeNote})`, actions: done.steps, recipe: !!hosts?.length, ...(done.capturedOn ? { capturedOn: done.capturedOn } : {}) };
    }
    // Not finished: keep the hidden tab where it is. A tab parked earlier for this vendor is replaced (unless it is the one being resumed).
    if (!budget.resume) await browser.closeParkedPage(options.stateDir, marker).catch(quiet('agent/computer/keygrab-live'));
    const stop = done.stop;
    const record: ParkedRecord = {
      id, marker, parkedAt: new Date().toISOString(), url: stop.url, vendorUrl: url, ...(budget.alternates?.length ? { alternates: budget.alternates } : {}),
      trail: [...(budget.resume?.trail ?? []), ...(stop.trail ?? [])].slice(-40), controls: stop.controls, visited: stop.visited ?? [], menus: stop.menus ?? [], ...((stop.signedIn || budget.resume?.signedIn) ? { signedIn: true } : {}), why: stop.message.slice(0, 300),
      ...(recorder.exportJournal(journalKey) ? { journal: recorder.exportJournal(journalKey)! } : {}),
      tab: TAB, ...(delivery ? { delivery } : {}),
    };
    // What a person can do in the page goes on the handoff desk, so the tab is one tap away and carries on by itself once they are done.
    const deskKind = stop.kind === 'captcha' ? 'captcha' as const : stop.kind === 'mfa' ? 'code' as const : stop.kind === 'password' ? 'sign-in' as const : undefined;
    if (deskKind) await browser.putTabOnDesk(options.stateDir, TAB, { label: id, kind: deskKind, note: stop.message, resume: id }).catch(quiet('agent/computer/keygrab-live'));
    parked = await browser.parkComputerPage(options.stateDir, TAB, marker);
    if (parked) {
      await park.saveParked(options.stateDir, record);
      for (const old of (await park.listParked(options.stateDir)).slice(0, -park.MAX_PARKED)) { await browser.closeParkedPage(options.stateDir, old.marker).catch(quiet('agent/computer/keygrab-live')); await park.clearParked(options.stateDir, old.id); }
    }
    return { ok: false, stop: { ...stop, vendorUrl: url, ...(parked ? { parked: true } : {}) } };
  } finally {
    if (!parked) await closeComputerPage(options.stateDir, TAB).catch(quiet('agent/computer/keygrab-live'));
    if (!options.keepBrowser) await releaseComputerBrowser(options.stateDir).catch(quiet('agent/computer/keygrab-live'));
  }
}


/** Key pages saved recipes recorded for the same site as these addresses, newest first. */
export async function knownKeyPagesFor(stateDir: string, urls: readonly string[]): Promise<string[]> {
  const sites = new Set(urls.flatMap(u => { try { return [siteOf(new URL(u).hostname)]; } catch { return []; } })); // fallback-ok: not an address: no site
  if (!sites.size) return [];
  try {
    const { listRecipes } = await import('./signup-recipes.js');
    const pages = (await listRecipes(stateDir))
      .filter(r => r.keyPage && sites.has(siteOf(r.host)) && (() => { try { return sites.has(siteOf(new URL(r.keyPage!).hostname)); } catch { return false; } })()) // fallback-ok: not an address: not this site's
      .sort((a, b) => b.verifiedAt.localeCompare(a.verifiedAt)).map(r => r.keyPage!);
    return [...new Set(pages)];
  } catch (error) { swallowed('agent/computer/keygrab-live', error); return []; } // hints only: the run looks for the key page itself
}
