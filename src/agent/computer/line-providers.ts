/** The registry every consumer reads through: this machine's own lines, then every platform's. Adding a source is a platform offering
 * `lines` (platform/platform.ts) or `lines.register(provider)`, or a row in the `lineProviders` order setting, never a branch in a consumer. */
import { platforms } from '../../platform/index.js';
import { createLocalLineProvider } from './line-provider-local.js';
import { LineRegistry } from './line-provider.js';

export const lines = new LineRegistry(() => platforms.with('lines').map(platform => platform.lines)).register(createLocalLineProvider());
