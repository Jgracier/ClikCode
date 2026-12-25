/**
 * The provider for what this machine holds itself: the Gmail mailboxes consented to here (email-api.ts) and the texts of the
 * Twilio number or the Mac saved here (sms-code.ts). Just one row behind the LineProvider interface (line-provider.ts), not a special
 * case: it is read the way every other provider is. Messages taken for a waiter are kept in the file lock of email-consumed.ts.
 */
import { emailStatus, findEmail, type FoundEmail, type GoogleEndpoints } from './email-api.js';
import type { LineInfo, LineMessage, LineProvider, LineQuery } from './line-provider.js';
import { NoLineMessage } from './line-provider.js';
import { smsSource, twilioSms, waitForTextedCode } from './sms-code.js';

export const LOCAL_LINES = 'local';
const NOTHING = /^No email matched|did not finish within|^No new texted code/;

const emailOf = (mail: FoundEmail & { mailbox?: string }): LineMessage => ({
  id: mail.id, provider: LOCAL_LINES, kind: 'email', at: mail.receivedAt, from: mail.from, mailbox: mail.mailbox ?? '', subject: mail.subject,
  text: mail.text, links: mail.links, ...(mail.anchors ? { anchors: mail.anchors } : {}),
});

/** `endpoints`: Google's, unless a test stands in for them. */
export const createLocalLineProvider = (options: { endpoints?: GoogleEndpoints } = {}): LineProvider => ({
  id: LOCAL_LINES,

  async lines({ stateDir }) {
    const [mail, twilio, mac] = await Promise.all([emailStatus(stateDir), twilioSms(stateDir), smsSource(stateDir)]);
    const lines: LineInfo[] = mail.mailboxes.map(box => ({ provider: LOCAL_LINES, kind: 'email', line: box.email, account: box.email }));
    if (twilio) for (const number of [twilio.number, ...(twilio.others ?? [])]) lines.push({ provider: LOCAL_LINES, kind: 'text', line: number, account: twilio.account });
    if (mac) lines.push({ provider: LOCAL_LINES, kind: 'text', line: mac });
    return lines;
  },

  async read({ stateDir }, query: LineQuery) {
    const since = query.since ?? Date.now() - 15 * 60_000;
    if (query.kind === 'text') {
      const found = await waitForTextedCode(stateDir, {
        since, seconds: Math.ceil((query.waitMs ?? 90_000) / 1000), ...(query.from ? { from: query.from } : {}), ...(query.site ? { site: query.site } : {}), ...(query.signal ? { signal: query.signal } : {}),
      });
      if ('error' in found) throw NOTHING.test(found.error) ? new NoLineMessage(found.error) : new Error(found.error);
      return { id: `${found.from}:${found.at}:${found.code}`, provider: LOCAL_LINES, kind: 'text', at: found.at * 1000, from: found.from, mailbox: '', subject: '', text: '', links: [], code: found.code };
    }
    try {
      const mail = await findEmail(stateDir, {
        ...(query.address ? { address: query.address } : {}), ...(query.hints ? { hints: query.hints } : {}), ...(query.from ? { from: query.from } : {}),
        ...(query.subject ? { subject: query.subject } : {}), ...(query.site ? { site: query.site } : {}), ...(query.brands ? { brands: query.brands } : {}),
        since, ...(query.waitMs !== undefined ? { timeoutMs: query.waitMs } : {}), ...(query.pollMs !== undefined ? { pollMs: query.pollMs } : {}),
        ...(query.ownMs !== undefined ? { ownMs: query.ownMs } : {}), ...(query.spam ? { spam: true } : {}), ...(query.consume ? { consume: true } : {}),
        ...(query.signal ? { signal: query.signal } : {}), ...(options.endpoints ? { endpoints: options.endpoints } : {}),
        ...(query.accept ? { accept: found => query.accept!(emailOf(found)) } : {}),
      });
      return emailOf(mail);
    } catch (error) {
      throw error instanceof Error && NOTHING.test(error.message) ? new NoLineMessage(error.message) : error;
    }
  },});
