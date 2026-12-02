/** Installs and updates of ClikCode on other machines that run in the
 * background of this window: started from /machine or the board, they go on
 * while the user goes back (←) to other chats. /machine shows each one's step
 * on its row, and the chat on screen gets a line when it ends. */

export interface InstallJob {
  readonly machineId: string;
  readonly kind: 'install' | 'update';
  /** The step now running, `index` of `total` (none before the first). */
  step?: string;
  index?: number;
  total?: number;
}

const jobs = new Map<string, InstallJob>();
const waiting = new Set<() => void>();
/** Machines whose last install was refused the login: the next one asks which user first. */
const refused = new Set<string>();

function changed(): void {
  const listeners = [...waiting];
  waiting.clear();
  for (const listener of listeners) listener();
}

/** The job running for `machineId`, if any. */
export function installJobOf(machineId: string): InstallJob | undefined {
  return jobs.get(machineId);
}

/** What a machine's row says while its job runs: `installing · 3/8 build`. */
export function installJobText(job: InstallJob): string {
  const verb = job.kind === 'install' ? 'installing ClikCode' : 'updating ClikCode';
  return job.step && job.index && job.total ? `${verb} · ${job.index}/${job.total} ${job.step}` : `${verb}…`;
}

/** Promises that settle at each of the next `count` changes to any job: a
 * picker's `refresh` (each settles once, so one per change). */
export function installJobChanges(count = 64): Promise<void>[] {
  if (jobs.size === 0) return [];
  const stages: Promise<void>[] = [];
  let previous: Promise<void> = Promise.resolve();
  for (let at = 0; at < count; at += 1) {
    // Once none is running, the rest settle at once: nothing more will change.
    previous = previous.then(() => (jobs.size === 0 ? undefined : new Promise<void>((resolve) => { waiting.add(resolve); })));
    stages.push(previous);
  }
  return stages;
}

/** Settles once no job is running. */
export async function installJobsSettled(): Promise<void> {
  while (jobs.size > 0) await new Promise<void>((resolve) => { waiting.add(resolve); });
}

/** Whether the last install on `machineId` was refused the login. */
export function loginWasRefused(machineId: string): boolean {
  return refused.has(machineId);
}

/** Runs `work` as `machineId`'s job; undefined when one is already running there. */
export function runInstallJob<T>(
  machineId: string, kind: InstallJob['kind'],
  work: (progress: (step: string, index: number, total: number) => void) => Promise<T & { refusedLogin?: boolean }>,
): Promise<T> | undefined {
  if (jobs.has(machineId)) return undefined;
  const job: InstallJob = { machineId, kind };
  jobs.set(machineId, job);
  changed();
  return work((step, index, total) => {
    job.step = step;
    job.index = index;
    job.total = total;
    changed();
  }).then((result) => {
    if (result.refusedLogin) refused.add(machineId);
    else refused.delete(machineId);
    return result;
  }).finally(() => {
    jobs.delete(machineId);
    changed();
  });
}
