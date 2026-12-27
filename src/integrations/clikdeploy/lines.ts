/**
 * The provider for the lines ClikDeploy attached to this agent, when this machine is signed in to ClikDeploy. It calls the two
 * platform tools `list_lines` and `read_line_inbox` (their names and answers: ClikDeploy docs/agent-lines.md) and nothing else.
 * Whether a message is taken for one waiter is the platform's claim; the stable message id comes through for it.
 */
import { clikDeploySignedIn, callPlatformTool } from './call.js';
import type { LineInfo, LineMessage, LineProvider, LineQuery } from '../../agent/computer/line-provider.js';
import { NoLineMessage } from '../../agent/computer/line-provider.js';
import { senderMatch, subjectMatches } from '../../agent/computer/mail-extract.js';
import { vendorOf } from '../../agent/computer/parking.js';
import { sleep } from '../../runtime/sleep.js';

export const CLIKDEPLOY_LINES = 'clikdeploy';
type Call = (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;

interface PlatformLine { line: string; kind: 'phone' | 'email'; account?: string; can: { receiveText?: boolean; receiveEmail?: boolean } }
interface PlatformMessage { kind: 'email' | 'text'; at: number; from: string; to?: string; id?: string; account?: string; subject?: string; code?: string; links?: string[]; text?: string }
/** `read_line_inbox` waits at most this long in one call. */
const PLATFORM_WAIT_S = 45;

/** The answer as the object it is, whether or not the platform wraps it in `data`. */
const body = (answer: unknown): Record<string, unknown> => {
  const object = (answer && typeof answer === 'object' ? answer : {}) as Record<string, unknown>;
  return object.data && typeof object.data === 'object' ? object.data as Record<string, unknown> : object;
};

const messageOf = (m: PlatformMessage): LineMessage => ({
  id: m.id ?? `${m.account ?? m.to ?? ''}:${m.at}:${m.from}`, provider: CLIKDEPLOY_LINES, kind: m.kind, at: m.at, from: m.from, mailbox: m.account ?? m.to ?? '',
  subject: m.subject ?? '', text: m.text ?? '', links: m.links ?? [], ...(m.links?.length ? { anchors: m.links.map(href => ({ href, text: '' })) } : {}), ...(m.code ? { code: m.code } : {}),
});

export function clikDeployLineProvider(options: { call?: Call; signedIn?: () => boolean; now?: () => number } = {}): LineProvider {
  const call = options.call ?? callPlatformTool;
  const signedIn = options.signedIn ?? clikDeploySignedIn;
  const now = options.now ?? Date.now;
  return {
    id: CLIKDEPLOY_LINES,

    async lines() {
      if (!signedIn()) return [];
      const held = (body(await call('list_lines', {})).lines ?? []) as PlatformLine[];
      return held.flatMap((l): LineInfo[] => [
        ...(l.can.receiveEmail ? [{ provider: CLIKDEPLOY_LINES, kind: 'email' as const, line: l.line, ...(l.account ? { account: l.account } : {}) }] : []),
        ...(l.can.receiveText ? [{ provider: CLIKDEPLOY_LINES, kind: 'text' as const, line: l.line, ...(l.account ? { account: l.account } : {}) }] : []),
      ]);
    },

    async read(_env, query: LineQuery) {
      const deadline = now() + (query.waitMs ?? 90_000);
      const since = query.since ?? now() - 15 * 60_000;
      const names = query.site ? [vendorOf(query.site), ...(query.brands ?? [])] : [];
      const sender = query.from ?? (query.site ? vendorOf(query.site) : undefined);
      for (;;) {
        query.signal?.throwIfAborted();
        const left = deadline - now();
        const minutes = Math.min(Math.max(Math.ceil((now() - since) / 60_000) + 1, 1), 1440);
        const answer = body(await call('read_line_inbox', {
          ...(query.address ? { line: query.address } : {}), ...(sender ? { from: sender } : {}),
          ...(query.want === 'code' || query.want === 'link' ? { waitFor: query.want } : {}),
          waitSeconds: query.want === 'code' || query.want === 'link' ? Math.min(PLATFORM_WAIT_S, Math.max(0, Math.floor(left / 1000))) : 0, minutes,
        }, query.signal));
        let found = ((answer.messages ?? []) as PlatformMessage[]).filter(m => m.kind === query.kind && m.at >= since).map(messageOf)
          .filter(m => subjectMatches(m.subject, query.subject) && (!query.accept || query.accept(m)));
        if (names.length) {
          // The vendor must be the sender, as everywhere: its best-fitting tier only.
          const scored = found.map(m => ({ m, ...senderMatch(m, names, { widen: found.length === 1 }) })).filter(item => item.tier > 0);
          const best = Math.min(...scored.map(item => item.tier), 9);
          found = scored.filter(item => item.tier === best).map(item => item.m);
        }
        const newest = found.sort((a, b) => b.at - a.at)[0];
        if (newest) return newest;
        if (deadline - now() <= 0) throw new NoLineMessage(`No ${query.kind === 'email' ? 'email' : 'text'} matched${sender ? ` from ${sender}` : ''} on the lines ClikDeploy attached.`);
        await sleep(Math.min(query.pollMs ?? 3_000, Math.max(1, deadline - now())), query.signal);
      }
    },
  };
}
