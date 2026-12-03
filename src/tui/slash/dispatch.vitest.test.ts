import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Conf from 'conf';
import { dispatchLine, type SlashHost } from './dispatch.js';
import { readState } from '../../session/state/read.js';
import { writeState } from '../../session/state/write.js';
import type { HarnessSession, HarnessState } from '../../session/model.js';

const chat = (overrides: Partial<HarnessSession> = {}): HarnessSession => ({
  id: 's1', conversationId: 's1', route: 'local', accountId: null, provider: 'anthropic', model: null, effort: 'medium',
  permissionMode: 'ask', messages: [{ role: 'user', content: 'hi' }],
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', status: 'active', ...overrides,
});
const stateWith = (...sessions: HarnessSession[]): HarnessState => ({
  sessions, accounts: [], invocations: [], providerSettings: {},
  globalSettings: { effort: 'medium', permissionMode: 'ask' },
} as unknown as HarnessState);

/** A screen that records what it was asked to show, and can pick nothing. */
function recordingHost(overrides: Partial<SlashHost> = {}): SlashHost & { panels: string[][] } {
  const panels: string[][] = [];
  return {
    panels,
    config: {} as Conf,
    prompter: { question: async () => '', close: () => undefined },
    canPick: false,
    panel: (kind, title) => { panels.push([kind, title]); },
    withBusy: (_label, work) => work(),
    ask: async () => '',
    redraw: async () => undefined,
    runTurn: async () => undefined,
    openConversationPicker: async (id) => ({ id }),
    editFile: async () => undefined,
    ...overrides,
  };
}

describe('one dispatch for every client', () => {
  const previousHome = process.env.CLIKCODE_HOME;
  let workspace: string;
  beforeEach(async () => {
    process.env.CLIKCODE_HOME = mkdtempSync(join(tmpdir(), 'cc-dispatch-'));
    workspace = mkdtempSync(join(tmpdir(), 'cc-dispatch-ws-'));
    await writeState(stateWith(chat({ workspace })));
  });
  afterEach(() => {
    if (previousHome === undefined) delete process.env.CLIKCODE_HOME;
    else process.env.CLIKCODE_HOME = previousHome;
  });

  it('sends a message as a turn, echoed', async () => {
    expect(await dispatchLine(recordingHost(), 's1', 'explain this')).toEqual({ prompt: 'explain this', echo: true });
  });

  it('attaches a file named on its own, and tells the host, with no line of its own', async () => {
    writeFileSync(join(workspace, 'shot.png'), 'png');
    const attached = vi.fn();
    const outcome = await dispatchLine(recordingHost({ attached }), 's1', join(workspace, 'shot.png'));
    expect(outcome).toEqual({});
    expect(attached).toHaveBeenCalledWith([join(workspace, 'shot.png')]);
    expect((await readState()).sessions[0]?.attachments).toEqual([join(workspace, 'shot.png')]);
  });

  it('relays /review to a tool that has its own, as a turn that is not shown as typed', async () => {
    await writeState(stateWith(chat({ workspace, nativeHarness: 'claude' })));
    expect(await dispatchLine(recordingHost(), 's1', '/review the parser')).toMatchObject({ prompt: '/review the parser', echo: false });
  });

  it('says /review is not available for a tool with none, and sends nothing', async () => {
    await writeState(stateWith(chat({ workspace, nativeHarness: 'aider', provider: 'aider' })));
    const host = recordingHost();
    await expect(dispatchLine(host, 's1', '/review')).rejects.toThrow(/not available for Aider/);
  });

  it('/compact sends the compaction as a turn; with nothing to compact it says so; /compact <tokens> sets the threshold', async () => {
    const messages = [{ role: 'user' as const, content: 'hi' }, { role: 'assistant' as const, content: 'Hello.' }];
    await writeState(stateWith(chat({ workspace, nativeHarness: 'aider', provider: 'aider', nativeSessionId: 'n1', messages })));
    const runTurn = vi.fn(async () => undefined);
    expect(await dispatchLine(recordingHost({ runTurn }), 's1', '/compact')).toEqual({});
    expect(runTurn).toHaveBeenCalledWith('s1', '/compact');
    await writeState(stateWith(chat({ workspace, nativeHarness: 'aider', provider: 'aider' })));
    expect(await dispatchLine(recordingHost({ runTurn }), 's1', '/compact')).toEqual({ notice: 'Nothing to compact yet.' });
    expect(await dispatchLine(recordingHost(), 's1', '/compact 120k')).toEqual({ notice: 'Compacts at 120k tokens.' });
    expect((await readState({ transcripts: [] })).globalSettings.compactAt).toBe(120_000);
    await expect(dispatchLine(recordingHost(), 's1', '/compact soon')).rejects.toThrow('usage: /compact [auto | off | tokens, such as 150k]');
    expect(await dispatchLine(recordingHost(), 's1', '/compact off')).toEqual({ notice: "Compaction is left to each vendor's own default." });
    expect((await readState({ transcripts: [] })).globalSettings.compactAt).toBeUndefined();
    expect((await dispatchLine(recordingHost(), 's1', '/compact auto')).notice).toContain('auto-tune');
    expect((await readState({ transcripts: [] })).globalSettings.compactAt).toBe('auto');
  });

  it('puts /capabilities in the host\'s panel', async () => {
    await writeState(stateWith(chat({ workspace, nativeHarness: 'claude' })));
    const host = recordingHost();
    await dispatchLine(host, 's1', '/capabilities');
    expect(host.panels.map(([kind]) => kind)).toEqual(['capabilities']);
  });

  it('walks /search where the host can, and lists the results where it cannot', async () => {
    await writeState(stateWith(chat({ workspace, messages: [{ role: 'user', content: 'the okapi migration plan' }] })));
    const browseSearch = vi.fn(async () => ({ id: 's1' }));
    expect(await dispatchLine(recordingHost({ browseSearch }), 's1', '/search okapi migration')).toEqual({ id: 's1' });
    expect(browseSearch).toHaveBeenCalledWith('okapi migration');
    const listing = recordingHost();
    await dispatchLine(listing, 's1', '/search okapi migration');
    expect(listing.panels).toEqual([['search', '"okapi migration" — 1 conversation']]);
    expect(await dispatchLine(recordingHost(), 's1', '/search quokka')).toEqual({ notice: 'No conversation mentions "quokka"' });
    await expect(dispatchLine(recordingHost(), 's1', '/search')).rejects.toThrow('usage: /search <words>');
  });

  it('lets the host answer a command first', async () => {
    const outcome = await dispatchLine(recordingHost({ intercept: (route) => (route.entry.name === 'new' ? { notice: 'use the board' } : undefined) }), 's1', '/new');
    expect(outcome).toEqual({ notice: 'use the board' });
  });

  it('refuses an unknown command, and a command needing a provider where nothing can be picked', async () => {
    await expect(dispatchLine(recordingHost(), 's1', '/definitely-not-a-command')).rejects.toThrow();
    await expect(dispatchLine(recordingHost(), 's1', '/login')).rejects.toThrow(/Choose a provider/);
  });

  it("lists ClikCode's own MCP servers under /mcp on its agent, with the ones needing sign-in", async () => {
    await writeState(stateWith(chat({ workspace, route: 'gateway' })));
    const home = process.env.CLIKCODE_HOME!;
    writeFileSync(join(home, 'mcp.json'), JSON.stringify({ mcpServers: {
      local: { command: 'echo' }, remote: { url: 'http://127.0.0.1:1/mcp' },
    } }));
    mkdirSync(join(home, 'mcp-oauth'), { recursive: true });
    writeFileSync(join(home, 'mcp-oauth', 'remote.json'), JSON.stringify({ server: 'http://127.0.0.1:1/mcp', needsSignIn: true }));
    const bodies: string[] = [];
    await dispatchLine(recordingHost({ panel: (_kind, _title, _body, plain) => { bodies.push(plain); } }), 's1', '/mcp');
    expect(bodies[0]).toMatch(/remote\s+http:\/\/127\.0\.0\.1:1\/mcp\s+needs sign-in/);
    expect(bodies[0]).toContain('/mcp login <name>');
    // A sign-in only where a screen can show it; a logout forgets the record.
    await expect(dispatchLine(recordingHost(), 's1', '/mcp login remote')).rejects.toThrow(/clikcode mcp login remote/);
    expect(await dispatchLine(recordingHost(), 's1', '/mcp logout remote')).toEqual({});
    expect(existsSync(join(home, 'mcp-oauth', 'remote.json'))).toBe(false);
  });

  it('runs /update as busy work on this machine, its steps as lines, and leaves a developer checkout alone', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'cc-dispatch-repo-'));
    mkdirSync(join(repo, '.git'));
    mkdirSync(join(repo, 'dist'));
    writeFileSync(join(repo, 'dist', 'cli.js'), '');
    const entry = process.argv[1];
    process.argv[1] = join(repo, 'dist', 'cli.js');
    try {
      const busy: string[] = [];
      const lines: string[] = [];
      const host = recordingHost({ withBusy: (label, work) => { busy.push(label); return work(); }, line: (text) => { lines.push(text); } });
      const outcome = await dispatchLine(host, 's1', '/update');
      expect(outcome.notice).toMatch(new RegExp(`developer checkout \\(${repo}\\); /update does not touch a checkout\\. To update it, run \`git pull && pnpm run install-local\` in ${repo}\\.$`));
      expect(busy).toEqual([expect.stringMatching(/^updating ClikCode on /)]);
      expect(outcome.prompt).toBeUndefined();
      await expect(dispatchLine(host, 's1', '/update main')).rejects.toThrow(/7 to 40 hex/);
    } finally { process.argv[1] = entry; }
  });
});
