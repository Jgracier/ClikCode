import type { BrowserType } from 'playwright-core';
import { expect, it, vi } from 'vitest';
import { admitResourceWorkload, ResourceBusyError } from '../../worker/resource-admission.js';
import { launchComputerBrowser } from './browser-launch.js';

vi.mock('../../worker/resource-admission.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../worker/resource-admission.js')>(),
  admitResourceWorkload: vi.fn(),
}));

it('defers a new browser without launching or attempting a browser installation', async () => {
  const error = new ResourceBusyError('memory', 20);
  vi.mocked(admitResourceWorkload).mockRejectedValue(error);
  const launchPersistentContext = vi.fn();
  const install = vi.fn();
  await expect(launchComputerBrowser({ launchPersistentContext } as unknown as BrowserType,
    'unused', {}, 'unused', install)).rejects.toBe(error);
  expect(launchPersistentContext).not.toHaveBeenCalled();
  expect(install).not.toHaveBeenCalled();
});

it('defers a second lane\'s browser the same way: more lanes cannot overload the machine', async () => {
  vi.stubEnv('CLIKCODE_BROWSER_LANE', 'loop');
  try {
    const error = new ResourceBusyError('memory', 20);
    vi.mocked(admitResourceWorkload).mockRejectedValue(error);
    const launchPersistentContext = vi.fn();
    await expect(launchComputerBrowser({ launchPersistentContext } as unknown as BrowserType, 'unused', {}, 'unused', vi.fn())).rejects.toBe(error);
    expect(admitResourceWorkload).toHaveBeenCalledWith('browser');
    expect(launchPersistentContext).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});
