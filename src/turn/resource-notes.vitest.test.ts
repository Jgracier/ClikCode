import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll } from 'vitest';
import { describe, expect, it } from 'vitest';
import { holdResourceNote, stripResourceNotes, withMoveNote, withResourceNotes, withRoleNote, wrapResourceNote } from './resource-notes.js';
import { normalizeImportedTranscript } from './failover-prompt.js';
import { LiveTurnInputBroker } from './live-input.js';

const savedHome = process.env.CLIKCODE_HOME;
let testHome: string;
beforeAll(() => { testHome = mkdtempSync(join(tmpdir(), 'clikcode-resource-notes-')); process.env.CLIKCODE_HOME = testHome; });
afterAll(() => { if (savedHome === undefined) delete process.env.CLIKCODE_HOME; else process.env.CLIKCODE_HOME = savedHome; rmSync(testHome, { recursive: true, force: true }); });

describe('resource notes', () => {
  it('ride on the next turn once, ahead of its text', async () => {
    await holdResourceNote('s1', 'memory is tight');
    await holdResourceNote('s1', 'a command was stopped');
    expect(existsSync(join(testHome, 'resource-notes', 's1.json'))).toBe(true);
    const sent = withResourceNotes('s1', 'fix the bug');
    expect(sent).toBe(`${wrapResourceNote('memory is tight')}\n${wrapResourceNote('a command was stopped')}\n\nfix the bug`);
    expect(withResourceNotes('s1', 'next')).toBe('next');
    expect(existsSync(join(testHome, 'resource-notes', 's1.json'))).toBe(false);
    expect(withResourceNotes('other', 'untouched')).toBe('untouched');
  });

  it('keep only the latest spoken-turn note', async () => {
    await holdResourceNote('s-voice', '[spoken] first');
    await holdResourceNote('s-voice', '[spoken] second');
    expect(withResourceNotes('s-voice', 'hi')).toBe(`${wrapResourceNote('[spoken] second')}\n\nhi`);
  });

  it('keeps completion updates as bounded context instead of growing an event log', async () => {
    await holdResourceNote('s-completion', '[ClikCode] Chat finished: "Build" (chat-a) done: first result.');
    await holdResourceNote('s-completion', '[ClikCode] Chat finished: "Build" (chat-a) done: latest result.');
    await holdResourceNote('s-completion', '[ClikCode] Chat finished: "Deploy" (chat-b) blocked: waiting.');
    const sent = withResourceNotes('s-completion', 'what changed?');
    expect(sent).toContain('latest result');
    expect(sent).not.toContain('first result');
    expect(sent).toContain('waiting');
  });

  it('never go in front of a command prompt: /compact goes alone and the notes wait for the next turn', async () => {
    await holdResourceNote('cmd', 'Disk I/O is stalling the machine (8% full stall time).');
    expect(withResourceNotes('cmd', '/compact')).toBe('/compact');
    expect(withResourceNotes('cmd', '/review src')).toBe('/review src');
    expect(withResourceNotes('cmd', 'go on')).toContain('8% full stall time');
    expect(withMoveNote({ moveNote: 'moved here' }, '/compact')).toBe('/compact');
    expect(withMoveNote({ moveNote: 'moved here' }, 'go on')).toContain('moved here');
    expect(withResourceNotes('cmd', '/home/x is broken')).toBe('/home/x is broken');
  });

  it('keeps the latest pending warning of each kind but preserves stop notices', async () => {
    await holdResourceNote('coalesced', 'Disk I/O is stalling the machine (5% full stall time). Your `npm test` is issuing about 40 MiB/s.');
    await holdResourceNote('coalesced', 'ClikCode stopped `npm test` for disk I/O pressure.');
    await holdResourceNote('coalesced', 'Disk I/O is stalling the machine (20% full stall time). Your `npm test` is issuing about 40 MiB/s.');
    await holdResourceNote('coalesced', 'Memory is getting tight: 20 GB used.');
    await holdResourceNote('coalesced', 'Memory is getting tight: 25 GB used.');
    await holdResourceNote('coalesced', 'Disk is getting tight: 20 GB free.');
    await holdResourceNote('coalesced', 'Disk is almost full: 5 GB free.');
    const sent = withResourceNotes('coalesced', 'continue');
    expect(sent).not.toContain('5% full stall');
    expect(sent).not.toContain('20 GB used');
    expect(sent).not.toContain('20 GB free');
    for (const text of ['ClikCode stopped `npm test`', '20% full stall', '25 GB used', '5 GB free', 'continue']) expect(sent).toContain(text);
  });

  it('never reach the transcript: cut off a turn, a steered-in one dropped', async () => {
    await holdResourceNote('s2', 'memory is tight');
    const sent = withResourceNotes('s2', 'fix the bug');
    expect(stripResourceNotes(sent)).toBe('fix the bug');
    const imported = normalizeImportedTranscript([
      { role: 'user', content: sent },
      { role: 'assistant', content: 'on it' },
      { role: 'user', content: wrapResourceNote('vitest was stopped at 9 GB') },
      { role: 'user', content: 'a <clikcode_resource_note> mid-message is the user\'s own text' },
    ]);
    expect(imported.map((message) => message.content)).toEqual([
      'fix the bug', 'on it', 'a <clikcode_resource_note> mid-message is the user\'s own text',
    ]);
  });

  it('steer into a running turn through its port, as a note and never queued', async () => {
    const broker = new LiveTurnInputBroker();
    expect(await broker.steerNote('nothing running')).toBe(false);
    const seen: { text: string; kind?: string }[] = [];
    broker.setSteerPort({ offer: async (text, submission) => { seen.push({ text, kind: submission.kind }); return true; } });
    expect(await broker.steerNote('memory is tight')).toBe(true);
    expect(seen).toEqual([{ text: 'memory is tight', kind: 'note' }]);
    broker.setSteerPort({ offer: async () => { throw new Error('turn ended'); } });
    expect(await broker.steerNote('too late')).toBe(false);
    broker.setSteerPort({ offer: async () => false });
    expect(await broker.steerNote('not a moment')).toBe(false);
  });
});

describe('the role note', () => {
  it("leads every turn of a chat with roles, is read back off it, and leaves a regular chat's words alone", () => {
    expect(withRoleNote({}, 'hello')).toBe('hello');
    expect(withRoleNote({ roles: [] }, 'hello')).toBe('hello');
    const sent = withRoleNote({ roles: ['orchestrator'] }, 'hello');
    expect(sent).toContain('Orchestrator role');
    expect(sent).toContain('message_conversation');
    expect(sent.endsWith('\n\nhello')).toBe(true);
    expect(stripResourceNotes(sent).trim()).toBe('hello');
    expect(withRoleNote({ roles: ['orchestrator'] }, '/compact')).toBe('/compact');
  });
});
