/** Admission is separate from emergency stopping: pressure can justify delaying
 * new work, but cannot identify a process that is safe to kill. */
import { setTimeout as sleep } from 'node:timers/promises';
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

export function resourceBusyResult(error: ResourceBusyError) {
  return {
    output: error.message, isError: true,
    structuredContent: { code: error.code, retryAfterMs: error.retryAfterMs, resource: error.resource, started: false },
  };
}

/** Briefly hold a launch through transient pressure, then report backpressure. */
export async function admitResourceWorkload(kind: 'command' | 'browser', signal?: AbortSignal,
  read: () => Promise<HostPressure> = () => process.env.CLIKCODE_RESOURCE_ADMISSION === '0' ? Promise.resolve({}) : readHostPressure()): Promise<void> {
  const deadline = performance.now() + 10_000;
  for (;;) {
    signal?.throwIfAborted();
    const pressure = await read();
    signal?.throwIfAborted();
    const resource = (['memory', 'io', 'cpu'] as const).find(key => (pressure[key] ?? 0) >= LIMITS[key] && Number.isFinite(pressure[key]));
    if (!resource) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      const percent = pressure[resource]!;
      lifecycle('resource.admission', { kind, resource, percent, admitted: false });
      throw new ResourceBusyError(resource, percent);
    }
    await sleep(Math.min(1000, remaining), undefined, { signal });
  }
}
