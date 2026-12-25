/** One ClikDeploy platform tool, called from inside ClikCode by its name: through the same proxy the harness's ClikDeploy tools use
 * (commands/clikdeploy-mcp-serve.ts), so the sign-in, the key that was handed to the chat, a refused key set aside and the chat's
 * permission mode are decided in that one place. `call_tool` is the platform's door to every tool; nothing here names a tool. */
import { clikDeployConnectionCandidates } from './clikdeploy-session.js';

type Json = Record<string, any>;
type Proxy = (message: { jsonrpc: '2.0'; id: number; method: string; params: Json }) => Promise<Json | undefined>;

/** Whether this machine is signed in to ClikDeploy at all (no network). */
export const clikDeploySignedIn = (): boolean => clikDeployConnectionCandidates().length > 0;

let proxy: Promise<Proxy> | undefined;
const sharedProxy = (): Promise<Proxy> => proxy ??= import('../../commands/clikdeploy-mcp-serve.js').then(module => module.createClikDeployProxy() as Proxy);

/** The platform's answer to `name`, parsed from its JSON text. Throws its refusal. */
export async function callPlatformTool(name: string, args: Json = {}, signal?: AbortSignal): Promise<unknown> {
  signal?.throwIfAborted();
  const asking = (await sharedProxy())({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'clikdeploy_call_tool', arguments: { name, arguments: args } } });
  const reply = await (signal ? Promise.race([asking, new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))]) : asking);
  const result = reply?.result as Json | undefined;
  const text = (result?.content as Array<{ text?: string }> | undefined)?.map(part => part.text ?? '').join('') ?? '';
  if (!result || result.isError) throw new Error(text || `ClikDeploy did not answer ${name}.`);
  if (result.structuredContent) return result.structuredContent;
  try { return JSON.parse(text); } catch { return text; } // fallback-ok: a tool that answers in words
}
