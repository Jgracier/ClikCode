/** `/update <harness>`: bring one of the vendor CLIs ClikCode drives up to date, by its own update command (install.ts updateHarness).
 * `/update` alone and `/update <commit>` stay ClikCode's own update (remote/self-update.ts); `/update all` updates every harness
 * installed here. */
import { allLocalHarnesses } from '../../../runtime/lazy-bridge.js';
import type { AiLocalHarnessDefinition } from '../../definition.js';
import { resolveBinaryPath } from './binary.js';
import { clearNativeHarnessInspectionCache } from './inspect.js';
import { updateHarness } from './install.js';

const normal = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, '');

/** The harness a typed name means (its command, its display name, with or without the space), or undefined for ClikCode's own update. */
export function harnessNamed(args: string, harnesses: readonly AiLocalHarnessDefinition[] = allLocalHarnesses()): AiLocalHarnessDefinition | 'all' | undefined {
  const typed = normal(args);
  if (!typed || /^[0-9a-f]{7,40}$/i.test(args.trim()) || typed === 'clikcode') return undefined;
  if (typed === 'all' || typed === 'harnesses') return 'all';
  const found = harnesses.find((harness) => normal(harness.command) === typed || normal(harness.displayName) === typed || normal(harness.binary ?? '') === typed);
  if (found) return found;
  throw new Error(`/update takes a commit (7 to 40 hex characters) for ClikCode, or a harness to update: ${harnesses.map((harness) => harness.command).join(', ')}, or all; not "${args.trim()}".`);
}

/** Updates the harness (or all installed ones), reporting each step as a line; resolves with the text to show. */
export async function updateHarnessCommand(target: AiLocalHarnessDefinition | 'all', line: (text: string) => void = () => undefined): Promise<string> {
  const harnesses = target === 'all' ? await installedOnes() : [target];
  if (!harnesses.length) return 'No harness is installed here.';
  const lines: string[] = [];
  for (const harness of harnesses) {
    line(`updating ${harness.displayName}…`);
    const outcome = await updateHarness(harness);
    clearNativeHarnessInspectionCache(harness.command);
    lines.push(`${outcome.ok ? '✓' : '✗'} ${outcome.text}`);
  }
  return lines.join('\n');
}

async function installedOnes(): Promise<AiLocalHarnessDefinition[]> {
  const out: AiLocalHarnessDefinition[] = [];
  for (const harness of allLocalHarnesses()) if (harness.binary && await resolveBinaryPath(harness.binary)) out.push(harness);
  return out;
}
