/** Try to attach to a session's worker again, a bounded number of times with a wait between tries.
 *
 * Three callers need the same dance when a connection ends with no word from the worker -- a send
 * following its turn (scripted-send.ts), a bridge taking a prompt to the worker that replaces a
 * retiring one (bridge-turns.ts), and the attach that follows a dropped window -- and each used to
 * keep its own waits: [250, 250, 250] here, [150, 300, 600, 1200, 2400] there, and a bare loop in the
 * third. A worker being replaced exits in a moment, so one doubling ladder serves all of them; each
 * caller keeps its own idea of what to do with the answer. `attach` returning undefined means no
 * worker answered this time. Stops early as soon as `stop()` says the caller no longer needs it.
 */
export const REATTACH_WAITS_MS = [150, 300, 600, 1_200, 2_400] as const;

export async function reattachWorker<T>(
  attach: () => Promise<T | undefined>,
  options: { waits?: readonly number[]; sleep: (ms: number) => Promise<void>; stop?: () => boolean },
): Promise<T | undefined> {
  const waits = options.waits ?? REATTACH_WAITS_MS;
  for (const wait of waits) {
    const attached = await attach();
    if (attached !== undefined) return attached;
    if (options.stop?.()) return undefined;
    await options.sleep(wait);
    if (options.stop?.()) return undefined;
  }
  return attach();
}

/** Sleep before the n-th try (`tryIndex` from 0), for a caller that retries a send rather than an attach.
 *  Past the ladder it keeps the last wait, so a long replacement is still waited out. */
export function reattachWaitFor(tryIndex: number): number {
  return REATTACH_WAITS_MS[Math.min(tryIndex, REATTACH_WAITS_MS.length - 1)]!;
}
