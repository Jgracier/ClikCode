import { isTurnCancelled } from '../agent/cancellation.js';
import { AcpError, promptText } from './stdio.js';

export type PromptResult<T> = { stopReason: 'cancelled' } | { stopReason: 'end_turn'; result: T };

export type AcpPromptParams = {
  sessionId: string;
  prompt: readonly { type: string; [key: string]: unknown }[];
};

/** Send one ACP prompt. The request function is a JSON-RPC peer for native
 * agents and the local endpoint for adapters running in the worker. */
export function requestAcpPrompt<T>(
  request: (method: 'session/prompt', params: AcpPromptParams) => Promise<T>,
  sessionId: string,
  prompt: AcpPromptParams['prompt'],
): Promise<T> {
  return request('session/prompt', { sessionId, prompt });
}

export function createAcpPrompt<T>(
  sessionId: string,
  execute: (text: string, signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
) {
  let active: AbortController | undefined;
  return {
    async request(method: string, params: AcpPromptParams): Promise<PromptResult<T>> {
      if (method !== 'session/prompt') throw new AcpError(-32601, 'Method not supported');
      if (params.sessionId !== sessionId) throw new AcpError(-32002, 'Unknown session');
      if (active) throw new AcpError(-32600, 'Session already has an active prompt');
      const text = promptText(params.prompt, true);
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
