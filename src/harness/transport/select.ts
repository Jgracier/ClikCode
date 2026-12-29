import { harnessPreferredTransport } from '../../runtime/lazy-bridge.js';
import type { AiLocalHarnessDefinition } from '../definition.js';
import type { HarnessSession } from '../../session/model.js';

export type HarnessTurnTransport = 'codex-app-server' | 'acp' | 'acp-cli';
type CliThreadTransport = 'structured-cli' | 'text-cli';

/** The catalog chooses the transport, consistently for warming and sending. */
export function harnessTurnTransport(harness: AiLocalHarnessDefinition): HarnessTurnTransport {
  const transport = harnessPreferredTransport(harness);
  return transport === 'structured-cli' || transport === 'text-cli' ? 'acp-cli' : transport;
}

type SavedTransport = Pick<HarnessSession, 'nativeSessionId' | 'nativeSessionPreallocated' | 'nativeTransport'>;

/** Legacy markers identify a separate vendor session store. They do not
 * authorize reopening the retired transport. */
export function transportCanResume(harness: AiLocalHarnessDefinition, session: SavedTransport, transport: HarnessTurnTransport): boolean {
  return !session.nativeSessionId || session.nativeSessionPreallocated === true
    || transportCanLoadThread(harness, session.nativeTransport, transport);
}

export function transportCanLoadThread(harness: AiLocalHarnessDefinition, source: SavedTransport['nativeTransport'], target: HarnessTurnTransport): boolean {
  return harness.acp?.sharedSessions === true || !source || source === target
    || (target === 'acp-cli' && source !== 'acp');
}

export function sessionTurnTransport(harness: AiLocalHarnessDefinition, session: SavedTransport): HarnessTurnTransport {
  const transport = harnessTurnTransport(harness);
  if (!transportCanResume(harness, session, transport)) {
    throw new Error(`${harness.displayName} used another transport for this conversation. Start a new chat to use ${transport}.`);
  }
  return transport;
}

/** The marker for a thread the vendor's one-shot CLI started -- a chat
 * adopted from another store. A shared store needs no marker. */
export function cliThreadTransport(harness: AiLocalHarnessDefinition): CliThreadTransport | undefined {
  if (!harness.acp || harness.acp.sharedSessions || !harness.turn) return undefined;
  return harness.turn.output === 'text' ? 'text-cli' : 'structured-cli';
}
