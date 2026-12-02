import { stateDirectory } from '../session/store/paths.js';
import { ensureBreakawayHelper } from '../worker/windows-breakaway.js';

/** `clikcode windows-helper`: builds the program that starts session workers
 * outside a Windows SSH session's job (worker/windows-breakaway.ts), so that
 * starting a worker never compiles anything. Run by the install's check. */
export function installWindowsHelper(): void {
  if (process.platform !== 'win32') return;
  process.stdout.write(`${ensureBreakawayHelper(stateDirectory())}\n`);
}
