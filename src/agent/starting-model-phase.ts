/** How the status line words a wait and the start of the user's own model on its GPU. */
import type { OwnModelStart } from '../platform/gateway.js';
import { FINDING_SERVER_PHASE, STARTING_MODEL_PHASE } from '../harness/protocol/turn-pace.js';

/** "4 s", "1 min 20 s", "6 min": how long a wait has taken, as the status line says it. */
export function elapsedWords(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return s % 60 && m < 10 ? `${m} min ${s % 60} s` : `${m} min`;
}

const gigabytes = (bytes: number): string => (bytes < 10e9 ? (bytes / 1e9).toFixed(1) : String(Math.round(bytes / 1e9)));

/**
 * The status while the user's own model starts on its GPU: the spinner beside it is the turn's own. First it is looking for
 * a machine ("Finding an available server"), then starting the model on the one it got ("Starting model"): how much of it has
 * been downloaded or that it is loading, as the machine reports it, else what is left of the usual start where it landed. `sincePollMs` carries the countdown between two readings.
 */
export function startingModelPhase(elapsedMs: number, start?: OwnModelStart, sincePollMs = 0): string {
  const waited = elapsedMs < 1000 ? '' : ` · ${elapsedWords(elapsedMs)}`;
  if (start?.phase === 'finding-server') return `${FINDING_SERVER_PHASE}${waited}`;
  if (start?.phase === 'starting-model') {
    const took = elapsedWords(start.elapsedS * 1000 + sincePollMs);
    // What its machine reports is worth more than a guess at the time left.
    if (start.step === 'downloading') return `${STARTING_MODEL_PHASE} · downloading ${gigabytes(start.downloadedBytes ?? 0)}${start.downloadBytes ? ` of ${gigabytes(start.downloadBytes)}` : ''} GB · ${took}`;
    if (start.step === 'loading') return `${STARTING_MODEL_PHASE} · loading onto the GPU · ${took}`;
    if (start.remainingS === undefined) return `${STARTING_MODEL_PHASE} · ${took}`;
    const left = start.remainingS - Math.round(sincePollMs / 1000);
    if (start.overdue) return `${STARTING_MODEL_PHASE} · taking longer than usual · ${took}`;
    return left > 0 ? `${STARTING_MODEL_PHASE} · about ${elapsedWords(left * 1000)} left` : `${STARTING_MODEL_PHASE} · almost ready`;
  }
  return `${STARTING_MODEL_PHASE}${waited}`;
}
