/** The key a ClikDeploy canvas turn handed this chat (chat-clikdeploy-key.ts) lives as long as the turn that uses it, and no longer.
 *
 * ClikDeploy mints it on a short lease (clikdeploy lib/auth/turn-key-lease.ts) and renews it while its own request is attached to the
 * turn; past 15 minutes it lets go and the turn runs on here. So the turn holds it: while it runs the lease is renewed, and when it ends
 * the key is ended on the platform and forgotten here. The chat's next turn then has no handed key unless the canvas hands a new one,
 * and a turn the person typed on this machine runs as this machine's own sign-in, as it should.
 *
 * Read the key once, at the start: the turn holds THAT key. A newer one written meanwhile (the canvas opening the chat for its next
 * message) is the next turn's, and is left alone. */
import { lifecycle } from '../../runtime/lifecycle-log.js';
import { chatClikDeployKeyAgeMs, forgetChatClikDeployKey, readChatClikDeployKey } from './chat-clikdeploy-key.js';

/** Three renewals fit in the platform's 15-minute lease: one missed renewal never ends a live turn's key. */
export const TURN_KEY_RENEW_EVERY_MS = 5 * 60_000;

export interface HeldTurnKey { release(): Promise<void> }

type Fetch = typeof fetch;

/** A handed key nobody held for this long is dead: the platform renews it at most while its request is attached (15 minutes), then its
 * 15-minute lease runs out, and only a turn holding it renews it after that (and forgets it when it ends). One left from before turns
 * held their keys (or from a crash) is forgotten instead of being the next turn's only key. */
export const UNHELD_KEY_DEAD_MS = 30 * 60_000;

export function holdChatTurnKey(sessionId: string, options: { fetch?: Fetch; everyMs?: number } = {}): HeldTurnKey {
  if ((chatClikDeployKeyAgeMs(sessionId) ?? 0) > UNHELD_KEY_DEAD_MS) forgetChatClikDeployKey(sessionId);
  const held = readChatClikDeployKey(sessionId);
  if (!held) return { release: async () => undefined };
  const call = options.fetch ?? fetch;
  const ask = (method: 'POST' | 'DELETE') => call(`${held.url}/api/assistant/turn-key`, {
    method, headers: { authorization: `Bearer ${held.key}` }, signal: AbortSignal.timeout(15_000),
  });
  let ended = false;
  const timer = setInterval(() => {
    void ask('POST').then((response) => {
      // Ended or refused (an older platform without the lease, a key it no longer knows): nothing renews it, and the turn's calls say so.
      if (!response.ok) { ended = true; clearInterval(timer); lifecycle('clikdeploy.turn-key.renew-refused', { status: response.status }); }
    }, (error: unknown) => {
      // fail-open-ok: the platform was not reached; the next tick tries again inside the same lease.
      lifecycle('clikdeploy.turn-key.renew-failed', { message: error instanceof Error ? error.message : String(error) });
    });
  }, options.everyMs ?? TURN_KEY_RENEW_EVERY_MS);
  timer.unref?.();
  return {
    async release() {
      clearInterval(timer);
      // Only the key this turn held: a newer one is the next turn's.
      if (readChatClikDeployKey(sessionId)?.key === held.key) forgetChatClikDeployKey(sessionId);
      if (ended) return;
      // fail-open-ok: an end the platform did not hear is ended by its lease, within 15 minutes.
      await ask('DELETE').catch((error: unknown) => lifecycle('clikdeploy.turn-key.end-failed', { message: error instanceof Error ? error.message : String(error) }));
    },
  };
}
