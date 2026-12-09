/** Asking a vendor's own CLI to list its sessions, and parsing whatever it
 * prints -- a table for some, structured output for others. */

import { runVendorCommand, vendorCommandText } from '../../harness/accounts/vendor-probe.js';
import { markAccountNeedsSignIn } from '../../harness/accounts/background-outcome.js';
import { quiet, fallback } from '../../runtime/lifecycle-log.js';
import { claimListing, freshListing, lastSeenListing, rememberListing } from './cache.js';
import { harnessBinaryIdentity } from '../../harness/transport/native/version-memo.js';
import type { AiHarnessAccount, AiLocalHarnessDefinition } from '../../harness/definition.js';
import { DiscoveredNativeSession } from './discovered-session.js';

function splitTableColumns(line: string): string[] {
  return line.trim().split(/ {2,}/).map((cell) => cell.trim());
}

/** Covers exactly the display formats actually observed from an installed
 * vendor table (opencode: a bare "11:16 AM" clock time for today; Hermes:
 * "yesterday", a plain "2026-08-21" date, or "5d ago") — not a general
 * relative-date parser. A weekday name or "3 days ago" stays undefined. */
function parseDiscoveredTimestamp(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();
  const lower = trimmed.toLowerCase();
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (lower === 'today') return startOfToday.getTime();
  if (lower === 'yesterday') return startOfToday.getTime() - 24 * 60 * 60 * 1000;
  const ago = /^(\d+)\s*([mhd])\s*ago$/.exec(lower);
  if (ago) {
    const amount = Number(ago[1]);
    const unit = ago[2] === 'm' ? 60 * 1000 : ago[2] === 'h' ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
    return now.getTime() - amount * unit;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    const parsed = Date.parse(trimmed);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  const clock = /^(\d{1,2}):(\d{2})\s*(am|pm)$/i.exec(trimmed);
  if (clock) {
    let hour = Number(clock[1]) % 12;
    if (clock[3].toLowerCase() === 'pm') hour += 12;
    return startOfToday.getTime() + hour * 60 * 60 * 1000 + Number(clock[2]) * 60 * 1000;
  }
  return undefined;
}

/** Vendor session-list output is a fixed-width table with vendor-chosen column
 * order (opencode puts the id first, Hermes puts it last) — reading the header
 * row to find each column by keyword instead of a hardcoded position is what
 * lets one parser cover every vendor's own layout without a per-vendor branch. */
function parseDiscoveredSessionsText(raw: string): DiscoveredNativeSession[] {
  const lines = raw.split(/\r?\n/).filter((line) => line.trim() && !/^[-─—\s]+$/.test(line));
  if (lines.length < 2) return [];
  const header = splitTableColumns(lines[0]).map((cell) => cell.toLowerCase());
  const idIndex = header.findIndex((cell) => cell === 'id' || cell.endsWith(' id'));
  if (idIndex === -1) return [];
  const titleIndex = header.findIndex((cell) => cell.includes('title') || cell.includes('name'));
  const updatedIndex = header.findIndex((cell) => cell.includes('updated') || cell.includes('active') || cell.includes('modified'));
  const sessions: DiscoveredNativeSession[] = [];
  for (const line of lines.slice(1)) {
    const cells = splitTableColumns(line);
    const nativeId = cells[idIndex];
    if (!nativeId || nativeId === '—' || nativeId === '-') continue;
    const updatedAt = updatedIndex >= 0 ? cells[updatedIndex] : undefined;
    sessions.push({
      nativeId,
      title: titleIndex >= 0 ? cells[titleIndex] : undefined,
      updatedAt,
      updatedAtMs: parseDiscoveredTimestamp(updatedAt),
    });
  }
  return sessions;
}

/** Field names come from two sources of different confidence: Qwen Code's own
 * docs give an exact schema (`sessionId`, `customTitle`, `mtime`/`startTime`)
 * confirmed against its README, and Crush's real Go source gives another
 * (`uuid` as the full resumable id, `id` as a 7-char display hash, `title`,
 * `modified`) confirmed against its repo — both are wired in by name.
 * Everything else here (goose, kilo) is an educated duck-type against common
 * conventions, never confirmed against a live install: a shape that doesn't
 * match one of these names contributes nothing rather than a guessed field. */
function parseDiscoveredSessionsStructured(raw: string, format: 'json' | 'json-lines'): DiscoveredNativeSession[] {
  const records: unknown[] = [];
  try {
    if (format === 'json-lines') {
      for (const line of raw.split(/\r?\n/)) { const trimmed = line.trim(); if (trimmed) records.push(JSON.parse(trimmed)); }
    } else {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) records.push(...parsed);
      else if (parsed && typeof parsed === 'object') {
        const container = Object.values(parsed as Record<string, unknown>).find((value) => Array.isArray(value));
        if (Array.isArray(container)) records.push(...container);
      }
    }
  } catch {
    // fail-open-ok: malformed optional session-list output cannot yield trustworthy resumable ids.
    return [];
  }
  return sessionsFromRecords(records);
}

function sessionsFromRecords(records: readonly unknown[], workspace?: string): DiscoveredNativeSession[] {
  const sessions: DiscoveredNativeSession[] = [];
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const item = record as Record<string, unknown>;
    // Kiro CLI's `--list-sessions --format json` is one envelope per folder,
    // `{"cwd": ..., "sessions": [{"sessionId", "title", "updatedAt", ...}]}`
    // (verified on kiro-cli 2.23): its rows are the sessions, in that folder.
    if (Array.isArray(item.sessions)) {
      sessions.push(...sessionsFromRecords(item.sessions, typeof item.cwd === 'string' && item.cwd ? item.cwd : workspace));
      continue;
    }
    // Crush's own `uuid` (the full resumable id) must win over its `id` (a
    // 7-char display-only hash) when both are present on the same record.
    // OpenClaw's `sessions --json` row calls the resumable id `key`
    // (`agent:main:main`). It is only used when none of the usual id fields
    // are present, so a record that has both keeps its real id.
    const nativeId = item.uuid ?? item.id ?? item.sessionId ?? item.session_id ?? item.sessionID ?? item.key;
    if (typeof nativeId !== 'string' || !nativeId) continue;
    const title = item.customTitle ?? item.title ?? item.name ?? item.summary
      ?? (typeof item.prompt === 'string' ? item.prompt : undefined);
    const updatedAt = item.updatedAt ?? item.updated_at ?? item.modified ?? item.mtime ?? item.lastActive ?? item.startTime;
    // Goose lists every folder's sessions, each with its `working_dir`
    // (verified on goose's `session list --format json`): adopting one
    // resumes it there, not in whatever folder the list was opened from.
    const folder = typeof item.working_dir === 'string' && item.working_dir ? item.working_dir : workspace;
    sessions.push({
      nativeId,
      title: typeof title === 'string' ? title : undefined,
      updatedAt: typeof updatedAt === 'string' ? updatedAt : typeof updatedAt === 'number' ? new Date(updatedAt).toISOString() : undefined,
      ...(folder ? { workspace: folder } : {}),
    });
  }
  return sessions;
}

/** The folder a listing is remembered under. One that covers every folder
 * (`discoverAllFolders`: Hermes, Goose, OpenClaw) is the same answer wherever
 * it is asked, so it is kept once -- keyed per folder, each folder ClikCode
 * opened in spawned the same listing again. */
function listedFolder(harness: AiLocalHarnessDefinition, workspace: string | undefined): string | undefined {
  return harness.session?.discoverAllFolders ? undefined : workspace;
}

/** How long one vendor listing may take before its process group is ended.
 * Kilo answers in ~1.8s, Hermes ~0.5s; one at load 250 took far longer. */
export const LISTING_DEADLINE_MS = 30_000;

/** Listings this process is running now, so a board that reopens shares it. */
const listing = new Map<string, Promise<DiscoveredNativeSession[]>>();

/** Never installs anything for a passive scan (only harnesses already found on
 * PATH are queried), and never throws — a harness that isn't installed, has
 * no discovery command, or returns something this parser doesn't recognize
 * just contributes zero results instead of failing the whole picker.
 *
 * The CLI runs in the background (vendor-probe.ts): bounded, headless, and
 * only for a profile with a sign-in on disk. One signed out is not started
 * -- Kiro CLI's `chat --list-sessions` run signed out opened its sign-in in
 * the browser and hung -- and its account is marked as needing a sign-in. */
export async function discoverNativeSessions(
  harness: AiLocalHarnessDefinition, environment: Readonly<Record<string, string>>, workspace: string | undefined,
  /** The account profile this listing belongs to. Two accounts of the same
   * provider have separate vendor stores, so an empty result for one says
   * nothing about the other. */
  profile?: string,
  /** The account listed for: marked as needing a sign-in when its profile has none. */
  account?: Pick<AiHarnessAccount, 'id'>,
): Promise<DiscoveredNativeSession[]> {
  if (!harness.session?.discoverArgv) return [];
  // Installed is a PATH walk and a stat. A full inspection would also run
  // `--version`, which nothing here reads.
  const build = await harnessBinaryIdentity(harness.binary);
  if (!build) return [];
  // Each of these is a subprocess, and most of them find nothing: /resume
  // spent 2.5s spawning six CLIs here, of which two took 2.16s between them
  // to return zero. A recent answer from this build is the answer: "nothing
  // here" for five minutes, a list for two. Opening the board does not spawn
  // the CLI again until that expires.
  const folder = listedFolder(harness, workspace);
  const fresh = await freshListing(harness.command, folder, profile, Date.now(), build);
  if (fresh) return fresh;
  const key = [harness.command, folder ?? '', profile ?? ''].join('\u0000');
  const running = listing.get(key);
  if (running) return running;
  const asked = listSessions(harness, harness.session.discoverArgv, environment, workspace, folder, profile, build, account)
    .finally(() => { if (listing.get(key) === asked) listing.delete(key); });
  listing.set(key, asked);
  return asked;
}

async function listSessions(
  harness: AiLocalHarnessDefinition, discoverArgv: readonly string[], environment: Readonly<Record<string, string>>,
  workspace: string | undefined, folder: string | undefined, profile: string | undefined, build: string,
  account: Pick<AiHarnessAccount, 'id'> | undefined,
): Promise<DiscoveredNativeSession[]> {
  // One window claims the ask when the answer expires; the others read the
  // last answer meanwhile, instead of every open board spawning the same
  // listing at the same moment. The claim is a lease written under a short
  // lock, never a lock held across the CLI: a CLI that hung held every other
  // window's board behind it, and a lock that could not be had failed it.
  let claim: Awaited<ReturnType<typeof claimListing>>;
  try {
    claim = await claimListing(harness.command, folder, profile, Date.now(), build);
  } catch (error) {
    // fail-open-ok: the claim could not be had (another process holds the
    // lock past its wait); what was listed last stands in, and nothing runs.
    quiet('session/discovery/cli-listing')(error);
    return lastSeenListing(harness.command, folder, profile).catch(fallback('session/discovery/cli-listing', []));
  }
  if ('fresh' in claim) return claim.fresh;
  const { last, failures } = claim.claimed;
  const outcome = await runVendorCommand({ gate: harness, argv: discoverArgv, environment, deadlineMs: LISTING_DEADLINE_MS, cwd: workspace });
  if (outcome.status === 'ok') {
    const raw = outcome.value.stdout;
    const format = harness.session?.discoverFormat ?? 'json';
    const found = format === 'text' ? parseDiscoveredSessionsText(raw) : parseDiscoveredSessionsStructured(raw, format);
    await rememberListing(harness.command, folder, profile, found, Date.now(), build).catch(quiet('session/discovery/cli-listing'));
    return found;
  }
  // No sign-in on disk: nothing was started, and the account says so, so the
  // board does not ask for it again until the user signs in.
  if (outcome.status === 'signed-out') await markAccountNeedsSignIn(account);
  // A failure is not evidence that there is nothing here, so the last answer
  // stands in for it -- written down again, held off longer for each failure
  // in a row: unremembered, a CLI that fails or times out (every one of them,
  // on a machine at load 250) was spawned again at every board open in
  // every window.
  const failed = outcome.status === 'failed' ? failures + 1 : failures;
  await rememberListing(harness.command, folder, profile, last, Date.now(), build, { failures: failed }).catch(quiet('session/discovery/cli-listing'));
  return last;
}

/** What this harness's listing returned last time, without running it: the
 * conversation list shows these at once and replaces them when the real
 * listing lands. Nothing when it is not installed or never listed anything. */
export async function lastSeenNativeSessions(
  harness: AiLocalHarnessDefinition, workspace: string | undefined, profile?: string,
): Promise<DiscoveredNativeSession[]> {
  if (!harness.session?.discoverArgv) return [];
  return lastSeenListing(harness.command, listedFolder(harness, workspace), profile);
}

const MINTED_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A harness that resumes by its own id what ClikCode created under a name
 * (`session.idByName`, Goose): a stored name -- the UUID ClikCode minted, on
 * the turn just run or in a chat from before -- becomes the id the vendor's
 * listing gives that name. Never cached: the session may be seconds old.
 * True when the id changed; a listing that fails or lacks the name leaves it. */
export async function adoptListedNativeId(
  harness: AiLocalHarnessDefinition,
  session: { nativeSessionId?: string; nativeSessionPreallocated?: true; workspace?: string },
  environment: Readonly<Record<string, string>>,
): Promise<boolean> {
  const name = session.nativeSessionId;
  const listing = harness.session;
  if (!listing?.idByName || !listing.discoverArgv || !name || session.nativeSessionPreallocated || !MINTED_ID.test(name)) return false;
  const raw = await vendorCommandText({ gate: harness, argv: listing.discoverArgv, environment, deadlineMs: LISTING_DEADLINE_MS, cwd: session.workspace }).catch(fallback('session/discovery/cli-listing', ''));
  const found = parseDiscoveredSessionsStructured(raw, listing.discoverFormat === 'json-lines' ? 'json-lines' : 'json')
    .find((item) => item.title === name && item.nativeId !== name);
  if (!found) return false;
  session.nativeSessionId = found.nativeId;
  return true;
}
