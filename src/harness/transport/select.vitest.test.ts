import { describe, expect, it } from 'vitest';
import { AI_LOCAL_HARNESSES, harnessIntegrationLevel } from '@clikcode/router/ai-local-harness';
import { cliThreadTransport, harnessTurnTransport, sessionTurnTransport } from './select.js';
import type { AiLocalHarnessDefinition } from '../definition.js';

const catalog = (command: string): AiLocalHarnessDefinition => {
  const found = AI_LOCAL_HARNESSES.find((candidate) => candidate.command === command);
  if (!found) throw new Error(`${command} is not in the catalog`);
  return found as AiLocalHarnessDefinition;
};

describe('harness turn transports', () => {
  it('routes each harness through its declared transport', () => {
    expect(harnessTurnTransport(catalog('codex'))).toBe('codex-app-server');
    for (const command of ['claude', 'cline', 'copilot', 'cursor', 'droid', 'grok', 'hermes', 'kimi', 'vibe', 'openhands']) {
      expect(harnessTurnTransport(catalog(command)), command).toBe('acp');
    }
    for (const command of ['aider', 'amp', 'pi', 'openclaw']) expect(harnessTurnTransport(catalog(command)), command).toBe('acp-cli');
  });

  it('adapts the Antigravity native model inventory over ACP', () => {
    const agy = catalog('antigravity');
    expect(harnessTurnTransport(agy)).toBe('acp-cli');
    expect(agy.acp?.argv).toEqual(['acp']);
    expect(agy.acp?.inheritCliOptions).toBe(false);
    expect(agy.acp?.liveModelList).toBe(false);
    expect(agy.acp?.effortConfigId).toBe('thought_level');
    expect(agy.planMode).toBeUndefined();
    expect(agy.parser).toBe('antigravity');
    expect(agy.acp?.sharedSessions).toBe(true);
    expect(sessionTurnTransport(agy, { nativeSessionId: 'native-thread', nativeTransport: 'structured-cli' })).toBe('acp-cli');
    expect(sessionTurnTransport(agy, { nativeSessionId: 'native-thread', nativeTransport: 'acp' })).toBe('acp-cli');
    expect(agy.loginBrowserChoice).toBe('Sign in with Google');
    expect(agy.loginArgv).toEqual(['login']);
    expect(agy.loginRemoteArgv).toEqual(['login', '--no-browser']);
    expect(agy.authFiles).toContainEqual({ path: '~/.gemini/antigravity-cli/antigravity-oauth-token', jsonFields: ['token.access_token', 'token.refresh_token'] });
  });

  it('uses native ACP for every catalog entry that selects it', () => {
    for (const candidate of AI_LOCAL_HARNESSES.filter((item) => item.transport === 'acp')) {
      expect(harnessTurnTransport(candidate as AiLocalHarnessDefinition), candidate.command).toBe('acp');
    }
  });

  it('refuses ids from a separate retired transport', () => {
    const openCode = catalog('opencode');
    expect(sessionTurnTransport(openCode, {})).toBe('acp');
    for (const command of ['gemini', 'kiro', 'auggie', 'cursor']) {
      expect(() => sessionTurnTransport(catalog(command), { nativeSessionId: 'cli-thread', nativeTransport: 'structured-cli' }), command).toThrow('Start a new chat');
    }
    expect(sessionTurnTransport(openCode, { nativeSessionId: 'new-acp-thread', nativeTransport: 'acp' })).toBe('acp');
    expect(sessionTurnTransport(openCode, { nativeSessionId: 'locally-minted', nativeSessionPreallocated: true })).toBe('acp');
  });

  it('never pins a thread to the CLI when ACP and the CLI share one session store', () => {
    // Grok Build: `grok agent stdio` loads a `grok -p` thread and `grok -p
    // --resume` continues an ACP one (verified live both ways). A chat once
    // pinned to the one-shot CLI kept no process alive between turns, so
    // subagents it started died with each turn.
    // Claude Code, OpenCode, Kilo, Copilot and Goose verified the same way
    // (scripts/verify-shared-sessions.mjs).
    for (const command of ['grok', 'claude', 'opencode', 'kilo', 'copilot', 'goose']) {
      const shared = catalog(command);
      expect(sessionTurnTransport(shared, { nativeSessionId: 'old-cli-thread' }), command).toBe('acp');
      expect(sessionTurnTransport(shared, { nativeSessionId: 'fallback-thread', nativeTransport: 'structured-cli' }), command).toBe('acp');
      expect(sessionTurnTransport(shared, { nativeSessionId: 'acp-thread', nativeTransport: 'acp' }), command).toBe('acp');
    }
  });

  it('marks CLI-born threads only where native ACP keeps its own store', () => {
    expect(cliThreadTransport(catalog('gemini'))).toBe('structured-cli');
    expect(cliThreadTransport(catalog('hermes'))).toBe(catalog('hermes').turn?.output === 'text' ? 'text-cli' : 'structured-cli');
    for (const command of ['grok', 'claude', 'opencode', 'kilo', 'copilot', 'goose', 'codex', 'aider', 'pi']) {
      expect(cliThreadTransport(catalog(command)), command).toBeUndefined();
    }
  });

  it('decides from the declaration, not the command name', () => {
    const renamed = { ...catalog('cursor'), command: 'copilot' };
    expect(harnessTurnTransport(renamed)).toBe('acp');
    const adopted = { ...catalog('cursor'), command: 'brand-new', transport: 'acp' as const, acp: { argv: ['acp'] } };
    expect(harnessTurnTransport(adopted)).toBe('acp');
  });

  it('keeps every catalog entry on an honest executable transport', () => {
    for (const candidate of AI_LOCAL_HARNESSES) {
      const transport = harnessTurnTransport(candidate);
      expect(Boolean(candidate.turn || candidate.acp), candidate.command).toBe(true);
      if (transport === 'acp-cli' && candidate.turn?.output === 'text') expect(harnessIntegrationLevel(candidate), candidate.command).toBe('compatibility');
      else expect(['native', 'structured'], candidate.command).toContain(harnessIntegrationLevel(candidate));
    }
  });
});
