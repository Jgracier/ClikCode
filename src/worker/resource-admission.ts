/** Admission is separate from emergency stopping: pressure can justify delaying
 * new work, but cannot identify a process that is safe to kill. */
import { readFile } from 'node:fs/promises';
import { lifecycle } from '../runtime/lifecycle-log.js';

export interface HostPressure { cpu?: number; io?: number; memory?: number }
type Resource = keyof HostPressure;
const LIMITS: Record<Resource, number> = { cpu: 80, io: 20, memory: 10 };

export function pressureAverage(text: string, mode: 'some' | 'full'): number | undefined {
  const value = Number(new RegExp(`^${mode}\\s+avg10=([\\d.]+)(?:\\s|$)`, 'm').exec(text)?.[1]);
  return Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined;
}

/** PSI's avg10 already smooths momentary spikes. CPU uses `some`: host CPU
 * `full` is not a useful measure of runnable tasks waiting for a core. */
export async function readHostPressure(platform: NodeJS.Platform = process.platform,
  read: (path: string) => Promise<string> = path => readFile(path, 'utf8')): Promise<HostPressure> {
  if (platform !== 'linux') return {};
  const kinds = ['cpu', 'io', 'memory'] as const;
  const values = await Promise.all(kinds.map(async kind => {
    try { return pressureAverage(await read(`/proc/pressure/${kind}`), kind === 'cpu' ? 'some' : 'full'); }
    catch { /* fallback-ok: older kernels without pressure files do not block work */ return undefined; } // Older kernels and unavailable probes do not block work.
  }));
  return Object.fromEntries(kinds.map((kind, i) => [kind, values[i]]));
}

export class ResourceBusyError extends Error {
  readonly code = 'RESOURCE_BUSY';
  readonly retryAfterMs = 10_000;
  constructor(readonly resource: Resource, readonly percent: number) {
    super(`RESOURCE_BUSY: ${resource} pressure is ${percent.toFixed(1)}% over the last 10 seconds. The new workload was not started. Continue with existing work or resource diagnostics; retry this launch after pressure falls. This is local resource backpressure, not a command or website failure.`);
  }
}

/** No sleeping tool call and no new process while overloaded. Callers retain
 * their normal cancellation and retry policies. Already running work is untouched. */
export async function admitResourceWorkload(kind: 'command' | 'browser',
  read: () => Promise<HostPressure> = () => process.env.CLIKCODE_RESOURCE_ADMISSION === '0' ? Promise.resolve({}) : readHostPressure()): Promise<void> {
  const pressure = await read();
  for (const resource of ['memory', 'io', 'cpu'] as const) {
    const percent = pressure[resource];
    if (percent === undefined || !Number.isFinite(percent) || percent < LIMITS[resource]) continue;
    lifecycle('resource.admission', { kind, resource, percent, admitted: false });
    throw new ResourceBusyError(resource, percent);
  }
}
