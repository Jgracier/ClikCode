/** Credentials taken out of anything search shows: a snippet, a block of a
 * conversation, a live step. A chat is full of pasted keys and tokens, and
 * what search returns goes to a model (and from a vendor agent, to its
 * vendor), so every string leaves through `maskSecrets` (runtime/secret-mask.ts). */
import { maskSecretText } from '../runtime/secret-mask.js';

export const maskSecrets = (text: string): string => maskSecretText(text);
