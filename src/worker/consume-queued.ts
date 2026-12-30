/** Taking a queued turn out of the queue once it has failed. Left at the head,
 * the queue would hand it straight back and it would fail the same way for
 * ever, so this retries a failed write and, when it still cannot, throws:
 * the caller stops running that turn and says so. */

import { readState as readStateFile } from '../session/state/read.js';
import { writeState as writeStateFile } from '../session/state/write.js';
import { consumeSessionTurn } from '../turn/checkpoint.js';
import type { HarnessState } from '../session/model.js';
import { sleep } from '../runtime/sleep.js';

export interface QueueStateIo {
  readState: (sessionId: string) => Promise<HarnessState>;
  writeState: (state: HarnessState) => Promise<void>;
}

const fileIo: QueueStateIo = { readState: (sessionId) => readStateFile({ transcripts: [sessionId] }), writeState: (state) => writeStateFile(state) };

/** `consumed`, or `gone` when it was no longer queued. Throws the last error
 * after `attempts` failed reads or writes. */
export async function consumeQueuedTurn(
  sessionId: string, queuedTurnId: string, io: QueueStateIo = fileIo, attempts = 3, backoffMs = 100,
): Promise<'consumed' | 'gone'> {
  return await consumeQueuedTurns(sessionId, [queuedTurnId], 'started', io, attempts, backoffMs) ? 'consumed' : 'gone';
}

/** Several queued turns out in one read and one write; how many were still queued. Retries and throws as consumeQueuedTurn. */
export async function consumeQueuedTurns(
  sessionId: string, ids: readonly string[], reason: string, io: QueueStateIo = fileIo, attempts = 3, backoffMs = 100,
): Promise<number> {
  if (!ids.length) return 0;
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const state = await io.readState(sessionId);
      const found = state.sessions.find((item) => item.id === sessionId);
      const taken = found ? ids.filter((id) => consumeSessionTurn(found, id, reason)).length : 0;
      if (taken) await io.writeState(state);
      return taken;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await sleep(backoffMs * attempt);
    }
  }
  throw lastError;
}
