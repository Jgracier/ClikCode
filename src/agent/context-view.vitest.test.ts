import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ConversationItem, ToolSpec } from './model-client.js';
import type { ToolContext } from './tool-contract.js';
import { ContextFitError, MIN_CONTEXT_SCALE, estimateRequestTokens, fitContext, isHarnessNote, learnScale, outputRoom, responseReserve, shrinkArgs } from './context-view.js';
import { exposeSpecialists } from './on-demand-tools.js';
import { defaultTools, toolSpecs } from './tools/registry.js';
import { readContextTool } from './tools/read-context.js';
import { retainToolOutput } from './tool-output.js';
import { fullRecordPath } from '../session/full-record.js';
import { toolOutputDir } from './security.js';

const roots: string[] = [];
afterEach(async () => { for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function temp() { const dir = await mkdtemp(join(tmpdir(), 'context-fit-')); roots.push(dir); return dir; }
const user = (text: string): ConversationItem => ({ type: 'text', role: 'user', text });
function history(count: number): ConversationItem[] {
  const items = [user('Keep existing permissions. Do not delete customer data.')];
  for (let i = 0; i < count; i++) items.push(
    { type: 'text', role: 'assistant', text: `Inspecting file ${i}` },
    { type: 'tool_call', name: 'read_file', id: `r${i}`, args: { path: `file-${i}` } },
    { type: 'tool_result', name: 'read_file', id: `r${i}`, output: `file ${i}\n${'old diagnostic output '.repeat(400)}\nend ${i}` },
  );
  return [...items, user('Fix file 19 without changing permissions.')];
}
const tools: ToolSpec[] = ['read_file', 'read_context', 'load_tools'].map((name) => ({ name, description: name, parameters: { type: 'object', properties: {} } }));

it.each([4096, 8192, 16384, 32768, 131072])('fits a %i-token model while preserving user requests, call pairs and the durable input', (window) => {
  const items = history(30);
  const original = JSON.stringify(items);
  const view = fitContext({ system: 'Follow the user and preserve permissions.', items, tools, window });
  expect(view.estimatedTokens + responseReserve(window) + Math.max(128, Math.ceil(window * .05))).toBeLessThanOrEqual(window);
  expect(view.items.filter((item) => item.type === 'text' && item.role === 'user')).toEqual(items.filter((item) => item.type === 'text' && item.role === 'user'));
  const calls = new Set(view.items.flatMap((item) => item.type === 'tool_call' ? [item.id] : []));
  for (const item of view.items) if (item.type === 'tool_result') expect(calls.has(item.id)).toBe(true);
  expect(JSON.stringify(items)).toBe(original);
  expect(view.items.some((item) => item.type === 'summary')).toBe(false);
});

it('keeps a fitting request byte-stable and accounts for UTF-8, schemas and images', () => {
  const items = [user('hello')];
  expect(fitContext({ system: 's', items, tools, window: 131072 }).items).toBe(items);
  expect(estimateRequestTokens('界'.repeat(100), items, tools)).toBeGreaterThan(estimateRequestTokens('x'.repeat(100), items, tools));
  expect(estimateRequestTokens('s', [{ ...user('image'), type: 'text', role: 'user', text: 'image', images: [{ mimeType: 'image/png', data: 'x'.repeat(100000) }] }], tools)).toBeLessThan(5000);
});

it('fails explicitly when essential user instructions cannot fit', () => {
  expect(() => fitContext({ system: 'policy', items: [user('mandatory '.repeat(20000))], tools, window: 4096 })).toThrow(ContextFitError);
});

it('never alters signed reasoning or splits its tool step', () => {
  const items: ConversationItem[] = [user('task'), { type: 'reasoning', text: 'signed thought', signature: 'signature', model: 'm' }, { type: 'tool_call', name: 'read_file', id: 'signed', args: {} }, { type: 'tool_result', name: 'read_file', id: 'signed', output: 'x'.repeat(40000) }];
  const view = fitContext({ system: 's', items, tools, window: 4096 });
  expect(view.items.find((item) => item.type === 'reasoning')).toEqual(items[1]);
  expect(view.items.some((item) => item.type === 'tool_call' && item.id === 'signed')).toBe(true);
});

it('defers specialist schemas, then restores them from the transcript without changing execution definitions', () => {
  const definitions = defaultTools();
  const exposure = exposeSpecialists(definitions);
  const first = exposure.advertised([]);
  expect(first.some((tool) => tool.name === 'web_fetch')).toBe(false);
  expect(first.some((tool) => tool.name === 'load_tools')).toBe(true);
  expect(JSON.stringify(toolSpecs(first)).length).toBeLessThan(JSON.stringify(toolSpecs(definitions)).length);
  const restored = exposure.advertised([{ type: 'tool_call', id: 'load', name: 'load_tools', args: { tools: ['web_fetch'] } }]);
  expect(restored.find((tool) => tool.name === 'web_fetch')).toBe(definitions.find((tool) => tool.name === 'web_fetch'));
});

it('retrieves omitted middle evidence from the full session history and isolates handoff records', async () => {
  const stateDir = await temp();
  const items: ConversationItem[] = [{ type: 'tool_result', id: 'r1', name: 'read_file', output: `${'x'.repeat(10000)}critical evidence${'y'.repeat(10000)}` }];
  const reader = readContextTool(() => items);
  const ctx = { stateDir, sessionId: 's1', outputCap: 1024 } as ToolContext;
  expect((await reader.run({ source: 'tool', id: 'r1', query: 'critical evidence', limit: 512 }, ctx)).output).toContain('critical evidence');
  expect((await reader.run({ id: 'item:0', offset: 9950, limit: 512 }, ctx)).output).toContain('critical evidence');
  expect((await reader.run({ id: '../../other' }, ctx)).isError).toBe(true);
  const file = fullRecordPath(stateDir, 's1');
  await mkdir(join(stateDir, 'records'), { recursive: true });
  await writeFile(file, `${'a'.repeat(8190)}boundary needle${'b'.repeat(10000)}`);
  expect((await reader.run({ source: 'handoff', query: 'boundary needle', limit: 512 }, ctx)).output).toContain('boundary needle');
  expect((await readContextTool(() => items, false).run({ source: 'handoff' }, ctx)).isError).toBe(true);
  expect((await reader.run({ source: 'handoff' }, { ...ctx, sessionId: 's2' })).isError).toBe(true);
});

it('saves full oversized outputs once in private session artifacts and supplies a bounded reference', async () => {
  const stateDir = await temp();
  const output = `head\n${'x'.repeat(20000)}\nimportant middle\n${'y'.repeat(20000)}\ntail`;
  const shown = await retainToolOutput(output, 2048, stateDir, 's1', 'call');
  expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(2048);
  expect(shown).toContain('Full output saved');
  expect(shown).toContain('tail');
  const dir = toolOutputDir(stateDir, 's1');
  const files = await readdir(dir);
  expect(files).toHaveLength(1);
  expect(await readFile(join(dir, files[0]!), 'utf8')).toBe(output);
  expect((await stat(join(dir, files[0]!))).mode & 0o777).toBe(0o600);
  await retainToolOutput(output, 2048, stateDir, 's1', 'call');
  expect(await readdir(dir)).toEqual(files);
});


it('bounds a long run of silent tool steps independently instead of pinning them as one giant step', () => {
  const items: ConversationItem[] = [user('Preserve customer data.')];
  for (let i = 0; i < 1000; i++) items.push(
    { type: 'tool_call', id: `silent-${i}`, name: 'read_file', args: { path: `file-${i}` } },
    { type: 'tool_result', id: `silent-${i}`, name: 'read_file', output: 'diagnostics '.repeat(100) },
  );
  const view = fitContext({ system: 'instructions', items, tools, window: 8192 });
  expect(view.estimatedTokens + responseReserve(8192) + 410).toBeLessThanOrEqual(8192);
  expect(view.items.some((item) => item.type === 'tool_result' && item.id === 'silent-999')).toBe(true);
  const calls = new Set(view.items.flatMap((item) => item.type === 'tool_call' ? [item.id] : []));
  for (const item of view.items) if (item.type === 'tool_result') expect(calls.has(item.id)).toBe(true);
});


it('can keep working after years of prior requests without pinning them all in each request', async () => {
  const items: ConversationItem[] = Array.from({ length: 3000 }, (_, i) => user(`Earlier request ${i}: ${'archived context '.repeat(20)}`));
  items.push(user('Current task: fix the parser without deleting data.'));
  const original = JSON.stringify(items);
  const view = fitContext({ system: 'policy', items, tools, window: 4096 });
  expect(view.items).toContainEqual(items.at(-1));
  expect(view.items.length).toBeLessThan(100);
  expect(view.estimatedTokens + responseReserve(4096) + 205).toBeLessThanOrEqual(4096);
  expect(JSON.stringify(items)).toBe(original);
  const read = await readContextTool(() => items).run({ id: 'item:0' }, { outputCap: 1024 } as ToolContext);
  expect(read.output).toContain('Earlier request 0');
});

it('keeps the actual user task pinned after internal continuation messages', () => {
  const items: ConversationItem[] = [user('actual current task'), { type: 'text', role: 'assistant', text: 'a'.repeat(40000) }, { type: 'text', role: 'user', source: 'harness', text: '[harness] Continue.' }];
  const view = fitContext({ system: 's', items, tools, window: 4096 });
  expect(view.items).toContainEqual(items[0]);
});


it('retains the unfinished reply anchor when older requests compete for a small context', () => {
  const items: ConversationItem[] = Array.from({ length: 200 }, (_, i) => user(`Archived instruction ${i}: ${'older request '.repeat(50)}`));
  const task = user('Continue the current implementation.');
  items.push(task, { type: 'text', role: 'assistant', text: `${'unfinished reply '.repeat(400)}TAIL_TO_CONTINUE` }, { type: 'text', role: 'user', source: 'harness', text: '[harness] Continue exactly where the reply stopped.' });
  const view = fitContext({ system: 's', items, tools, window: 4096 });
  expect(view.items).toContainEqual(task);
  expect(view.items.some((item) => item.type === 'text' && item.role === 'assistant' && item.text.includes('TAIL_TO_CONTINUE'))).toBe(true);
});

// ── the failure seen on a real 32,000-token model (2026-10-23): a ~5k-token request, five agents launched with long prompts, ──
// ── notices written before they carried `source: 'harness'`. The turn ended: "need about 30,550 input tokens ... beyond 32,000". ──

const call = (id: string, prompt: string): ConversationItem => ({ type: 'tool_call', id, name: 'agent', args: { prompt, description: 'Audit one area', background: true } });
const result = (id: string, output: string): ConversationItem => ({ type: 'tool_result', id, name: 'agent', output });
const note = (text: string): ConversationItem => ({ type: 'text', role: 'user', text });

describe('a context view that is truly minimal', () => {
  const longPrompt = 'Audit the area read-only and write findings. '.repeat(140); // ~6,300 characters, like the real launches
  const launchStep = (n: number): ConversationItem[] => Array.from({ length: 5 }, (_, i) => call(`s${n}c${i}`, longPrompt));
  const history = (): ConversationItem[] => [
    user('earlier request'),
    ...launchStep(1), ...launchStep(1).map((c) => result((c as { id: string }).id, 'Started in the background.')),
    note('[background agent agent_1 finished with an error] Audit: the model provider failed to produce a response.'),
    note('[background agent agent_2 finished with an error] Audit: the model provider failed to produce a response.'),
    user(`The real request. ${'It is long and must stay verbatim. '.repeat(430)}`), // ~15k characters, ~5k tokens
    ...launchStep(2),
  ];
  // The fixed part of the prompt (instructions and offered tools) on that model: most of a 32k window.
  const system = 'instructions '.repeat(2_800);

  it('does not refuse a request that fits once the arguments of old calls are shrunk', () => {
    const view = fitContext({ system, items: history(), tools, window: 32_000 });
    expect(view.estimatedTokens + responseReserve(32_000) + 1_600).toBeLessThanOrEqual(32_000);
    expect(view.items).toContainEqual(history().find((i) => i.type === 'text' && i.role === 'user' && i.text.startsWith('The real request.')));
  });

  it('keeps every call a valid call: same id, same name, same keys, only the long strings cut, with a way to read them whole', () => {
    const view = fitContext({ system, items: history(), tools, window: 32_000 });
    const kept = view.items.filter((i): i is Extract<ConversationItem, { type: 'tool_call' }> => i.type === 'tool_call');
    expect(kept.length).toBeGreaterThan(0);
    for (const c of kept) {
      expect(Object.keys(c.args).sort()).toEqual(['background', 'description', 'prompt']);
      expect(c.args.background).toBe(true);
      expect(String(c.args.prompt).length).toBeLessThanOrEqual(longPrompt.length);
    }
    expect(kept.some((c) => String(c.args.prompt).includes('read_context source=history id="item:'))).toBe(true);
  });

  it('what was cut can be read whole, by the id the excerpt names', async () => {
    const items = history();
    const index = items.findIndex((i) => i.type === 'tool_call');
    const read = await readContextTool(() => items).run({ id: `item:${index}` }, { outputCap: 8_192 } as ToolContext);
    expect(read.output).toContain(longPrompt.slice(0, 200));
  });

  it('lets go of the kept steps rather than refuse, when even their smallest excerpts will not fit', () => {
    // The request alone takes nearly the whole budget; three kept steps at 256 characters each do not fit beside it.
    const request = user(`Do it. ${'All of this matters. '.repeat(1_000)}`);
    const items = [user('earlier'), ...launchStep(1), request, ...launchStep(2)];
    const bare = estimateRequestTokens('s', [request], tools);
    const window = Math.ceil((bare + 60) / 0.7) + 1; // budget ~ bare + 60: no room for any kept step
    const view = fitContext({ system: 's', items, tools, window, outputReserve: Math.floor(window * 0.2) });
    expect(view.items).toContainEqual(request);
    expect(view.items.some((i) => i.type === 'tool_call')).toBe(false);
    expect(view.omittedGroups).toBeGreaterThan(0);
  });

  it('still refuses when the request and the instructions alone cannot fit: that is the real limit', () => {
    const huge = user('x'.repeat(200_000));
    expect(() => fitContext({ system, items: [user('a'), huge], tools, window: 32_000 })).toThrow(ContextFitError);
  });
});

describe('harness notices are not the user\'s requests', () => {
  it('recognises a notice with the flag, and one written before the flag existed', () => {
    expect(isHarnessNote({ type: 'text', role: 'user', source: 'harness', text: 'anything' })).toBe(true);
    for (const text of ['[background agent agent_3 finished] done', '[background shell sh_1 finished] exit 0', '[harness] Continue.', '[Stop hook] again', '[SubagentStop hook] again']) {
      expect(isHarnessNote(note(text)), text).toBe(true);
    }
  });
  it('never takes the user\'s own words, however they begin', () => {
    for (const text of ['hey', 'Please [harness] this', 'background agents: how do they work?', '[a link](https://x) says hi']) expect(isHarnessNote(note(text)), text).toBe(false);
    expect(isHarnessNote({ type: 'text', role: 'assistant', text: '[background agent x] y' })).toBe(false);
  });
  it('the request kept verbatim is the user\'s, not a later notice', () => {
    const request = user(`Real request. ${'detail '.repeat(1_500)}`);
    const items = [user('old'), { type: 'text', role: 'assistant', text: 'ok '.repeat(9_000) } as ConversationItem, request, note('[background agent agent_1 finished] short')];
    const view = fitContext({ system: 's', items, tools, window: 8_192 });
    expect(view.items).toContainEqual(request);
  });
});

describe('shrinkArgs', () => {
  it('cuts long strings, keeps keys and short values, and names how to read the rest', () => {
    const out = shrinkArgs({ prompt: 'p'.repeat(5_000), flag: true, n: 3, short: 'ok' }, 300, 'source=history id="item:4"');
    expect(Object.keys(out)).toEqual(['prompt', 'flag', 'n', 'short']);
    expect(String(out.prompt).length).toBeLessThan(500);
    expect(String(out.prompt)).toContain('read_context source=history id="item:4"');
    expect(out).toMatchObject({ flag: true, n: 3, short: 'ok' });
  });
  it('reaches into nested values and trims long lists, saying how many it left out', () => {
    const out = shrinkArgs({ edits: Array.from({ length: 12 }, (_, i) => ({ old: 'o'.repeat(600), new: `n${i}` })) }, 100, 'source=history id="item:1"') as { edits: unknown[] };
    expect(out.edits).toHaveLength(9);
    expect(String(out.edits[8])).toContain('4 more');
    expect(String((out.edits[0] as { old: string }).old).length).toBeLessThan(300);
  });
  it('returns small arguments as they were', () => {
    const args = { path: 'src/a.ts', old_string: 'a', new_string: 'b' };
    expect(shrinkArgs(args, 300, 'r')).toEqual(args);
  });
});

describe('read_context tells a small model what to do next', () => {
  const run = (args: Record<string, unknown>) => readContextTool(() => [user('a'), user('b')]).run(args as never, { outputCap: 4_096 } as ToolContext);
  it('a tool read without an id asks for one, instead of naming "undefined"', async () => {
    const out = await run({ source: 'tool' });
    expect(out.isError).toBe(true);
    expect(out.output).toContain('id is required');
    expect(out.output).not.toContain('undefined');
  });
  it('an unknown history id names the valid range and the way to search', async () => {
    const out = await run({ id: 'item:99' });
    expect(out.isError).toBe(true);
    expect(out.output).toContain('0 to 1');
    expect(out.output).toContain('query');
  });
});

describe('what refuses, and on what evidence', () => {
  const system = 'instructions';
  it('says what to do: the window, what the instructions and tools take, and that a larger window fixes it', () => {
    const error = new ContextFitError(10_884, 8_192);
    expect(error.message).toContain('8,192');
    expect(error.message).toContain('10,884');
    expect(error.message).toMatch(/larger window/);
    expect(error.message).toMatch(/estimates/);
  });

  it('never refuses on a window nobody reported: that is a guess, and the server knows its own limit', () => {
    const huge = user('x'.repeat(200_000));
    const view = fitContext({ system, items: [huge], tools });
    expect(view.items).toContainEqual(huge);
    // The same request against a window the server DID report is the real limit.
    expect(() => fitContext({ system, items: [huge], tools, window: 32_000 })).toThrow(ContextFitError);
  });

  it('keeps a request that the cautious estimate refuses but the provider\'s own count says fits', () => {
    const request = user('y'.repeat(40_000));
    expect(() => fitContext({ system, items: [request], tools, window: 16_000 })).toThrow(ContextFitError);
    const learned = learnScale(1, 6_000, estimateRequestTokens(system, [request], tools));
    expect(learned).toBeLessThan(1);
    expect(fitContext({ system, items: [request], tools, window: 16_000, scale: learned }).items).toContainEqual(request);
  });

  it('learns the estimate in both directions, never below half, and ignores a missing count', () => {
    expect(learnScale(1, 5_000, 10_000)).toBeCloseTo(0.55, 5);
    expect(learnScale(1, 1_000, 10_000)).toBe(MIN_CONTEXT_SCALE);
    expect(learnScale(1, 15_000, 10_000)).toBeCloseTo(1.65, 5);
    expect(learnScale(1.3, undefined, 10_000)).toBe(1.3);
    expect(learnScale(1.3, 5_000, 0)).toBe(1.3);
    // `estimate` is the scaled figure: a request estimated at 13,000 with scale 1.3 (10,000 unscaled) that the provider counts at 10,000 is exactly right.
    expect(learnScale(1.3, 10_000, 13_000)).toBeCloseTo(1.1, 5);
  });

  it('asks for what is left of the window, within the model\'s own limit, not a fixed share of it', () => {
    // A 32k window with a 12k request: 16,384 by default, the model's lower limit when it has one.
    expect(outputRoom(32_768, 12_000)).toBe(16_384);
    expect(outputRoom(32_768, 12_000, 4_096)).toBe(4_096);
    // A fuller request leaves less: 32,768 - 28,000 - 5% of the window.
    expect(outputRoom(32_768, 28_000)).toBe(32_768 - 28_000 - Math.ceil(32_768 * 0.05));
    expect(outputRoom(8_192, 8_000)).toBe(128);
  });
});

describe('a model bounded by what it can read (a local model): one cut point that moves forward', () => {
  const turnItems = (index: number): ConversationItem[] => [
    user(`Request ${index}: change something in file ${index}`),
    { type: 'text', role: 'assistant', text: `Looking at file ${index}` },
    { type: 'tool_call', name: 'read_file', id: `c${index}`, args: { path: `file-${index}` } },
    { type: 'tool_result', name: 'read_file', id: `c${index}`, output: `file ${index}\n${'diagnostic output '.repeat(120)}\nend ${index}` },
    { type: 'text', role: 'assistant', text: `Done with ${index}.` },
  ];
  const conversation = (turns: number): ConversationItem[] => Array.from({ length: turns }, (_, index) => turnItems(index)).flat();
  const WINDOW = 262_144;
  const BUDGET = 8_000;
  const fit = (items: ConversationItem[], extra: { readBudget?: number } = {}) => fitContext({ system: 'S', items, tools, window: WINDOW, ...extra });

  it('changes nothing for a conversation that fits what it can read, or for a model with no such bound', () => {
    const small = conversation(4);
    expect(fit(small, { readBudget: BUDGET }).items).toEqual(small);
    const big = conversation(120);
    // Hosted: the window is the only bound, and a window this size holds all of it.
    expect(fit(big).items).toEqual(big);
  });

  it('holds a long conversation to the read budget, keeps the newest requests and the latest verbatim, and says it left the rest out', () => {
    const items = conversation(120);
    const view = fit(items, { readBudget: BUDGET });
    expect(view.estimatedTokens).toBeLessThanOrEqual(BUDGET);
    expect(view.omittedGroups).toBeGreaterThan(0);
    expect(view.items[0]).toMatchObject({ type: 'text', role: 'assistant' });
    expect((view.items[0] as { text: string }).text).toMatch(/outside this view/);
    // No count in the note: a number that changes each step would change the first item and with it everything already read.
    expect((view.items[0] as { text: string }).text).not.toMatch(/\d/);
    expect(view.items.at(-1)).toEqual(items.at(-1));
    expect(view.items.some((item) => item.type === 'text' && item.text.startsWith('Request 119'))).toBe(true);
    expect(view.items.some((item) => item.type === 'text' && item.text.startsWith('Request 0:'))).toBe(false);
    // A call and its result are never split.
    const calls = view.items.filter((item) => item.type === 'tool_call').map((item) => (item as { id: string }).id);
    const results = view.items.filter((item) => item.type === 'tool_result').map((item) => (item as { id: string }).id);
    expect(results).toEqual(calls);
  });

  it('only appends from step to step, so the server keeps what it has read: the cut moves once per half budget of growth, not at every step', () => {
    const all = conversation(200);
    let previous: string[] | undefined;
    let changed = 0;
    let steps = 0;
    const read: number[] = [];
    for (let n = 60 * 5; n <= all.length; n += 1) {
      const view = fit(all.slice(0, n), { readBudget: BUDGET });
      const keys = view.items.map((item) => JSON.stringify(item));
      if (previous) {
        let common = 0;
        while (common < previous.length && common < keys.length && previous[common] === keys[common]) common += 1;
        if (common < previous.length) changed += 1;
        read.push(estimateRequestTokens('', view.items.slice(common), []));
        steps += 1;
      }
      previous = keys;
    }
    // The relevance fit changes the prefix at nearly every step (measured 297 of 300 on a real conversation).
    expect(changed).toBeLessThan(steps * 0.1);
    const mean = read.reduce((sum, value) => sum + value, 0) / read.length;
    expect(mean).toBeLessThan(BUDGET * 0.25);
  });

  it('says nothing is outside the view only when something is: a budget smaller than the instructions alone leaves a short conversation whole', () => {
    const items = conversation(1);
    const view = fit(items, { readBudget: 10 });
    expect(view.items).toEqual(items);
    expect(view.omittedGroups).toBe(0);
  });

  it('is deterministic: the same conversation gives the same view, wherever it was fitted', () => {
    const items = conversation(150);
    expect(fit(items, { readBudget: BUDGET }).items).toEqual(fit([...items], { readBudget: BUDGET }).items);
  });

  it('always carries the latest request, even one larger than the read budget, and offers every tool', () => {
    const items = [...conversation(50), user(`Please review this:\n${'line of a pasted file\n'.repeat(1_500)}`)];
    const view = fit(items, { readBudget: BUDGET });
    expect(view.items.at(-1)).toEqual(items.at(-1));
    expect(view.estimatedTokens).toBeGreaterThan(BUDGET);
    expect(view.tools).toEqual(tools);
  });

  it('is not what refuses a request: a model that could hold it is read slowly, not turned away', () => {
    const items = [...conversation(30), user(`Look at this:\n${'x'.repeat(60_000)}`)];
    expect(() => fit(items, { readBudget: 1_000 })).not.toThrow();
    // The window itself still decides what cannot be sent at all.
    expect(() => fitContext({ system: 'S', items, tools, window: 4_096, readBudget: 1_000 })).toThrow(ContextFitError);
  });
});

describe('a model bounded only by its window: the same stable view once the window is outgrown', () => {
  const turn = (index: number): ConversationItem[] => [
    user(`Request ${index}: change something in file ${index}`),
    { type: 'tool_call', name: 'read_file', id: `c${index}`, args: { path: `file-${index}` } },
    { type: 'tool_result', name: 'read_file', id: `c${index}`, output: `file ${index}\n${'diagnostic output '.repeat(120)}` },
    { type: 'text', role: 'assistant', text: `Done with ${index}.` },
  ];
  const conversation = (turns: number): ConversationItem[] => Array.from({ length: turns }, (_, index) => turn(index)).flat();
  const WINDOW = 12_000;
  const fit = (items: ConversationItem[]) => fitContext({ system: 'S', items, tools, window: WINDOW });

  it('only appends from step to step: the first items of one view are the first of the next, until the cut moves', () => {
    const views = Array.from({ length: 40 }, (_, index) => fit(conversation(30 + index)).items);
    let moves = 0;
    for (let index = 1; index < views.length; index += 1) {
      const [before, after] = [views[index - 1]!, views[index]!];
      if (!after.slice(0, before.length).every((item, at) => item === before[at] || JSON.stringify(item) === JSON.stringify(before[at]))) moves += 1;
    }
    expect(moves).toBeLessThan(views.length / 3);
  });

  it('fits the window, keeps the latest request verbatim, and says it left the rest out', () => {
    const items = conversation(80);
    const view = fit(items);
    expect(view.estimatedTokens).toBeLessThanOrEqual(WINDOW);
    expect(view.omittedGroups).toBeGreaterThan(0);
    expect(view.items.at(-1)).toEqual(items.at(-1));
    expect(JSON.stringify(view.items)).toContain('Request 79');
  });

  it('leaves a conversation that fits the window whole', () => {
    const small = conversation(5);
    expect(fit(small).items).toEqual(small);
  });
});
