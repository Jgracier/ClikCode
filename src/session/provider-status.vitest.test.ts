/** The provider status next to the compat flag: claude through the legacy shim is still ready when signed in. */
import { describe, expect, it, vi } from 'vitest';

const compat = vi.hoisted(() => ({ active: true }));
vi.mock('../harness/compat/macos-legacy.js', () => ({ macosCompatActive: () => compat.active }));
const { providerStateOf } = await import('./provider-status.js');

describe('provider status with the macOS compat shim', () => {
  it('stays ready or not-signed-in, and adds compat only for an installed claude', () => {
    expect(providerStateOf({ command: 'claude' }, true, true)).toEqual({ status: 'ready', compat: true });
    expect(providerStateOf({ command: 'claude' }, true, false)).toEqual({ status: 'not-signed-in', compat: true });
    expect(providerStateOf({ command: 'claude' }, false, false)).toEqual({ status: 'not-installed' });
    expect(providerStateOf({ command: 'codex' }, true, true)).toEqual({ status: 'ready' });
  });
  it('says nothing about compat when the shim is not in use', () => {
    compat.active = false;
    expect(providerStateOf({ command: 'claude' }, true, true)).toEqual({ status: 'ready' });
  });
});
