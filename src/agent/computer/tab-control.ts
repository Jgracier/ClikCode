/** Who has a browser tab: the agent (always, unless) or the user, who took it over from a live view. One small file per tab, so the agent's
 * process, the browser host and a viewer served from anywhere all read the same truth.
 *
 * Replaces the handoff wait. An agent no longer parks and polls until the user taps Done: the user may look at any tab at any time, and
 * takes it over when they want it. While they hold it the agent's next browser call on that tab waits; when they give it back that call
 * goes on and starts with one line saying what happened (`takeReleased`). A person who leaves without giving back loses the tab after
 * CONTROL_IDLE_MS of no viewer, and the agent is told so. */
import { mkdirSync, watch } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { lifecycle, quiet, swallowed } from '../../runtime/lifecycle-log.js';
import { atomicWriteFile } from '../../session/store/files.js';
import { laneDir } from './browser-lane.js';

/** A viewer that has not been heard from for this long has left; the tab goes back to the agent. */
export const CONTROL_IDLE_MS = 5 * 60_000;
/** A request for help keeps its tab open this long (the tab sweep leaves it alone). */
export const HELP_MS = 12 * 3_600_000;

export type HelpKind = 'captcha' | 'code' | 'sign-in' | 'other';

export interface TabState {
  targetId: string;
  /** What the agent asked the user for: a vendor or short task name, and one line (never a secret). */
  help?: { label: string; kind: HelpKind; note?: string; since: number; host?: string; resume?: string };
  /** The user has the tab. `beat` is the last time a viewer was heard from. */
  control?: { since: number; beat: number; viewer: string; from?: string };
  /** The user gave it back (or left): what the agent's next call is told, once. */
  released?: { at: number; heldMs: number; why: 'given-back' | 'left'; from?: string; to?: string };
  /** A name the caller resumes (a keygrab's name) now that the user is done with the tab. */
  resume?: { name: string; sent: boolean };
}

const dir = (stateDir: string, lane?: string): string => path.join(laneDir(stateDir, lane), 'desk', 'tabs');
const file = (stateDir: string, targetId: string, lane?: string): string => path.join(dir(stateDir, lane), `${targetId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
const clean = (text: string, max: number): string => text.replace(/\s+/g, ' ').trim().slice(0, max);

export async function readTabState(stateDir: string, targetId: string, lane?: string): Promise<TabState | undefined> {
  try { return JSON.parse(await fs.readFile(file(stateDir, targetId, lane), 'utf8')) as TabState; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; return swallowed('agent/computer/tab-control', error); }
}
async function write(stateDir: string, state: TabState, lane?: string): Promise<void> {
  const empty = !state.help && !state.control && !state.released && !state.resume;
  if (empty) { await fs.unlink(file(stateDir, state.targetId, lane)).catch(quiet('agent/computer/tab-control')); return; }
  await fs.mkdir(dir(stateDir, lane), { recursive: true, mode: 0o700 });
  await atomicWriteFile(file(stateDir, state.targetId, lane), JSON.stringify(state), { mode: 0o600, durable: false });
}
export async function listTabStates(stateDir: string, lane?: string): Promise<TabState[]> {
  const names = await fs.readdir(dir(stateDir, lane)).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return [] as string[]; throw error; });
  const out: TabState[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try { const state = JSON.parse(await fs.readFile(path.join(dir(stateDir, lane), name), 'utf8')) as TabState; if (typeof state.targetId === 'string') out.push(state); }
    catch (error) { swallowed('agent/computer/tab-control', error); }
  }
  return out;
}

/** Calls `changed` each time a tab's state in this lane is written: the browser host's take over and give back (handoff-live.ts), a
 * viewer's beat. The state files are the one truth every process shares, so their directory is what is watched; returns how to stop. */
export function watchTabStates(stateDir: string, changed: () => void, lane?: string): () => void {
  const where = dir(stateDir, lane);
  mkdirSync(where, { recursive: true, mode: 0o700 });
  const watcher = watch(where, () => changed());
  watcher.on('error', error => swallowed('agent/computer/tab-control', error));
  watcher.unref();
  return () => watcher.close();
}

/** Whether the user holds the tab right now: they took it, and a viewer was heard from recently enough. */
export const userHolds = (state: TabState | undefined, now: number): boolean => Boolean(state?.control && now - state.control.beat < CONTROL_IDLE_MS);

/** The agent asks for the user (a captcha, a code): noted on the tab, which the tab sweep then leaves open. Returns at once; nothing waits. */
export async function askForHelp(stateDir: string, input: { targetId: string; label: string; kind?: HelpKind; note?: string; url?: string; resume?: string }, now: number = Date.now(), lane?: string): Promise<TabState> {
  const before = await readTabState(stateDir, input.targetId, lane) ?? { targetId: input.targetId };
  let host: string | undefined;
  try { host = input.url ? new URL(input.url).host : undefined; } catch { host = undefined; } // fallback-ok: display: no host shown
  const next: TabState = {
    ...before,
    help: { label: clean(input.label, 60) || 'Browser step', kind: input.kind ?? 'other', ...(input.note ? { note: clean(input.note, 200) } : {}), since: before.help?.since ?? now, ...(host ? { host } : {}), ...(input.resume ? { resume: input.resume } : before.help?.resume ? { resume: before.help.resume } : {}) },
  };
  await write(stateDir, next, lane);
  lifecycle('view.help.asked', { tab: input.targetId, kind: next.help!.kind });
  return next;
}
export async function withdrawHelp(stateDir: string, targetId: string, lane?: string): Promise<void> {
  const before = await readTabState(stateDir, targetId, lane);
  if (!before?.help) return;
  const { help: _help, ...rest } = before;
  await write(stateDir, rest, lane);
}

/** The user takes the tab. `viewer` is who and what they are using, in words, for the log; `url` is where the page was. */
export async function takeControl(stateDir: string, targetId: string, viewer: string, url: string | undefined, now: number = Date.now(), lane?: string): Promise<TabState> {
  const before = await readTabState(stateDir, targetId, lane) ?? { targetId };
  if (userHolds(before, now)) return before;
  const { released: _released, ...rest } = before;
  const next: TabState = { ...rest, control: { since: now, beat: now, viewer: viewer.slice(0, 80), ...(url ? { from: url.slice(0, 300) } : {}) } };
  await write(stateDir, next, lane);
  lifecycle('view.control.taken', { tab: targetId, viewer: next.control!.viewer });
  return next;
}
/** A viewer is still there: noted, at most every 20 seconds, so a file is not rewritten per frame. */
export async function holdControl(stateDir: string, targetId: string, now: number = Date.now(), lane?: string): Promise<void> {
  const state = await readTabState(stateDir, targetId, lane);
  if (!state?.control || now - state.control.beat < 20_000) return;
  await write(stateDir, { ...state, control: { ...state.control, beat: now } }, lane);
}
/** The tab goes back to the agent: `given-back` by the user, `left` when the viewer went away. The agent's next call is told. */
export async function giveBack(stateDir: string, targetId: string, why: 'given-back' | 'left', url: string | undefined, now: number = Date.now(), lane?: string): Promise<TabState | undefined> {
  const state = await readTabState(stateDir, targetId, lane);
  if (!state?.control) return state;
  const { control, help, ...rest } = state;
  const next: TabState = { ...rest, released: { at: now, heldMs: Math.max(0, now - control.since), why, ...(control.from ? { from: control.from } : {}), ...(url ? { to: url.slice(0, 300) } : {}) } };
  if (help?.resume) next.resume = { name: help.resume, sent: false };
  await write(stateDir, next, lane);
  lifecycle('view.control.returned', { tab: targetId, why, heldSeconds: Math.round((next.released!.heldMs) / 1000), viewer: control.viewer });
  return next;
}
/** A viewer that stopped answering loses the tab. Returns the state when it did. */
export async function reclaimIfAbandoned(stateDir: string, targetId: string, url: string | undefined, now: number = Date.now(), lane?: string): Promise<TabState | undefined> {
  const state = await readTabState(stateDir, targetId, lane);
  if (!state?.control || userHolds(state, now)) return undefined;
  return giveBack(stateDir, targetId, 'left', url, now, lane);
}

/** What the agent is told before its next call on the tab, once; undefined when the user did not use it. */
export async function takeReleased(stateDir: string, targetId: string, lane?: string): Promise<NonNullable<TabState['released']> | undefined> {
  const state = await readTabState(stateDir, targetId, lane);
  if (!state?.released) return undefined;
  const { released, ...rest } = state;
  await write(stateDir, rest, lane);
  return released;
}
/** The words the agent reads: what happened, and what to do about the page. */
export function releasedNote(released: NonNullable<TabState['released']>): string {
  const seconds = Math.round(released.heldMs / 1000);
  const span = seconds < 90 ? `${seconds} s` : `${Math.round(seconds / 60)} min`;
  const where = released.from && released.to && released.from !== released.to ? ` The page was ${released.from} and is now ${released.to}.` : released.to ? ` The page is ${released.to}.` : '';
  const how = released.why === 'left' ? 'then went away without giving it back, so it is yours again' : 'then gave it back';
  return `The user took over this tab for ${span}, ${how}.${where} It may have changed under you: observe before acting, and do not repeat a step they may have done.`;
}

/** The finished callers not yet told (the user is done with a tab someone asked help on); each is marked told. */
export async function takeFinishedResumes(stateDir: string, lane?: string): Promise<string[]> {
  const names: string[] = [];
  for (const state of await listTabStates(stateDir, lane)) {
    if (!state.resume || state.resume.sent) continue;
    await write(stateDir, { ...state, resume: { ...state.resume, sent: true } }, lane);
    names.push(state.resume.name);
  }
  return names;
}

/** Whether the user finished with a tab someone asked help on under this name (they took it and gave it back); marks it taken. The caller carries on from the page. */
export async function takeResumeFor(stateDir: string, name: string, lane?: string): Promise<boolean> {
  for (const state of await listTabStates(stateDir, lane)) {
    if (state.resume?.name !== name) continue;
    const { resume: _resume, ...rest } = state;
    await write(stateDir, rest, lane);
    return true;
  }
  return false;
}
/** The help asked under this name is no longer wanted (the caller gave up or found another way). */
export async function withdrawHelpFor(stateDir: string, name: string, lane?: string): Promise<void> {
  for (const state of await listTabStates(stateDir, lane)) if (state.help?.resume === name) await withdrawHelp(stateDir, state.targetId, lane);
}

/** Tabs no sweep, worker exit or tab cap may close: the user holds them, or the agent asked for help on them and it is not yet old. */
export async function heldTabs(stateDir: string, now: number = Date.now(), lane?: string): Promise<Set<string>> {
  const held = new Set<string>();
  for (const state of await listTabStates(stateDir, lane)) {
    if (userHolds(state, now) || (state.help && now - state.help.since < HELP_MS)) held.add(state.targetId);
  }
  return held;
}

/** Forgets what no longer matters: help asked long ago, the state of a tab that is gone. */
export async function tidyTabStates(stateDir: string, liveTargets: ReadonlySet<string> | undefined, now: number = Date.now(), lane?: string): Promise<void> {
  for (const state of await listTabStates(stateDir, lane)) {
    if (liveTargets && !liveTargets.has(state.targetId)) { await fs.unlink(file(stateDir, state.targetId, lane)).catch(quiet('agent/computer/tab-control')); continue; }
    if (state.help && now - state.help.since >= HELP_MS) await withdrawHelp(stateDir, state.targetId, lane);
  }
}
