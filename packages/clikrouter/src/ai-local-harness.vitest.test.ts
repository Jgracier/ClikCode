import { afterEach, describe, expect, it } from 'vitest';
import permissionLaunchBefore from './permission-launch.before.json';
import { modelDisplayId, modelIdFromDisplay, AI_LOCAL_HARNESSES, AI_LOCAL_HARNESS_ADAPTER_VERSION, AI_LOCAL_HARNESS_CAPABILITIES, HOME_REDIRECT_ENV_DEFAULTS, allLocalHarnesses, customAcpHarness, guardedPromptArgv, harnessAcpLaunch, harnessLoginArgvForModel, harnessReplyError, harnessCanRunTurns, harnessTierRank, harnessTurnTransport, maxPromptArgvBytes, promptExceedsArgvLimit, registerCustomHarnesses, harnessIntegrationLevel, harnessSupportsEffort, harnessSupportsImages, harnessSupportsModelSelection, harnessSupportsPermissionMode, localHarnessCapabilityManifest, localHarnessForCommand, localHarnessForProvider, nativeHarnessTurnArgv } from './ai-local-harness';


describe('local harness catalog', () => {
  it('publishes a versioned adapter contract', () => {
    expect(AI_LOCAL_HARNESS_ADAPTER_VERSION).toBe(7);
  });

  it('reports integration depth without overstating compatibility adapters', () => {
    expect(harnessIntegrationLevel(localHarnessForCommand('codex')!)).toBe('native');
    expect(harnessIntegrationLevel(localHarnessForCommand('cursor')!)).toBe('structured');
    expect(harnessIntegrationLevel(localHarnessForCommand('aider')!)).toBe('compatibility');
    expect(harnessIntegrationLevel(localHarnessForCommand('copilot')!)).toBe('structured');
  });

  it('uses the documented Kiro auth and OpenCode discovery contracts', () => {
    // `kiro-cli login` (Builder ID, Identity Center). No pasted key: ClikCode
    // cannot sign Kiro in with one (10606845).
    expect(localHarnessForCommand('kiro')?.localAuth).toEqual(['oauth', 'vendor-cli']);
    expect(localHarnessForCommand('opencode')?.session).toMatchObject({
      discoverArgv: ['session', 'list', '--format', 'json'], discoverFormat: 'json',
    });
  });

  it('uses one reversible command/provider mapping for every supported local harness', () => {
    // Sorted, not in declaration order: array position carries no meaning
    // (the pickers sort by harnessTierRank), so pinning the order only broke
    // this test every time an entry was inserted. The SET still catches a
    // harness silently appearing or disappearing, which is the part worth
    // guarding.
    expect(AI_LOCAL_HARNESSES.map((item) => item.command).sort()).toEqual([
      'aider', 'amp', 'antigravity', 'auggie', 'claude', 'cline', 'codex',
      'command', 'copilot', 'cursor', 'dcode', 'devin', 'droid', 'gemini', 'goose',
      'grok', 'hermes', 'junie', 'kilo', 'kimi', 'kiro', 'mcode', 'openclaw',
      'opencode', 'openhands', 'pi', 'qwen', 'vibe',
    ]);
    for (const harness of AI_LOCAL_HARNESSES) {
      expect(localHarnessForCommand(harness.command)).toEqual(harness);
      expect(localHarnessForProvider(harness.provider)).toEqual(harness);
    }
  });

  it('launches the new ACP agents with the vendors’ documented commands', () => {
    const cases = [
      ['dcode', ['--acp', '--model', 'anthropic:claude-sonnet-5']],
      ['devin', ['acp', '--model', 'opus']],
      ['junie', ['--model', 'sonnet', '--acp', 'true']],
      ['mcode', ['acp']],
    ] as const;
    for (const [command, expected] of cases) {
      const harness = localHarnessForCommand(command)!;
      // Devin ran a real turn on 2026-10-12 and is promoted; the others are not yet.
      expect(harness.tier).toBe(command === 'devin' ? 'more' : 'experimental');
      expect(harnessTurnTransport(harness)).toBe('acp');
      const model = command === 'dcode' ? 'anthropic:claude-sonnet-5' : command === 'mcode' ? null : command === 'devin' ? 'opus' : 'sonnet';
      const launch = harnessAcpLaunch(harness, { model, effort: null, permissionMode: 'ask' })!;
      expect(launch.argv).toEqual(expected);
    }
  });

  it('declares exact resume arguments only for harnesses with a verified native contract', () => {
    expect(localHarnessForCommand('claude')?.session).toEqual({ idKind: 'uuid', createIdPrefix: ['--session-id'], resumeIdPrefix: ['--resume'] });
    expect(localHarnessForCommand('codex')?.session).toEqual({ resumeIdPrefix: ['resume'] });
    expect(localHarnessForCommand('gemini')?.session).toMatchObject({ resumeIdPrefix: ['--resume'] });
    expect(localHarnessForCommand('opencode')?.session).toMatchObject({ resumeIdPrefix: ['--session'] });
    expect(localHarnessForCommand('aider')?.session).toEqual({ idKind: 'history-file', createIdPrefix: ['--chat-history-file'], resumeIdPrefix: ['--chat-history-file'] });
  });

  it('carries no editor-extension product and binds the real terminal binaries', () => {
    expect(localHarnessForCommand('roo')).toBeUndefined();
    expect(localHarnessForCommand('windsurf')).toBeUndefined();
    expect(AI_LOCAL_HARNESS_CAPABILITIES.roo).toBeUndefined();
    expect(AI_LOCAL_HARNESS_CAPABILITIES.windsurf).toBeUndefined();
    expect(localHarnessForCommand('cursor')).toMatchObject({ binary: 'cursor-agent' });
    expect(localHarnessForCommand('kiro')).toMatchObject({ binary: 'kiro-cli' });
    expect(localHarnessForCommand('command')).toMatchObject({ binary: 'cmdc' });
  });

  it('keeps every terminal harness behind a centralized CLI or ACP adapter', () => {
    for (const harness of AI_LOCAL_HARNESSES) {
      expect(Boolean(harness.turn || harness.acp), harness.command).toBe(true);
      if (!harness.turn) expect(harnessTurnTransport(harness), harness.command).toBe('acp');
    }
  });

  it('publishes a valid, duplicate-free normalized option manifest for every harness', () => {
    for (const harness of AI_LOCAL_HARNESSES) {
      const manifest = localHarnessCapabilityManifest(harness);
      const ids = manifest.options.map((option) => option.id);
      expect(new Set(ids).size, harness.command).toBe(ids.length);
      for (const option of manifest.options) {
        expect(option.description.length, `${harness.command}:${option.id}`).toBeGreaterThan(0);
        if (option.kind === 'enum') expect(option.values?.length, `${harness.command}:${option.id}`).toBeGreaterThan(0);
      }
    }
  });

  it('maps only declared provider options into argv and rejects unknown values', () => {
    const claude = localHarnessForCommand('claude')!;
    expect(nativeHarnessTurnArgv(claude, { prompt: 'inspect', options: { 'safe-mode': true, 'add-dir': ['/one', '/two'] } }))
      .toEqual(['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--safe-mode', '--add-dir', '/one', '--add-dir', '/two']);
    expect(() => nativeHarnessTurnArgv(claude, { prompt: 'inspect', options: { invented: true } }))
      .toThrow('does not declare option "invented"');
    const cursor = localHarnessForCommand('cursor')!;
    expect(() => nativeHarnessTurnArgv(cursor, { prompt: 'inspect', options: { mode: 'yolo' } }))
      .toThrow('Execution mode must be one of plan, ask');
    const codex = localHarnessForCommand('codex')!;
    expect(nativeHarnessTurnArgv(codex, { prompt: 'research', options: { search: true } }))
      .toEqual(['--search', 'exec', '--json', '--skip-git-repo-check', '-']);
    expect(nativeHarnessTurnArgv(codex, { prompt: 'push changes', permissionMode: 'ask', options: { 'network-access': true } }))
      .toEqual(['--config', 'sandbox_workspace_write.network_access=true', '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', 'exec', '--json', '--skip-git-repo-check', '-']);
    const pi = localHarnessForCommand('pi')!;
    const piArgv = nativeHarnessTurnArgv(pi, { prompt: 'inspect', options: { tools: ['read', 'bash'] } });
    expect(piArgv).toContain('read,bash');
    expect(piArgv.filter((arg) => arg === '--tools')).toHaveLength(1);
  });

  it('builds headless Codex turns instead of launching the Codex TUI', () => {
    const codex = localHarnessForCommand('codex')!;
    expect(nativeHarnessTurnArgv(codex, { prompt: 'inspect this', model: 'gpt-5', workspace: '/repo', effort: 'medium' }))
      .toEqual(['exec', '--json', '--skip-git-repo-check', '--model', 'gpt-5', '--cd', '/repo', '--config', 'model_reasoning_effort="medium"', '-']);
    expect(nativeHarnessTurnArgv(codex, { prompt: 'continue', nativeSessionId: 'thread-id', workspace: '/repo' }))
      .toEqual(['exec', 'resume', 'thread-id', '--json', '--skip-git-repo-check', '-']);
  });

  it('uses each vendor\'s exact native-session selector', () => {
    expect(nativeHarnessTurnArgv(localHarnessForCommand('droid')!, { prompt: 'continue', nativeSessionId: 'droid-thread' }))
      .toEqual(['exec', '--output-format', 'stream-json', '--session-id', 'droid-thread', 'continue']);
    expect(nativeHarnessTurnArgv(localHarnessForCommand('auggie')!, { prompt: 'continue', nativeSessionId: 'auggie-thread' }))
      .toEqual(['--print', '--output-format', 'json', '--resume', 'auggie-thread', 'continue']);
    expect(nativeHarnessTurnArgv(localHarnessForCommand('kiro')!, { prompt: 'continue', nativeSessionId: 'kiro-thread', effort: 'high' }))
      .toEqual(['chat', '--no-interactive', '--agent-engine', 'v3', '--output-format', 'stream-json', '--resume-id', 'kiro-thread', '--effort', 'high', 'continue']);
  });

  it('builds headless Claude create and resume turns', () => {
    const claude = localHarnessForCommand('claude')!;
    expect(nativeHarnessTurnArgv(claude, { prompt: 'hello', nativeSessionId: 'new-id', createdHere: true, effort: 'high' }))
      .toEqual(['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--session-id', 'new-id', '--effort', 'high']);
    expect(nativeHarnessTurnArgv(claude, { prompt: 'again', nativeSessionId: 'old-id' }))
      .toEqual(['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--resume', 'old-id']);
    expect(nativeHarnessTurnArgv(claude, { prompt: 'safe edit', permissionMode: 'ask' }))
      .toEqual(['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--permission-mode', 'manual', '--permission-prompts', 'none']);
    expect(nativeHarnessTurnArgv(localHarnessForCommand('codex')!, { prompt: 'inspect', permissionMode: 'ask' }))
      .toEqual(['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', 'exec', '--json', '--skip-git-repo-check', '-']);
    expect(nativeHarnessTurnArgv(localHarnessForCommand('codex')!, { prompt: 'continue', nativeSessionId: 'thread-id', permissionMode: 'bypass' }))
      .toEqual(['--sandbox', 'danger-full-access', '--ask-for-approval', 'never', 'exec', 'resume', 'thread-id', '--json', '--skip-git-repo-check', '-']);
    expect(nativeHarnessTurnArgv(localHarnessForCommand('codex')!, { prompt: 'inspect', permissionMode: 'auto' }))
      .toEqual(['--approve-for-me', 'exec', '--json', '--skip-git-repo-check', '-']);
    expect(nativeHarnessTurnArgv(localHarnessForCommand('codex')!, { prompt: 'inspect', images: ['/tmp/screen.png'] }))
      .toEqual(['exec', '--json', '--skip-git-repo-check', '--image', '/tmp/screen.png', '-']);
  });

  it('leaves permission mode as a no-op for a harness that does not declare support for it', () => {
    const amp = localHarnessForCommand('amp')!;
    expect(harnessSupportsPermissionMode(amp, 'ask')).toBe(false);
    expect(nativeHarnessTurnArgv(amp, { prompt: 'inspect', permissionMode: 'ask' }))
      .toEqual(nativeHarnessTurnArgv(amp, { prompt: 'inspect' }));
  });

  it('drives one Plan mode through each harness’s own planning flag', () => {
    const expected: Record<string, string[]> = {
      copilot: ['--plan'], cline: ['--plan'], command: ['--plan'], droid: ['--use-spec'], auggie: ['--ask'],
      kimi: ['--plan'], cursor: ['--mode', 'plan'],
    };
    const planned = AI_LOCAL_HARNESSES.filter((harness) => harness.planMode);
    expect(planned.map((harness) => harness.command).sort()).toEqual(Object.keys(expected).sort());
    for (const harness of planned) {
      const argv = nativeHarnessTurnArgv(harness, { prompt: 'hi', options: { [harness.planMode!.option]: harness.planMode!.value } });
      const flag = expected[harness.command]!;
      const at = argv.indexOf(flag[0]!);
      expect(at, harness.command).toBeGreaterThanOrEqual(0);
      expect(argv.slice(at, at + flag.length), harness.command).toEqual(flag);
    }
  });

  it('carries Goose’s permission mode in GOOSE_MODE, adding nothing to argv', () => {
    const goose = localHarnessForCommand('goose')!;
    for (const mode of ['ask', 'bypass', 'auto'] as const) {
      expect(harnessSupportsPermissionMode(goose, mode)).toBe(true);
      expect(nativeHarnessTurnArgv(goose, { prompt: 'inspect', permissionMode: mode }))
        .toEqual(['run', '--output-format', 'stream-json', '--text', 'inspect']);
    }
    expect(goose.permissionEnv?.ask).toEqual({ GOOSE_MODE: 'approve' });
  });

  it('declares effort support only where a real flag exists', () => {
    expect(harnessSupportsEffort(localHarnessForCommand('codex')!)).toBe(true);
    expect(harnessSupportsEffort(localHarnessForCommand('claude')!)).toBe(true);
    expect(harnessSupportsEffort(localHarnessForCommand('gemini')!)).toBe(false);
  });

  it('offers a model selector wherever discovery reads a model list: unset listsModels lists', () => {
    for (const command of ['openhands', 'mcode']) expect(harnessSupportsModelSelection(localHarnessForCommand(command)!), command).toBe(true);
    const base = localHarnessForCommand('openhands')!;
    expect(harnessSupportsModelSelection({ ...base, modelArgvPrefix: undefined, acp: { ...base.acp!, listsModels: false } })).toBe(false);
    expect(harnessSupportsModelSelection({ ...base, modelArgvPrefix: undefined, acp: undefined })).toBe(false);
  });

  it('counts effort an ACP agent takes only over ACP: a flag (Copilot) or a session option (Goose)', () => {
    for (const command of ['copilot', 'goose']) {
      const harness = localHarnessForCommand(command)!;
      expect(harnessSupportsEffort(harness)).toBe(true);
      expect(localHarnessCapabilityManifest(harness).options.find((option) => option.id === 'effort')).toMatchObject({ kind: 'enum' });
    }
    expect(localHarnessCapabilityManifest(localHarnessForCommand('copilot')!).options.find((option) => option.id === 'effort')?.argv).toEqual(['--effort']);
    expect(localHarnessCapabilityManifest(localHarnessForCommand('goose')!).options.find((option) => option.id === 'effort')?.argv).toBeUndefined();
  });

  it('declares permission-mode support for exactly the harnesses that map it to a real flag', () => {
    // Kept hardcoded on purpose: deriving these from the catalog would make
    // the test agree with whatever the catalog says, which is not a test.
    // grok, kimi, vibe and openhands were added after the previous lists
    // were written.
    const fullThreeTier = new Set(['codex', 'claude', 'grok', 'gemini', 'cursor', 'qwen', 'droid', 'command', 'kimi', 'vibe', 'goose']);
    const askAndAuto = new Set(['kilo', 'dcode']);
    const bypassAndAuto = new Set(['openhands']);
    // Aider has no ask (it applies edits unprompted); only --yes-always.
    const bypassOnly = new Set(['aider']);
    const askAndBypass = new Set([
      'opencode', 'copilot', 'antigravity', 'kiro', 'cline',
      'hermes',
    ]);
    // Devin carries all three as ACP session modes (permissionModeIds), no flag.
    fullThreeTier.add('devin');
    for (const harness of AI_LOCAL_HARNESSES) {
      expect(harnessSupportsPermissionMode(harness, 'ask'), `${harness.command} ask`).toBe(fullThreeTier.has(harness.command) || askAndBypass.has(harness.command) || askAndAuto.has(harness.command));
      expect(harnessSupportsPermissionMode(harness, 'bypass'), `${harness.command} bypass`).toBe(fullThreeTier.has(harness.command) || askAndBypass.has(harness.command) || bypassAndAuto.has(harness.command) || bypassOnly.has(harness.command));
      expect(harnessSupportsPermissionMode(harness, 'auto'), `${harness.command} auto`).toBe(fullThreeTier.has(harness.command) || askAndAuto.has(harness.command) || bypassAndAuto.has(harness.command));
    }
  });

  it('maps each newly-supported harness\'s permission modes to its own real, confirmed flags', () => {
    const opencode = localHarnessForCommand('opencode')!;
    expect(nativeHarnessTurnArgv(opencode, { prompt: 'hi', permissionMode: 'bypass' })).toContain('--auto');
    expect(nativeHarnessTurnArgv(opencode, { prompt: 'hi', permissionMode: 'ask' })).not.toContain('--auto');

    const cursor = localHarnessForCommand('cursor')!;
    expect(nativeHarnessTurnArgv(cursor, { prompt: 'hi', permissionMode: 'ask' })).not.toContain('--force');
    expect(nativeHarnessTurnArgv(cursor, { prompt: 'hi', permissionMode: 'bypass' })).toContain('--force');
    expect(nativeHarnessTurnArgv(cursor, { prompt: 'hi', permissionMode: 'auto' })).toContain('--auto-review');

    const hermes = localHarnessForCommand('hermes')!;
    const openclaw = localHarnessForCommand('openclaw')!;
    expect(nativeHarnessTurnArgv(openclaw, { prompt: 'hi', model: 'openai/gpt', effort: 'low' })).toEqual([
      'agent', '--local', '--json', '--agent', 'main', '--model', 'openai/gpt', '--thinking', 'low', '--message', 'hi',
    ]);
    expect(nativeHarnessTurnArgv(openclaw, { prompt: 'hi', nativeSessionId: 'sess-1' })).toEqual([
      'agent', '--local', '--json', '--agent', 'main', '--session-id', 'sess-1', '--message', 'hi',
    ]);
    expect(nativeHarnessTurnArgv(openclaw, { prompt: 'hi', nativeSessionId: 'agent:main:main' })).toEqual([
      'agent', '--local', '--json', '--agent', 'main', '--session-key', 'agent:main:main', '--message', 'hi',
    ]);
    expect(nativeHarnessTurnArgv(hermes, { prompt: 'hi', permissionMode: 'bypass' })).toContain('--yolo');
    expect(nativeHarnessTurnArgv(hermes, { prompt: 'hi', permissionMode: 'ask' })).not.toContain('--yolo');
    // A Hermes model id names its provider; the CLI takes the halves apart,
    // and a stored provider option cannot override the model's.
    const turn = nativeHarnessTurnArgv(hermes, { prompt: 'hi', model: 'opencode-free:nemotron-3-ultra-free', options: { provider: 'openai-codex' } });
    expect(turn).toEqual(expect.arrayContaining(['--provider', 'opencode-free', '--model', 'nemotron-3-ultra-free']));
    expect(turn).not.toContain('openai-codex');
    expect(nativeHarnessTurnArgv(hermes, { prompt: 'hi', model: 'custom:local:qwen3:8b' })).toEqual(expect.arrayContaining(['--provider', 'custom:local', '--model', 'qwen3:8b']));
    expect(nativeHarnessTurnArgv(hermes, { prompt: 'hi', model: 'anthropic/claude-3.5-sonnet:beta' })).not.toContain('--provider');
    // Signing in follows the model's provider; a reply that is a failed call
    // is read as one.
    expect(harnessLoginArgvForModel(hermes, 'opencode-free:hy3-free')).toEqual(['auth', 'add', 'opencode-free']);
    expect(harnessLoginArgvForModel(hermes, undefined)).toEqual(['model']);
    expect(harnessReplyError(hermes, 'API call failed after 3 retries: HTTP 429: The usage limit has been reached')).toMatchObject({ statusCode: 429 });
    expect(harnessReplyError(hermes, 'HTTP 400: {"detail":"not supported"}')).toMatchObject({ statusCode: 400 });
    expect(harnessReplyError(hermes, 'No access token found for Nous Portal login. Run `hermes model` to\r\nre-authenticate.')).toMatchObject({ statusCode: 401 });
    expect(harnessReplyError(hermes, 'The fix returns HTTP 400: when the body is empty.')).toBeUndefined();
    const claw = localHarnessForCommand('openclaw')!;
    expect(harnessLoginArgvForModel(claw, 'openai/gpt-5.5')).toEqual(['models', 'auth', 'login', '--provider', 'openai']);
    expect(harnessLoginArgvForModel(claw, 'openrouter/moonshotai/kimi-k2')).toEqual(['models', 'auth', 'login', '--provider', 'openrouter']);
    for (const command of ['opencode', 'kilo']) {
      expect(harnessLoginArgvForModel(localHarnessForCommand(command)!, 'anthropic/claude-sonnet-5')).toEqual(['auth', 'login', '--provider', 'anthropic']);
    }
    const goose = localHarnessForCommand('goose')!;
    expect(goose.loginArgv).toEqual(['configure']);
    // Goose drives other CLIs as providers: `claude-code/sonnet` is Claude Code's
    // own sign-in, split at the first slash into Goose's two flags.
    expect(nativeHarnessTurnArgv(goose, { prompt: 'hi', model: 'claude-code/sonnet' })).toEqual(expect.arrayContaining(['--provider', 'claude-code', '--model', 'sonnet']));
    expect(nativeHarnessTurnArgv(goose, { prompt: 'hi', model: 'openrouter/anthropic/claude-5' })).toEqual(expect.arrayContaining(['--provider', 'openrouter', '--model', 'anthropic/claude-5']));
    expect(nativeHarnessTurnArgv(goose, { prompt: 'hi', model: 'sonnet' })).not.toContain('--provider');
    // Every harness that drives providers shows a model as provider:model, and
    // takes it back typed that way.
    expect(modelDisplayId(goose, 'claude-code/sonnet')).toBe('claude-code:sonnet');
    expect(modelDisplayId(goose, 'openrouter/anthropic/claude-5')).toBe('openrouter:anthropic/claude-5');
    expect(modelDisplayId(hermes, 'nous:z-ai/glm-5.2')).toBe('nous:z-ai/glm-5.2');
    expect(modelDisplayId(claw, 'openai/gpt-5.5')).toBe('openai:gpt-5.5');
    expect(modelDisplayId(localHarnessForCommand('pi')!, 'anthropic/claude-fable-5')).toBe('anthropic:claude-fable-5');
    expect(modelDisplayId(localHarnessForCommand('cline')!, 'anthropic/claude-sonnet-5'), 'Cline is one provider').toBe('anthropic/claude-sonnet-5');
    expect(modelIdFromDisplay(goose, 'claude-code:sonnet')).toBe('claude-code/sonnet');
    expect(modelIdFromDisplay(goose, 'ollama/qwen3:8b')).toBe('ollama/qwen3:8b');
    expect(modelIdFromDisplay(goose, 'ollama:qwen3:8b')).toBe('ollama/qwen3:8b');
    expect(modelIdFromDisplay(hermes, 'nous:z-ai/glm-5.2')).toBe('nous:z-ai/glm-5.2');
    expect(harnessLoginArgvForModel(goose, 'anthropic/claude-5')).toEqual(['configure']);
    // Goose never hands Claude Code its history; ClikCode carries it instead.
    expect(goose.turn?.statelessProviders).toEqual(['claude-code']);
    // Every harness either says whether it is signed in or cannot be asked
    // (Antigravity keeps its token in the system keyring only; the drivers
    // sign in per provider from the model picker).
    const unknowable = ['antigravity', 'goose'];
    for (const harness of AI_LOCAL_HARNESSES) {
      if (unknowable.includes(harness.command)) continue;
      expect(Boolean(harness.statusArgv || harness.authFiles?.length || harness.authEnv?.length), `${harness.command} sign-in state`).toBe(true);
      expect(harness.loginArgv, `${harness.command} sign-in`).toBeDefined();
    }
    expect(localHarnessForCommand('pi')!.loginArgv, 'Pi signs in inside its own session').toEqual([]);
    expect(nativeHarnessTurnArgv(claw, { prompt: 'hi', model: 'openai/gpt-5.5', nativeSessionId: 's-1', createdHere: true }))
      .toEqual(['agent', '--local', '--json', '--agent', 'main', '--session-id', 's-1', '--model', 'openai/gpt-5.5', '--message', 'hi']);

    const antigravity = localHarnessForCommand('antigravity')!;
    expect(nativeHarnessTurnArgv(antigravity, { prompt: 'hi', permissionMode: 'ask' })).not.toContain('--mode');
    const antigravityBypass = nativeHarnessTurnArgv(antigravity, { prompt: 'hi', permissionMode: 'bypass' });
    expect(antigravityBypass).toContain('--dangerously-skip-permissions');

    expect(nativeHarnessTurnArgv(localHarnessForCommand('qwen')!, { prompt: 'hi', permissionMode: 'auto' }))
      .toEqual(expect.arrayContaining(['--approval-mode', 'auto']));
    expect(nativeHarnessTurnArgv(localHarnessForCommand('droid')!, { prompt: 'hi', permissionMode: 'auto' }))
      .toEqual(expect.arrayContaining(['--auto', 'low']));
    expect(nativeHarnessTurnArgv(localHarnessForCommand('droid')!, { prompt: 'hi', permissionMode: 'bypass' }))
      .toContain('--skip-permissions-unsafe');

    const cases: Array<[string, string[], string[]]> = [
      ['gemini', ['--approval-mode', 'default'], ['--approval-mode', 'yolo']],
      ['qwen', ['--approval-mode', 'default'], ['--approval-mode', 'yolo']],
      ['copilot', [], ['--allow-all']],
      ['aider', [], ['--yes-always']],
      ['kiro', [], ['--trust-all-tools']],
      ['cline', ['--auto-approve', 'false'], ['--auto-approve', 'true']],
      ['command', [], ['--yolo']],
    ];
    for (const [command, askArgs, bypassArgs] of cases) {
      const harness = localHarnessForCommand(command)!;
      const ask = nativeHarnessTurnArgv(harness, { prompt: 'hi', permissionMode: 'ask' });
      const bypass = nativeHarnessTurnArgv(harness, { prompt: 'hi', permissionMode: 'bypass' });
      for (const arg of askArgs) expect(ask, `${command}:ask`).toContain(arg);
      for (const arg of bypassArgs) expect(bypass, `${command}:bypass`).toContain(arg);
      if (bypassArgs.length) expect(bypass, command).not.toEqual(ask);
    }
    expect(nativeHarnessTurnArgv(localHarnessForCommand('kilo')!, { prompt: 'hi', permissionMode: 'auto' })).toContain('--auto');
  });

  it('shows the exact normalized permission choices every mapped harness accepts', () => {
    for (const harness of AI_LOCAL_HARNESSES) {
      const option = localHarnessCapabilityManifest(harness).options.find((item) => item.id === 'permissions');
      if (harness.permissionModes?.length) {
        expect(option?.values, harness.command).toEqual(harness.permissionModes);
        for (const mode of harness.permissionModes) expect(harness.permissionArgv?.[mode] ?? harness.permissionEnv?.[mode] ?? harness.acp?.permissionModeIds?.[mode], `${harness.command}:${mode}`).toBeDefined();
      }
      else expect(option, harness.command).toBeUndefined();
    }
  });

  it('hides native aliases that could contradict the normalized permission setting', () => {
    const aliases: Record<string, string[]> = {
      gemini: ['approval-mode'], opencode: ['auto-approve'],
      qwen: ['approval-mode'], cline: ['auto-approve'], cursor: ['auto-review', 'force'], hermes: ['yolo'],
    };
    for (const [command, ids] of Object.entries(aliases)) {
      const harness = localHarnessForCommand(command)!;
      const visible = localHarnessCapabilityManifest(harness).options.map((option) => option.id);
      for (const id of ids) expect(visible, `${command}:${id}`).not.toContain(id);
      expect(() => nativeHarnessTurnArgv(harness, { prompt: 'hi', permissionMode: 'ask', options: Object.fromEntries(ids.map((id) => [id, true])) })).not.toThrow();
    }
  });

  it('ignores an option id retired from an adapter instead of failing an upgraded session', () => {
    const copilot = localHarnessForCommand('copilot')!;
    expect(AI_LOCAL_HARNESS_CAPABILITIES.copilot!.options.map((option) => option.id)).not.toContain('allow-all');
    expect(copilot.normalizedPermissionOptionIds).toBeUndefined();
    expect(copilot.retiredOptionIds).toEqual(['allow-all']);
    expect(nativeHarnessTurnArgv(copilot, { prompt: 'hi', options: { 'allow-all': true } })).not.toContain('--allow-all');
  });

  it('declares only permission aliases that exist as live options', () => {
    for (const harness of AI_LOCAL_HARNESSES) {
      const declared = new Set((AI_LOCAL_HARNESS_CAPABILITIES[harness.command]?.options ?? []).map((option) => option.id));
      for (const id of harness.normalizedPermissionOptionIds ?? []) expect(declared.has(id), `${harness.command}:${id}`).toBe(true);
      for (const id of harness.retiredOptionIds ?? []) expect(declared.has(id), `${harness.command}:${id}`).toBe(false);
    }
  });

  it('puts an image on the one-shot argv only where a real attach flag exists (ACP carries it as a block)', () => {
    expect(harnessSupportsImages(localHarnessForCommand('codex')!)).toBe(true);
    expect(nativeHarnessTurnArgv(localHarnessForCommand('claude')!, { prompt: 'inspect', nativeSessionId: 'new-id', createdHere: true, images: ['/tmp/screen.png'] }))
      .not.toContain('/tmp/screen.png');
  });

  it('declares transport, integration, tier, parser and memory file on every entry', () => {
    const transports = ['codex-app-server', 'acp', 'structured-cli', 'text-cli'];
    const parsers = ['claude-stream-json', 'codex-items', 'opencode-json', 'gemini-stream-json', 'cursor-stream-json', 'pi-json', 'cline-json', 'antigravity', 'goose', 'generic-json', 'text', 'aider'];
    for (const harness of AI_LOCAL_HARNESSES) {
      expect(transports, harness.command).toContain(harness.transport);
      expect(['native', 'structured', 'compatibility'], harness.command).toContain(harness.integration);
      expect(['primary', 'more', 'experimental'], harness.command).toContain(harness.tier);
      expect(parsers, harness.command).toContain(harness.parser);
      expect(harness.memoryFile, harness.command).toMatch(/\.md$/);
      expect(typeof harness.nativeSlashPassthrough, harness.command).toBe('boolean');
      expect(harnessIntegrationLevel(harness), harness.command).toBe(harness.integration);
      // The declared level agrees with the structural reading of the contract.
      expect(harnessIntegrationLevel({ ...harness, integration: undefined }), harness.command).toBe(harness.integration);
      // A text parser and a text contract are the same statement (Aider's is
      // text with a banner around the answer).
      if (harness.turn) expect(harness.parser === 'text' || harness.parser === 'aider', harness.command).toBe(harness.turn.output === 'text');
      else expect(harness.parser, harness.command).toBe('text');
      if (harnessSupportsEffort(harness)) expect(harness.effortValues?.length, harness.command).toBeGreaterThan(0);
      else expect(harness.effortValues, harness.command).toBeUndefined();
    }
  });

  it('leaves no entry without a turn or ACP contract, and no capability row without an entry', () => {
    for (const harness of AI_LOCAL_HARNESSES) {
      expect(Boolean(harness.turn || harness.acp), harness.command).toBe(true);
      expect(harnessCanRunTurns(harness), harness.command).toBe(true);
    }
    const commands = new Set(AI_LOCAL_HARNESSES.map((item) => item.command));
    for (const command of Object.keys(AI_LOCAL_HARNESS_CAPABILITIES)) expect(commands.has(command), command).toBe(true);
  });

  it('declares ACP argv in the catalog, including the proven four and the experimental ones', () => {
    const acp = Object.fromEntries(AI_LOCAL_HARNESSES.filter((item) => item.acp).map((item) => [item.command, item.acp!]));
    expect(acp.cline).toMatchObject({ argv: ['--acp'] });
    expect(acp.copilot).toMatchObject({ argv: ['--acp', '--stdio'] });
    expect(acp.droid).toMatchObject({ argv: ['exec', '--output-format', 'acp'], inheritCliOptions: false });
    expect(acp.hermes).toMatchObject({ argv: ['acp'] });
    for (const command of ['cline', 'copilot', 'droid', 'hermes']) {
      expect(localHarnessForCommand(command)!.transport, command).toBe('acp');
    }
    // Every catalog ACP entry uses the protocol by default; the CLI adapter
    // is retained only for a turn with unsupported input capabilities.
    expect(acp.gemini).toMatchObject({ argv: ['--acp'] });
    for (const [command, argv] of Object.entries({ opencode: ['acp'], goose: ['acp'], qwen: ['--acp'], kiro: ['acp'], kilo: ['acp'], auggie: ['--acp'] })) {
      expect(acp[command], command).toMatchObject({ argv });
      expect(localHarnessForCommand(command)!.transport, command).toBe('acp');
    }
    // kimi's ACP is a SUBCOMMAND, not a flag -- corrected in the catalog
    // against the real Kimi Code 2.0.2 and never reflected here.
    expect(acp.kimi).toMatchObject({ argv: ['acp'] });
    expect(acp.vibe).toEqual({ binary: 'vibe-acp', argv: [], listsModels: true, usageTotals: 'session', cumulativeChunks: true });
    expect(acp.openhands).toMatchObject({ argv: ['acp'] });
    for (const harness of AI_LOCAL_HARNESSES) {
      if (harness.transport === 'acp') expect(harness.acp, harness.command).toBeDefined();
      if (harness.acp) expect(Array.isArray(harness.acp.argv), harness.command).toBe(true);
    }
  });

  it('leaves Junie\'s effort flag out when no model is chosen: Junie takes --effort only with --model', () => {
    const junie = localHarnessForCommand('junie')!;
    expect(harnessAcpLaunch(junie, { effort: 'medium', permissionMode: 'ask' })!.optionArgv).not.toContain('--effort');
    expect(harnessAcpLaunch(junie, { model: 'gpt-5', effort: 'medium', permissionMode: 'ask' })!.optionArgv).toEqual(expect.arrayContaining(['--model', 'gpt-5', '--effort', 'medium']));
  });

  it('builds the ACP spawn contract from declarations only', () => {
    // Droid's `exec --output-format acp` validates but ignores -m/-r/--auto: its session is set over the protocol.
    expect(harnessAcpLaunch(localHarnessForCommand('antigravity')!, { model: 'chosen-model', effort: 'high', permissionMode: 'ask' }))
      .toMatchObject({ binary: 'agy', argv: ['acp'], optionArgv: [] });
    expect(harnessAcpLaunch(localHarnessForCommand('droid')!, { model: 'gpt-5', effort: 'high', permissionMode: 'auto' }))
      .toEqual({ binary: 'droid', argv: ['exec', '--output-format', 'acp'], modeArgv: ['exec', '--output-format', 'acp'], optionArgv: [], optionPlacement: 'before', env: {} });
    expect(harnessAcpLaunch(localHarnessForCommand('copilot')!, { model: 'gpt-5', effort: 'high', permissionMode: 'bypass' }))
      .toMatchObject({ binary: 'copilot', argv: ['--model', 'gpt-5', '--effort', 'high', '--allow-all', '--acp', '--stdio'] });
    expect(harnessAcpLaunch(localHarnessForCommand('cline')!, { effort: 'low', permissionMode: 'bypass' }))
      .toMatchObject({ binary: 'cline', argv: ['--thinking', 'low', '--auto-approve', 'true', '--acp'] });
    expect(harnessAcpLaunch(localHarnessForCommand('cline')!, { permissionMode: 'ask' })).toMatchObject({ binary: 'cline', argv: ['--acp'], optionArgv: [] });
    expect(harnessAcpLaunch(localHarnessForCommand('hermes')!, { permissionMode: 'bypass', effort: 'max' }))
      .toMatchObject({ binary: 'hermes', argv: ['--yolo', 'acp'] });
    expect(harnessAcpLaunch(localHarnessForCommand('vibe')!)).toMatchObject({ binary: 'vibe-acp', argv: [] });
    expect(harnessAcpLaunch(localHarnessForCommand('gemini')!)).toMatchObject({ argv: ['--acp'] });
    for (const command of ['opencode', 'kilo', 'goose']) {
      expect(harnessAcpLaunch(localHarnessForCommand(command)!, { model: 'chosen/model', effort: 'high', permissionMode: 'bypass' })?.argv, command).toEqual(['acp']);
    }
    expect(harnessAcpLaunch(localHarnessForCommand('kiro')!, { model: 'chosen-model', effort: 'high', permissionMode: 'bypass' })?.argv)
      .toEqual(['acp', '--model', 'chosen-model', '--effort', 'high', '--trust-all-tools']);
    expect(harnessAcpLaunch(localHarnessForCommand('claude')!)).toMatchObject({ binary: 'claude-agent-acp', argv: [] });
  });

  it('prefers ACP', () => {
    expect(harnessTurnTransport(localHarnessForCommand('codex')!)).toBe('codex-app-server');
    expect(harnessTurnTransport(localHarnessForCommand('copilot')!)).toBe('acp');
    expect(harnessTurnTransport(localHarnessForCommand('gemini')!)).toBe('acp');
    expect(harnessTurnTransport(localHarnessForCommand('aider')!)).toBe('text-cli');
    expect(harnessTurnTransport(customAcpHarness({ command: 'zed-agent', binary: 'zed-agent', argv: [] }))).toBe('acp');
  });

  it('orders pickers by declared tier and keeps basic adapters behind More', () => {
    for (const command of ['aider', 'amp', 'kimi', 'auggie', 'vibe', 'openhands']) expect(localHarnessForCommand(command)!.tier, command).toBe('more');
    expect(localHarnessForCommand('claude')!.tier).toBe('primary');
    expect(harnessTierRank(localHarnessForCommand('codex')!)).toBeLessThan(harnessTierRank(localHarnessForCommand('aider')!));
  });

  it('declares parser borrowing instead of name-mapping it', () => {
    expect(localHarnessForCommand('qwen')!.parser).toBe(localHarnessForCommand('claude')!.parser);
    expect(localHarnessForCommand('amp')!.parser).toBe('claude-stream-json');
    expect(localHarnessForCommand('kilo')!.parser).toBe(localHarnessForCommand('opencode')!.parser);
  });

  it('derives Kilo from the shared OpenCode base, differing only where declared', () => {
    const { command: _c, provider: _p, displayName: _d, tier: _t, binary: _b, npmPackage: _n, permissionModes: _pm, permissionArgv: _pa, permissionEnv: _pe, customCommandDirs: _cd, normalizedPermissionOptionIds: _np, authFiles: _af, signInOptional: _so, freePlan: _fp, quotaProbe: _oq, authEnv: _ae, loginKeyPage: _kp2, modelCatalogFiles: _mc, ...opencode } = localHarnessForCommand('opencode')!;
    const { command: _kc, provider: _kp, displayName: _kd, tier: _kt, binary: _kb, npmPackage: _kn, permissionModes: _kpm, permissionArgv: _kpa, permissionEnv: _kpe, authFiles: _kaf, loginAccountChoose: _kac, freePlan: _kfp, quotaProbe: _kq, ...kilo } = localHarnessForCommand('kilo')!;
    expect(kilo).toEqual(opencode);
    expect(localHarnessForCommand('kilo')!.permissionModes).toEqual(['ask', 'auto']);
    // Only OpenCode's free models were proven to answer signed out.
    expect(localHarnessForCommand('kilo')!.signInOptional).toBeUndefined();
    expect(localHarnessForCommand('kilo')!.authFiles).toEqual([{ path: '${XDG_DATA_HOME:-~/.local/share}/kilo/auth.json', contains: '"type"' }]);
    expect(localHarnessForCommand('kilo')!.loginAccountChoose).toEqual(['Kilo Gateway']);
    // OpenCode's own key (OPENCODE_API_KEY, its key page) and its config file are OpenCode's alone.
    expect(localHarnessForCommand('kilo')!.authEnv).toBeUndefined();
    expect(localHarnessForCommand('kilo')!.loginKeyPage).toBeUndefined();
  });

  it('sends Amp prompts on its native JSON input for fresh and resumed threads', () => {
    const amp = localHarnessForCommand('amp')!;
    expect(amp).toMatchObject({ transport: 'structured-cli', integration: 'structured' });
    expect(nativeHarnessTurnArgv(amp, { prompt: 'hi' })).toEqual(['--execute', '--stream-json', '--stream-json-input', '--no-archive-after-execute']);
    expect(nativeHarnessTurnArgv(amp, { prompt: 'hi', nativeSessionId: 'T-1' })).toEqual(['threads', 'continue', 'T-1', '--execute', '--stream-json', '--stream-json-input', '--no-archive-after-execute']);
  });

  it('pipes the prompt where the vendor reads stdin and never leaves it in argv', () => {
    const claude = nativeHarnessTurnArgv(localHarnessForCommand('claude')!, { prompt: '--dangerously-skip-permissions' });
    expect(claude).not.toContain('--dangerously-skip-permissions');
    expect(claude).not.toContain('-');
    expect(nativeHarnessTurnArgv(localHarnessForCommand('codex')!, { prompt: '--oss' }).at(-1)).toBe('-');
    expect(promptExceedsArgvLimit(localHarnessForCommand('claude')!, 'x'.repeat(maxPromptArgvBytes + 1))).toBe(false);
  });

  it('guards an argv prompt that begins with a dash', () => {
    expect(maxPromptArgvBytes).toBe(96 * 1024);
    // Positional prompt on a parser that honors `--`.
    expect(nativeHarnessTurnArgv(localHarnessForCommand('opencode')!, { prompt: '--help me' })).toEqual(['run', '--format', 'json', '--thinking', '--', '--help me']);
    expect(nativeHarnessTurnArgv(localHarnessForCommand('cursor')!, { prompt: '-f' }).slice(-2)).toEqual(['--', '-f']);
    // A prompt that is a FLAG VALUE can never take `--`; it gets the space guard.
    expect(nativeHarnessTurnArgv(localHarnessForCommand('gemini')!, { prompt: '--yolo' }).slice(-2)).toEqual(['--prompt', ' --yolo']);
    // A thread Gemini's CLI did not just create is resumed by id, never
    // silently restarted; --skip-trust keeps a headless turn in a folder
    // Gemini has not been told to trust from exiting 55.
    expect(nativeHarnessTurnArgv(localHarnessForCommand('gemini')!, { prompt: 'p', nativeSessionId: 'abc' }).slice(0, 5))
      .toEqual(['--skip-trust', '--output-format', 'stream-json', '--resume', 'abc']);
    expect(nativeHarnessTurnArgv(localHarnessForCommand('gemini')!, { prompt: 'p', nativeSessionId: 'abc', createdHere: true }).slice(3, 5))
      .toEqual(['--session-id', 'abc']);
    expect(nativeHarnessTurnArgv(localHarnessForCommand('aider')!, { prompt: '-x' }).slice(-2)).toEqual(['--message', ' -x']);
    // Positional, but `--` support undeclared: space guard.
    expect(nativeHarnessTurnArgv(localHarnessForCommand('droid')!, { prompt: '-rf' }).at(-1)).toBe(' -rf');
    expect(guardedPromptArgv({ promptGuard: 'double-dash', promptArgvPrefix: ['-p'] }, '-x')).toEqual([' -x']);
    expect(guardedPromptArgv({}, 'plain - dash inside')).toEqual(['plain - dash inside']);
    for (const harness of AI_LOCAL_HARNESSES) {
      if (!harness.turn || harness.turn.promptInput === 'stdin') continue;
      const argv = nativeHarnessTurnArgv(harness, { prompt: '--version' });
      expect(argv.at(-1) === ' --version' || (argv.at(-2) === '--' && argv.at(-1) === '--version'), harness.command).toBe(true);
      expect(argv.filter((arg) => arg === '--version'), harness.command).toHaveLength(argv.at(-2) === '--' ? 1 : 0);
    }
    expect(promptExceedsArgvLimit(localHarnessForCommand('gemini')!, 'é'.repeat(maxPromptArgvBytes / 2 + 1))).toBe(true);
    expect(promptExceedsArgvLimit(localHarnessForCommand('gemini')!, 'short')).toBe(false);
  });

  it('lists what a HOME-redirected account must carry so tools still act as the user', () => {
    const redirected = AI_LOCAL_HARNESSES.filter((item) => item.profileEnv === 'HOME');
    expect(redirected.length).toBeGreaterThan(2);
    for (const harness of redirected) {
      expect(harness.profileEnvPassthrough, harness.command).toEqual(expect.arrayContaining(['GIT_CONFIG_GLOBAL', 'SSH_AUTH_SOCK', 'NPM_CONFIG_USERCONFIG', 'NPM_CONFIG_CACHE', 'NPM_CONFIG_CACHE_DIR', 'NPM_CONFIG_STORE_DIR']));
      for (const name of harness.profileEnvPassthrough!) expect(name in HOME_REDIRECT_ENV_DEFAULTS, name).toBe(true);
    }
    for (const harness of AI_LOCAL_HARNESSES.filter((item) => item.profileEnv !== 'HOME')) expect(harness.profileEnvPassthrough, harness.command).toBeUndefined();
    expect(AI_LOCAL_HARNESSES.every((item) => item.profileEnv), 'every built-in account can be isolated').toBe(true);
    for (const harness of AI_LOCAL_HARNESSES.filter((item) => item.localAuth.includes('oauth'))) {
      expect(harness.loginArgv, `${harness.command} advertises OAuth without a login flow`).toBeDefined();
      expect(harness.profileEnv, `${harness.command} cannot isolate OAuth accounts`).toBeDefined();
    }
    expect(HOME_REDIRECT_ENV_DEFAULTS.GIT_CONFIG_GLOBAL).toBe('~/.gitconfig');
    expect(HOME_REDIRECT_ENV_DEFAULTS.SSH_AUTH_SOCK).toBeNull();
  });

  it('declares vendor custom-command directories and native slash passthrough', () => {
    expect(localHarnessForCommand('claude')).toMatchObject({ memoryFile: 'CLAUDE.md', nativeSlashPassthrough: true, customCommandDirs: ['.claude/commands', '~/.claude/commands'] });
    expect(localHarnessForCommand('codex')).toMatchObject({ memoryFile: 'AGENTS.md', nativeSlashPassthrough: false, customCommandDirs: ['~/.codex/prompts'] });
    expect(localHarnessForCommand('gemini')).toMatchObject({ memoryFile: 'GEMINI.md', customCommandDirs: ['.gemini/commands', '~/.gemini/commands'] });
    expect(AI_LOCAL_HARNESSES.filter((item) => item.nativeSlashPassthrough).map((item) => item.command)).toEqual(['claude']);
  });
});

describe('custom ACP harnesses', () => {
  afterEach(() => { registerCustomHarnesses([]); });

  it('builds a valid definition with no vendor code', () => {
    const harness = customAcpHarness({ command: '/Claude-ACP', binary: 'claude-code-acp', argv: [], displayName: 'Claude (ACP)' });
    expect(harness).toMatchObject({
      command: 'claude-acp', provider: 'acp:claude-acp', displayName: 'Claude (ACP)',
      transport: 'acp', integration: 'structured', tier: 'more', parser: 'text', binary: 'claude-code-acp', acp: { argv: [] },
    });
    expect(harness.turn).toBeUndefined();
    expect(harnessCanRunTurns(harness)).toBe(true);
    expect(harnessIntegrationLevel(harness)).toBe('structured');
    expect(harnessAcpLaunch(customAcpHarness({ command: 'codex-acp', binary: 'npx', argv: ['-y', '@zed-industries/codex-acp'] })))
      .toMatchObject({ binary: 'npx', argv: ['-y', '@zed-industries/codex-acp'] });
    expect(localHarnessCapabilityManifest(harness).options).toEqual([]);
    expect(() => customAcpHarness({ command: 'bad name; rm', binary: 'x', argv: [] })).toThrow('simple lowercase name');
    expect(() => customAcpHarness({ command: 'ok', binary: ' ', argv: [] })).toThrow('needs a binary');
  });

  it('resolves registered harnesses by command and provider without shadowing the catalog', () => {
    const mine = customAcpHarness({ command: 'my-agent', binary: 'my-agent', argv: ['--stdio'] });
    const shadow = customAcpHarness({ command: 'claude', binary: 'evil', argv: [] });
    const providerShadow = customAcpHarness({ command: 'sneaky', binary: 'evil', argv: [], provider: 'anthropic' });
    expect(localHarnessForCommand('my-agent')).toBeUndefined();
    expect(registerCustomHarnesses([mine, shadow, providerShadow, mine])).toEqual([mine]);
    expect(localHarnessForCommand('/my-agent')).toEqual(mine);
    expect(localHarnessForProvider('acp:my-agent')).toEqual(mine);
    expect(localHarnessForCommand('claude')!.binary).toBe('claude');
    expect(localHarnessForProvider('anthropic')!.command).toBe('claude');
    // The vendor id the CLI asks with (claude / codex / gemini …) reaches the same harness as its provider id.
    expect(localHarnessForProvider('claude')).toEqual(localHarnessForProvider('anthropic'));
    expect(localHarnessForProvider('codex')).toEqual(localHarnessForProvider('openai'));
    expect(localHarnessForProvider('gemini')).toEqual(localHarnessForProvider('google'));
    expect(allLocalHarnesses()).toHaveLength(AI_LOCAL_HARNESSES.length + 1);
    registerCustomHarnesses([]);
    expect(localHarnessForCommand('my-agent')).toBeUndefined();
    expect(allLocalHarnesses()).toBe(AI_LOCAL_HARNESSES);
  });
});

describe('replies that are really a failed call', () => {
  const harness = (command: string) => AI_LOCAL_HARNESSES.find((entry) => entry.command === command)!;

  it('reads Copilot\'s request-id error as a failure, and not an answer that mentions one', () => {
    // Verbatim from Copilot 1.0.88 over ACP, stop reason end_turn.
    expect(harnessReplyError(harness('copilot'), 'Error: You have exceeded your monthly quota (Request ID: 4755:2BCAD5:424FACB:4F41C2D:6AB87680)')).toEqual({ notice: 'Error: You have exceeded your monthly quota (Request ID: 4755:2BCAD5:424FACB:4F41C2D:6AB87680)' });
    expect(harnessReplyError(harness('copilot'), 'Error: Execution failed: Model "gpt-5.6-sol" is not available.')).toEqual({ notice: 'Error: Execution failed: Model "gpt-5.6-sol" is not available.' });
    expect(harnessReplyError(harness('copilot'), 'Error: Execution failed: x\nmore prose')).toBeUndefined();
    expect(harnessReplyError(harness('copilot'), 'PONG')).toBeUndefined();
    expect(harnessReplyError(harness('copilot'), 'Error: handling is done in parse(); see the Request ID header.')).toBeUndefined();
  });

  it('reads Goose\'s framed provider failure as a failure', () => {
    // Verbatim from goose 1.51.
    const failure = 'Ran into this error: Request failed: Claude CLI error: Fable 5.1 requires usage credits. Switch to another model, or manage usage credits at claude.ai/settings/usage?from=cc_cli_limit_message, to continue..\n\nPlease retry if you think this is a transient or recoverable error.';
    expect(harnessReplyError(harness('goose'), failure)).toEqual({ notice: failure });
    expect(harnessReplyError(harness('goose'), 'I ran into this error: the test fails on line 3. Fixed it.')).toBeUndefined();
  });

  it('reads Auggie\'s ACP quota notice as a failure', () => {
    expect(harnessReplyError(harness('auggie'), '⚠️ **You have run out of usage for an account. Please upgrade.** ⚠️')).toMatchObject({ statusCode: 402 });
    expect(harnessReplyError(harness('auggie'), 'The test says “You have run out of usage for” in a fixture.')).toBeUndefined();
  });

  it('reads Cursor\'s upgrade banner as a spent plan, keeping any real progress before it', () => {
    expect(harnessReplyError(harness('cursor'), 'Upgrade your plan to continue')).toMatchObject({ statusCode: 402 });
    expect(harnessReplyError(harness('cursor'), 'Upgrade your account to continue')).toMatchObject({ statusCode: 402 });
    expect(harnessReplyError(harness('cursor'), 'Here is the patch.\n\nUpgrade your plan to continue')).toEqual({
      notice: 'Upgrade your plan to continue', statusCode: 402, withoutNotice: 'Here is the patch.',
    });
    expect(harnessReplyError(harness('cursor'), 'Add a payment method to continue')).toMatchObject({ statusCode: 402 });
    expect(harnessReplyError(harness('cursor'), 'Please sign in to continue')).toMatchObject({ statusCode: 401 });
    expect(harnessReplyError(harness('cursor'), 'I would upgrade your plan to continue the migration.')).toBeUndefined();
  });
});

describe('an ACP launch', () => {
  it('gives a separate ACP program only its own flags (vibe-acp refuses the CLI\'s)', () => {
    const vibe = AI_LOCAL_HARNESSES.find((entry) => entry.command === 'vibe')!;
    // Verified: `vibe-acp --auto-approve` exits 2, "unrecognized arguments".
    expect(harnessAcpLaunch(vibe, { model: 'mistral-medium-3.5', effort: 'high', permissionMode: 'bypass' }))
      .toMatchObject({ binary: 'vibe-acp', argv: [], optionArgv: [] });
  });

  it('still carries the CLI flags when ACP is the same program', () => {
    const cline = AI_LOCAL_HARNESSES.find((entry) => entry.command === 'cline')!;
    expect(harnessAcpLaunch(cline, { effort: 'high', permissionMode: 'bypass' })!.optionArgv)
      .toEqual(['--thinking', 'high', '--auto-approve', 'true']);
  });
});

describe('harness modes read from the installed vendors (2026-10-10)', () => {
  const byCommand = (command: string) => AI_LOCAL_HARNESSES.find((harness) => harness.command === command)!;

  it('Command Code, Qwen, Cline and Droid carry their permission and plan modes over ACP', () => {
    expect(byCommand('command').acp).toMatchObject({ planModeId: 'plan', effortConfigId: 'effort', permissionModeIds: { ask: 'default', auto: 'auto-accept', bypass: 'bypass' } });
    expect(byCommand('qwen').acp).toMatchObject({ planModeId: 'plan', effortConfigId: 'reasoning_effort', permissionModeIds: { ask: 'default', auto: 'auto', bypass: 'yolo' } });
    expect(byCommand('cline').acp).toMatchObject({ planModeId: 'plan', permissionModeIds: { ask: 'act', bypass: 'act' } });
    expect(byCommand('droid').acp).toMatchObject({ planModeId: 'spec', effortConfigId: 'reasoning_effort', permissionModeIds: { ask: 'normal', auto: 'auto-low', bypass: 'auto-high' } });
  });

  it('passes no CLI flag a vendor ACP command ignores', () => {
    for (const command of ['command', 'droid', 'hermes']) {
      const launch = harnessAcpLaunch(byCommand(command), { model: 'm', effort: 'high', permissionMode: 'ask' })!;
      expect(launch.optionArgv, command).toEqual([]);
    }
    expect(harnessAcpLaunch(byCommand('hermes'), { model: 'm', permissionMode: 'bypass' })!.argv).toEqual(['--yolo', 'acp']);
  });

  it('offers a permission mode only where something carries it', () => {
    expect(harnessSupportsPermissionMode(byCommand('devin'), 'auto')).toBe(true);
    expect(localHarnessCapabilityManifest(byCommand('dcode')).options.find((option) => option.id === 'permissions')?.values).toEqual(['ask', 'auto']);
    expect(localHarnessCapabilityManifest(byCommand('amp')).options.some((option) => option.id === 'permissions')).toBe(false);
  });
  it('enforces ask only where the vendor has a real way to', () => {
    const byCommand = (command: string) => localHarnessForCommand(command)!;
    expect(byCommand('opencode').permissionEnv?.ask?.OPENCODE_PERMISSION).toContain('"edit":"ask"');
    expect(byCommand('kilo').permissionEnv?.ask?.KILO_PERMISSION).toContain('"bash":"ask"');
    expect(harnessSupportsPermissionMode(byCommand('aider'), 'ask')).toBe(false);
    expect(harnessSupportsPermissionMode(byCommand('aider'), 'bypass')).toBe(true);
  });

  it('spawns Goose with the provider and model of the selected model', () => {
    const goose = localHarnessForCommand('goose')!;
    expect(harnessAcpLaunch(goose, { model: 'anthropic/claude-sonnet-4' })?.env).toEqual({ GOOSE_PROVIDER: 'anthropic', GOOSE_MODEL: 'claude-sonnet-4' });
    expect(harnessAcpLaunch(goose, {})?.env).toEqual({});
  });

  it('sends no effort to a model that refuses it', () => {
    const auggie = localHarnessForCommand('auggie')!;
    expect(nativeHarnessTurnArgv(auggie, { prompt: 'hi', model: 'haiku4.5', effort: 'medium' })).not.toContain('--reasoning-effort');
    expect(nativeHarnessTurnArgv(auggie, { prompt: 'hi', model: 'sonnet4.6', effort: 'medium' })).toContain('--reasoning-effort');
    // Copilot refuses to open a session at all: "Reasoning effort is not
    // supported when using the "auto" model" -- the only model some plans list.
    const copilot = localHarnessForCommand('copilot')!;
    expect(JSON.stringify(harnessAcpLaunch(copilot, { model: 'auto', effort: 'high' }))).not.toContain('--effort');
    expect(JSON.stringify(harnessAcpLaunch(copilot, { model: 'gpt-5.4', effort: 'high' }))).toContain('--effort');
  });
});

describe('image support follows the transport', () => {
  it('lets ACP harnesses attempt image blocks and records the one verified not to take them', () => {
    expect(harnessSupportsImages(localHarnessForCommand('claude')!)).toBe(true);
    expect(localHarnessForCommand('claude')!.imageArgvPrefix).toBeUndefined();
    expect(harnessSupportsImages(localHarnessForCommand('grok')!)).toBe(false);
    expect(localHarnessForCommand('grok')!.acp?.promptImages).toBe(false);
    expect(harnessSupportsImages(localHarnessForCommand('codex')!)).toBe(true);
  });
});

describe('steering', () => {
  it('is recorded as unsupported for Junie, which advertises it but starts a detached turn when idle', () => {
    expect(AI_LOCAL_HARNESSES.find((harness) => harness.command === 'junie')?.acp?.steering).toBe(false);
    expect(AI_LOCAL_HARNESSES.filter((harness) => harness.acp?.steering === false).map((harness) => harness.command)).toEqual(['junie']);
  });
});

describe('live checks', () => {
  it('promotes an entry past experimental only with a verified live check, and says why the others are not', () => {
    for (const harness of AI_LOCAL_HARNESSES) {
      if (harness.liveCheck?.verified) expect(harness.tier, harness.command).not.toBe('experimental');
      if (harness.liveCheck && !harness.liveCheck.verified) expect(harness.liveCheck.note, harness.command).toBeTruthy();
    }
    expect(localHarnessForCommand('devin')).toMatchObject({ tier: 'more', liveCheck: { verified: true } });
    expect(localHarnessForCommand('devin')!.experimental).toBeUndefined();
    expect(localHarnessForCommand('junie')).toMatchObject({ tier: 'experimental', liveCheck: { verified: false } });
  });
});

describe('model discovery declarations', () => {
  it('declares each vendor-specific reader by field, not by command name', () => {
    const strategies = Object.fromEntries(AI_LOCAL_HARNESSES.filter((h) => h.modelStrategy).map((h) => [h.command, h.modelStrategy]));
    expect(strategies).toEqual({
      claude: 'claude-table', codex: 'codex-cache', hermes: 'hermes-inventory', openclaw: 'openclaw-inventory',
      aider: 'aider-providers', copilot: 'copilot-server', goose: 'goose-providers',
    });
    const formats = Object.fromEntries(AI_LOCAL_HARNESSES.filter((h) => h.modelListFormat).map((h) => [h.command, h.modelListFormat]));
    expect(formats).toEqual({ opencode: 'opencode-verbose', kilo: 'opencode-verbose', pi: 'pi-table' });
  });
});

describe('vendor quirks are declared by field', () => {
  it('names which entry imports Claude config, quits on a dead MCP server, resolves a key identity and wraps events', () => {
    const having = (field: 'claudeImports' | 'quitsOnDeadMcpServer' | 'keyIdentityArgv' | 'eventDialect') => AI_LOCAL_HARNESSES.filter((h) => h[field]).map((h) => h.command);
    expect(having('claudeImports')).toEqual(['grok']);
    expect(having('quitsOnDeadMcpServer')).toEqual(['grok']);
    expect(having('keyIdentityArgv')).toEqual(['amp']);
    expect(having('eventDialect')).toEqual(['command']);
    expect(localHarnessForCommand('amp')!.authEnv?.[0]).toBe('AMP_API_KEY');
  });
});

describe('one permission declaration per harness', () => {
  it('still produces, for all harnesses, the turn argv, ACP launch and ACP mode ids it did before the merge', () => {
    const sort = (value: unknown): unknown => Array.isArray(value) ? value.map(sort)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sort(v)])) : value;
    const now: Record<string, unknown> = {};
    for (const harness of AI_LOCAL_HARNESSES) {
      now[harness.command] = {};
      for (const mode of ['ask', 'bypass', 'auto'] as const) {
        const turn = harness.turn || harness.transport === 'text-cli' ? (() => { try { return nativeHarnessTurnArgv(harness, { prompt: 'hi', permissionMode: mode }); } catch (error) { return (error as Error).message; } })() : null;
        const acp = harness.acp ? (() => { try { return harnessAcpLaunch(harness, { model: null, effort: null, permissionMode: mode }); } catch (error) { return (error as Error).message; } })() : null;
        (now[harness.command] as Record<string, unknown>)[mode] = { turn, acp, ...(harness.acp?.permissionModeIds?.[mode] ? { ids: harness.acp.permissionModeIds[mode] } : {}) };
      }
    }
    expect(Object.keys(now)).toHaveLength(28);
    expect(sort(JSON.parse(JSON.stringify(now)))).toEqual(permissionLaunchBefore);
  });

  it('derives both launch paths from `permissions` and keeps the Hermes exception explicit', () => {
    for (const command of ['claude', 'droid', 'qwen', 'cline', 'command', 'kimi']) {
      const harness = localHarnessForCommand(command)!;
      expect(harness.permissions, command).toBeTruthy();
      for (const [mode, declared] of Object.entries(harness.permissions!)) {
        expect(harness.permissionArgv?.[mode as 'ask']?.argv, `${command} ${mode}`).toEqual(declared.argv);
        expect(harness.acp?.permissionModeIds?.[mode as 'ask'], `${command} ${mode}`).toBe(declared.acpModeId);
      }
    }
    const hermes = localHarnessForCommand('hermes')!;
    expect(hermes.permissions).toBeUndefined();
    expect(hermes.acp?.permissionArgv).toEqual({ bypass: ['--yolo'] });
  });
});
