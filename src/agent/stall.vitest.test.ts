import { describe, expect, it } from 'vitest';
import { FAIL_STREAK_LIMIT, StallGuard, STALL_LIMIT } from './stall.js';

const fail = { failed: true, mayChangeState: false };
const failShell = { failed: true, mayChangeState: true, isShell: true };
const okRead = { failed: false, mayChangeState: false };
const okWrite = { failed: false, mayChangeState: true };

describe('StallGuard', () => {
  it(`flags a call that has failed ${STALL_LIMIT} times in a row with nothing changed`, () => {
    const guard = new StallGuard();
    expect(guard.record('read\0a', fail)).toBe(false);
    expect(guard.record('read\0a', fail)).toBe(false);
    expect(guard.record('read\0a', fail)).toBe(true);
  });

  it('counts each call (name and arguments) against itself only', () => {
    const guard = new StallGuard();
    for (let i = 0; i < STALL_LIMIT - 1; i++) { guard.record('read\0a', fail); guard.record('read\0b', fail); }
    expect(guard.record('read\0a', fail)).toBe(true);
    expect(new StallGuard().record('read\0b', fail)).toBe(false);
  });

  it('forgets every earlier failure when a write or command succeeds: edit, rerun, edit, rerun is the normal loop', () => {
    const guard = new StallGuard();
    for (let round = 0; round < 10; round++) {
      expect(guard.record('bash\0npm test', fail)).toBe(false);
      expect(guard.record('bash\0npm test', fail)).toBe(false);
      expect(guard.record('edit\0fix', okWrite)).toBe(false);
    }
  });

  it('forgets only its own failures when a read succeeds', () => {
    const guard = new StallGuard();
    guard.record('read\0a', fail); guard.record('read\0a', fail);
    guard.record('read\0b', fail); guard.record('read\0b', fail);
    expect(guard.record('read\0b', okRead)).toBe(false);
    expect(guard.record('read\0a', fail)).toBe(true);
    expect(guard.record('read\0b', fail)).toBe(false);
  });

  describe('recordStreak', () => {
    const readFail = { failed: true, mayChangeState: false, isShell: false };
    const editFail = { failed: true, mayChangeState: true, isShell: false };

    it(`flags ${FAIL_STREAK_LIMIT} failures in a row even when every call is different`, () => {
      const guard = new StallGuard();
      for (let i = 1; i < FAIL_STREAK_LIMIT; i++) expect(guard.recordStreak([readFail])).toBe(false);
      expect(guard.recordStreak([readFail])).toBe(true);
    });

    it('starts over after a successful write or command, but not after a successful read', () => {
      const guard = new StallGuard();
      for (let i = 0; i < FAIL_STREAK_LIMIT - 1; i++) guard.recordStreak([readFail]);
      expect(guard.recordStreak([{ failed: false, mayChangeState: false, isShell: false }])).toBe(false);
      expect(guard.recordStreak([readFail])).toBe(true);
      expect(guard.recordStreak([{ failed: false, mayChangeState: true, isShell: false }])).toBe(false);
      expect(guard.recordStreak([readFail])).toBe(false);
    });

    it('counts a failed shell command half, so a failing build the agent is fixing does not end the turn', () => {
      const guard = new StallGuard();
      // Half each: a run of failing shell commands alone takes twice as many to reach the limit.
      for (let i = 0; i < FAIL_STREAK_LIMIT * 2 - 2; i++) expect(guard.recordStreak([failShell])).toBe(false);
      expect(guard.recordStreak([editFail])).toBe(true);
      // And the same count of failed edits alone gets there much sooner.
      const edits = new StallGuard();
      for (let i = 1; i < FAIL_STREAK_LIMIT; i++) edits.recordStreak([editFail]);
      expect(edits.recordStreak([editFail])).toBe(true);
    });

    it('counts one step of several calls together', () => {
      const guard = new StallGuard();
      expect(guard.recordStreak([readFail, editFail, readFail, editFail, readFail, editFail])).toBe(false);
      expect(guard.recordStreak([readFail, editFail, readFail, editFail, readFail, editFail])).toBe(true);
    });
  });
});
