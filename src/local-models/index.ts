/** ClikCode Local: a model chosen for this machine, run by mainline
 * llama.cpp within a memory budget, and served on an OpenAI-compatible
 * endpoint for the agent loop.
 *
 *   ensureLocalModel   before each turn on a local model: starts it if it
 *                      is not running (downloads require an explicit choice), and
 *                      holds it for the session. Cheap when it is running.
 *   releaseLocalModel  the session no longer uses a local model.
 *   localModelChoices  rows for a model picker, best first.
 *   releaseLocalModelsOnExit  once, at startup: this process's leases go
 *                      with it.
 *
 * A server outlives the call that started it and is shared: every session
 * on the same model uses one server, and it stops when the last ClikCode
 * process holding it exits, or after an idle period (see lifecycle.ts).
 * Callers therefore call ensureLocalModel before every turn, not once. */

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { check, fallback } from '../runtime/lifecycle-log.js';
import { delimiter, dirname, join } from 'node:path';
import { startCatalogRefresh } from './catalog-source.js';
import { allLocalModels, catalogModel, type CatalogModel } from './catalog.js';
import {
  chooseModel, fitModel, kvCacheBytes, meetsBar, memoryBudget, rankModels, type Fit, type Footprint, type Measurement, type MemoryBudget, type RankedModel,
} from './shared/index.js';
import { formatBytes } from './download.js';
import { discoverHuggingFaceModels, weightCapacityBytes } from './discover.js';
import { probeHardware, type HardwareProfile } from './hardware.js';
import { learnGpuReach, withKnownReach } from './gpu-reach.js';
import { buildServerArgs, freePort, httpJson, threadPlan, usesMmap, waitForHealth } from './launch.js';
import {
  heldByLiveProcess, memoryStopFile, readServerRecord, removeAllOwnLeasesSync, removeLeases, removeTurnLeases, serverDir, sessionHeldElsewhere, startSupervisor, stopServer,
  sweepOrphan, withStartLock, writeLease, writeTurnLease, type MemoryEvent, type ServerRecord,
} from './lifecycle.js';
import { footprintKey, latestMeasurement, machineKey, measureServer, readFootprints, readMeasurements, writeMeasurement } from './measure.js';
import { ensureModelFile, ensureModelWeights, missingBytes, weightFiles } from './models.js';
import { footprintsFile, preferencesFile, serversDir } from './paths.js';
import { ensureRuntime, noRuntimeReason, selectRuntimeBuild, type RuntimeBuild } from './runtime.js';
import { pidIsAlive } from '../session/store/locks.js';
import { shrinkNotice, shrinkSteps, stopNotice } from './memory-steps.js';
import { sleep } from '../runtime/sleep.js';


export interface LocalModelProgress {
  stage: 'probe' | 'runtime' | 'download' | 'start' | 'measure';
  message: string;
  bytes?: number;
  totalBytes?: number;
}

interface EnsureLocalModelOptions {
  /** The user's pick. Kept as their preference for later calls without
   * one; with none, the best model for this machine is chosen. */
  modelId?: string;
  sessionId: string;
  progress?: (update: LocalModelProgress) => void;
  /** Context window; the model's default (shrunk to fit) when omitted. */
  context?: number;
  /** Load the vision projector too. */
  vision?: boolean;
  signal?: AbortSignal;
  /** Set only by a user action that has shown and accepted the download size. */
  allowDownload?: boolean;
  /** The caller is a process RUNNING a turn on the model (a turn worker): it holds the server for that turn only
   * (releaseLocalModelTurn), never for the chat it serves, which the window showing the chat holds. */
  forTurn?: boolean;
}

export interface LocalModelEndpoint {
  /** OpenAI-compatible base URL, ending in /v1. */
  baseUrl: string;
  /** The model name to send in requests. */
  model: string;
  contextWindow: number;
  /** Measured prompt reading speed, tokens/s: the agent's context profile
   * depends on it. Both the start and the join path read the same stored
   * measurement, so every turn of a session sees the same number. */
  promptPerSecond?: number;
  notice?: string;
}

/** The server stops after this long without a request. */
const IDLE_MS = 15 * 60_000;

/** The model's weights are on this machine (a deleted model's are not). */
async function downloaded(modelId: string): Promise<boolean> {
  const model = catalogModel(modelId);
  return Boolean(model) && await missingBytes(weightFiles(model!)) === 0;
}

async function readPreference(): Promise<string | undefined> {
  const text = await readFile(preferencesFile(), 'utf8').catch(fallback('local-models/index', undefined));
  if (!text) return undefined;
  try { return (JSON.parse(text) as { modelId?: string }).modelId; } catch { return undefined; }
}

/** Remember (or, with undefined, forget) the user's model pick. */
async function setLocalModelPreference(modelId: string | undefined): Promise<void> {
  if (!modelId) { await rm(preferencesFile(), { force: true }); return; }
  if (!catalogModel(modelId)) throw new Error(`${modelId} is not a model this computer can run.`);
  await mkdir(dirname(preferencesFile()), { recursive: true });
  await writeFile(preferencesFile(), JSON.stringify({ modelId, at: new Date().toISOString() }));
}

interface MachineView {
  hardware: HardwareProfile;
  budget: MemoryBudget;
  build: RuntimeBuild;
  machine: string;
  measurements: Record<string, Measurement>;
  footprints: Record<string, Footprint[]>;
}

async function viewMachine(probed?: HardwareProfile): Promise<MachineView> {
  startCatalogRefresh();
  const hardware = probed ?? await withKnownReach(await probeHardware());
  const budget = memoryBudget(hardware);
  const build = selectRuntimeBuild(hardware, budget.gpu);
  if (!build) throw new Error(noRuntimeReason(hardware));
  // The GPU budget only counts if the runtime drives that GPU.
  const effective = budget.gpu && build.backend !== budget.gpu.backend ? { ...budget, gpu: undefined } : budget;
  const machine = machineKey(hardware, build.key);
  return {
    hardware, budget: effective, build, machine, measurements: await readMeasurements(machine),
    footprints: await readFootprints(machine, allLocalModels().map((model) => model.id)),
  };
}

/** A model's files on this machine -- the llama.cpp build for it and its weights -- with nothing started: no server, no lease.
 * What a download that must not tie anything up is made of; the first turn on the model then only loads it. Refused up front
 * for a model this machine cannot run, so a download of several GB is never spent on one that will not start. */
export async function prefetchLocalModel(
  modelId: string, progress: (update: LocalModelProgress) => void, signal?: AbortSignal,
): Promise<void> {
  if (!catalogModel(modelId)) throw new Error(`${modelId} is not a model this computer can run.`);
  progress({ stage: 'probe', message: 'checking this machine…' });
  const view = await viewMachine(await learnGpuReach(await probeHardware(), (update) => progress({ stage: 'runtime', ...update })));
  const choice = chooseModel(rankModels(allLocalModels(), view.hardware, view.budget, view.measurements, view.footprints), modelId);
  await ensureRuntime(view.build, (update) => progress({ stage: 'runtime', ...update }));
  await ensureModelWeights(choice.row.model, (update) => progress({ stage: 'download', ...update }), signal);
}

/** A running server for this model, if there is one: its process is
 * alive, or its supervisor is restarting it (smaller, to give memory back),
 * which a caller waits for rather than starting a second one beside it. */
async function liveServer(modelId: string): Promise<ServerRecord | undefined> {
  const record = await readServerRecord(modelId);
  if (!record || !pidIsAlive(record.supervisorPid)) return undefined;
  if (!record.restarting && !pidIsAlive(record.serverPid)) return undefined;
  return record;
}

async function runningModels(): Promise<ServerRecord[]> {
  const records: ServerRecord[] = [];
  // None yet: none run. A folder that cannot be read is not 'none run': a second model would start beside one that does.
  const names = await check('local-models/index', readdir(serversDir()), { absentAs: [] as string[] });
  if (!names.known) throw new Error(`Could not tell which local models are running (${serversDir()}): ${names.reason}`);
  for (const name of names.value) {
    const model = allLocalModels().find((item) => item.id === name);
    const record = model ? await liveServer(model.id) : undefined;
    if (record) records.push(record);
  }
  return records;
}

function logTail(modelId: string): Promise<string> {
  return readFile(join(serverDir(modelId), 'server.log'), 'utf8')
    .then((text) => text.trim().split(/\r?\n/).slice(-8).join('\n'), fallback('local-models/index', ''));
}

function describe(model: CatalogModel, measured: Measurement | undefined): string | undefined {
  if (!measured) return undefined;
  const notes: string[] = [];
  if (!measured.toolCalls) notes.push(`${model.label} did not make a tool call when asked, so tools may not work with it.`);
  if (!meetsBar(measured)) {
    notes.push(`Near empty context ${model.label} reads about ${Math.round(measured.promptPerSecond ?? 0)} tokens/s and writes `
      + `${Math.round(measured.generatePerSecond ?? 0)}; replies will be slow.`);
  }
  return notes.length ? notes.join(' ') : undefined;
}

/** Stops the supervisors made to leave memory for other programs, oldest
 * first, each reported once: read and removed. */
async function takeMemoryStops(): Promise<MemoryEvent[]> {
  const events: MemoryEvent[] = [];
  for (const model of allLocalModels()) {
    const file = memoryStopFile(model.id);
    const event = await readFile(file, 'utf8').then((text) => JSON.parse(text) as MemoryEvent, () => undefined); // fallback-ok: an unread stop is kept for the next pass, never removed
    if (!event) continue;
    await rm(file, { force: true });
    events.push(event);
  }
  return events.sort((left, right) => left.at.localeCompare(right.at));
}

export async function ensureLocalModel(options: EnsureLocalModelOptions): Promise<LocalModelEndpoint> {
  const progress = options.progress ?? (() => {});
  // What this caller holds the server with: a turn's lease, or the lease of whoever shows the chat.
  const take = (modelId: string): Promise<void> => options.forTurn ? writeTurnLease(modelId, options.sessionId) : writeLease(modelId, options.sessionId);
  const dropOthers = (keep?: string): Promise<void> => options.forTurn ? removeTurnLeases(options.sessionId, keep) : removeLeases(options.sessionId, keep);
  // A pick becomes the default only once it can run here: chosen with
  // consent to download it, or already downloaded. A chat still naming a
  // model whose files were deleted must not make that the default for every
  // other chat -- each of those would then fail to start instead of
  // choosing a model that is here.
  if (options.modelId && (options.allowDownload || await downloaded(options.modelId))) await setLocalModelPreference(options.modelId);
  const preferred = options.modelId ? undefined : await readPreference();
  const pick = options.modelId ?? (preferred && await downloaded(preferred) ? preferred : undefined);

  // Already running: joined as it is, with no probe and no fit check (its
  // own memory would count against it). With no pick, any running catalog
  // model is used rather than loading a second one beside it. A session
  // another live process already holds (the terminal, for its turn worker)
  // is joined without a lease of this process's own: the model follows the
  // process that took it.
  const running = pick ? [await liveServer(pick)].filter((record): record is ServerRecord => Boolean(record)) : await runningModels();
  let joinable: ServerRecord | undefined = running.sort((left, right) => (catalogModel(right.modelId)?.quality ?? 0) - (catalogModel(left.modelId)?.quality ?? 0))[0];
  let healthy = Boolean(joinable) && (await httpJson(joinable!.port, 'GET', '/health', undefined, 3000)).status === 200;
  if (joinable && !healthy && joinable.restarting) {
    // Restarting smaller to give memory back: waited for, not fitted anew
    // -- the fit would count the memory its own restart is about to take.
    const restarting = joinable;
    const label = catalogModel(restarting.modelId)?.label ?? restarting.modelId;
    healthy = await waitForHealth(restarting.port, () => pidIsAlive(restarting.supervisorPid),
      (seconds) => progress({ stage: 'start', message: `${label} is restarting smaller to leave memory for other programs… ${seconds}s` }))
      .then(() => true, () => false); // fallback-ok: the failure is the answer: not healthy, started anew
    joinable = await liveServer(restarting.modelId);
  }
  if (joinable && healthy) {
    if (options.forTurn || !await sessionHeldElsewhere(joinable.modelId, options.sessionId)) await take(joinable.modelId);
    await dropOthers(joinable.modelId);
    const notice = shrinkNotice(joinable.memoryEvent);
    const speed = (await latestMeasurement(joinable.modelId))?.promptPerSecond;
    return {
      baseUrl: `http://127.0.0.1:${joinable.port}/v1`, model: joinable.alias, contextWindow: joinable.context,
      ...(speed ? { promptPerSecond: speed } : {}), ...(notice ? { notice } : {}),
    };
  }

  // A server of this model that is shutting down (its last run just ended
  // and it did not answer) still holds its memory: fitting now would count
  // it against the new start. Wait for it to go.
  if (joinable && !healthy) {
    const leaving = joinable;
    const label = catalogModel(leaving.modelId)?.label ?? leaving.modelId;
    const deadline = Date.now() + 60_000;
    while (pidIsAlive(leaving.supervisorPid) && Date.now() < deadline) {
      progress({ stage: 'start', message: `waiting for the previous ${label} to finish stopping…` });
      await sleep(500);
    }
  }
  // Another model's server that nobody holds is only outliving its last
  // lease and is about to stop; left to do so, its memory would count
  // against this start and refuse a model that fits. Switching models right
  // after a turn on another is what hits this. Stopped now, and waited for.
  for (const leftover of await runningModels()) {
    if (leftover.modelId === joinable?.modelId || await heldByLiveProcess(leftover.modelId)) continue;
    progress({ stage: 'start', message: `stopping ${catalogModel(leftover.modelId)?.label ?? leftover.modelId}, which nothing is using…` });
    await stopServer(leftover.modelId);
  }
  progress({ stage: 'probe', message: 'checking this machine…' });
  const view = await viewMachine(await learnGpuReach(await probeHardware(), (update) => progress({ stage: 'runtime', ...update })));
  const stops = await takeMemoryStops();
  const ranked = rankModels(allLocalModels(), view.hardware, view.budget, view.measurements, view.footprints);
  const eligible = pick ? ranked : (await Promise.all(ranked.map(async (row) => ({ row, bytes: await missingBytes(weightFiles(row.model)) }))))
    .filter(({ bytes }) => bytes === 0).map(({ row }) => row);
  let choice: ReturnType<typeof chooseModel>;
  try { choice = chooseModel(eligible, pick); } catch (error) {
    const stopped = ranked[0] ? stopNotice(stops, ranked[0].model, undefined) : undefined;
    if (!pick && !eligible.length) throw new Error('Choose a model for this computer with /model before its first download.');
    throw stopped ? new Error(`${stopped} ${(error as Error).message}`) : error;
  }
  const model = choice.row.model;
  let startedFit: Fit | undefined;

  const record = await withStartLock(model.id, async () => {
    // Another process may have started it while this one waited.
    const started = await liveServer(model.id);
    if (started) {
      await take(model.id);
      return started;
    }
    await sweepOrphan(model.id);
    const vision = Boolean(options.vision && model.projector);
    const fit = !options.context && !vision ? choice.row.fit : fitModel(model, view.budget, {
      ...(options.context ? { context: options.context } : { context: choice.row.fit.context }),
      vision, footprints: view.footprints[model.id] ?? [],
    });
    if (!fit.fits) throw new Error(`${model.label} would exceed the memory this machine can spare: ${fit.reason}.`);
    startedFit = fit;

    if (!options.allowDownload && await missingBytes([...weightFiles(model), ...(vision && model.projector ? [model.projector] : [])])) {
      throw new Error(`${model.label} is not downloaded. Open /model and confirm its download first.`);
    }
    const runtime = await ensureRuntime(view.build, (update) => progress({ stage: 'runtime', ...update }));
    const modelPath = await ensureModelWeights(model, (update) => progress({ stage: 'download', ...update }), options.signal);
    const projectorPath = options.vision && model.projector
      ? await ensureModelFile(model.projector, (update) => progress({ stage: 'download', ...update }), options.signal) : undefined;

    // The lease exists before the supervisor does: it exits as soon as it
    // finds none.
    await take(model.id);
    try {
      const port = await freePort();
      const ramPart = fit.needBytes - fit.gpuBytes;
      const cacheRamMib = Math.max(0, Math.min(2048, Math.floor((view.budget.ramBytes - ramPart) / 1024 ** 2)));
      const argsFor = (context: number, cacheRam: number): string[] => buildServerArgs({
        modelPath, ...(projectorPath ? { projectorPath } : {}), port, alias: model.id, fit: { ...fit, context },
        threads: threadPlan(view.hardware), cacheRamMib: cacheRam,
        ...(view.budget.gpu ? { fitTargetMib: view.budget.gpu.fitTargetMib } : {}),
      });
      const args = argsFor(fit.context, cacheRamMib);
      // Watched only on the CPU: a model on a discrete card holds VRAM,
      // which neither MemAvailable nor its RSS shows, and restarting it
      // smaller would free card memory other programs are not short of.
      const watched = fit.placement === 'cpu' || Boolean(view.budget.gpu?.unified);
      const libraryVariable = process.platform === 'win32' ? 'PATH' : process.platform === 'darwin' ? 'DYLD_LIBRARY_PATH' : 'LD_LIBRARY_PATH';
      progress({ stage: 'start', message: `starting ${model.label}…` });
      const started = await startSupervisor({
        modelId: model.id, alias: model.id, context: fit.context, port,
        command: runtime.serverPath, args,
        env: { [libraryVariable]: [runtime.directory, process.env[libraryVariable] ?? ''].filter(Boolean).join(delimiter) },
        dir: serverDir(model.id), idleMs: IDLE_MS, pollMs: 2000,
        ...(watched ? {
          memory: {
            bufferBytes: view.budget.bufferBytes, sampleMs: 2000, footprintsFile: footprintsFile(model.id), machine: view.machine,
            cacheType: fit.cacheType, parallel: fit.parallel, vision, mmap: usesMmap(fit.placement),
            current: {
              context: fit.context, cacheRamMib, kvBytes: kvCacheBytes(model.kv, fit.context, fit.cacheType, fit.parallel),
              footprintKey: footprintKey({ context: fit.context, cacheType: fit.cacheType, parallel: fit.parallel, vision }),
            },
            shrinks: shrinkSteps(model, fit, cacheRamMib, vision, argsFor),
          },
        } : {}),
      });
      await waitForHealth(port, () => pidIsAlive(started.supervisorPid),
        (seconds) => progress({ stage: 'start', message: `loading ${model.label}… ${seconds}s` }));
      return started;
    } catch (error) {
      await dropOthers();
      await stopServer(model.id);
      const tail = await logTail(model.id);
      throw new Error(`${model.label} did not start: ${(error as Error).message}${tail ? `\n${tail}` : ''}`);
    }
  });
  await dropOthers(model.id);
  // One started by another process may still be loading.
  await waitForHealth(record.port, () => pidIsAlive(record.supervisorPid),
    (seconds) => progress({ stage: 'start', message: `loading ${model.label}… ${seconds}s` }));

  let measured = view.measurements[model.id];
  if (!measured) {
    progress({ stage: 'measure', message: `measuring ${model.label} on this machine…` });
    measured = await measureServer(record.port, record.alias);
    await writeMeasurement(view.machine, model.id, measured);
  }
  const notice = [stopNotice(stops, model, startedFit ?? { context: record.context }), choice.notice, describe(model, measured)]
    .filter(Boolean).join(' ') || undefined;
  const speed = (await latestMeasurement(model.id))?.promptPerSecond;
  return {
    baseUrl: `http://127.0.0.1:${record.port}/v1`, model: record.alias, contextWindow: record.context,
    ...(speed ? { promptPerSecond: speed } : {}), ...(notice ? { notice } : {}),
  };
}

/** The session no longer uses a local model. Its server stops once no
 * other session holds it. */
export async function releaseLocalModel(sessionId: string): Promise<void> {
  await removeLeases(sessionId);
}

/** The turn that held a model is over: its lease goes. The server stops once no one else holds it, so a window still
 * showing the chat keeps it, and one that left the chat lets it go. */
export async function releaseLocalModelTurn(sessionId: string): Promise<void> {
  await removeTurnLeases(sessionId);
}

/** A model already running for this chat, held for whoever shows it: nothing is started or loaded, so it costs two
 * file operations. False when none is running (a turn that failed to bring it up leaves nothing to hold). */
export async function holdRunningLocalModel(sessionId: string, modelId?: string): Promise<boolean> {
  const record = modelId ? await liveServer(modelId) : (await runningModels())[0];
  if (!record) return false;
  await writeLease(record.modelId, sessionId);
  await removeLeases(sessionId, record.modelId);
  return true;
}

let exitHookInstalled = false;

/** Call once at startup: every lease this process holds is removed as it
 * exits. The supervisor would notice the dead process anyway; this makes
 * it immediate. */
export function releaseLocalModelsOnExit(): void {
  // Idempotent, so every entry point that may take a lease can call it
  // without stacking one exit listener per call.
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', removeAllOwnLeasesSync);
}

interface LocalModelChoice {
  id: string;
  label: string;
  /** The Hugging Face repo its weights come from: ClikDeploy can plan and price the same model from it. */
  repo: string;
  detail: string;
  /** What a list says about it: what it takes (a download, or that it is on disk) and how fast it writes. `detail` has the rest -- the
   * backend, the first-reply estimate, the context, where it came from -- for a screen that has room and a reason to read it. */
  brief: string;
  fits: boolean;
  /** Passes the first-reply and deep-turn speed bars. */
  recommended: boolean;
  downloadBytes: number;
}

function placementLabel(row: RankedModel, view: MachineView): string {
  const gpu = view.budget.gpu?.backend.toUpperCase();
  return row.fit.placement === 'cpu' ? 'CPU' : row.fit.placement === 'gpu' ? gpu ?? 'GPU' : `${gpu ?? 'GPU'}+CPU`;
}

/** Pinned catalog and remote-header rows, filtered to models that fit memory.
 * First-reply and deep-conversation speed decide recommendation and order. */
export async function localModelChoices(query?: string): Promise<LocalModelChoice[]> {
  const initial = await viewMachine();
  // What the machine could hold, not what is free this moment: the candidates found for it stay good as memory comes and goes.
  // Models already known are registered at once; a refresh that is due runs in the background (discover.ts).
  // What the user typed is looked up on Hugging Face too, in the background like the rest; the list shows it once it is found.
  await discoverHuggingFaceModels(weightCapacityBytes(initial.hardware), query ? { query } : {});
  const view = await viewMachine();
  const rows: LocalModelChoice[] = [];
  for (const row of rankModels(allLocalModels(), view.hardware, view.budget, view.measurements, view.footprints)) {
    if (!row.fit.fits) continue;
    const downloadBytes = await missingBytes(weightFiles(row.model));
    const basis = row.fit.placement === 'cpu' ? 'estimated at 80% context' : 'short-context estimate; deep GPU speed unverified';
    const speed = row.measured?.promptPerSecond
      ? `${basis}: ${Math.round(row.speed.promptPerSecond)} tok/s reading, ${Math.round(row.speed.generatePerSecond)} writing (calibrated after a short run)${row.measured.toolCalls ? '' : ', no tool calls'}`
      : `${basis}: ${Math.round(row.speed.promptPerSecond)} tok/s reading, ${Math.round(row.speed.generatePerSecond)} writing`;
    const first = row.firstReply;
    const firstLabel = `first reply ~${Math.round(first.brief)}–${Math.round(first.long)}s after loading`;
    const parts = [placementLabel(row, view), firstLabel, speed, `${Math.round(row.fit.context / 1024)}K context`,
      ...(row.model.discovered ? [`Hugging Face ${row.model.weights.repo}`, 'tool use unverified'] : [])];
    parts.push(downloadBytes ? `${formatBytes(downloadBytes)} download` : 'downloaded');
    const writing = Math.round(row.speed.generatePerSecond);
    const brief = [downloadBytes ? `${formatBytes(downloadBytes)} download` : 'downloaded', writing > 0 ? `~${writing} tok/s` : '',
      // The one caveat that changes a choice: a coding agent needs tool calls, and a model found on Hugging Face has not shown it can.
      ...(row.model.discovered ? ['tool use unverified'] : [])].filter(Boolean).join(' · ');
    rows.push({ id: row.model.id, label: row.model.label, repo: row.model.weights.repo, detail: parts.join(' · '), brief, fits: row.fit.fits, recommended: row.passes, downloadBytes });
  }
  return rows;
}
