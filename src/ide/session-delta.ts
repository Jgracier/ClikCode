/** Small `session` events after the first (the `session-delta` feature).
 *
 * The bridge used to send the whole conversation -- every message -- with
 * each `session` event and each worker `snapshot` it relayed: before a turn,
 * as it started, as it ended and after. Over a pipe that is cheap; over SSH
 * to another machine a long chat is megabytes, and the turn's own events
 * queued behind them (a typed prompt drawn seconds late).
 *
 * A client that names `session-delta` in `open` is sent the conversation
 * whole once (on open, on a switch to another chat, after anything that was
 * not an append), and from then on only what it lacks: the event carries
 * `messagesFrom: n`, and `session.messages` holds just the messages from
 * index n on (none, for a change of settings or name). The client keeps its
 * first n and appends those. Both ends run in order over one channel, so
 * what the bridge last sent IS what the client holds.
 *
 * A client that kept the conversation from last time says what it holds in
 * `open` (`held`, from `claimOf`): the bridge checks it against the chat and,
 * when it is the start of this one, sends only the messages after it -- coming
 * back to a chat is what changed since, not the chat again.
 *
 * Imports nothing at run time: the VS Code extension bundles this file. */
import type { HarnessSession } from '../session/model.js';
import type { IdeEvent } from './protocol.js';

type Messages = NonNullable<HarnessSession['messages']>;

/** The session an event carries the conversation in: a `session`, or a worker `snapshot` relayed. */
function sessionOf(event: IdeEvent): HarnessSession | undefined {
  if (event.type === 'session') return event.session;
  if (event.type === 'worker' && event.event.type === 'snapshot') return event.event.session;
  return undefined;
}

/** `event` with `session` in place of the one it carried, and `messagesFrom` set or removed. */
function withSession(event: IdeEvent, session: HarnessSession, messagesFrom: number | undefined): IdeEvent {
  const { messagesFrom: _dropped, messagesCut: _cut, ...rest } = event as IdeEvent & { messagesFrom?: number; messagesCut?: boolean };
  const from = messagesFrom === undefined ? {} : { messagesFrom };
  if (rest.type === 'session') return { ...rest, session, ...from };
  if (rest.type === 'worker' && rest.event.type === 'snapshot') return { ...rest, event: { ...rest.event, session }, ...from };
  return event;
}

/** A cheap fingerprint of one message (cyrb53 over its JSON). The detail of
 * its tool calls is not in it, only how many there were: a client holds older
 * messages with that detail cut down (`shape`), and the same message must
 * read the same either way. */
function fingerprint(message: Messages[number] | undefined): string {
  if (message === undefined) return '';
  const { activities, ...rest } = message;
  const text = JSON.stringify(activities?.length ? { ...rest, calls: activities.length } : rest);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${text.length}:${(h2 >>> 0).toString(36)}${(h1 >>> 0).toString(36)}`;
}

/** What a client holds of a chat: how many messages, and the first's and last's fingerprints. */
export interface HeldChat {
  sessionId: string; count: number; first: string; last: string;
  /** The generation of the chat's log there (session/store/chat-log.ts): new whenever the log is rewritten,
   * which an append is not. The client's copy is the start of the chat only while it is the same. */
  gen?: string;
}

/** What `messages` of chat `sessionId` come to, for an `open` to say what the client already has. */
function claimOf(sessionId: string, messages: Messages, gen?: string): HeldChat | undefined {
  if (!messages.length) return undefined;
  return { sessionId, count: messages.length, first: fingerprint(messages[0]), last: fingerprint(messages[messages.length - 1]), ...(gen ? { gen } : {}) };
}

/** A message as the client is sent it, by how many messages come after it (0: the newest). */
type MessageShape = (message: Messages[number], after: number) => Messages[number];

/** How the running turn is sent to a client, where it is not the conversation's messages: the journal in the session
 * (`pendingTurn`) and the calls a worker's snapshot says the turn has made (`live.activities`). The same tool calls are in
 * all three -- 1.3 MB for a turn with eight sub-agents, against 0.3 KB for a chat with nothing running. */
interface TurnShape {
  pendingTurn?: (turn: NonNullable<HarnessSession['pendingTurn']>) => NonNullable<HarnessSession['pendingTurn']>;
  liveActivities?: <A>(activities: A[]) => A[];
}

/** The bridge's half: what the client holds of the chat, and the events cut to what it lacks. */
export class SessionDeltaSender {
  private held: HeldChat | undefined;

  /** Told when the chat now holds fewer messages than this window was last sent (a compaction does this on purpose; nothing else should),
   * so a chat that lost its history on screen can be traced to the event. A callback: this file is part of the chat client's bundle, which
   * takes nothing of Node (runtime/lifecycle-log.ts is not for it). */
  constructor(private readonly shape: MessageShape = (message) => message, private readonly turn: TurnShape = {}, private readonly onShrank?: (fields: { was: number; now: number; pending: boolean }) => void) {}

  /** `event` with the running turn in it cut as `turn` says. */
  private dressed(event: IdeEvent): IdeEvent {
    const session = sessionOf(event);
    if (!session) return event;
    const live = event.type === 'worker' && event.event.type === 'snapshot' ? event.event.live : undefined;
    // Nothing running to cut: the event as it is.
    if (!(session.pendingTurn && this.turn.pendingTurn) && !(live?.activities && this.turn.liveActivities)) return event;
    const pendingTurn = session.pendingTurn && this.turn.pendingTurn ? this.turn.pendingTurn(session.pendingTurn) : session.pendingTurn;
    const next = pendingTurn === session.pendingTurn ? session : { ...session, pendingTurn };
    const dressedSession = withSession(event, next, (event as { messagesFrom?: number }).messagesFrom);
    if (dressedSession.type === 'worker' && dressedSession.event.type === 'snapshot' && dressedSession.event.live?.activities && this.turn.liveActivities) {
      const live = dressedSession.event.live;
      return { ...dressedSession, event: { ...dressedSession.event, live: { ...live, activities: this.turn.liveActivities(live.activities!) } } };
    }
    return dressedSession;
  }

  /** Only the last `n` messages of each whole event are sent (an `open` that asked for a `tail`): the event says
   * `messagesFrom` for the rest, so a viewer that wants a chat's end does not take all of a 45 MB conversation over a
   * remote link. Later events are what follows, as for any client. A later whole event (a change that was not an append:
   * a compaction, a message rewritten in place) is cut the same way, and says so (`messagesCut`): what it carries REPLACES
   * the client's copy from `messagesFrom` on, and is not joined to what the client held before it. Sending it whole had put
   * every message of a 9,000-message chat over the machine's uplink and into the viewer's page (2026-12-08). */
  private tailOf: number | undefined;
  tail(n: number): void { this.tailOf = Number.isInteger(n) && n > 0 ? n : undefined; }

  /** The client holds nothing (an `open`): the next event is whole. */
  reset(): void { this.held = undefined; this.tailOf = undefined; }

  /** The client says it holds the start of this chat (an `open`'s `held`):
   * the next event is checked against it, and is only what follows when it
   * is, whole when it is not. */
  adopt(held: HeldChat): void { this.held = held; }

  private shaped(messages: Messages, from: number): Messages {
    return messages.slice(from).map((message, index) => this.shape(message, messages.length - 1 - (from + index)));
  }

  /** `event` as this client needs it: whole the first time and after any
   * change that was not an append, its new messages only otherwise. Events
   * that carry no conversation pass as they are. */
  slim(event: IdeEvent): IdeEvent { return this.dressed(this.slimmed(event)); }

  private slimmed(event: IdeEvent): IdeEvent {
    const session = sessionOf(event);
    if (!session) return event;
    const messages = session.messages;
    // No messages field at all: sent as it is, and the next one whole.
    if (!messages) { this.held = undefined; return event; }
    const held = this.held;
    const appended = held !== undefined && held.sessionId === session.id && messages.length >= held.count
      && (held.count === 0 || (fingerprint(messages[0]) === held.first && fingerprint(messages[held.count - 1]) === held.last));
    // The same chat now holds fewer messages than this window was last sent: whatever follows replaces what it showed (a compaction
    // does this on purpose; nothing else should). Said, so a chat that lost its history on screen can be traced to the event.
    if (held?.sessionId === session.id && messages.length < held.count) {
      this.onShrank?.({ was: held.count, now: messages.length, pending: Boolean((session as { pendingTurn?: unknown }).pendingTurn) });
    }
    this.held = {
      sessionId: session.id, count: messages.length,
      first: fingerprint(messages[0]), last: fingerprint(messages[messages.length - 1]),
    };
    if (!appended && this.tailOf !== undefined) {
      const start = Math.max(0, messages.length - this.tailOf);
      const cut = withSession(event, { ...session, messages: this.shaped(messages, start) }, start || undefined);
      if (start === 0) return cut;
      const marked: IdeEvent & { messagesCut?: boolean } = { ...cut, messagesCut: true };
      return marked;
    }
    if (!appended) return withSession(event, { ...session, messages: this.shaped(messages, 0) }, undefined);
    return withSession(event, { ...session, messages: this.shaped(messages, held.count) }, held.count);
  }
}

/** The client's half: the conversation as last sent whole or appended to,
 * and each event made whole again -- the shape every event had before. */
export class SessionDeltaReceiver {
  private held: { sessionId: string; messages: Messages; gen?: string } | undefined;
  private tailSize: number | undefined;

  /** Bound the transcript a scrolling client retains; the bridge can still send ordinary append deltas. */
  tail(n: number): void { this.tailSize = Number.isInteger(n) && n > 0 ? n : undefined; }

  private bounded(messages: Messages): Messages {
    return this.tailSize === undefined || messages.length <= this.tailSize ? messages : messages.slice(-this.tailSize);
  }

  /** The conversation kept from last time: what the next `open` says it holds. */
  preload(sessionId: string, messages: Messages, gen?: string): void { this.held = { sessionId, messages: this.bounded([...messages]), ...(gen ? { gen } : {}) }; }

  /** The log generation the machine said for the chat held (an `open`'s answer). */
  generation(sessionId: string, gen: string | undefined): void {
    if (this.held?.sessionId === sessionId) this.held = { sessionId, messages: this.held.messages, ...(gen ? { gen } : {}) };
  }

  /** What is held now, to keep for next time. */
  current(): { sessionId: string; messages: Messages; gen?: string } | undefined { return this.held; }

  /** What an `open` of `sessionId` says this client holds of it. */
  claim(sessionId: string): HeldChat | undefined {
    return this.held?.sessionId === sessionId ? claimOf(sessionId, this.held.messages, this.held.gen) : undefined;
  }

  expand(event: IdeEvent): IdeEvent {
    const session = sessionOf(event);
    if (!session) return event;
    const from = (event as { messagesFrom?: number }).messagesFrom;
    if ((event as { messagesCut?: boolean }).messagesCut) {
      const messages = this.bounded([...(session.messages ?? [])]);
      this.held = { sessionId: session.id, messages };
      return withSession(event, { ...session, messages }, undefined);
    }
    if (from === undefined) {
      // Whole: nothing of what was held is kept, its generation with it (the `open`'s answer says the new one).
      const messages = session.messages ? this.bounded([...session.messages]) : undefined;
      this.held = messages ? { sessionId: session.id, messages } : undefined;
      return messages && messages.length !== session.messages?.length ? withSession(event, { ...session, messages }, undefined) : event;
    }
    // The bridge sends a delta only on top of what it sent this client last;
    // a client holding anything else is a bug, and the tail alone is the most
    // it can show.
    const same = this.held?.sessionId === session.id ? this.held : undefined;
    const messages = this.bounded([...(same?.messages ?? []).slice(0, from), ...(session.messages ?? [])]);
    this.held = { sessionId: session.id, messages, ...(same?.gen ? { gen: same.gen } : {}) };
    return withSession(event, { ...session, messages }, undefined);
  }
}
