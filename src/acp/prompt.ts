import { isTurnCancelled } from '../agent/cancellation.js';
import { AcpError, promptText } from './stdio.js';

type PromptResult<T> = { stopReason: 'cancelled' } | { stopReason: 'end_turn'; result: T };

/** A prompt lifecycle shared by local ACP adapters. In-process callers can
 * keep native callbacks for features such as compaction and steering. */
export function createAcpPrompt<T>(execute: (text: string, signal: AbortSignal) => Promise<T>) {
  let active: AbortController | undefined;
  return {
    cancel(): void { active?.abort(); },
    async prompt(content: unknown, signal?: AbortSignal): Promise<PromptResult<T>> {
      if (active) throw new AcpError(-32600, 'Session already has an active prompt');
      const text = promptText(content, true);
      active = new AbortController();
      const cancellation = signal ? AbortSignal.any([active.signal, signal]) : active.signal;
      try {
        if (cancellation.aborted) return { stopReason: 'cancelled' };
        const result = await execute(text, cancellation);
        return cancellation.aborted ? { stopReason: 'cancelled' } : { stopReason: 'end_turn', result };
      } catch (error) {
        if (cancellation.aborted || isTurnCancelled(error)) return { stopReason: 'cancelled' };
        throw error;
      } finally {
        active = undefined;
      }
    },
  };
}
