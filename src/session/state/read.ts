/** Assembling one HarnessState from the index, the secrets file and the
 * per-session transcripts. */

import { randomUUID } from 'node:crypto';
import type { HarnessSession, HarnessState } from '../model.js';
import { ephemeralSessions } from '../ephemeral.js';
import { markFromIndex, markTranscriptLoaded, sessionFromIndex, transcriptWasLoaded } from '../list-facts.js';
import { cloneData } from '../store/data.js';
import { withStateLock } from '../store/locks.js';
import { ConversationLogMissingError, readSessionTranscript } from '../store/transcripts.js';
import { StateIndex, loadIndex, storeIndex } from './index-file.js';
import { InvocationRollup, STATE_ROLLUPS } from './invocations.js';
import { BaselinedState, DRAFT_BASELINE, STATE_BASELINE, baselineOf, rememberBaseline } from './merge.js';
import { hidden } from '../store/data.js';
import { HARNESS_STATE_VERSION } from './paths.js';
import { HarnessSecrets, readLocalApiToken, readSecretsFile } from './secrets.js';
import { noteCompactAt } from '../../turn/compaction.js';
import { HARNESS_DEFAULT_SETTINGS, normalizedConversation, normalizedPermissionMode, normalizedSessionPermission, normalizedStatus } from './settings.js';

async function assembleState(index: StateIndex, secrets: HarnessSecrets, transcripts: 'all' | ReadonlySet<string>): Promise<HarnessState> {
  const sessions = await Promise.all(index.sessions.map(async (meta): Promise<HarnessSession> => {
    const load = transcripts === 'all' || transcripts.has(meta.id);
    // A conversation whose log is gone stops whoever asks for it by name. A listing of
    // every chat leaves it unopened (as if not asked for) rather than refuse them all.
    const transcript = load
      ? await readSessionTranscript(meta.id).catch((error: unknown) => {
        if (transcripts === 'all' && error instanceof ConversationLogMissingError) return undefined;
        throw error;
      })
      : undefined;
    const session: HarnessSession = {
      ...cloneData(meta as HarnessSession),
      ...(transcript ?? {}),
    };
    // After the object exists: a spread would drop these, and a later write
    // tells "not opened" from "opened and empty" by them.
    markFromIndex(session);
    if (transcript) markTranscriptLoaded(session);
    return session;
  }));
  const state = {
    version: index.version,
    installationId: index.installationId,
    devicePublicKey: cloneData(index.devicePublicKey ?? {}),
    accounts: cloneData(index.accounts),
    sessions,
    // The records are frozen and shared (invocations.ts): a copy is a list of the same records.
    invocations: [...index.invocations],
    globalSettings: cloneData(index.globalSettings),
    providerSettings: cloneData(index.providerSettings ?? {}),
  } as HarnessState;
  noteCompactAt(state.globalSettings);
  return attachHidden(state, secrets, index.invocationRollups);
}

/** `session`, a row read without its transcript, with its transcript opened; undefined when the conversation's log is gone.
 * For a pass over every chat that decides from each and keeps none (sweep.ts): readState() opens every transcript and holds them
 * all at once, which was 2.4 GB in the one process a day that ran the sweep (540 chats, 2.9 GB of logs, 2026-12-26). */
export async function openedSession(session: HarnessSession): Promise<HarnessSession | undefined> {
  const transcript = await readSessionTranscript(session.id).catch((error: unknown) => {
    if (error instanceof ConversationLogMissingError) return undefined;
    throw error;
  });
  if (!transcript) return undefined;
  const opened: HarnessSession = { ...session, ...transcript };
  // The spread drops what is not enumerable: the marks are put back, as assembleState does.
  markFromIndex(opened);
  markTranscriptLoaded(opened);
  return opened;
}

function attachHidden(state: HarnessState, secrets: HarnessSecrets, rollups: Record<string, InvocationRollup>): HarnessState {
  // Secrets are reachable as properties for the code that needs them, but are
  // not enumerable: they never appear in a serialized or printed state.
  hidden(state, 'localApiToken', secrets.localApiToken ?? '');
  hidden(state, 'devicePrivateKeyPem', secrets.devicePrivateKeyPem ?? '');
  hidden(state, STATE_ROLLUPS, rollups);
  return state;
}

function normalizedState(raw: HarnessState): HarnessState {
  const sessions: HarnessSession[] = raw.sessions.map((session) => {
    const next: HarnessSession = {
      ...session,
      ...normalizedConversation(session),
      ...normalizedStatus(session),
      ...normalizedSessionPermission(session),
    };
    // The spread above is a new object, so the marks have to be put back.
    if (sessionFromIndex(session)) markFromIndex(next);
    if (transcriptWasLoaded(session)) markTranscriptLoaded(next);
    return next;
  });
  // `quotaRetryAt` is kept: it is when a quota refusal stops holding (the
  // vendor's "resets in" hint, else a default window -- see
  // quotaMarkExpiresAt). The 60-second value older builds wrote is long past,
  // which only means that account is tried again and re-marked if it refuses.
  // An estimate older ClikCode kept on the account (`usageLearning`) is dropped.
  const accounts = (Array.isArray(raw.accounts) ? raw.accounts : []).map((account) => {
    const { usageLearning: _estimate, ...kept } = account as typeof account & { usageLearning?: unknown };
    return kept;
  });
  const normalized = {
    ...raw, accounts, sessions, invocations: Array.isArray(raw.invocations) ? raw.invocations : [],
    globalSettings: { ...HARNESS_DEFAULT_SETTINGS, ...raw.globalSettings, permissionMode: normalizedPermissionMode(raw.globalSettings?.permissionMode) },
    providerSettings: Object.fromEntries(Object.entries(raw.providerSettings && typeof raw.providerSettings === 'object' ? raw.providerSettings : {}).map(([provider, settings]) => [
      provider,
      { ...settings, ...(settings.permissionMode ? { permissionMode: normalizedPermissionMode(settings.permissionMode) } : {}) },
    ])),
  } as HarnessState;
  return attachHidden(normalized, { localApiToken: raw.localApiToken, devicePrivateKeyPem: raw.devicePrivateKeyPem },
    (raw as HarnessState & { [STATE_ROLLUPS]?: Record<string, InvocationRollup> })[STATE_ROLLUPS] ?? {});
}

/** A first run: the empty index, made once under the state lock -- another
 * process may be making it too. */
async function createIndex(): Promise<StateIndex> {
  await withStateLock(async () => {
    if (await loadIndex()) return;
    await storeIndex({
      version: HARNESS_STATE_VERSION,
      installationId: randomUUID(),
      accounts: [], sessions: [], invocationRollups: {},
      globalSettings: { ...HARNESS_DEFAULT_SETTINGS },
      providerSettings: {},
    }, { append: [] }, { backup: true });
  });
  const index = await loadIndex();
  if (!index) throw new Error('local AI harness state could not be created');
  return index;
}

interface ReadStateOptions {
  /** Which transcripts to open. The default is every one, which is what a
   * turn needs. An empty list reads the index only: titles, previews, dates. */
  transcripts?: 'all' | readonly string[];
}

export async function readState(options?: ReadStateOptions): Promise<HarnessState> {
  const transcripts = options?.transcripts ?? 'all';
  const wanted = transcripts === 'all' ? 'all' as const : new Set(transcripts);
  const index = await loadIndex() ?? await createIndex();
  let secrets = await readSecretsFile();
  // The loopback bearer must survive the first process exit; otherwise a
  // runtime registration would be valid only for the process that created it.
  if (!secrets.localApiToken && index.version <= HARNESS_STATE_VERSION) {
    await readLocalApiToken();
    secrets = await readSecretsFile();
  }
  const raw = await assembleState(index, secrets, wanted);
  rememberBaseline(raw);
  const normalized = normalizedState(raw);
  hidden(normalized, STATE_BASELINE, (raw as BaselinedState)[STATE_BASELINE]);
  // A read never writes: the baseline is the state as stored, so what normalizing changed is stored
  // by the next write of this copy, like any change of its own. (A newer layout is never written to.)
  return withDrafts(normalized);
}

/** Drafts this process has not stored yet. They are not part of the baseline:
 * a later write must not treat them as records that were on disk. */
function withDrafts(state: HarnessState): HarnessState {
  const added: HarnessSession[] = [];
  for (const session of ephemeralSessions()) {
    if (!state.sessions.some((item) => item.id === session.id)) { state.sessions.push(session); added.push(session); }
  }
  // Each as read: should another process store the draft before this copy is
  // written back, the write merges against this, not over the stored record.
  if (added.length) hidden(state, DRAFT_BASELINE, baselineOf({ ...state, sessions: added }).sessions);
  return state;
}
