import { runVendorCliAttempt } from '../turn/vendor-cli-attempt.js';
import type { NativeTurnResult } from '../harness/protocol/turn-result.js';
import { createAcpPrompt } from './prompt.js';

type CliTurn = Omit<Parameters<typeof runVendorCliAttempt>[0], 'turnText' | 'signal'>;
export function createCliAcpPrompt(turn: CliTurn) {
  return createAcpPrompt<NativeTurnResult>(
    (turnText, signal) => runVendorCliAttempt({ ...turn, turnText, signal }),
  );
}
