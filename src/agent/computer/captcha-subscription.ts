/** Picture votes on the initiating chat's native subscription. Concurrent tile
 * questions share one model turn; only two native processes run at once. */
import { fallback } from '../../runtime/lifecycle-log.js';
import type { ImageInput, ModelClient } from '../model-client.js';
import { agentRoute } from '../headless/route.js';
import { helperRoutes } from '../headless/models.js';
import { catalogTurn } from '../headless/catalog-turn.js';
import type { HarnessState } from '../../session/model.js';
import type { Voter } from './captcha-model.js';
import { stopTree, killOnExit } from './run-cli.js';

const TURN_MS = 90_000;
const AT_ONCE = 2;
type Step = ModelClient['step'];
type Request = Parameters<Step>[0];
type Route = Exclude<ReturnType<typeof agentRoute>, { error: string }>;

/** Independent model routes from the initiating harness's current catalog. */
export async function captchaRoutes(state: Pick<HarnessState, 'sessions' | 'accounts'>, sessionId?: string, accountId?: string): Promise<Route[]> {
  return helperRoutes(state, { sessionId, ...(accountId ? { accountId } : {}), count: 2, purpose: 'vision' });
}

let running = 0;
const waiting: Array<() => void> = [];
async function turnstile<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  if (running < AT_ONCE) running++;
  else await new Promise<void>((resolve, reject) => {
    const grant = (): void => { signal.removeEventListener('abort', cancel); running++; resolve(); };
    const cancel = (): void => { const at = waiting.indexOf(grant); if (at >= 0) waiting.splice(at, 1); reject(signal.reason); };
    waiting.push(grant);
    signal.addEventListener('abort', cancel, { once: true });
  });
  try { signal.throwIfAborted(); return await work(); }
  finally { running--; waiting.shift()?.(); }
}

export function subscriptionArgs(command: 'claude' | 'codex', prompt: string, files: string[], dir: string, config: string, final: string, model: string): string[] {
  return command === 'codex'
    ? ['exec', '-m', model, '--output-schema', `${dir}/answers.schema.json`, '--ephemeral', '--ignore-user-config', '--skip-git-repo-check', '-C', dir, '-s', 'read-only', '-c', 'approval_policy="never"', '-c', 'features.shell_tool=false', '-c', 'web_search="disabled"', ...files.flatMap(file => ['-i', file]), '-o', final, prompt]
    : ['-p', prompt, '--model', model, '--output-format', 'text', '--mcp-config', config, '--strict-mcp-config', '--tools', 'Read', '--allowedTools', 'Read', '--permission-mode', 'dontAsk', '--no-session-persistence'];
}

type Pending = { request: Request; resolve: (result: Awaited<ReturnType<Step>>) => void; reject: (error: unknown) => void };
const batches = new Map<string, Pending[]>();
const extension = (image: ImageInput): string => /png/.test(image.mimeType) ? 'png' : /webp/.test(image.mimeType) ? 'webp' : 'jpg';

async function answerBatch(route: Route, pending: Pending[]): Promise<void> {
  const live = pending.filter(item => !item.request.signal?.aborted);
  for (const item of pending) if (item.request.signal?.aborted) item.reject(item.request.signal.reason);
  if (!live.length) return;
  const stopped = new AbortController();
  const cancelled = (): void => { if (live.every(item => item.request.signal?.aborted)) stopped.abort(); };
  for (const item of live) item.request.signal?.addEventListener('abort', cancelled);
  try {
    await turnstile(async () => {
      const [{ mkdtemp, writeFile, readFile, rm }, { tmpdir }, { join }, { spawn }, { subscriptionCliEnvironment }] = await Promise.all([import('node:fs/promises'), import('node:os'), import('node:path'), import('node:child_process'), import('../../harness/transport/profile-environment.js')]);
      const dir = await mkdtemp(join(tmpdir(), 'clikcode-captcha-'));
      try {
        const files: string[] = [];
        const questions = [];
        for (const [id, item] of live.entries()) {
          const text = item.request.items.find(entry => entry.type === 'text') as { text: string; images?: ImageInput[] } | undefined;
          const pictures: string[] = [];
          for (const [index, image] of (text?.images ?? []).entries()) {
            const file = join(dir, `question-${id}-picture-${index}.${extension(image)}`);
            await writeFile(file, Buffer.from(image.data, 'base64'));
            files.push(file); pictures.push(file);
          }
          questions.push({ id, instruction: item.request.system, question: text?.text ?? '', pictures });
        }
        const config = join(dir, 'mcp.json'), final = join(dir, 'final.txt');
        await writeFile(config, JSON.stringify({ mcpServers: {} }));
        // The batch envelope is a transport contract, not an instruction a model may
        // reinterpret as one bare answer for the whole grid.
        await writeFile(join(dir, 'answers.schema.json'), JSON.stringify({
          type: 'object', additionalProperties: false, required: ['answers'],
          properties: { answers: { type: 'array', minItems: live.length, maxItems: live.length,
            items: { type: 'object', additionalProperties: false, required: ['id', 'answer'],
              properties: { id: { type: 'integer', minimum: 0, maximum: live.length - 1 }, answer: { type: 'string' } } } } },
        }));
        const prompt = `Answer every picture question independently. Read each question's picture files. Return JSON only: {"answers":[{"id":0,"answer":"..."}]}. Each answer is a string containing exactly the format that question asks for.\n${JSON.stringify(questions)}`;
        let text = '';
        if (route.harness !== 'claude' && route.harness !== 'codex') {
          const { isolatedHelperEnvironment } = await import('../headless/environment.js');
          text = await catalogTurn({ harness: route.harness, model: route.model!, prompt, dir,
            environment: await isolatedHelperEnvironment(route.harness, route.account, dir), images: files,
            signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(TURN_MS)]) });
        } else {
        const child = spawn(route.harness, subscriptionArgs(route.harness, prompt, files, dir, config, final, route.model!), { cwd: dir, env: subscriptionCliEnvironment(route.account.nativeProfile!), stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
        const forget = killOnExit(child);

        child.stdout!.on('data', chunk => { text = (text + String(chunk)).slice(-32_000); });
        let diagnostic = '';
        child.stderr!.on('data', chunk => { diagnostic = (diagnostic + String(chunk)).slice(-2000); });
        const kill = (): void => stopTree(child);
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; kill(); }, TURN_MS);
        stopped.signal.addEventListener('abort', kill, { once: true });
        if (stopped.signal.aborted) kill();
        const code = await new Promise<number | null>(resolve => { child.once('close', resolve); child.once('error', () => resolve(-1)); });
        clearTimeout(timer); forget(); stopped.signal.removeEventListener('abort', kill);
        stopped.signal.throwIfAborted();
        if (timedOut) throw new DOMException(`The ${route.harness} picture turn exceeded ${TURN_MS / 1000}s.`, 'TimeoutError');
        if (route.harness === 'codex') text = await readFile(final, 'utf8').catch(fallback('agent/computer/captcha-subscription', ''));
        if (code !== 0) {
          const { scrubSecrets } = await import('./secret-scrubber.js');
          throw new Error(`The ${route.harness} picture voter did not answer (exit ${code}): ${scrubSecrets(diagnostic).slice(-500)}`);
        }
        }
        const parsed = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) as { answers?: Array<{ id: number; answer: string }> };
        if (!Array.isArray(parsed.answers)) throw new Error('The picture voter did not return its answers.');
        const answers = new Map<number, string>();
        for (const answer of parsed.answers) {
          if (!Number.isInteger(answer.id) || answer.id < 0 || answer.id >= live.length || typeof answer.answer !== 'string' || answers.has(answer.id)) throw new Error('The picture voter returned an invalid or repeated question id.');
          answers.set(answer.id, answer.answer);
        }
        for (const [id, item] of live.entries()) {
          if (item.request.signal?.aborted) item.reject(item.request.signal.reason);
          else if (!answers.has(id)) item.reject(new Error('The picture voter omitted this question.'));
          else item.resolve({ text: answers.get(id)! } as Awaited<ReturnType<Step>>);
        }
      } finally { await rm(dir, { recursive: true, force: true }); }
    }, stopped.signal);
  } catch (error) { for (const item of live) item.reject(error); }
  finally { for (const item of live) item.request.signal?.removeEventListener('abort', cancelled); }
}

export async function subscriptionVoters(): Promise<Voter[]> {
  const { readState } = await import('../../session/state/read.js');
  const routes = await captchaRoutes(await readState({ transcripts: [] }), process.env.CLIKCODE_SESSION_ID ?? process.env.CLIKCODE_CONNECTOR_SESSION_ID, process.env.CLIKCODE_AGENT_ACCOUNT);
  return routes.map(nativePictureVoter);
}

/** A model client for an already selected native chat route. */
export function nativePictureVoter(route: Route): Voter {
  return { name: `${route.harness}:${route.model}`, key: `${route.harness}:${route.account.id}:${route.model}`, client: { step: ((request: Request) => new Promise((resolve, reject) => {
    const key = `${route.sessionId}:${route.account.id}:${route.model}`;
    let batch = batches.get(key);
    if (!batch) {
      batch = []; batches.set(key, batch);
      // Coalesce the simultaneous squares of one grid into one native model turn.
      setTimeout(() => { batches.delete(key); for (let at = 0; at < batch!.length; at += 12) void answerBatch(route, batch!.slice(at, at + 12)); }, 10);
    }
    batch.push({ request, resolve, reject });
  })) as Step } as ModelClient };
}
