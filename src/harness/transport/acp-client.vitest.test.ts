import { describe, expect, it } from 'vitest';
import { acpActivityEvent, acpApprovalDetail, acpMessageChange, acpModelChoice, acpResponseDelta, acpSpawnArgv, acpVibeResponseChange, createAcpSession, runAcpTurn } from './acp-client.js';
import { forgetChatClikDeployKey, saveChatClikDeployKey } from '../../integrations/clikdeploy/chat-key.js';
import { classifyAccountFailure } from '../../turn/failover.js';
import { createSignalTracker } from '../../turn/context-signals.js';
import { localHarnessForCommand } from '../../runtime/lazy-bridge.js';

describe('what a Claude session is opened with', () => {
  const agent = `
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
    let buf = ''; let tools = 'unset';
    process.stdin.on('data', (d) => { buf += d; let n; while ((n = buf.indexOf('\\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1);
      if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      else if (m.method === 'session/new') { tools = JSON.stringify(m.params._meta.claudeCode.options.tools ?? 'default'); send({ id: m.id, result: { sessionId: 's1' } }); }
      else if (m.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: tools } } } });
        send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
    } });
  `;
  const opened = async () => (await runAcpTurn({ binary: process.execPath, command: 'claude', argv: ['-e', agent], cwd: process.cwd(), prompt: 'hi', environment: {}, permissionMode: 'ask' })).text;

  it("starts with Claude Code's own tools, and a lean chat with only its tool search", async () => {
    const was = process.env.CLIKCODE_SESSION_ID;
    process.env.CLIKCODE_SESSION_ID = 'lean-chat';
    try {
      expect(await opened()).toBe('"default"');
      saveChatClikDeployKey('lean-chat', { url: 'https://clikdeploy.example', key: 'k', lean: true });
      expect(await opened()).toBe('["ToolSearch"]');
    } finally {
      forgetChatClikDeployKey('lean-chat');
      if (was === undefined) delete process.env.CLIKCODE_SESSION_ID; else process.env.CLIKCODE_SESSION_ID = was;
    }
  });
});

describe('shared ACP adapter contract', () => {
  it('fails over when Claude reports a session limit as a failed /compact tool', async () => {
    const agent = `
      const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
      let buf = '';
      process.stdin.on('data', (d) => { buf += d; let n; while ((n = buf.indexOf('\\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1);
        if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1' } });
        else if (m.method === 'session/prompt') {
          send({ method: 'session/update', params: { sessionId: 's1', update: {
            sessionUpdate: 'tool_call_update', toolCallId: 'compact-1', title: 'Compact conversation', status: 'failed',
            content: [{ type: 'content', content: { type: 'text', text: "Compaction failed: Error during compaction: You've hit your session limit · resets 10:50pm (America/Denver)" } }],
          } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      } });
    `;
    let caught: unknown;
    try {
      // The catalog's own declaration, not a name: the code reads acp.compactCommand.
      const acp = { compactCommand: localHarnessForCommand('claude')!.acp!.compactCommand };
      await runAcpTurn({ binary: process.execPath, command: 'claude', argv: ['-e', agent], cwd: process.cwd(), prompt: '/compact', environment: {}, permissionMode: 'ask', acp });
    } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(Error);
    expect(classifyAccountFailure(caught, { isResultError: true })).toBe('quota-exhausted');
  });

  // Devin 2026-10-06: signing in over ACP (`authenticate`) ran its own
  // browser login, with no link on ClikCode's screen, and from a phone waited
  // for ever. The refusal goes to the turn, which signs in on ClikCode's screen.
  it.each(['session/new', 'session/prompt'])('never signs in over ACP: a sign-in refusal at %s reaches the caller', async (authAt) => {
    const agent = `
      const authAt = ${JSON.stringify(authAt)};
      const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
      let buf = '';
      process.stdin.on('data', (d) => { buf += d; let n; while ((n = buf.indexOf('\\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1);
        if (m.method === 'authenticate') process.exit(7);
        if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [{ id: 'browser', name: 'Browser sign-in' }] } });
        else if (m.method === authAt) send({ id: m.id, error: { code: -32000, message: 'Please log in to use Devin. Use /login to authenticate again.' } });
        else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1' } });
      } });
    `;
    await expect(runAcpTurn({ binary: process.execPath, command: 'agent', argv: ['-e', agent], cwd: process.cwd(), prompt: 'check', environment: {}, permissionMode: 'ask' }))
      .rejects.toThrow(/Please log in to use Devin/);
  });

  it('fails an image turn before the prompt when the agent takes no images, so the CLI can run it', async () => {
    const agent = `
      const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
      let buf = '';
      process.stdin.on('data', (d) => { buf += d; let n; while ((n = buf.indexOf('\\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1);
        if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: false } } } });
        else send({ id: m.id, error: { code: -32601, message: 'not expected: ' + m.method } });
      } });
    `;
    await expect(runAcpTurn({ binary: process.execPath, command: 'agent', argv: ['-e', agent], cwd: process.cwd(),
      prompt: 'look', environment: {}, permissionMode: 'ask', images: ['screenshot.png'] })).rejects.toMatchObject({ acpUnsupportedImages: true });
  });

  it('sets model, permission mode, and effort over ACP before prompting', async () => {
    const agent = `
      const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
      const calls = [];
      let buf = '';
      process.stdin.on('data', (d) => { buf += d; let n; while ((n = buf.indexOf('\\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1);
        if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1',
          configOptions: [
            { id: 'provider', currentValue: 'openrouter', options: [{ value: 'openrouter' }, { value: 'codex' }] },
            { id: 'model', currentValue: 'old', options: [{ value: 'old' }, { value: 'new' }] },
            { id: 'thinking_effort', currentValue: 'off', options: [{ value: 'off' }, { value: 'high' }] }
          ], modes: { currentModeId: 'auto', availableModes: [{ id: 'auto' }, { id: 'approve' }] } } });
        else if (m.method === 'session/set_config_option' || m.method === 'session/set_mode') {
          calls.push([m.method, m.params]);
          send({ id: m.id, result: m.params.configId === 'provider' ? { configOptions: [
            { id: 'provider', currentValue: 'codex', options: [{ value: 'openrouter' }, { value: 'codex' }] },
            { id: 'model', currentValue: 'old', options: [{ value: 'old' }, { value: 'new' }] },
            { id: 'thinking_effort', currentValue: 'off', options: [{ value: 'off' }, { value: 'high' }] }
          ] } : {} });
        } else if (m.method === 'session/prompt') {
          send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(calls) } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      } });
    `;
    const result = await runAcpTurn({
      binary: process.execPath, command: 'goose', argv: ['-e', agent], cwd: process.cwd(),
      prompt: 'check', environment: {}, permissionMode: 'ask', model: 'codex/new', effort: 'high',
      acp: { inheritCliOptions: false, effortConfigId: 'thinking_effort', providerConfigId: 'provider', permissionModeIds: { ask: 'approve' } },
      modelProviderSeparator: '/',
    });
    expect(JSON.parse(result.text)).toEqual([
      ['session/set_config_option', { sessionId: 's1', configId: 'provider', value: 'codex' }],
      ['session/set_config_option', { sessionId: 's1', configId: 'model', value: 'new' }],
      ['session/set_mode', { sessionId: 's1', modeId: 'approve' }],
      ['session/set_config_option', { sessionId: 's1', configId: 'thinking_effort', value: 'high' }],
    ]);
  });

  it('prepares a session up to the prompt, and the next turn on it starts at the prompt', async () => {
    const agent = `
      const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
      const calls = [];
      let buf = '';
      process.stdin.on('data', (d) => { buf += d; let n; while ((n = buf.indexOf('\\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1);
        if (m.method) calls.push(m.method);
        if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        else if (m.method === 'session/load') send({ id: m.id, result: {} });
        else if (m.method === 'session/prompt') {
          send({ method: 'session/update', params: { sessionId: 'thread-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(calls) } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      } });
    `;
    const session = createAcpSession({});
    const launch = { binary: process.execPath, command: 'agent', argv: ['-e', agent], cwd: process.cwd(), environment: {}, permissionMode: 'ask' as const, nativeSessionId: 'thread-1' };
    try {
      expect(await session.runTurn({ ...launch, prompt: '', prepareOnly: true })).toEqual({ text: '', nativeSessionId: 'thread-1' });
      const result = await session.runTurn({ ...launch, prompt: 'go' });
      expect(JSON.parse(result.text)).toEqual(['initialize', 'session/load', 'session/prompt']);
    } finally {
      await session.close();
    }
  });

  it('reads the options a model change returns: no effort for a model that has none (Claude Haiku)', async () => {
    const agent = `
      const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
      const calls = [];
      let buf = '';
      process.stdin.on('data', (d) => { buf += d; let n; while ((n = buf.indexOf('\\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1);
        if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1', configOptions: [
          { id: 'model', currentValue: 'default', options: [{ value: 'default' }, { value: 'haiku' }] },
          { id: 'effort', currentValue: 'default', options: [{ value: 'default' }, { value: 'medium' }, { value: 'high' }] },
        ] } });
        else if (m.method === 'session/set_config_option') {
          calls.push(m.params.configId);
          if (m.params.configId === 'effort') send({ id: m.id, error: { code: -32603, message: 'Internal error: Unknown config option: effort' } });
          else send({ id: m.id, result: { configOptions: [{ id: 'model', currentValue: 'haiku', options: [{ value: 'default' }, { value: 'haiku' }] }] } });
        } else if (m.method === 'session/prompt') {
          send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify(calls) } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      } });
    `;
    const result = await runAcpTurn({
      binary: process.execPath, command: 'claude', argv: ['-e', agent], cwd: process.cwd(),
      prompt: 'check', environment: {}, permissionMode: 'ask', model: 'haiku', effort: 'medium',
      acp: { inheritCliOptions: false, effortConfigId: 'effort' },
    });
    expect(JSON.parse(result.text)).toEqual(['model']);
  });

  it('waits for an agent still starting up, rather than timing out a model change at the handshake limit', async () => {
    // claude-agent-acp answers session/new at once but set_config_option only
    // once Claude Code has started -- after it has connected every MCP
    // server, which took longer than the 20s handshake limit and failed the
    // turn with "session/set_config_option timed out".
    const agent = `
      const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
      let buf = '';
      process.stdin.on('data', (d) => { buf += d; let n; while ((n = buf.indexOf('\\n')) >= 0) {
        const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1);
        if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1',
          configOptions: [{ id: 'model', currentValue: 'default', options: [{ value: 'default' }, { value: 'opus' }] }] } });
        else if (m.method === 'session/set_config_option') setTimeout(() => send({ id: m.id, result: {} }), 2500);
        else if (m.method === 'session/prompt') {
          send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ready' } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }
      } });
    `;
    const phases: string[] = [];
    const result = await runAcpTurn({
      binary: process.execPath, command: 'claude', argv: ['-e', agent], cwd: process.cwd(),
      // Long enough for node to start the fake agent on a loaded machine;
      // the model change takes well past it.
      prompt: 'check', environment: {}, permissionMode: 'ask', model: 'opus',
      acp: { inheritCliOptions: false }, onPhase: (phase) => phases.push(phase),
    });
    expect(result.text).toBe('ready');
    expect(phases).toContain('connecting to claude');
  });

  it('normalizes agent prose and tool lifecycle events', () => {
    expect(acpResponseDelta({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } })).toBe('hello');
    expect(acpActivityEvent({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Read config', status: 'pending' }))
      .toEqual({ kind: 'tool-start', id: 'call-1', label: 'Read config', category: 'read' });
    expect(acpActivityEvent({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', title: 'Read config', status: 'completed' }))
      .toEqual({ kind: 'tool-done', id: 'call-1', label: 'Read config', category: 'read' });
    expect(acpActivityEvent({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', title: 'Read config', status: 'failed' }))
      .toEqual({ kind: 'tool-error', id: 'call-1', label: 'Read config', category: 'read' });
  });

  it('replaces rewritten Mistral Vibe message snapshots instead of duplicating them', () => {
    expect(acpVibeResponseChange('The answer is 42.', 'The answer is 43.'))
      .toEqual({ text: 'The answer is 43.', mode: 'replace', current: 'The answer is 43.' });
    expect(acpVibeResponseChange('The answer is', ' 42.'))
      .toEqual({ text: ' 42.', mode: 'append', current: 'The answer is 42.' });
    expect(acpVibeResponseChange('The answer is', 'The answer is 42.'))
      .toEqual({ text: ' 42.', mode: 'append', current: 'The answer is 42.' });
  });

  it('preserves genuine ACP deltas even when one begins with earlier text', () => {
    expect(acpMessageChange('ab', 'abc', false))
      .toEqual({ text: 'abc', mode: 'append', current: 'ababc' });
    expect(acpMessageChange('hello', 'hello', false))
      .toEqual({ text: 'hello', mode: 'append', current: 'hellohello' });
  });

  it('keeps one copy when a declared snapshot stream resends the message', () => {
    const snapshots = [
      'Load',
      'Load is high, so I',
      "Load is high, so I'll launch three builders, each on its own piece.",
    ];
    let message = '';
    let shown = '';
    for (const snapshot of snapshots) {
      const change = acpMessageChange(message, snapshot, true);
      message = change.current;
      shown += change.text;
    }
    expect(shown).toBe("Load is high, so I'll launch three builders, each on its own piece.");
    expect(acpMessageChange(shown, 'Load is high', true).mode).toBe('replace');
  });

  it('preserves ACP diff content in the provider-neutral activity event', () => {
    expect(acpActivityEvent({
      sessionUpdate: 'tool_call_update', toolCallId: 'edit-1', title: 'Edit file', status: 'completed',
      content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'old', newText: 'new' }],
    })).toMatchObject({ kind: 'tool-done', diff: [{ path: '/repo/a.ts', additions: 1, removals: 1 }] });
  });

  it('renders a new file as added-only and caps very large diffs', () => {
    expect(acpActivityEvent({
      sessionUpdate: 'tool_call', toolCallId: 'w', title: 'Write', status: 'pending',
      content: [{ type: 'diff', path: '/repo/new.ts', oldText: null, newText: 'a\nb\n' }],
    })).toMatchObject({ diff: [{ path: '/repo/new.ts', change: 'add', additions: 2, removals: 0 }] });
    const big = (tag: string) => Array.from({ length: 500 }, (_, index) => `${tag} ${index}`).join('\n');
    const event = acpActivityEvent({ sessionUpdate: 'tool_call', status: 'pending', content: [{ type: 'diff', oldText: big('old'), newText: big('new') }] })!;
    // The file's diff is bounded and counts the rest; no marker line.
    const file = event.diff![0]!;
    expect(file).toMatchObject({ additions: 500, removals: 500 });
    expect(file.lines.length + file.omitted!).toBe(1000);
    expect(file.lines.some((line) => line.text.includes('more lines'))).toBe(false);
    // Only what changed: the lines both texts share are not repeated.
    expect(acpActivityEvent({ sessionUpdate: 'tool_call', status: 'pending', content: [{ type: 'diff', oldText: 'a\nb\nc', newText: 'a\nB\nc' }] })!.diff)
      .toEqual([{ additions: 1, removals: 1, lines: [{ kind: 'same', text: 'a' }, { kind: 'removed', text: 'b' }, { kind: 'added', text: 'B' }, { kind: 'same', text: 'c' }] }]);
  });

  it('carries bounded tool output', () => {
    expect(acpActivityEvent({
      sessionUpdate: 'tool_call_update', toolCallId: 'c', title: 'Run', status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'ok\n2 passed\n' } }],
    })).toEqual({ kind: 'tool-done', id: 'c', label: 'Run', category: 'run', output: ['ok', '2 passed'], outputTail: true });
  });

  it('classifies a command or a sub-agent from the ACP kind, input, or title', () => {
    expect(acpActivityEvent({
      sessionUpdate: 'tool_call', toolCallId: 'sh', title: 'Execute', kind: 'execute', status: 'in_progress',
    })).toMatchObject({ kind: 'tool-start', category: 'run' });
    expect(acpActivityEvent({
      sessionUpdate: 'tool_call', toolCallId: 'sh2', title: 'Shell', status: 'pending', rawInput: { command: 'git status' },
    })).toMatchObject({ kind: 'tool-start', category: 'run' });
    expect(acpActivityEvent({
      sessionUpdate: 'tool_call', toolCallId: 'ag', title: 'Task: review the tests', status: 'in_progress',
    })).toMatchObject({ kind: 'tool-start', agent: true });
  });

  it('keeps the name claude-agent-acp gives a call whose input has not streamed yet', () => {
    // Its first frame: `name`, an empty rawInput; the later ones carry only `_meta.claudeCode.toolName`.
    const first = acpActivityEvent({
      sessionUpdate: 'tool_call', toolCallId: 'h', name: 'mcp__clikcode__hindsight', title: 'hindsight', kind: 'other', status: 'pending', rawInput: {},
      _meta: { claudeCode: { toolName: 'mcp__clikcode__hindsight' } },
    });
    expect(first).toMatchObject({ kind: 'tool-start', call: { name: 'mcp__clikcode__hindsight' } });
    expect(first?.call).not.toHaveProperty('input');
    const later = acpActivityEvent({
      sessionUpdate: 'tool_call_update', toolCallId: 'h', title: 'hindsight', status: 'completed',
      _meta: { claudeCode: { toolName: 'mcp__clikcode__hindsight' } },
      content: [{ type: 'content', content: { type: 'text', text: 'found' } }],
    });
    expect(later?.call?.name).toBe('mcp__clikcode__hindsight');
    const tracker = createSignalTracker([]);
    tracker.note(first!);
    tracker.note(later!);
    expect(tracker.counts('next')).toMatchObject({ turns: 1, hindsight: 1 });
  });

  it('describes what is being approved', () => {
    expect(acpApprovalDetail({ rawInput: { command: ['git', 'push'] } })).toBe('$ git push');
    expect(acpApprovalDetail({
      locations: [{ path: '/repo/a.ts' }],
      content: [{ type: 'diff', path: '/repo/a.ts', oldText: 'old', newText: 'new' }],
    })).toBe('/repo/a.ts'); // the change itself is the approval's preview, not text
    expect(acpApprovalDetail({ title: 'Mystery' })).toBeUndefined();
  });

  /** The catalog describes an ACP launch -- the mode flag, and the model,
   * effort and permission flags derived from the harness's own entry -- and
   * passes it as `argv`/`extraArgv`. A second copy of those flags used to live
   * in this module as a fallback for callers that passed none, which was only
   * ever this test: production builds the launch from the catalog
   * (harnessAcpLaunch) on every turn. One description of a harness, and it is
   * the catalog. */
  it('assembles the launch the catalog handed it, and refuses without one', () => {
    expect(acpSpawnArgv({ argv: ['exec', '--output-format', 'acp'], optionPlacement: 'after', extraArgv: ['--model', 'm'] }))
      .toEqual(['exec', '--output-format', 'acp', '--model', 'm']);
    expect(acpSpawnArgv({ argv: ['--acp'], extraArgv: ['--model', 'k2'] })).toEqual(['--model', 'k2', '--acp']);
    expect(acpSpawnArgv({}), 'a harness with no catalog ACP launch cannot be spawned').toBeUndefined();
  });

  it('resolves a chosen model to the agent\'s own id', () => {
    const models = { currentModelId: 'openai-codex:gpt-6-astra', availableModels: [
      { modelId: 'openai-codex:gpt-6-astra' }, { modelId: 'opencode-free:nemotron-3-ultra-free' }, { modelId: 'copilot:gpt-5.5' }, { modelId: 'openai-codex:gpt-5.5' },
    ] };
    expect(acpModelChoice(models, 'opencode-free:nemotron-3-ultra-free')).toBe('opencode-free:nemotron-3-ultra-free');
    expect(acpModelChoice(models, 'nemotron-3-ultra-free'), 'a bare id one provider offers').toBe('opencode-free:nemotron-3-ultra-free');
    expect(acpModelChoice(models, 'gpt-5.5'), 'ambiguous: two providers offer it').toBeUndefined();
    expect(acpModelChoice(models, 'unknown')).toBeUndefined();
    expect(acpModelChoice({ availableModels: [{ modelId: 'gpt-5.5[reasoning=high]', name: 'gpt-5.5' }] }, 'gpt-5.5')).toBe('gpt-5.5[reasoning=high]');
    expect(acpModelChoice({ availableModels: [{ modelId: 'default[]', name: 'Auto' }] }, 'auto')).toBe('default[]');
    expect(acpModelChoice({ availableModels: [{ modelId: 'gpt-5.5[reasoning=high]', name: 'gpt-5.5' }, { modelId: 'gpt-5.5[reasoning=low]', name: 'gpt-5.5' }] }, 'gpt-5.5')).toBeUndefined();
    expect(acpModelChoice(models, 'anthropic:claude-sonnet-5'), 'a provider:model id the list leaves out').toBe('anthropic:claude-sonnet-5');
    expect(acpModelChoice({ availableModels: [{ modelId: 'sonnet' }] }, 'x:y'), 'an agent that does not name providers').toBeUndefined();
    // An agent older than its CLI (claude-agent-acp 0.84.0 knew Fable 5.1; the CLI's `fable` is Fable 5.2): the name is not
    // matched to an id that merely carries the word, which would run the wrong model. The agent that knows it lists it.
    const stale = { configOptions: [{ id: 'model', options: ['default', 'opus', 'claude-fable-5-1', 'sonnet', 'haiku'].map((value) => ({ value })) }] };
    expect(acpModelChoice(stale, 'fable'), 'a word inside another model\'s id').toBeUndefined();
    expect(acpModelChoice(stale, 'opus')).toBe('opus');
    const current = { configOptions: [{ id: 'model', options: ['default', 'opus', 'fable', 'sonnet', 'haiku'].map((value) => ({ value })) }] };
    expect(acpModelChoice(current, 'fable')).toBe('fable');
    expect(acpModelChoice(undefined, 'anything'), 'an agent with no model list').toBeUndefined();
  });

  it('resolves model aliases published as ACP config options', () => {
    expect(acpModelChoice({ configOptions: [{
      id: 'model', currentValue: 'devstral-latest', options: [
        { value: 'devstral-latest', name: 'Devstral Latest' },
        { value: 'mistral-medium', name: 'Mistral Medium' },
      ],
    }] }, 'mistral-medium')).toBe('mistral-medium');
  });
});

describe('an agent that is retrying a rate-limited call', () => {
  /** A real child speaking ACP the way Mistral Vibe does after a 429: it
   * echoes the prompt as a user chunk, says `_session/retrying`, backs off
   * with nothing on the wire, then answers. */
  const agent = `
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
    let buf = '';
    process.stdin.on('data', (d) => { buf += d; let n; while ((n = buf.indexOf('\\n')) >= 0) { const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1);
      if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1' } });
      else if (m.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'PONG?' } } } });
        send({ method: '_session/retrying', params: { sessionId: 's1', category: 'rate_limited', detail: 'HTTP 429' } });
        setTimeout(() => {
          send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PONG' } } } });
          send({ id: m.id, result: { stopReason: 'end_turn' } });
        }, 600);
      } } });
  `;

  it('shows the retry and keeps waiting for the agent to succeed: no clock of ClikCode\'s own', async () => {
    const phases: string[] = [];
    const result = await runAcpTurn({
      binary: process.execPath, command: 'vibe', argv: ['-e', agent], cwd: process.cwd(), prompt: 'PONG?',
      environment: {}, permissionMode: 'ask' as const, onPhase: (phase: string) => phases.push(phase),
    });
    // Never takes the echoed prompt as the answer.
    expect(result.text).toBe('PONG');
    expect(phases).toEqual(['vibe is retrying (rate limited: HTTP 429)']);
  });

  /** Vibe on a key the provider keeps refusing: a retry notice per backoff,
   * never an answer. `between` is said after each notice but the last; with
   * `answer` it answers after the fourth notice. */
  const refusing = (between: string, detail = 'HTTP 429', answer = Boolean(between)) => `
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
    let buf = '';
    process.stdin.on('data', (d) => { buf += d; let n; while ((n = buf.indexOf('\\n')) >= 0) { const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1);
      if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1' } });
      else if (m.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'PONG?' } } } });
        let left = 4;
        const retry = () => {
          send({ method: '_session/retrying', params: { sessionId: 's1', category: 'rate_limited', detail: '${detail}' } });
          if (--left === 0) { ${answer ? `send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PONG' } } } }); send({ id: m.id, result: { stopReason: 'end_turn' } }); return;` : ''} }
          ${between}
          setTimeout(retry, 20);
        };
        retry();
      } } });
  `;

  it('ends the turn as the provider\'s status when the agent retries the same refusal four times without a word', async () => {
    const failure = await runAcpTurn({
      binary: process.execPath, command: 'vibe', argv: ['-e', refusing('')], cwd: process.cwd(), prompt: 'PONG?',
      environment: {}, permissionMode: 'ask' as const,
    }).then(() => undefined, (error: unknown) => error as Error & { statusCode?: number });
    expect(failure?.message).toBe('vibe: the provider kept refusing the request (rate limited: HTTP 429); vibe retried 4 times without answering');
    expect(failure?.statusCode).toBe(429);
  });

  it('keeps waiting while the agent says something between its retries', async () => {
    const said = `send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'waiting' } } } });`;
    const result = await runAcpTurn({
      binary: process.execPath, command: 'vibe', argv: ['-e', refusing(said)], cwd: process.cwd(), prompt: 'PONG?',
      environment: {}, permissionMode: 'ask' as const,
    });
    expect(result.text).toBe('PONG');
  });

  it('lets the agent ride out a provider fault (503) however often it retries: that is no answer about the account', async () => {
    const result = await runAcpTurn({
      binary: process.execPath, command: 'vibe', argv: ['-e', refusing('', 'HTTP 503', true)], cwd: process.cwd(), prompt: 'PONG?',
      environment: {}, permissionMode: 'ask' as const,
    });
    expect(result.text).toBe('PONG');
  });
});

describe('the models a session offers', () => {
  const agent = `
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
    let buf = '';
    process.stdin.on('data', (d) => { buf += d; let n; while ((n = buf.indexOf('\\n')) >= 0) { const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1);
      const models = { availableModels: [{ modelId: 'a' }, { modelId: 'b' }], currentModelId: 'a' };
      if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 's1', models } });
      else if (m.method === 'session/load') send({ id: m.id, result: { models: { ...models, currentModelId: 'b' } } });
      else if (m.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PONG' } } } });
        send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
    } });
  `;
  const input = (seen: unknown[], nativeSessionId?: string) => ({
    binary: process.execPath, command: 'fake', argv: ['-e', agent], cwd: process.cwd(), prompt: 'PONG?',
    environment: {}, permissionMode: 'ask' as const, ...(nativeSessionId ? { nativeSessionId } : {}),
    onSessionModels: (answer: Record<string, unknown>, fresh: boolean) => { seen.push([(answer.models as { currentModelId: string }).currentModelId, fresh]); },
  });

  it('are reported from session/new as fresh and from session/load as not', async () => {
    const seen: unknown[] = [];
    await runAcpTurn(input(seen));
    await runAcpTurn(input(seen, 's1'));
    expect(seen).toEqual([['a', true], ['b', false]]);
  });
});

describe('session setup has no clock', () => {
  const agent = (newDelayMs: number, dies = false) => `
    const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
    let buf = '';
    process.stdin.on('data', (d) => { buf += d; let n; while ((n = buf.indexOf('\\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, n)); buf = buf.slice(n + 1);
      if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
      else if (m.method === 'session/new') setTimeout(() => { if (${dies}) process.exit(3); send({ id: m.id, result: { sessionId: 's1' } }); }, ${newDelayMs});
      else if (m.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'up' } } } });
        send({ id: m.id, result: { stopReason: 'end_turn' } });
      }
    } });
  `;
  const turn = (script: string, extra: Record<string, unknown> = {}) => runAcpTurn({
    binary: process.execPath, command: 'agent', argv: ['-e', script], cwd: process.cwd(), prompt: 'go', environment: {}, permissionMode: 'ask', ...extra,
  } as never);

  it('waits for a slow session/new', async () => {
    const phases: string[] = [];
    const result = await turn(agent(700), { onPhase: (p: string) => phases.push(p) });
    expect(result.text).toBe('up');
  });

  it('a child that dies during setup rejects the turn', async () => {
    await expect(turn(agent(50, true))).rejects.toThrow(/exited 3|closed|agent ACP/);
  });

  it('Esc rejects a setup that never answers', async () => {
    const controller = new AbortController();
    const pending = turn(agent(60_000), { signal: controller.signal });
    setTimeout(() => controller.abort(), 150);
    await expect(pending).rejects.toThrow();
  });
});
