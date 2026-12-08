import type { Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SubAgentRow } from '../harness/subagent-read.js';
import { SUBAGENT_POLL_MS, SubagentFeed } from './subagent-feed.js';

vi.mock('../session/store/transcripts.js', () => ({ transcriptPosition: (messages: unknown[]) => ({ gen: 'g1', end: messages.length }) }));
import { BroadcastObserver } from './broadcast-observer.js';

type Sent = { parentId: string; from: number; rows: SubAgentRow[]; running: boolean };
const text = (value: string): SubAgentRow => ({ kind: 'text', text: value });

function feedWith(read: (id: string) => SubAgentRow[], watching = () => true) {
  const sent: Sent[] = [];
  const feed = new SubagentFeed({ read: async (id) => read(id), send: (event) => sent.push(event), watching });
  return { feed, sent };
}

afterEach(() => { vi.useRealTimers(); });

describe('what a running sub-agent says, pushed as it grows', () => {
  it('reads it the moment it starts, then says only the rows that differ, and says when it is over', async () => {
    vi.useFakeTimers();
    let rows: SubAgentRow[] = [{ kind: 'prompt', text: 'Audit one.ts' }];
    const { feed, sent } = feedWith(() => rows);
    feed.open('ag1');
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([{ type: 'subagent-rows', parentId: 'ag1', from: 0, rows: [{ kind: 'prompt', text: 'Audit one.ts' }], running: true }]);
    // Nothing changed: nothing is said.
    await vi.advanceTimersByTimeAsync(SUBAGENT_POLL_MS * 3);
    expect(sent).toHaveLength(1);
    // Its words grow, then a call: the first row is not sent again, the one that grew is.
    rows = [...rows, text('Looking')];
    await vi.advanceTimersByTimeAsync(SUBAGENT_POLL_MS);
    rows = [rows[0]!, text('Looking at it'), { kind: 'activity', event: { kind: 'tool-start', label: 'Read one.ts', id: 'k1' } }];
    await vi.advanceTimersByTimeAsync(SUBAGENT_POLL_MS);
    expect(sent.map((s) => [s.from, s.rows.length, s.running])).toEqual([[0, 1, true], [1, 1, true], [1, 2, true]]);
    // It ends: read once more, said once as the last.
    rows = [rows[0]!, text('Looking at it'), { kind: 'activity', event: { kind: 'tool-done', label: 'Read one.ts', id: 'k1' } }];
    await feed.close('ag1');
    expect(sent.at(-1)).toEqual({ type: 'subagent-rows', parentId: 'ag1', from: 2, rows: [rows[2]], running: false });
    // And not looked at again.
    const said = sent.length;
    await vi.advanceTimersByTimeAsync(SUBAGENT_POLL_MS * 4);
    expect(sent).toHaveLength(said);
  });

  it('follows several sub-agents that run together, each by its own call', async () => {
    vi.useFakeTimers();
    const held: Record<string, SubAgentRow[]> = { a: [text('one')], b: [text('two')] };
    const { feed, sent } = feedWith((id) => held[id]!);
    feed.open('a');
    feed.open('b');
    await vi.advanceTimersByTimeAsync(0);
    held.b = [text('two and more')];
    await vi.advanceTimersByTimeAsync(SUBAGENT_POLL_MS);
    expect(sent.map((s) => [s.parentId, s.rows.map((r) => (r as { text: string }).text)])).toEqual([['a', ['one']], ['b', ['two']], ['b', ['two and more']]]);
    await feed.closeAll();
    expect(sent.filter((s) => !s.running).map((s) => s.parentId).sort()).toEqual(['a', 'b']);
  });

  it('an end that comes while it is being read is read again, so the last words are not lost', async () => {
    let release: () => void = () => undefined;
    let reads = 0;
    let rows: SubAgentRow[] = [text('early')];
    const sent: Sent[] = [];
    const feed = new SubagentFeed({
      read: async () => { reads++; const mine = rows; if (reads === 1) await new Promise<void>((resolve) => { release = resolve; }); return mine; },
      send: (event) => sent.push(event),
      watching: () => true,
    });
    feed.open('ag');
    rows = [text('early'), text('late words')];
    const closing = feed.close('ag');
    release();
    await closing;
    await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ running: false, rows: expect.arrayContaining([text('late words')]) }));
  });

  it('reads nothing while no window is watching, and gives a window that starts to watch the rows whole', async () => {
    vi.useFakeTimers();
    let watched = false;
    let reads = 0;
    const { feed, sent } = feedWith(() => { reads++; return [text('words')]; }, () => watched);
    feed.open('ag');
    await vi.advanceTimersByTimeAsync(SUBAGENT_POLL_MS * 3);
    expect(reads).toBe(0);
    watched = true;
    feed.catchUp();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([{ type: 'subagent-rows', parentId: 'ag', from: 0, rows: [text('words')], running: true }]);
  });
});

function fakeWindow(): { socket: Socket; frames: Record<string, unknown>[] } {
  const frames: Record<string, unknown>[] = [];
  return { socket: { write: (frame: string) => { frames.push(JSON.parse(frame)); return true; } } as unknown as Socket, frames };
}

describe('the worker tells the windows that watch, and only those', () => {
  it('sends a sub-agent\'s rows to the window that asked, from the call that started it to its end', async () => {
    vi.useFakeTimers();
    const observer = new BroadcastObserver();
    let rows: SubAgentRow[] = [text('Looking')];
    observer.readSubagent = async () => rows;
    const watcher = fakeWindow();
    const bystander = fakeWindow();
    observer.attach(watcher.socket);
    observer.attach(bystander.socket);
    observer.watchSubagents(watcher.socket, true);
    observer.activityEvent({ kind: 'tool-start', id: 'ag1', label: 'Agent review', agent: true });
    await vi.advanceTimersByTimeAsync(0);
    rows = [text('Looking at it')];
    await vi.advanceTimersByTimeAsync(SUBAGENT_POLL_MS);
    observer.activityEvent({ kind: 'tool-done', id: 'ag1', label: 'Agent review', agent: true });
    await vi.advanceTimersByTimeAsync(0);
    const rowsEvents = (w: { frames: Record<string, unknown>[] }) => w.frames.filter((f) => f.type === 'subagent-rows');
    expect(rowsEvents(watcher).map((f) => [f.parentId, f.from, f.running])).toEqual([['ag1', 0, true], ['ag1', 0, true], ['ag1', 1, false]]);
    expect(rowsEvents(bystander)).toEqual([]);
    // A window that goes is not told.
    observer.detach(watcher.socket);
    observer.activityEvent({ kind: 'tool-start', id: 'ag2', label: 'Agent two', agent: true });
    await vi.advanceTimersByTimeAsync(SUBAGENT_POLL_MS * 2);
    expect(rowsEvents(watcher)).toHaveLength(3);
  });

  it('does not start reading for a call that is not a sub-agent, nor for a sub-agent\'s own calls', async () => {
    vi.useFakeTimers();
    const observer = new BroadcastObserver();
    const read = vi.fn(async () => [] as SubAgentRow[]);
    observer.readSubagent = read;
    const watcher = fakeWindow();
    observer.attach(watcher.socket);
    observer.watchSubagents(watcher.socket, true);
    observer.activityEvent({ kind: 'tool-start', id: 't1', label: '$ ls' });
    observer.activityEvent({ kind: 'tool-start', id: 'c1', label: 'Read a.ts', parentId: 'ag1' });
    await vi.advanceTimersByTimeAsync(SUBAGENT_POLL_MS * 2);
    expect(read).not.toHaveBeenCalled();
  });
});
