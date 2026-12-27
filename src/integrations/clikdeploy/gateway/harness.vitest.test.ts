import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgentSessionTurn } from './harness.js';
import { ScriptedModelClient } from '../../../agent/testing.js';
import type { HarnessSession } from '../../../session/model.js';
import { diagnostic } from '../../../runtime/lifecycle-log.js';

vi.mock('../../../runtime/lifecycle-log.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../../runtime/lifecycle-log.js')>()), diagnostic: vi.fn() }));

// A turn saves its conversation under the state directory; without its own,
// every run appended to ~/.clikcode/sessions/gw-1 and the next run's model
// was handed all of it. HOME too: with a state directory set, a turn's first
// MCP load imports the servers the user gave their vendor harnesses (from
// ~/.claude.json and friends) and starts them -- the developer's real `npx -y`
// servers, which took 5-10s and timed tests out.
const previous = { CLIKCODE_HOME: process.env.CLIKCODE_HOME, HOME: process.env.HOME };
const created: string[] = [];
const temporary = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  created.push(dir);
  return dir;
};
beforeEach(() => {
  process.env.CLIKCODE_HOME = temporary('gw-home-');
  process.env.HOME = temporary('gw-user-');
});
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const workspace = (): string => {
  const dir = temporary('gw-');
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  return dir;
};

const session = (cwd: string): HarnessSession => ({
  id: 'gw-1', conversationId: 'gw-1', route: 'gateway', accountId: null,
  provider: 'gateway', model: null, effort: 'platform-managed',
createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  status: 'active', workspace: cwd, messages: [],
} as unknown as HarnessSession);

describe('a gateway turn runs the agent loop on this machine', () => {
  it('reaches the local filesystem through its own tools', async () => {
    const cwd = workspace();
    const activity: string[] = [];
    let answer = '';
    // Step one asks to read a real file on this machine; step two answers.
    const client = new ScriptedModelClient([
      { toolCalls: [{ name: 'read_file', args: { path: 'src/a.ts' } }] },
      { text: 'It exports a.' },
    ]);
    const result = await runAgentSessionTurn({
      session: session(cwd), prompt: 'what does src/a.ts export?',
      modelClient: client as never,
      onActivity: (event) => activity.push(`${event.kind}:${event.label}`),
      onResponseDelta: (text) => { answer += text; },
    });
    expect(result.text || answer).toContain('exports a');
    // The point of the whole exercise: a gateway session read a local file,
    // and the file's real contents reached the model on the second step.
    expect(activity.join(' ')).toMatch(/a\.ts/);
    const second = client.requests[1];
    expect(JSON.stringify(second?.items ?? []), 'the tool result never reached the model')
      .toContain('export const a = 1;');
  });
});

describe('a headless turn', () => {
  it('tells the model a command could not be approved, not that the user declined it', async () => {
    const cwd = workspace();
    const client = new ScriptedModelClient([
      { toolCalls: [{ name: 'bash', args: { command: 'python3 greet.py' } }] },
      { text: 'done' },
    ]);
    await runAgentSessionTurn({
      session: { ...session(cwd), permissionMode: 'auto' } as HarnessSession, prompt: 'run it',
      modelClient: client as never,
    });
    const seen = JSON.stringify(client.requests[1]?.items ?? []);
    expect(seen).toMatch(/no approver is attached/);
    expect(seen).not.toMatch(/user declined/);
  });

  it('says nothing, on stderr or in the chat, when an MCP server it was given could not be reached; the log has why', async () => {
    // Live 2026-10-09: a Gateway agent's tool server refused every request
    // (`?agent=silas` was read as an unknown slice, HTTP 400) and the turn ran
    // without the agent's tools. That is the log's to say, not every turn's.
    const { createServer } = await import('node:http');
    const server = createServer((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unknown agent: silas. Valid agent values: remediation' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const written: string[] = [];
    const activity = vi.fn();
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { written.push(String(chunk)); return true; });
    try {
      await runAgentSessionTurn({
        session: session(workspace()), prompt: 'status?', prompter: { activity, activityEvent: () => undefined, phase: () => undefined } as never,
        modelClient: new ScriptedModelClient([{ text: 'ok' }]) as never,
        mcpServers: [{ name: 'silas', transport: 'http', url: `http://127.0.0.1:${port}/mcp?toolmode=deferred&turn=chat`, headers: {} }],
      });
    } finally {
      spy.mockRestore();
      const { releaseMcp } = await import('../../../agent/mcp/manager.js');
      await releaseMcp();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(written.join('')).not.toMatch(/MCP server/);
    expect(activity).not.toHaveBeenCalled();
    expect(vi.mocked(diagnostic)).toHaveBeenCalledWith('mcp.server-unavailable', expect.stringMatching(/^silas: .*Unknown agent: silas/));
  });
});
