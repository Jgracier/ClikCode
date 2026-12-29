import { runVendorCliAttempt } from '../turn/vendor-cli-attempt.js';
import type { NativeTurnResult } from '../harness/protocol/turn-result.js';
import { createAcpPrompt } from './prompt.js';

type CliTurn = Omit<Parameters<typeof runVendorCliAttempt>[0], 'turnText' | 'signal'>;
export function createCliAcpPrompt(turn: CliTurn, signal?: AbortSignal) {
  return createAcpPrompt<NativeTurnResult>(
    turn.session.id,
    (turnText, signal) => runVendorCliAttempt({ ...turn, turnText, signal }),
    signal,
  );
}
