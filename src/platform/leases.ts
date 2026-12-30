/** A conversation's leases from the platforms: what each handed it for its turns, held while a turn runs and ended with it. One place
 * for the worker, the harness session and the editor bridge, so none of them names a platform. */
import { platforms } from './index.js';

/** Every platform's lease on the chat, held for one turn. */
export function holdChatLeases(sessionId: string): { release(): Promise<void> } {
  const held = platforms.with('chat').map((platform) => platform.chat.hold(sessionId));
  return { release: async () => { await Promise.all(held.map((lease) => lease.release())); } };
}

/** Whether any platform's lease makes this chat a lean one. */
export const leanChat = (sessionId: string | undefined): boolean => platforms.with('chat').some((platform) => platform.chat.lean(sessionId));

/** Whether a platform's lease makes this chat its own check, whose turns tell no Orchestrator (worker/chat-finished.ts). */
export const quietChat = (sessionId: string): boolean => platforms.with('chat').some((platform) => platform.chat.quiet(sessionId));

/** What the platforms have settled when a harness session opens, as one string for the key a session is reused by. */
export const platformsAtOpen = (): string => platforms.with('chat').map((platform) => `${platform.id}:${platform.chat.fingerprint()}`).join(',');

/** A lease the named platform handed this chat on the wire (the editor protocol names the platform that sends it). */
export function handChatLease(sessionId: string, platformId: string, handed: unknown): void {
  const platform = platforms.with('chat').find((candidate) => candidate.id === platformId);
  if (!platform) throw new Error(`No platform "${platformId}" is available to take this chat's key.`);
  platform.chat.accept(sessionId, handed);
}
