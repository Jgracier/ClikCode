/**
 * The user's own model, started by choosing it in a chat, followed from that moment: the chat's status row says how the start
 * is going (finding a server, downloading so much, loading) until the model is up or its start ends, with no message needed.
 * A message sent meanwhile waits for the model in its own turn (agent/turn-model-step.ts), which shows the same reading.
 *
 * Only a start this window asked for is followed: the status is read through the Gateway's wake, so following a model nobody
 * asked to start would start it.
 */
import { elapsedWords, startingModelPhase } from '../../../agent/starting-model-phase.js';
import { quiet } from '../../../runtime/lifecycle-log.js';
import { ownModelStatus, wakeModelGone, type OwnModelStart, type OwnModelStatus } from './own-models.js';

export const START_FOLLOW_EVERY_MS = 5_000;

/** What a chat shows about its model's start: `text` while it starts; `ended` once, when it is up or its start failed. */
export type OwnModelStartEvent =
  | { sessionId: string; text: string }
  | { sessionId: string; ended: { ok: true; text: string } | { ok: false; text: string } };

type Follow = { model: string; since: number; start?: OwnModelStart; polledAt: number; timer?: ReturnType<typeof setTimeout> };
const follows = new Map<string, Follow>();
const listeners = new Set<(event: OwnModelStartEvent) => void>();
let read: (model: string) => Promise<OwnModelStatus> = (model) => ownModelStatus(model, { timeoutMs: 4000 });

function say(event: OwnModelStartEvent): void { for (const listener of listeners) listener(event); }

function show(sessionId: string, follow: Follow): void {
  say({ sessionId, text: startingModelPhase(Date.now() - follow.since, follow.start, Date.now() - follow.polledAt) });
}

function schedule(sessionId: string, follow: Follow): void {
  follow.timer = setTimeout(() => { void poll(sessionId, follow); }, START_FOLLOW_EVERY_MS);
  follow.timer.unref?.();
}

async function poll(sessionId: string, follow: Follow): Promise<void> {
  let status: OwnModelStatus | undefined;
  try { status = await read(follow.model); } catch (error) {
    quiet('gateway/own-model-starts')(error);
    // The Gateway no longer knows this model (deleted, or released outright): following it further
    // only manufactures one 404 wake every poll, forever. End the follow, once, with what happened.
    if (wakeModelGone(error) && follows.get(sessionId) === follow) {
      follows.delete(sessionId);
      say({ sessionId, ended: { ok: false, text: `${follow.model} is not one of your models any more. Start it again from Hosted AI.` } });
      return;
    }
  }
  // Replaced or stopped while the reading was on its way.
  if (follows.get(sessionId) !== follow) return;
  if (status?.state === 'running') {
    follows.delete(sessionId);
    say({ sessionId, ended: { ok: true, text: `Model ready · started in ${elapsedWords(Date.now() - follow.since)}` } });
    return;
  }
  if (status?.state === 'failed') {
    follows.delete(sessionId);
    say({ sessionId, ended: { ok: false, text: `${follow.model} could not start. ${status.detail ?? 'Retry it from Hosted AI.'}` } });
    return;
  }
  if (status?.state === 'stopped') {
    follows.delete(sessionId);
    say({ sessionId, ended: { ok: false, text: `${follow.model} was stopped. ${status.detail ?? 'Start it again from Hosted AI.'}` } });
    return;
  }
  // An unreadable status keeps the last reading: the next poll says more.
  if (status) { follow.start = status.start; follow.polledAt = Date.now(); }
  show(sessionId, follow);
  schedule(sessionId, follow);
}

/** Follow the start of `model`, which this chat has just started: `first` is the reading that start returned. */
export function followOwnModelStart(sessionId: string, model: string, first?: OwnModelStart): void {
  stopFollowingOwnModelStart(sessionId);
  const follow: Follow = { model, since: Date.now(), ...(first ? { start: first } : {}), polledAt: Date.now() };
  follows.set(sessionId, follow);
  show(sessionId, follow);
  schedule(sessionId, follow);
}

/** The chat moved off the model (another model, or Stop): its start is no longer this chat's to show. */
export function stopFollowingOwnModelStart(sessionId: string): void {
  const follow = follows.get(sessionId);
  if (!follow) return;
  clearTimeout(follow.timer);
  follows.delete(sessionId);
  say({ sessionId, ended: { ok: true, text: '' } });
}

/** Hear every followed start; returns what stops hearing. */
export function onOwnModelStart(listener: (event: OwnModelStartEvent) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Tests: read the status through `reader` instead of the Gateway; returns what restores it. */
export function readOwnModelStartsWith(reader: (model: string) => Promise<OwnModelStatus>): () => void {
  const before = read;
  read = reader;
  return () => { read = before; for (const sessionId of [...follows.keys()]) stopFollowingOwnModelStart(sessionId); };
}
