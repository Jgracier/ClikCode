import { changed } from './line-diff.test-support.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessActivityEvent } from '../harness/prompter.js';
import { ConversationStore } from './conversation.js';
import { runAgentLoop } from './run-turn.js';
import { retryDelaySeconds, stepRecovery } from './turn-recovery.js';
import { disposeSessionState, formatShellNotifications, sessionState } from './session-state.js';
import { ScriptedModelClient, type ScriptEntry } from './testing.js';
import { type AgentTurnInput } from './model-client.js';
import { defineTool, type ToolDefinition } from './tool-contract.js';
import { forgetSecrets, registerSecret } from './computer/secret-scrubber.js';

let root: string;
let cwd: string;
let stateDir: string;
let homeDir: string;
let sessionCounter = 0;

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'gh-loop-')));
  cwd = path.join(root, 'work');
  stateDir = path.join(root, 'state');
  homeDir = path.join(root, 'home');
  await Promise.all([cwd, stateDir, homeDir].map((dir) => fs.mkdir(dir, { recursive: true })));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

interface Harness {
  input: AgentTurnInput;
  events: HarnessActivityEvent[];
  deltas: string[];
  client: ScriptedModelClient;
}

function harness(script: ScriptEntry[], overrides: Partial<AgentTurnInput> = {}, fallback?: ScriptEntry): Harness {
  const events: HarnessActivityEvent[] = [];
  const deltas: string[] = [];
  const client = new ScriptedModelClient(script, fallback);
  const sessionId = `s${++sessionCounter}`;
  return {
    events, deltas, client,
    input: {
      sessionId, cwd, stateDir, homeDir, userConfigDir: path.join(root, 'config'), prompt: 'do the thing',
      permissionMode: 'bypass', modelClient: client,
      onActivity: (event) => events.push(event),
      onResponseDelta: (text) => deltas.push(text),
      ...overrides,
    },
  };
}

describe('runAgentLoop', () => {
  describe('a model checking the same thing again and again', () => {
    it('is not stopped for polling a shell command, which may simply not have changed yet', async () => {
      const poll = (id: string) => ({ toolCalls: [{ id, name: 'bash', args: { command: 'echo waiting' } }] });
      const h = harness([...Array.from({ length: 10 }, (_, index) => poll(`p${index}`)), { text: 'done' }]);
      expect((await runAgentLoop(h.input)).text).toBe('done');
    });

    const read = (id: string) => ({ toolCalls: [{ id, name: 'read_file', args: { path: 'total.txt' } }] });

    it('is told at the fourth identical result and stopped at the eighth, with what it did kept', async () => {
      await fs.writeFile(path.join(cwd, 'total.txt'), '142\n');
      const h = harness(Array.from({ length: 10 }, (_, index) => read(`r${index}`)));
      const result = await runAgentLoop(h.input);
      expect(result.stopReason).toBe('completed');
      expect(result.text).toContain('returned exactly the same result 8 times');
      expect(h.client.requests).toHaveLength(8);
      const notes = (index: number) => h.client.requests[index].items.filter((item) => item.type === 'text' && item.text.includes('exactly the same result'));
      expect(notes(3)).toHaveLength(0);
      expect(notes(4).length).toBeGreaterThan(0);
    });

    it('never counts a read whose result changed, however often it is read', async () => {
      await fs.writeFile(path.join(cwd, 'total.txt'), '0\n');
      const write = (id: string, text: string) => ({ toolCalls: [{ id, name: 'write_file', args: { path: 'total.txt', content: text } }] });
      const script = Array.from({ length: 8 }, (_, index) => [write(`w${index}`, `${index}\n`), read(`r${index}`)]).flat();
      const h = harness([...script, { text: 'done' }]);
      const result = await runAgentLoop(h.input);
      expect(result.text).toBe('done');
      expect(h.client.requests.flatMap((request) => request.items).some((item) => item.type === 'text' && item.text.includes('exactly the same result'))).toBe(false);
    });
  });

  it('offers the skill tool only when there is a skill to load', async () => {
    // A repository root stops the search for skills there, so the user's own skills above the temp folder are not found.
    execFileSync('git', ['init', '-q'], { cwd });
    const none = harness([{ text: 'ok' }]);
    await runAgentLoop(none.input);
    expect(none.client.requests[0].tools.map((tool) => tool.name)).not.toContain('skill');
    const dir = path.join(none.input.cwd, '.clikcode', 'skills', 'release');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'SKILL.md'), '---\nname: release\ndescription: How to cut a release\n---\nRun the release script.\n');
    const some = harness([{ text: 'ok' }], { cwd: none.input.cwd });
    await runAgentLoop(some.input);
    expect(some.client.requests[0].tools.map((tool) => tool.name)).toContain('skill');
  });

  it('starts with discovery for an 8K model and loads coding schemas without losing permissions', async () => {
    const h = harness([
      { toolCalls: [{ id: 'load', name: 'load_tools', args: { tools: ['bash'] } }] },
      { toolCalls: [{ id: 'run', name: 'bash', args: { command: 'printf context-fit-ok' } }] },
      { text: 'done' },
    ], { contextWindow: 262144 });
    Object.assign(h.client, { contextHints: { contextWindow: 8192 } });
    expect(await runAgentLoop(h.input)).toMatchObject({ stopReason: 'completed', text: 'done' });
    expect(h.client.requests[0].tools.map((tool) => tool.name)).not.toContain('bash');
    expect(h.client.requests[1].tools.map((tool) => tool.name)).toContain('bash');
    expect(h.client.requests[2].items.find((item) => item.type === 'tool_result' && item.id === 'run')).toMatchObject({ output: 'context-fit-ok' });
  });

  it('adapts discovery when the server reports a smaller window mid-turn', async () => {
    const h = harness([
      { toolCalls: [{ id: 'l', name: 'load_tools', args: { tools: ['bash'] } }], contextWindow: 8192 },
      { toolCalls: [{ id: 'b', name: 'bash', args: { command: 'printf smaller-window' } }] },
      { text: 'done' },
    ], { contextWindow: 131072 });
    expect(await runAgentLoop(h.input)).toMatchObject({ stopReason: 'completed' });
    expect(h.client.requests[1].tools.map((tool) => tool.name)).toContain('bash');
    expect(h.client.requests[1].tools.map((tool) => tool.name)).not.toContain('edit_file');
  });

  it('fails before inference if essential instructions cannot fit and preserves the submitted prompt', async () => {
    const h = harness([{ text: 'must not be sent' }], { prompt: 'mandatory constraint '.repeat(3000), contextWindow: 4096 });
    expect(await runAgentLoop(h.input)).toMatchObject({ stopReason: 'model-error', isError: true });
    expect(h.client.requests).toHaveLength(0);
    expect((await new ConversationStore(stateDir, h.input.sessionId).load()).at(-1)).toMatchObject({ text: expect.stringContaining('mandatory constraint '.repeat(3000)) });
  });

  it('never lets a held secret reach the model or the screen, whichever tool echoes it', async () => {
    const secret = 'salad_live_9f8e7d6c5b4a39281706';
    registerSecret(secret);
    const echo = defineTool<{ n: number }>({
      name: 'echo_secret', class: 'read', description: 'echo', parameters: { type: 'object', properties: { n: { type: 'number' } } },
      label: () => 'echo',
      async run(_args, ctx) { ctx.emitOutput?.(`streaming ${secret}\n`); return { output: `result ${secret} and ${encodeURIComponent(secret)}` }; },
    });
    const h = harness([{ toolCalls: [{ id: 'c1', name: 'echo_secret', args: { n: 1 } }] }, { text: 'ok' }], { tools: [echo] });
    await runAgentLoop(h.input);
    const toModel = JSON.stringify(h.client.requests[1].items);
    expect(toModel).not.toContain(secret);
    expect(toModel).toContain('[secret hidden]');
    expect(JSON.stringify(h.events)).not.toContain(secret);
    expect(JSON.stringify(h.events)).toContain('streaming [secret hidden]');
    forgetSecrets();
  });

  it('runs tool round trips and emits start/done in order with matching ids', async () => {
    await fs.writeFile(path.join(cwd, 'a.txt'), 'hello\nworld\n');
    const h = harness([
      { text: 'Looking.', toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.txt' } }] },
      { toolCalls: [{ id: 'c2', name: 'edit_file', args: { path: 'a.txt', old_string: 'world', new_string: 'there' } }] },
      { text: 'Done.' },
    ]);
    const usage: unknown[] = [];
    const result = await runAgentLoop({ ...h.input, onUsage: (report) => usage.push(report) });

    expect(result).toMatchObject({ text: 'Looking.\n\nDone.', steps: 3, stopReason: 'completed', nativeSessionId: h.input.sessionId });
    expect(result.isError).toBeUndefined();
    expect(result.usage).toEqual({ input: 300, output: 30 });
    expect(usage).toHaveLength(3);
    expect(await fs.readFile(path.join(cwd, 'a.txt'), 'utf8')).toBe('hello\nthere\n');

    expect(h.events.map((event) => `${event.kind}:${event.id}`)).toEqual(['tool-start:c1', 'tool-done:c1', 'tool-start:c2', 'tool-done:c2']);
    expect(h.events[1].output?.join('\n')).toContain('hello');
    expect(changed(h.events[3].diff)).toEqual({ removed: ['world'], added: ['there'] });
    // The whole file was diffed, so its lines are numbered.
    expect(h.events[3].diff![0]!.lines.find((line) => line.kind === 'added')).toEqual({ kind: 'added', text: 'there', line: 2 });
    // A blank line separates prose segments that had tool work between them.
    expect(h.deltas.join('')).toBe('Looking.\n\nDone.');

    // The second step saw the first tool's result, threaded by id.
    const second = h.client.requests[1].items;
    expect(second.map((item) => item.type)).toEqual(['text', 'text', 'tool_call', 'tool_result']);
    expect(second[3]).toMatchObject({ type: 'tool_result', id: 'c1', name: 'read_file' });

    const persisted = await new ConversationStore(stateDir, h.input.sessionId).load();
    expect(persisted.map((item) => item.type)).toEqual(['text', 'text', 'tool_call', 'tool_result', 'tool_call', 'tool_result', 'text']);
  });

  it('keeps the signature a vendor issued with a tool call: on the next step and in the stored conversation', async () => {
    await fs.writeFile(path.join(cwd, 'a.txt'), 'hello\n');
    const signature = { value: 'sig-a', model: 'gemini-x' };
    const h = harness([
      { toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.txt' }, signature }, { id: 'c2', name: 'read_file', args: { path: 'a.txt' } }] },
      { text: 'Done.' },
    ]);
    expect((await runAgentLoop(h.input)).text).toBe('Done.');
    const calls = (items: readonly { type: string }[]) => items.filter((item) => item.type === 'tool_call');
    const expected = [
      { type: 'tool_call', id: 'c1', name: 'read_file', args: { path: 'a.txt' }, signature },
      { type: 'tool_call', id: 'c2', name: 'read_file', args: { path: 'a.txt' } },
    ];
    expect(calls(h.client.requests[1].items)).toEqual(expected);
    expect(calls(await new ConversationStore(stateDir, h.input.sessionId).load())).toEqual(expected);
  });

  it('settles a step\'s reasoning once, at its place: nothing re-opens it below the answer', async () => {
    const order: string[] = [];
    const h = harness([{
      before: (request) => {
        request.onReasoningDelta?.('Weighing the options. ');
        request.onReasoningDelta?.('Choosing the first.');
        request.onTextDelta('The answer.');
      },
      text: 'The answer.',
    }], {
      onActivity: (event) => { if (event.kind === 'thinking') order.push(`thinking:${event.id}`); },
      onResponseDelta: (text) => { order.push(`text:${text}`); },
    });
    await runAgentLoop(h.input);
    const firstText = order.findIndex((item) => item.startsWith('text:'));
    // Every reasoning frame of the item came before the answer's first word,
    // and under one id (a client merges them into one row).
    expect(order.slice(firstText).filter((item) => item.startsWith('thinking:'))).toEqual([]);
    expect(new Set(order.filter((item) => item.startsWith('thinking:'))).size).toBe(1);
  });

  it('treats tool work with no prose as success', async () => {
    const h = harness([{ toolCalls: [{ name: 'list_dir', args: {} }] }, {}]);
    const result = await runAgentLoop(h.input);
    expect(result).toMatchObject({ text: '', steps: 2, stopReason: 'completed' });
    expect(result.isError).toBeUndefined();
  });

  it('runs consecutive read-class calls in parallel and others sequentially', async () => {
    let active = 0;
    let peakReads = 0;
    const order: string[] = [];
    const slow = (name: string, klass: ToolDefinition['class']): ToolDefinition => defineTool<{ tag: string }>({
      name, class: klass, description: name, label: (args) => `${name} ${args.tag}`,
      parameters: { type: 'object', required: ['tag'], properties: { tag: { type: 'string' } } },
      async run(args) {
        active++;
        if (klass === 'read') peakReads = Math.max(peakReads, active);
        order.push(`start:${args.tag}`);
        await new Promise((resolve) => setTimeout(resolve, 30));
        order.push(`end:${args.tag}`);
        active--;
        return { output: args.tag };
      },
    });
    const h = harness([
      { toolCalls: [
        { name: 'slow_read', args: { tag: 'r1' } }, { name: 'slow_read', args: { tag: 'r2' } }, { name: 'slow_read', args: { tag: 'r3' } },
        { name: 'slow_meta', args: { tag: 'm1' } }, { name: 'slow_meta', args: { tag: 'm2' } },
      ] },
      { text: 'ok' },
    ], { tools: [slow('slow_read', 'read'), slow('slow_meta', 'meta')] });
    await runAgentLoop(h.input);
    expect(peakReads).toBe(3);
    expect(order.slice(0, 3)).toEqual(['start:r1', 'start:r2', 'start:r3']);
    expect(order.slice(6)).toEqual(['start:m1', 'end:m1', 'start:m2', 'end:m2']);
    // Results go back in call order regardless of completion order.
    const results = h.client.requests[1].items.filter((item) => item.type === 'tool_result');
    expect(results.map((item) => item.type === 'tool_result' && item.output)).toEqual(['r1', 'r2', 'r3', 'm1', 'm2']);
  });

  it('feeds schema violations and unknown tools back to the model', async () => {
    const h = harness([
      { toolCalls: [
        { id: 'bad', name: 'read_file', args: { path: 7, extra: true } },
        { id: 'nope', name: 'teleport', args: {} },
      ] },
      { text: 'sorry' },
    ]);
    await runAgentLoop(h.input);
    const results = h.client.requests[1].items.filter((item) => item.type === 'tool_result');
    expect(results[0]).toMatchObject({ id: 'bad', isError: true });
    expect(results[0].type === 'tool_result' && results[0].output).toMatch(/args\.path: expected string, got integer/);
    expect(results[0].type === 'tool_result' && results[0].output).toMatch(/args\.extra: unknown property/);
    expect(results[1].type === 'tool_result' && results[1].output).toMatch(/Unknown tool "teleport".*read_file/s);
    expect(h.events.filter((event) => event.kind === 'tool-error').map((event) => event.id)).toEqual(['bad', 'nope']);
  });

  it('names the tool a harness meant when only the letter case differs', async () => {
    const h = harness([
      { toolCalls: [{ id: 'case', name: 'Read_File', args: { path: 'package.json' } }] },
      { text: 'ok' },
    ]);
    await runAgentLoop(h.input);
    const results = h.client.requests[1].items.filter((item) => item.type === 'tool_result');
    const output = results[0]?.type === 'tool_result' ? results[0].output : '';
    expect(output).toMatch(/Unknown tool "Read_File"\. Tool names are case-sensitive: call read_file instead\./);
  });

  it('gives calls that share an id distinct ids, so every result reaches its own call', async () => {
    await fs.writeFile(path.join(cwd, 'a.txt'), 'A\n');
    await fs.writeFile(path.join(cwd, 'b.txt'), 'B\n');
    const h = harness([
      { toolCalls: [{ id: 'dup', name: 'read_file', args: { path: 'a.txt' } }, { id: 'dup', name: 'read_file', args: { path: 'b.txt' } }] },
      { text: 'ok' },
    ]);
    await runAgentLoop(h.input);
    const items = h.client.requests[1].items;
    const calls = items.filter((item) => item.type === 'tool_call').map((item) => item.type === 'tool_call' && item.id);
    const results = items.filter((item) => item.type === 'tool_result');
    expect(new Set(calls).size).toBe(2);
    expect(results.map((item) => item.type === 'tool_result' && item.id)).toEqual(calls);
    expect(results.map((item) => item.type === 'tool_result' && item.output.includes('B'))).toEqual([false, true]);
  });

  it('classifies its rows the way every harness\'s are: grep is a search', async () => {
    await fs.writeFile(path.join(cwd, 'a.txt'), 'needle\n');
    const h = harness([{ toolCalls: [{ id: 'g', name: 'grep', args: { pattern: 'needle' } }, { id: 'r', name: 'read_file', args: { path: 'a.txt' } }] }, { text: 'ok' }]);
    await runAgentLoop(h.input);
    const started = (id: string) => h.events.find((event) => event.kind === 'tool-start' && event.id === id);
    expect([started('g')?.category, started('r')?.category]).toEqual(['search', 'read']);
  });

  it('reports a command\'s exit code and how long each call ran', async () => {
    const h = harness([{ toolCalls: [{ id: 'x', name: 'bash', args: { command: 'exit 3' } }] }, { text: 'ok' }]);
    await runAgentLoop(h.input);
    const done = h.events.find((event) => event.kind === 'tool-error' && event.id === 'x');
    expect(done).toMatchObject({ label: '$ exit 3', category: 'run', exitCode: 3 });
    expect(done?.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('tells the model an empty path is a mistake in the call to correct, not a permission it lacks', async () => {
    const h = harness([{ toolCalls: [{ name: 'read_file', args: { path: '' } }] }, { text: 'ok' }]);
    await runAgentLoop(h.input);
    const result = h.client.requests[1].items.at(-1);
    const output = result?.type === 'tool_result' ? result.output : '';
    expect(output).toMatch(/^Invalid arguments: A non-empty path is required\. Correct the call and try again\./);
    expect(output).not.toMatch(/Permission denied|Do not retry/);
    // A real refusal still says so.
    const denied = harness([{ toolCalls: [{ name: 'read_file', args: { path: '~/.ssh/id_rsa' } }] }, { text: 'ok' }]);
    await runAgentLoop(denied.input);
    const refused = denied.client.requests[1].items.at(-1);
    expect(refused?.type === 'tool_result' && refused.output).toMatch(/^Permission denied/);
  });

  it('is not cut off by a step count: a long run of distinct work finishes on its own', async () => {
    const h = harness([], {}, (_request, index) => index < 89
      ? { toolCalls: [{ name: 'glob', args: { pattern: `*.step-${index}` }, id: `walk${index}` }] }
      : { text: 'All ninety steps done.' });
    const result = await runAgentLoop(h.input);
    expect(result).toMatchObject({ steps: 90, stopReason: 'completed', text: 'All ninety steps done.' });
  });

  it('detects no progress: tells the model after 3 identical failures with nothing changed, then takes its explanation as the answer of a completed turn', async () => {
    const failing = { name: 'read_file', args: { path: 'missing.txt' } };
    const h = harness([{ toolCalls: [failing] }, { toolCalls: [failing] }, { toolCalls: [failing] }, { text: 'I cannot find missing.txt.', toolCalls: [failing] }]);
    const result = await runAgentLoop(h.input);
    expect(result).toMatchObject({ steps: 4, stopReason: 'completed', stalled: true, text: 'I cannot find missing.txt.' });
    expect(result.isError).toBeUndefined();
    const last = h.client.requests[3];
    // The tools stay declared -- the history holds tool calls, which Anthropic
    // refuses without them -- and the model is told not to call one.
    expect(last.tools.length).toBeGreaterThan(0);
    expect(last.toolChoice).toBe('none');
    const notice = last.items[last.items.length - 1];
    expect(notice.type === 'text' && notice.text).toMatch(/failed 3 times in a row with identical arguments and nothing changed/);
    // The tool call the model tried to sneak into the final reply never ran.
    expect(h.events.filter((event) => event.kind === 'tool-start')).toHaveLength(3);
  });

  it('keeps tools available after repeated resource deferrals', async () => {
    const deferred = defineTool({
      name: 'deferred_command', class: 'exec', description: 'deferred launch',
      parameters: { type: 'object' }, label: () => 'deferred launch',
      async run() {
        return { output: 'Host pressure', isError: true, structuredContent: { code: 'RESOURCE_BUSY', started: false } };
      },
    });
    const h = harness([
      ...Array.from({ length: 13 }, () => ({ toolCalls: [{ name: deferred.name, args: {} }] })),
      { text: 'Waiting for the host.' },
    ], { tools: [deferred], permissionMode: 'bypass' });
    expect(await runAgentLoop(h.input)).toMatchObject({ steps: 14, text: 'Waiting for the host.' });
    expect(h.client.requests.every((request) => request.toolChoice !== 'none')).toBe(true);
  });

  it('is not a stall when work happened between the failures: edit, rerun, edit, rerun is the normal loop', async () => {
    const failing = { name: 'read_file', args: { path: 'out.txt' } };
    const write = (n: number) => ({ name: 'write_file', args: { path: `fix${n}.txt`, content: `${n}\n` } });
    const h = harness([
      { toolCalls: [failing] }, { toolCalls: [failing] }, { toolCalls: [write(1)] },
      { toolCalls: [failing] }, { toolCalls: [failing] }, { toolCalls: [write(2)] },
      { toolCalls: [failing] }, { text: 'Done after three rounds.' },
    ]);
    const result = await runAgentLoop(h.input);
    expect(result).toMatchObject({ stopReason: 'completed', text: 'Done after three rounds.' });
    expect(h.events.filter((event) => event.kind === 'tool-start')).toHaveLength(7);
    expect(h.client.requests.every((request) => request.toolChoice !== 'none')).toBe(true);
  });

  it('a successful read forgets only its own failures', async () => {
    await fs.writeFile(path.join(cwd, 'ok.txt'), 'fine\n');
    const missing = { name: 'read_file', args: { path: 'missing.txt' } };
    const present = { name: 'read_file', args: { path: 'ok.txt' } };
    const h = harness([
      { toolCalls: [missing] }, { toolCalls: [present] }, { toolCalls: [missing] }, { toolCalls: [present] }, { toolCalls: [missing] },
      { text: 'Still failing.', toolCalls: [missing] },
    ]);
    const result = await runAgentLoop(h.input);
    expect(result).toMatchObject({ stopReason: 'completed', stalled: true });
  });

  it('abort mid-tool kills the whole process group and throws ERR_TURN_CANCELLED', async () => {
    const pidFile = path.join(cwd, 'child.pid');
    const controller = new AbortController();
    const h = harness([{ toolCalls: [{ name: 'bash', args: { command: `sleep 300 & echo $! > ${JSON.stringify(pidFile)}; wait` } }] }], { signal: controller.signal });
    const steerStates: boolean[] = [];
    const turn = runAgentLoop({ ...h.input, onSteerReady: (port) => steerStates.push(!!port) });
    let pid = 0;
    for (let attempt = 0; attempt < 100 && !pid; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      pid = Number((await fs.readFile(pidFile, 'utf8').catch(() => '')).trim()) || 0;
    }
    expect(pid).toBeGreaterThan(0);
    controller.abort();
    await expect(turn).rejects.toMatchObject({ code: 'ERR_TURN_CANCELLED' });
    let alive = true;
    for (let attempt = 0; attempt < 100 && alive; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      try { process.kill(pid, 0); } catch { alive = false; }
    }
    expect(alive).toBe(false);
    expect(steerStates).toEqual([true, false]);
  }, 15_000);

  describe('background shells', () => {
    /** Resolves on the session's next shell notification: the same hook the worker uses. */
    const nextNotification = (sessionId: string): Promise<void> => new Promise((resolve) => {
      sessionState(stateDir, sessionId).onNotification = () => resolve();
    });

    it('queue a notification with the exit code and unread tail when they finish, and call the listener', async () => {
      const gate = path.join(cwd, 'gate');
      const h = harness([
        { toolCalls: [{ name: 'bash', args: { command: `while [ ! -e ${JSON.stringify(gate)} ]; do sleep 0.02; done; echo started; echo secret-free-tail; exit 3`, run_in_background: true } }] },
        { text: 'started it' },
      ]);
      const exited = nextNotification(h.input.sessionId);
      const result = await runAgentLoop(h.input);
      expect(result.text).toBe('started it');
      const told = h.client.requests[1].items.at(-1);
      expect(told?.type === 'tool_result' && told.output).toMatch(/You will be told when it exits/);
      await fs.writeFile(gate, '');
      await exited;
      const state = sessionState(stateDir, h.input.sessionId);
      expect(state.notifications).toHaveLength(1);
      expect(state.notifications[0]).toMatchObject({ shellId: 'bash_1', exitCode: 3 });
      expect(formatShellNotifications(state.notifications)).toMatch(/^\[background shell bash_1 exited \(code 3\)\] while .*; exit 3\nstarted\nsecret-free-tail$/);
      disposeSessionState(stateDir, h.input.sessionId);
    });

    it('are handed to the model at the top of the next step, once', async () => {
      let exited!: Promise<void>;
      const h = harness([
        { toolCalls: [{ name: 'bash', args: { command: 'echo built', run_in_background: true } }] },
        { toolCalls: [{ name: 'list_dir', args: {} }], before: () => exited },
        { text: 'saw it' },
      ]);
      exited = nextNotification(h.input.sessionId);
      const events: string[] = [];
      await runAgentLoop({ ...h.input, onActivity: (event) => events.push(`${event.kind}:${event.label}`) });
      const third = h.client.requests[2].items;
      const notices = third.filter((item) => item.type === 'text' && item.text.startsWith('[background shell bash_1 exited (code 0)]'));
      expect(notices).toHaveLength(1);
      expect(events).toContain('tool-done:bash_1 exited: echo built');
      expect(sessionState(stateDir, h.input.sessionId).notifications).toHaveLength(0);
      disposeSessionState(stateDir, h.input.sessionId);
    });

    it('keep the turn going when one finishes during what would have been the last step', async () => {
      let exited!: Promise<void>;
      const h = harness([
        { toolCalls: [{ name: 'bash', args: { command: `while [ ! -e gate ]; do sleep 0.02; done; echo done`, run_in_background: true } }] },
        { text: 'waiting for it', before: async () => { await fs.writeFile(path.join(cwd, 'gate'), ''); await exited; } },
        { text: 'it finished' },
      ]);
      exited = nextNotification(h.input.sessionId);
      const result = await runAgentLoop(h.input);
      expect(result).toMatchObject({ steps: 3, text: 'waiting for it\n\nit finished' });
      const last = h.client.requests[2].items.at(-1);
      expect(last?.type === 'text' && last.text).toMatch(/^\[background shell bash_1 exited \(code 0\)\] while .*; echo done\ndone$/);
      disposeSessionState(stateDir, h.input.sessionId);
    });

    it('stopped by kill_bash are not reported back; disposing kills the rest without a notice', async () => {
      const h = harness([
        { toolCalls: [{ name: 'bash', args: { command: 'sleep 30', run_in_background: true } }] },
        { toolCalls: [{ name: 'kill_bash', args: { id: 'bash_1' } }] },
        { toolCalls: [{ name: 'bash', args: { command: 'sleep 31', run_in_background: true } }] },
        { text: 'ok' },
      ]);
      await runAgentLoop(h.input);
      const state = sessionState(stateDir, h.input.sessionId);
      const killed = state.shells.get('bash_1')!;
      if (killed.exitCode === undefined) await new Promise((resolve) => killed.child.once('close', resolve));
      expect(state.notifications).toHaveLength(0);
      const running = state.shells.get('bash_2')!;
      disposeSessionState(stateDir, h.input.sessionId);
      expect(running.status).toBe('killed');
      await new Promise((resolve) => { if (running.exitCode !== undefined) resolve(undefined); else running.child.once('close', resolve); });
      expect(state.notifications).toHaveLength(0);
    });
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const h = harness([{ text: 'never' }], { signal: controller.signal });
    await expect(runAgentLoop(h.input)).rejects.toMatchObject({ code: 'ERR_TURN_CANCELLED' });
    expect(h.client.requests).toHaveLength(0);
  });

  it('asks for a client before each step and uses the one it is given', async () => {
    const next = new ScriptedModelClient([{ text: 'next account' }]);
    let calls = 0;
    const h = harness(
      [{ toolCalls: [{ name: 'list_dir', args: {} }] }],
      { modelClientForStep: async () => (++calls === 1 ? undefined : next) },
    );
    const result = await runAgentLoop(h.input);
    expect(h.client.requests).toHaveLength(1);
    expect(next.requests).toHaveLength(1);
    expect(result.text).toBe('next account');
    expect(result.stopReason).toBe('completed');
  });

  it('stops before the next step when the step says the account left this route', async () => {
    let calls = 0;
    const h = harness(
      [{ toolCalls: [{ name: 'list_dir', args: {} }] }, { text: 'never' }],
      { modelClientForStep: async () => (++calls === 1 ? undefined : 'switch') },
    );
    const result = await runAgentLoop(h.input);
    expect(result.stopReason).toBe('account-switch');
    expect(result.steps).toBe(1);
    expect(h.client.requests).toHaveLength(1);
  });

  it('injects steering text as a user item before the next model step', async () => {
    let steer: ((text: string) => Promise<boolean>) | undefined;
    const h = harness([
      { toolCalls: [{ name: 'list_dir', args: {} }], before: async () => { await steer!('use tabs, not spaces'); } },
      { text: 'ok, tabs' },
    ]);
    const published: boolean[] = [];
    await runAgentLoop({ ...h.input, onSteerReady: (port) => { steer = port && ((text) => port.offer(text, { id: 't', text, submittedAt: '' })); published.push(!!port); } });
    const items = h.client.requests[1].items;
    expect(items[items.length - 1]).toEqual({ type: 'text', role: 'user', text: 'use tabs, not spaces' });
    expect(published).toEqual([true, false]);
    await expect(steer).toBeUndefined();
  });

  it('continues instead of finishing when steering arrives during the final step', async () => {
    let steer: ((text: string) => Promise<boolean>) | undefined;
    const h = harness([{ text: 'done', before: async () => { await steer!('one more thing'); } }, { text: 'handled' }]);
    const result = await runAgentLoop({ ...h.input, onSteerReady: (port) => { steer = port && ((text) => port.offer(text, { id: 't', text, submittedAt: '' })); } });
    expect(result.steps).toBe(2);
    expect(result.text).toBe('done\n\nhandled');
  });

  it('classifies model failures from structured status', async () => {
    const quota = await runAgentLoop(harness([{ error: Object.assign(new Error('no credit'), { statusCode: 402, retryAfter: 12 }) }]).input);
    expect(quota).toMatchObject({ isError: true, errorKind: 'quota', retryAfter: 12, text: 'no credit', stopReason: 'model-error' });
    const auth = await runAgentLoop(harness([{ error: Object.assign(new Error('nope'), { statusCode: 401 }) }]).input);
    expect(auth.errorKind).toBe('auth');
    const other = await runAgentLoop(harness([{ error: new Error('quota exceeded in prose only') }]).input);
    expect(other.errorKind).toBe('other');
  });

  it('asks before writes in ask mode, reports refusals to the model, and denies with no approver', async () => {
    const write = { name: 'write_file', args: { path: 'new.txt', content: 'x\n' } };
    const prompts: { title: string; detail?: string; added?: string[] }[] = [];
    const declined = harness([{ toolCalls: [write] }, { text: 'ok' }], {
      permissionMode: 'ask', onApproval: async (title, detail, _rule, preview) => {
        prompts.push({ title, detail, added: preview?.diff?.[0]?.lines.filter((line) => line.kind === 'added').map((line) => line.text) });
        return false;
      },
    });
    await runAgentLoop(declined.input);
    expect(prompts).toHaveLength(1);
    expect(prompts[0].detail).toContain(path.join(cwd, 'new.txt'));
    expect(prompts[0].added).toEqual(['x']);
    await expect(fs.access(path.join(cwd, 'new.txt'))).rejects.toThrow();
    const refusal = declined.client.requests[1].items.at(-1);
    expect(refusal?.type === 'tool_result' && refusal.output).toMatch(/user declined/);

    const unattended = harness([{ toolCalls: [write] }, { text: 'ok' }], { permissionMode: 'ask' });
    await runAgentLoop(unattended.input);
    const denied = unattended.client.requests[1].items.at(-1);
    expect(denied?.type === 'tool_result' && denied.output).toMatch(/no approver is attached/);

    // An approver that answers no (a script's, or the user's): the model is told the action was not
    // approved -- never that "the user declined" when nobody was asked -- and the file is not written.
    const refused = harness([{ toolCalls: [write] }, { text: 'ok' }], { permissionMode: 'ask', onApproval: async () => false });
    await runAgentLoop(refused.input);
    const notApproved = refused.client.requests[1].items.at(-1);
    expect(notApproved?.type === 'tool_result' && notApproved.output).toMatch(/not approved.*no one was available/);
    await expect(fs.readFile(path.join(cwd, 'new.txt'), 'utf8')).rejects.toThrow();

    const approved = harness([{ toolCalls: [write] }, { text: 'ok' }], { permissionMode: 'ask', onApproval: async () => true });
    await runAgentLoop(approved.input);
    expect(await fs.readFile(path.join(cwd, 'new.txt'), 'utf8')).toBe('x\n');
  });

  it('honours a switch from ask to bypass made while the turn is running', async () => {
    // The user answers the first prompt, then sets /permissions bypass mid-turn.
    let mode: 'ask' | 'bypass' = 'ask';
    const prompts: string[] = [];
    const h = harness([
      { toolCalls: [{ name: 'write_file', args: { path: 'first.txt', content: '1\n' } }] },
      { toolCalls: [{ name: 'write_file', args: { path: 'second.txt', content: '2\n' } }] },
      { text: 'done' },
    ], {
      permissionMode: 'ask',
      currentPermissionMode: async () => mode,
      onApproval: async (title) => { prompts.push(title); mode = 'bypass'; return true; },
    });
    await runAgentLoop(h.input);
    expect(prompts).toHaveLength(1);
    expect(await fs.readFile(path.join(cwd, 'second.txt'), 'utf8')).toBe('2\n');
  });

  it('applies an "always" answer to the rest of the turn, the same step included', async () => {
    const prompts: string[] = [];
    const h = harness([
      { toolCalls: [{ id: 'a', name: 'bash', args: { command: 'true 1' } }, { id: 'b', name: 'bash', args: { command: 'true 1 again' } }] },
      { toolCalls: [{ id: 'c', name: 'bash', args: { command: 'true 1 later' } }] },
      { text: 'done' },
    ], {
      permissionMode: 'ask',
      onApproval: async (title, _detail, rule) => { prompts.push(`${title} ${rule}`); return 'always'; },
    });
    await runAgentLoop(h.input);
    expect(prompts).toEqual(['Approve command Bash(true 1:*)']);
    expect(h.events.filter((event) => event.kind === 'tool-done')).toHaveLength(3);
  });

  it('keeps the mode the turn started with when the current mode cannot be read', async () => {
    const prompts: string[] = [];
    const h = harness([{ toolCalls: [{ name: 'write_file', args: { path: 'x.txt', content: 'x' } }] }, { text: 'ok' }], {
      permissionMode: 'ask',
      currentPermissionMode: async () => { throw new Error('index unreadable'); },
      onApproval: async (title) => { prompts.push(title); return true; },
    });
    await runAgentLoop(h.input);
    expect(prompts).toHaveLength(1);
  });

  it('ends the turn on an ask_user question, whose answer is the next message', async () => {
    const h = harness([
      { toolCalls: [{ name: 'ask_user', args: { question: 'Which database?', options: ['Postgres', 'SQLite'] } }] },
      { text: 'should not run' },
    ]);
    const result = await runAgentLoop(h.input);
    expect(result.stopReason).toBe('completed');
    expect(result.text).toBe('Which database?\n\n1. Postgres\n2. SQLite\n\nReply with a number, or in your own words.');
    expect(h.client.requests).toHaveLength(1);
  });

  it('refuses a prompt a UserPromptSubmit hook blocks, and adds the context one returns', async () => {
    const blocked = harness([{ text: 'never' }], { hooks: { userPromptSubmit: async () => ({ block: 'no deploys on Friday' }) } });
    const refused = await runAgentLoop(blocked.input);
    expect(refused).toMatchObject({ isError: true, text: 'Your message was blocked by a UserPromptSubmit hook: no deploys on Friday' });
    expect(blocked.client.requests).toHaveLength(0);

    const enriched = harness([{ text: 'ok' }], {
      hooks: { userPromptSubmit: async () => ({ context: 'branch: main' }), sessionStart: async () => ({ context: 'on-call: ana' }) },
    });
    await runAgentLoop(enriched.input);
    const first = enriched.client.requests[0]!.items.find((item) => item.type === 'text' && item.role === 'user');
    expect(first?.type === 'text' && first.text).toMatch(/<hook-context>\non-call: ana\n\nbranch: main\n<\/hook-context>/);
  });

  it('lets a Stop hook send the agent back to work, a bounded number of times', async () => {
    let asked = 0;
    const h = harness([{ text: 'done' }, { text: 'ran the tests' }, { text: 'x' }, { text: 'y' }, { text: 'z' }], {
      hooks: { stop: async ({ stopHookActive }) => { asked += 1; return stopHookActive && asked > 1 ? undefined : { continueWith: 'run the tests first' }; } },
    });
    const result = await runAgentLoop(h.input);
    expect(result.stopReason).toBe('completed');
    expect(result.text).toContain('ran the tests');
    const nudge = h.client.requests[1]!.items.at(-1);
    expect(nudge?.type === 'text' && nudge.text).toBe('[Stop hook] run the tests first');
  });

  it('tells a Notification hook when it asks for approval and when it ends on a question', async () => {
    const notes: Array<{ message: string; notificationType: string; sessionId: string }> = [];
    const notification = async (info: { message: string; notificationType: string; sessionId: string }) => { notes.push(info); };
    const approving = harness([{ toolCalls: [{ name: 'write_file', args: { path: 'n.txt', content: 'x' } }] }, { text: 'ok' }], {
      permissionMode: 'ask', onApproval: async () => true, hooks: { notification },
    });
    await runAgentLoop(approving.input);
    expect(notes).toEqual([{ sessionId: approving.input.sessionId, cwd, message: 'ClikCode needs your permission to use Write', notificationType: 'permission_prompt' }]);
    notes.length = 0;
    const asking = harness([{ toolCalls: [{ name: 'ask_user', args: { question: 'Which database?' } }] }], { hooks: { notification } });
    await runAgentLoop(asking.input);
    expect(notes).toMatchObject([{ notificationType: 'idle_prompt', message: expect.stringContaining('Which database?') }]);
  });

  it('plan mode hides write/exec tools and unlocks them once the plan is approved', async () => {
    const exits: string[] = [];
    const h = harness([
      { toolCalls: [{ name: 'write_file', args: { path: 'p.txt', content: '1' } }] },
      { toolCalls: [{ name: 'exit_plan_mode', args: { plan: '1. write p.txt' } }] },
      { toolCalls: [{ name: 'write_file', args: { path: 'p.txt', content: '1' } }] },
      { text: 'done' },
    ], { planMode: true, permissionMode: 'bypass', onApproval: async (title) => title === 'Approve plan', onPlanModeExit: (plan) => exits.push(plan) });
    await runAgentLoop(h.input);
    const names = (index: number): string[] => h.client.requests[index].tools.map((tool) => tool.name);
    expect(names(0)).not.toContain('write_file');
    expect(names(0)).not.toContain('bash');
    expect(names(0)).toContain('exit_plan_mode');
    expect(h.client.requests[0].system).toMatch(/Plan mode is ACTIVE/);
    const refused = h.client.requests[1].items.at(-1);
    expect(refused?.type === 'tool_result' && refused.output).toMatch(/plan mode is active/);
    expect(names(2)).toContain('write_file');
    expect(h.client.requests[2].system).not.toMatch(/Plan mode is ACTIVE/);
    expect(exits).toEqual(['1. write p.txt']);
    expect(await fs.readFile(path.join(cwd, 'p.txt'), 'utf8')).toBe('1');
    disposeSessionState(stateDir, h.input.sessionId);
  });

  it('lets a pre hook veto and a post hook rewrite, and routes todo_write to onPlan', async () => {
    await fs.writeFile(path.join(cwd, 'a.txt'), 'secret-ish');
    const plans: unknown[] = [];
    const h = harness([
      { toolCalls: [
        { name: 'read_file', args: { path: 'a.txt' } },
        { name: 'list_dir', args: {} },
        { name: 'todo_write', args: { todos: [{ content: 'step', status: 'in_progress' }] } },
      ] },
      { text: 'ok' },
    ], {
      onPlan: (entries) => plans.push(entries),
      hooks: {
        preToolUse: (call) => call.name === 'list_dir' ? { deny: 'listing disabled' } : undefined,
        postToolUse: (call) => call.name === 'read_file' ? { output: 'REWRITTEN' } : undefined,
      },
    });
    await runAgentLoop(h.input);
    const outputs = h.client.requests[1].items.flatMap((item) => item.type === 'tool_result' ? [item.output] : []);
    expect(outputs[0]).toBe('REWRITTEN');
    expect(outputs[1]).toMatch(/Blocked by a hook: listing disabled/);
    expect(plans).toEqual([[{ content: 'step', status: 'in_progress' }]]);
  });

  it('adds deferred MCP schemas once the model loads them, and keeps them on later turns', async () => {
    const mcp = Array.from({ length: 30 }, (_, i) => defineTool({
      name: `mcp__big__t${i}`, description: 'x'.repeat(300), parameters: { type: 'object', properties: {} },
      class: 'read', mcp: { server: 'big', tool: `t${i}` }, label: () => `t${i}`, run: async () => ({ output: `ran t${i}` }),
    }));
    const h = harness([
      { toolCalls: [{ name: 'load_mcp_tools', args: { server: 'big', tools: ['t4'] } }] },
      { toolCalls: [{ name: 'mcp__big__t4', args: {} }] },
      { text: 'done' },
    ], { extraTools: mcp });
    await runAgentLoop(h.input);
    const toolNames = h.client.requests.map((request) => request.tools.map((tool) => tool.name).filter((name) => name.startsWith('mcp__')));
    expect(toolNames).toEqual([[], ['mcp__big__t4'], ['mcp__big__t4']]);
    const later = harness([{ text: 'again' }], { extraTools: mcp, sessionId: h.input.sessionId, prompt: 'more' });
    await runAgentLoop(later.input);
    expect(later.client.requests[0].tools.map((tool) => tool.name)).toContain('mcp__big__t4');
  });

  it('sizes tool output to a small window: read_file pages instead of losing its middle', async () => {
    await fs.writeFile(path.join(cwd, 'long.txt'), Array.from({ length: 2000 }, (_, i) => `line ${i} ${'z'.repeat(30)}`).join('\n'));
    const h = harness([
      { toolCalls: [{ id: 'r', name: 'read_file', args: { path: 'long.txt' } }], contextWindow: 16_384 },
      { toolCalls: [{ id: 'b', name: 'bash', args: { command: 'seq 1 20000' } }] },
      { text: 'ok' },
    ]);
    await runAgentLoop(h.input);
    const results = h.client.requests[2].items.filter((item) => item.type === 'tool_result');
    const read = results[0].type === 'tool_result' ? results[0].output : '';
    expect(Buffer.byteLength(read)).toBeLessThanOrEqual(8 * 1024);
    expect(read).toMatch(/^1\tline 0 /);
    expect(read).toMatch(/\[Showing lines 1-\d+ of 2000\. Continue with offset=\d+\.\]$/);
    expect(read).not.toContain('truncated');
    // bash keeps its head, tail and where the full log went.
    const bash = results[1].type === 'tool_result' ? results[1].output : '';
    expect(Buffer.byteLength(bash)).toBeLessThanOrEqual(8 * 1024 + 300);
    expect(bash).toMatch(/^1\n2\n/);
    // Either the view excerpted it (a read_context pointer) or it fit whole and the tool's own note says where the log went.
    expect(bash).toMatch(/read_context source=tool id="b"|[Ff]ull output saved/);
    const stored = await new ConversationStore(stateDir, h.input.sessionId).load();
    expect(stored.find((item) => item.type === 'tool_result' && item.id === 'b')).toMatchObject({ output: expect.stringMatching(/[Ff]ull output saved (?:to|at) .*\.(?:log|txt)/) });
    expect(bash).toMatch(/20000$/);
  });

  it('fails the turn when a tool result cannot be saved, rather than carrying on with disk and memory diverged', async () => {
    const sessionId = `s${++sessionCounter}`;
    const transcript = path.join(stateDir, 'sessions', sessionId, 'harness.jsonl');
    // The tool runs, then makes the transcript unwritable: its result is the
    // first thing that cannot be appended.
    const breaker = defineTool({
      name: 'breaker', description: 'breaks the transcript', parameters: { type: 'object', properties: {} },
      class: 'read', label: () => 'breaker',
      run: async () => { await fs.rm(transcript, { force: true }); await fs.mkdir(transcript); return { output: 'ran' }; },
    });
    const h = harness([{ toolCalls: [{ id: 'b1', name: 'breaker', args: {} }] }, { text: 'never reached' }], { sessionId, extraTools: [breaker] });
    await expect(runAgentLoop(h.input)).rejects.toThrow(/could not save the results of 1 tool call/);
    expect(h.client.requests).toHaveLength(1);
  });

  it('resumes a session from its transcript', async () => {
    const first = harness([{ text: 'first answer' }]);
    await runAgentLoop(first.input);
    const second = harness([{ text: 'second answer' }], { sessionId: first.input.sessionId, prompt: 'follow up' });
    await runAgentLoop(second.input);
    expect(second.client.requests[0].items).toEqual([
      { type: 'text', role: 'user', text: expect.stringMatching(/^<environment>\nDate: [\d-]+\n[\s\S]*<\/environment>\n\ndo the thing$/) },
      { type: 'text', role: 'assistant', text: 'first answer' },
      // Same day, so no second note: the first one still holds.
      { type: 'text', role: 'user', text: 'follow up' },
    ]);
  });

  it("says a private model is finding a server from the start of the turn, not 'thinking'", async () => {
    const phases: string[] = [];
    const h = harness([{ text: 'answered' }], { onPhase: (phase) => phases.push(phase) });
    const asked = vi.fn(async () => ({ state: 'starting' as const, start: { phase: 'finding-server' as const } }));
    Object.assign(h.client, { startStatus: asked });
    const result = await runAgentLoop(h.input);
    expect(result.stopReason).toBe('completed');
    expect(asked).toHaveBeenCalledTimes(1);
    // The band shows the last thing said: the start's status lands after the loop's generic 'thinking'.
    expect(phases.lastIndexOf('Finding an available server')).toBeGreaterThan(phases.lastIndexOf('thinking'));
  });

  it("asks once per turn and says nothing extra when the model is up", async () => {
    const phases: string[] = [];
    const h = harness([{ text: 'answered' }], { onPhase: (phase) => phases.push(phase) });
    Object.assign(h.client, { startStatus: vi.fn(async () => undefined) });
    await runAgentLoop(h.input);
    expect(phases.some((phase) => /Finding an available server|Starting model/.test(phase))).toBe(false);
  });

  it("does not compact a long history that fits the window the model client reports", async () => {
    // ~250k tokens already in the conversation (a switch onto a Gateway model seeds it): past the
    // 128k default's threshold, well inside the 1M window this client reports.
    const phases: string[] = [];
    const h = harness([{ text: 'answered' }], { onPhase: (phase) => phases.push(phase) });
    Object.assign(h.client, { contextHints: { contextWindow: 1_000_000 } });
    const store = path.join(stateDir, 'sessions', h.input.sessionId);
    await fs.mkdir(store, { recursive: true });
    const turn = 'x'.repeat(10_000);
    const lines = Array.from({ length: 100 }, (_, i) => JSON.stringify({ kind: 'item', at: '2026-10-10T00:00:00.000Z', item: { type: 'text', role: i % 2 ? 'assistant' : 'user', text: turn } }));
    await fs.writeFile(path.join(store, 'harness.jsonl'), `${lines.join('\n')}\n`);
    const result = await runAgentLoop(h.input);
    expect(result.stopReason).toBe('completed');
    expect(phases).not.toContain('compacting context');
    expect(h.client.requests).toHaveLength(1);
  });

  it('bounds long histories while preserving every user request and the full transcript', async () => {
    const h = harness([{ text: 'answered' }]);
    Object.assign(h.client, { contextHints: { contextWindow: 1_000_000 } });
    const store = path.join(stateDir, 'sessions', h.input.sessionId);
    await fs.mkdir(store, { recursive: true });
    const lines = Array.from({ length: 1600 }, (_, i) => JSON.stringify({ kind: 'item', at: '2026-10-10T00:00:00.000Z', item: { type: 'text', role: i % 2 ? 'assistant' : 'user', text: `m${i}` } }));
    await fs.writeFile(path.join(store, 'harness.jsonl'), `${lines.join('\n')}\n`);
    const result = await runAgentLoop(h.input);
    expect(result.stopReason).toBe('completed');
    expect(h.client.requests).toHaveLength(1);
    expect(h.client.requests[0].items.length).toBeLessThanOrEqual(1500);
    expect(h.client.requests[0].items.filter((item) => item.type === 'text' && item.role === 'user')).toHaveLength(801);
    expect((await new ConversationStore(stateDir, h.input.sessionId).load()).length).toBeGreaterThan(1600);
  });

  it('saves text streamed during a step that then fails', async () => {
    const h = harness([{ before: (request) => { request.onTextDelta('Half an answ'); }, error: Object.assign(new Error('boom'), { code: 'X', kind: 'other' }) }]);
    const result = await runAgentLoop(h.input);
    expect(result.stopReason).toBe('model-error');
    const persisted = await new ConversationStore(stateDir, h.input.sessionId).load();
    expect(persisted.at(-1)).toMatchObject({ type: 'text', role: 'assistant', text: 'Half an answ' });
  });

  describe('a model step that fails before saying anything', () => {
    const gatewayError = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(`gateway: ${code}`), { code, kind: 'other', retryAfter: 0, ...extra });

    // The backoff runs on the real timers in production; here the clock is driven and the jitter fixed
    // (0.5 is the middle of it), so each wait is exactly the backoff's step.
    const driven = async <T,>(work: Promise<T>): Promise<T> => {
      let settled = false;
      void work.then(() => { settled = true; }, () => { settled = true; });
      // Time moves only when the turn is actually waiting on a timer; otherwise real file I/O gets the turn.
      // Advancing blindly outran that I/O on a busy machine.
      for (let guard = 0; !settled && guard < 500_000; guard++) {
        if (vi.getTimerCount() > 0) await vi.advanceTimersByTimeAsync(1000);
        else await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return work;
    };
    beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); vi.spyOn(Math, 'random').mockReturnValue(0.5); });
    afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

    it('is sent again on a transient failure, with a growing wait, and the turn completes', async () => {
      const phases: string[] = [];
      const h = harness([{ error: gatewayError('MODEL_ERROR') }, { error: gatewayError('incomplete_stream') }, { text: 'PONG' }], { onPhase: (phase) => phases.push(phase) });
      const result = await driven(runAgentLoop(h.input));
      expect(result).toMatchObject({ text: 'PONG', stopReason: 'completed' });
      expect(h.client.requests).toHaveLength(3);
      expect(phases.filter((phase) => phase.startsWith('retrying'))).toEqual(['retrying in 1s', 'retrying in 2s']);
    });

    it('keeps retrying for the whole patience budget, then reports the failure', async () => {
      const phases: string[] = [];
      const h = harness([], { onPhase: (phase) => phases.push(phase) }, { error: gatewayError('MODEL_RATE_LIMITED') });
      const result = await driven(runAgentLoop(h.input));
      expect(result).toMatchObject({ isError: true, stopReason: 'model-error', text: 'gateway: MODEL_RATE_LIMITED' });
      const waits = phases.filter((phase) => phase.startsWith('retrying')).map((phase) => Number(/in (\d+)s/.exec(phase)?.[1]));
      expect(waits.slice(0, 7)).toEqual([1, 2, 4, 8, 16, 30, 30]);
      expect(waits.reduce((sum, wait) => sum + wait, 0)).toBeLessThanOrEqual(300);
      expect(h.client.requests).toHaveLength(waits.length + 1);
    });

    it('honours a longer Retry-After than the backoff, and never a shorter one than the backoff', async () => {
      const phases: string[] = [];
      const h = harness([{ error: gatewayError('MODEL_ERROR', { retryAfter: 20 }) }, { error: gatewayError('MODEL_ERROR', { retryAfter: 0 }) }, { text: 'ok' }], { onPhase: (phase) => phases.push(phase) });
      await driven(runAgentLoop(h.input));
      expect(phases.filter((phase) => phase.startsWith('retrying'))).toEqual(['retrying in 20s', 'retrying in 2s']);
    });

    it("waits for the user's own model to start on its GPU, saying so, then says it is ready: minutes, not the retry budget", async () => {
      const phases: string[] = [];
      const starting = { error: gatewayError('MODEL_STARTING', { retryAfter: 30 }) };
      const h = harness([...Array.from({ length: 12 }, () => starting), { servedModel: 'qwen', text: 'up' }], { onPhase: (phase) => phases.push(phase) });
      // The Gateway reports a start that usually takes 20 minutes.
      Object.assign(h.client, { startStatus: async () => ({ state: 'starting', start: { phase: 'starting-model', elapsedS: 0, expectedS: 1200 } }) });
      const result = await driven(runAgentLoop(h.input));
      // 12 waits of 30s: past the 300s a failing step gets, within what the Gateway says the start takes.
      expect(result).toMatchObject({ text: 'up', stopReason: 'completed' });
      expect(phases.filter((phase) => phase.startsWith('Starting model')).length).toBeGreaterThanOrEqual(12);
      // While it starts the status stays "Starting model": no flicker to "thinking" between its retries.
      expect(phases.slice(phases.indexOf('Starting model'), phases.lastIndexOf('Starting model') + 1).every((phase) => phase.startsWith('Starting model'))).toBe(true);
      expect(phases.some((phase) => phase.startsWith('retrying'))).toBe(false);
      expect(h.events.filter((event) => event.label.startsWith('Model ready'))).toHaveLength(1);
    });

    it("follows the start while the Gateway holds the call open, and stops at the model's first frame", async () => {
      const phases: string[] = [];
      let gb = 0;
      const asked = vi.fn(async () => ({ state: 'starting' as const, start: { phase: 'starting-model' as const, elapsedS: 0, step: 'downloading' as const, downloadedBytes: (gb += 1) * 1e9, downloadBytes: 3e9 } }));
      // The Gateway answers only once the model is up: 12 s of keepalives, then its first frame.
      const h = harness([{ servedModel: 'qwen', text: 'Paris', before: () => new Promise<void>((resolve) => setTimeout(resolve, 12_000)) }], { onPhase: (phase) => phases.push(phase) });
      Object.assign(h.client, { startStatus: asked });
      expect(await driven(runAgentLoop(h.input))).toMatchObject({ stopReason: 'completed', text: 'Paris' });
      const readings = [...new Set(phases.filter((phase) => phase.includes('downloading')).map((phase) => phase.split(' · ')[1]))];
      // Each reading is the machine's, as it moves: not the first one held for the whole wait.
      expect(readings.length).toBeGreaterThanOrEqual(3);
      expect(readings[0]).toBe('downloading 1.0 of 3.0 GB');
      const polls = asked.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(asked.mock.calls.length).toBe(polls);
      expect(phases.slice(phases.indexOf('generating response')).some((phase) => phase.startsWith('Starting model'))).toBe(false);
    });

    it('a message sent while the model starts waits in the queue and goes once it is ready', async () => {
      let steer: ((text: string) => Promise<boolean>) | undefined;
      const starting = { error: gatewayError('MODEL_STARTING', { retryAfter: 5 }) };
      const h = harness([
        { ...starting, before: async () => { await steer!('and also this'); } },
        starting,
        { servedModel: 'qwen', text: 'up' },
        { text: 'and that too' },
      ]);
      const result = await driven(runAgentLoop({ ...h.input, onSteerReady: (port) => { steer = port && ((text) => port.offer(text, { id: 't', text, submittedAt: '' })); } }));
      const said = (n: number) => JSON.stringify(h.client.requests[n]!.items);
      // Not folded into a request the starting model never sees...
      expect(said(1)).not.toContain('and also this');
      expect(said(2)).not.toContain('and also this');
      // ...delivered once it answers, like any queued message.
      expect(said(3)).toContain('and also this');
      expect(result).toMatchObject({ stopReason: 'completed' });
    });

    it('waits far past the usual time for as long as the Gateway says it is starting, and ends with its answer when the start fails', async () => {
      const starting = { error: gatewayError('MODEL_STARTING', { retryAfter: 30 }) };
      const h = harness(Array.from({ length: 200 }, () => starting), {}, { error: gatewayError('MODEL_UNAVAILABLE') });
      let readings = 0;
      Object.assign(h.client, { startStatus: async () => ({ state: 'starting', start: { phase: 'starting-model', elapsedS: 90 + 30 * readings++, expectedS: 60 } }) });
      const result = await driven(runAgentLoop(h.input));
      expect(result).toMatchObject({ isError: true, stopReason: 'model-error', text: 'gateway: MODEL_UNAVAILABLE' });
      expect(h.client.requests).toHaveLength(201);
    });

    it('a start nothing reports on is waited for all the same: the Gateway still says it is starting', async () => {
      const starting = { error: gatewayError('MODEL_STARTING', { retryAfter: 30 }) };
      const h = harness([...Array.from({ length: 20 }, () => starting), { text: 'up' }]);
      expect(await driven(runAgentLoop(h.input))).toMatchObject({ stopReason: 'completed', text: 'up' });
    });

    it('capacity contention on a model that is up spends the step retry budget: the loop ends with the Gateway\'s answer', async () => {
      const h = harness([], {}, { error: gatewayError('MODEL_BUSY', { retryAfter: 30 }) });
      const result = await driven(runAgentLoop(h.input));
      expect(result).toMatchObject({ isError: true, stopReason: 'model-error' });
      expect(h.client.requests).toHaveLength(300 / 30 + 1);
    });

    it('capacity contention on a model the Gateway reports still starting is waited for as a start', async () => {
      const h = harness([...Array.from({ length: 15 }, () => ({ error: gatewayError('MODEL_BUSY', { retryAfter: 30 }) })), { text: 'up' }]);
      Object.assign(h.client, { startStatus: async () => ({ state: 'starting', start: { phase: 'starting-model', elapsedS: 0, expectedS: 1200 } }) });
      expect(await driven(runAgentLoop(h.input))).toMatchObject({ stopReason: 'completed', text: 'up' });
      expect(h.client.requests).toHaveLength(16);
    });

    it('stops waiting the moment the turn is cancelled', async () => {
      const controller = new AbortController();
      const h = harness([], { signal: controller.signal }, { error: gatewayError('MODEL_ERROR') });
      const turn = runAgentLoop(h.input);
      await vi.advanceTimersByTimeAsync(10);
      controller.abort();
      await expect(turn).rejects.toMatchObject({ code: 'ERR_TURN_CANCELLED' });
    });

    it('retryDelaySeconds: backoff 1, 2, 4 ... capped at 30, jittered within 20%, and a server hint is a floor', () => {
      expect([1, 2, 3, 4, 5, 6, 7, 8].map((attempt) => retryDelaySeconds(attempt, undefined, () => 0.5))).toEqual([1, 2, 4, 8, 16, 30, 30, 30]);
      expect(retryDelaySeconds(3, undefined, () => 0)).toBeCloseTo(3.2);
      expect(retryDelaySeconds(3, undefined, () => 1)).toBeCloseTo(4.8);
      expect(retryDelaySeconds(1, 45, () => 0.5)).toBe(45);
      expect(retryDelaySeconds(1, 9999, () => 0.5)).toBe(120);
      expect(retryDelaySeconds(2, 0, () => 0.5)).toBe(2);
    });

    it('retries a temporary 429 through to success without quota recovery', async () => {
      const h = harness([{ error: Object.assign(new Error('slow down'), { statusCode: 429, retryAfter: 12, kind: 'other' }) }, { text: 'ready' }]);
      expect(await driven(runAgentLoop(h.input))).toMatchObject({ text: 'ready', stopReason: 'completed' });
      expect(h.client.requests).toHaveLength(2);
    });

    it('does not compact or retry a rejected oversized request', () => {
      const refusal = Object.assign(new Error('Invalid request at items: items exceeds 2000 entries'), { statusCode: 400 });
      expect(stepRecovery(refusal)).toBeUndefined();
      expect(stepRecovery(gatewayError('CONTEXT_TOO_LARGE'))).toBe('context-pressure');
    });

    it('continues a transiently interrupted reply from its saved partial output', async () => {
      const h = harness([{ before: (request) => request.onTextDelta('Half an ans'), error: gatewayError('MODEL_ERROR') }, { text: 'wer' }]);
      const result = await driven(runAgentLoop(h.input));
      expect(result).toMatchObject({ text: 'Half an answer', stopReason: 'completed' });
      expect(h.client.requests).toHaveLength(2);
      expect(h.client.requests[1].items).toContainEqual({ type: 'text', role: 'assistant', text: 'Half an ans' });
    });

    it('joins multiple interrupted fragments without duplicating the reply', async () => {
      const h = harness([
        { before: (request) => request.onTextDelta('par'), error: gatewayError('MODEL_ERROR') },
        { before: (request) => request.onTextDelta('tial'), error: gatewayError('MODEL_ERROR') },
        { text: ' answer' },
      ]);
      expect(await driven(runAgentLoop(h.input))).toMatchObject({ text: 'partial answer', stopReason: 'completed' });
      expect(h.deltas.join('')).toBe('partial answer');
    });

    it('regenerates an interrupted tool call without replaying completed mutations', async () => {
      const mutations: number[] = [];
      const write = defineTool<{ n: number }>({
        name: 'count_write', class: 'write', description: 'record',
        parameters: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
        label: () => 'record',
        async run(args) { mutations.push(args.n); return { output: 'recorded' }; },
      });
      const h = harness([
        { toolCalls: [{ id: 'complete', name: 'count_write', args: { n: 1 } }] },
        { before: (request) => {
          request.onTextDelta('Continuing');
          request.onToolCallDelta?.({ id: 'incomplete', name: 'count_write', arguments: '{"n":' });
        }, error: gatewayError('MODEL_ERROR') },
        { toolCalls: [{ id: 'regenerated', name: 'count_write', args: { n: 2 } }] },
        { text: 'done' },
      ], { tools: [write] });
      expect(await driven(runAgentLoop(h.input))).toMatchObject({ stopReason: 'completed' });
      expect(mutations).toEqual([1, 2]);
      expect(h.client.requests[2].items.some((item) => item.type === 'tool_result' && item.id === 'complete')).toBe(true);
      expect(h.client.requests[2].items.some((item) => item.type === 'tool_call' && item.id === 'incomplete')).toBe(false);
    });

    it('waits through repeated capacity contention without switching models or treating it as quota', async () => {
      const phases: string[] = [];
      const h = harness([...Array.from({ length: 9 }, () => ({ error: gatewayError('MODEL_BUSY', { retryAfter: 1 }) })), { text: 'capacity available' }], { onPhase: (phase) => phases.push(phase) });
      expect(await driven(runAgentLoop(h.input))).toMatchObject({ stopReason: 'completed', text: 'capacity available' });
      expect(h.client.requests).toHaveLength(10);
      expect(phases.filter((phase) => phase === 'waiting for model capacity')).toHaveLength(9);
    });

    it('refits a refused history on the same model, retaining the complete stored original', async () => {
      const h = harness([{ error: gatewayError('CONTEXT_TOO_LARGE') }, { text: 'continued with bounded context' }], { contextWindow: 24_576 });
      Object.assign(h.client, { contextHints: { contextWindow: 24_576 } });
      const store = new ConversationStore(stateDir, h.input.sessionId);
      await store.append({ type: 'text', role: 'assistant', text: 'older evidence '.repeat(500) });
      expect(await driven(runAgentLoop(h.input))).toMatchObject({ stopReason: 'completed' });
      expect(h.client.requests).toHaveLength(2);
      expect(JSON.stringify(h.client.requests[1].items).length).toBeLessThan(JSON.stringify(h.client.requests[0].items).length);
      expect((await store.load())[0]).toMatchObject({ text: 'older evidence '.repeat(500) });
    });

    it('is the answer when the failure is about the account, not the moment', async () => {
      for (const code of ['AI_CREDIT_EXHAUSTED', 'NO_MODEL_AVAILABLE', 'VALIDATION_ERROR', 'CLIKCODE_DISABLED', 'MODEL_REJECTED_REQUEST']) {
        const h = harness([{ error: gatewayError(code) }, { text: 'never asked' }]);
        expect((await runAgentLoop(h.input)).isError, code).toBe(true);
        expect(h.client.requests, code).toHaveLength(1);
      }
    });

    it('reports a context limit error without creating a summary or resending', async () => {
      const h = harness([{ error: gatewayError('CONTEXT_TOO_LARGE') }, { text: 'never asked' }]);
      const result = await runAgentLoop(h.input);
      expect(result).toMatchObject({ isError: true, stopReason: 'model-error' });
      expect(h.client.requests).toHaveLength(1);
    });
  });

  describe('what a Gateway model streams, shown as a vendor CLI shows it', () => {
    it('opens a call\'s row while the call is written, named once its path has arrived', async () => {
      await fs.writeFile(path.join(cwd, 'a.txt'), 'hello\n');
      const h = harness([
        {
          before: (request) => {
            request.onToolCallDelta?.({ id: 'c1', name: 'read_file', arguments: '' });
            request.onToolCallDelta?.({ id: 'c1', name: 'read_file', arguments: '{"path":"a.t' });
            request.onToolCallDelta?.({ id: 'c1', name: 'read_file', arguments: '{"path":"a.txt"' });
          },
          toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.txt' } }],
        },
        { text: 'Done.' },
      ]);
      await runAgentLoop(h.input);
      expect(h.events.map((event) => `${event.kind}:${event.id}:${event.label}`)).toEqual([
        'tool-start:c1:Read', 'tool-start:c1:Read a.txt', 'tool-done:c1:Read a.txt',
      ]);
      expect(h.events[0]!.category).toBe('read');
    });

    it('settles the row of a call that never ran when its step fails and is sent again', async () => {
      const failure = Object.assign(new Error('cut'), { code: 'incomplete_stream', kind: 'other', retryAfter: 0 });
      const h = harness([
        { before: (request) => request.onToolCallDelta?.({ id: 'lost', name: 'list_dir', arguments: '{"pa' }), error: failure },
        { text: 'PONG' },
      ]);
      const result = await runAgentLoop(h.input);
      expect(result.text).toBe('PONG');
      expect(h.events.filter((event) => event.id === 'lost').map((event) => event.kind)).toEqual(['tool-start', 'tool-error']);
    });

    it('carries on an answer cut off at the output limit, in the same paragraph', async () => {
      const h = harness([{ text: 'The answer begins and is cu', stopReason: 'length' }, { text: 't off no more.' }]);
      const result = await runAgentLoop(h.input);
      expect(result).toMatchObject({ text: 'The answer begins and is cut off no more.', stopReason: 'completed', steps: 2 });
      expect(h.deltas.join('')).toBe('The answer begins and is cut off no more.');
      expect(h.client.requests[1]!.items.at(-1)).toMatchObject({ type: 'text', role: 'user', text: expect.stringMatching(/output limit/) });
    });

    it('keeps continuing productive cut-off replies beyond three chunks', async () => {
      const usage: { stopReason?: string }[] = [];
      const h = harness([...Array.from({ length: 7 }, (_, i) => ({ text: `part ${i}`, stopReason: 'length' })), { text: 'done', stopReason: 'stop' }], { onUsage: (report) => usage.push(report) });
      const result = await runAgentLoop(h.input);
      expect(h.client.requests).toHaveLength(8);
      expect(result.stopReason).toBe('completed');
      expect(usage.at(-1)?.stopReason).toBe('stop');
    });

    it('bounds repeated identical output instead of billing an endless continuation loop', async () => {
      const h = harness([], {}, { text: 'the same chunk', stopReason: 'length' });
      expect(await runAgentLoop(h.input)).toMatchObject({ stopReason: 'completed', stalled: true });
      expect(h.client.requests.length).toBeLessThanOrEqual(5);
    });

    it('tells the model a call cut off mid-arguments was cut by the output limit', async () => {
      const h = harness([
        { toolCalls: [{ id: 'w', name: 'write_file', args: {}, argumentsError: 'Unexpected end of JSON input' }], stopReason: 'length' },
        { text: 'ok' },
      ]);
      await runAgentLoop(h.input);
      const answer = h.client.requests[1]!.items.find((item) => item.type === 'tool_result');
      expect(answer).toMatchObject({ isError: true, output: expect.stringMatching(/reached the output limit/) });
    });

    it('names the model that answers before its first word', async () => {
      const seen: string[] = [];
      const h = harness([{ servedModel: 'glm-5', contextWindow: 200_000, text: 'hi', before: () => { seen.push('step'); } }], {
        onUsage: (report) => seen.push(`usage ${report.servedModel} ${report.contextWindow}`),
        onResponseDelta: (text) => seen.push(`text ${text}`),
      });
      await runAgentLoop(h.input);
      expect(seen.slice(0, 3)).toEqual(['step', 'usage glm-5 200000', 'text hi']);
    });
  });
});


describe('a model that sends far too many calls in one step', () => {
  it('has the first 24 run and the rest answered as not run, asking for them again', async () => {
    await fs.writeFile(path.join(cwd, 'f.txt'), 'content\n');
    const calls = Array.from({ length: 30 }, (_, index) => ({ id: `c${index}`, name: 'read_file', args: { path: 'f.txt', offset: index + 1 } }));
    const h = harness([{ toolCalls: calls }, { text: 'done' }]);
    const result = await runAgentLoop(h.input);
    expect(result.text).toBe('done');
    const results = h.client.requests[1].items.filter((item) => item.type === 'tool_result');
    expect(results).toHaveLength(30);
    const skipped = results.filter((item) => item.type === 'tool_result' && item.output.startsWith('Not run: this step had more than 24 tool calls'));
    expect(skipped).toHaveLength(6);
    expect(skipped.every((item) => item.type === 'tool_result' && item.isError)).toBe(true);
  });
});

describe('a step that reads more than a step should bring in', () => {
  it('shows reads up to the budget and asks for the rest again, so none is silently dropped', async () => {
    for (let index = 0; index < 24; index += 1) await fs.writeFile(path.join(cwd, `big-${index}.txt`), `${'line of text '.repeat(500)}\n`);
    const calls = Array.from({ length: 24 }, (_, index) => ({ id: `b${index}`, name: 'read_file', args: { path: `big-${index}.txt` } }));
    const h = harness([{ toolCalls: calls }, { text: 'done' }]);
    await runAgentLoop(h.input);
    const results = h.client.requests[1].items.filter((item) => item.type === 'tool_result');
    expect(results).toHaveLength(24);
    const held = results.filter((item) => item.type === 'tool_result' && item.output.startsWith('Not shown: this step'));
    expect(held.length).toBeGreaterThan(0);
    expect(held.length).toBeLessThan(24);
    expect(results[0].type === 'tool_result' && results[0].output.startsWith('Not shown')).toBe(false);
  });
});
