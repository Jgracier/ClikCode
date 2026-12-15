/** Try to attach to a session's worker again, a bounded number of times with a wait between tries.
 *
 * Two callers need the same dance when a connection ends with no word from the worker -- a send
 * following its turn (scripted-send.ts) and a bridge taking a prompt to the worker that replaces a
 * retiring one (bridge-turns.ts). Each keeps its own waits and its own idea of what to do with the
 * answer; only the retrying lives here. `attach` returning undefined means no worker answered this
 * time. Stops early as soon as `stop()` says the caller no longer needs it.
 */
export async function reattachWorker<T>(
  attach: () => Promise<T | undefined>,
  options: { waits: readonly number[]; sleep: (ms: number) => Promise<void>; stop?: () => boolean },
): Promise<T | undefined> {
  for (const wait of options.waits) {
    const attached = await attach();
    if (attached !== undefined) return attached;
    if (options.stop?.()) return undefined;
    await options.sleep(wait);
    if (options.stop?.()) return undefined;
  }
  return attach();
}
