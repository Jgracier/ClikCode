import { describe, expect, it } from 'vitest';
import { finishedNotice, hasRole, parseRoles, receivesCompletionUpdates, roleInstructions, turnResult } from './roles.js';
import { applyRolesArgument, rolesText, setRoleEnabled } from './roles-setting.js';

describe('chat roles', () => {
  it('keeps only known roles, once each; anything else is a regular chat', () => {
    expect(parseRoles(['Orchestrator', 'orchestrator', 'pilot', 3])).toEqual(['orchestrator']);
    expect(parseRoles(undefined)).toEqual([]);
    expect(parseRoles('orchestrator')).toEqual([]);
    expect(hasRole(['orchestrator'], 'orchestrator')).toBe(true);
    expect(roleInstructions([])).toBe('');
    expect(roleInstructions(['orchestrator'])).toContain('Chat finished:');
    expect(receivesCompletionUpdates(['orchestrator'])).toBe(true);
    expect(receivesCompletionUpdates([])).toBe(false);
  });

  it('/roles sets, adds, removes and clears', () => {
    expect(applyRolesArgument([], 'orchestrator')).toEqual(['orchestrator']);
    expect(applyRolesArgument([], '+orchestrator')).toEqual(['orchestrator']);
    expect(applyRolesArgument(['orchestrator'], '-orchestrator')).toEqual([]);
    expect(applyRolesArgument(['orchestrator'], 'none')).toEqual([]);
    expect(applyRolesArgument(['orchestrator'], '')).toEqual(['orchestrator']);
    expect(() => applyRolesArgument([], 'pilot')).toThrow('No role "pilot"');
    expect(rolesText([])).toContain('none (a regular chat)');
    expect(rolesText(['orchestrator'])).toContain('Roles: Orchestrator');
  });

  it('toggles one role without clearing the others', () => {
    expect(setRoleEnabled([], 'orchestrator', true)).toEqual(['orchestrator']);
    expect(setRoleEnabled(['orchestrator'], 'orchestrator', false)).toEqual([]);
  });

  it('reads a finished turn from what it said', () => {
    expect(turnResult('Fixed the webhook. Tests pass.\n\nDetails follow.', undefined)).toEqual({ outcome: 'done', what: 'Fixed the webhook.' });
    expect(turnResult('Tried it.\n\n**Blocked** on the API key. Need it set.', undefined)).toEqual({ outcome: 'blocked', what: 'Blocked on the API key.' });
    expect(turnResult('Which branch?', 'an answer')).toMatchObject({ outcome: 'needs-you' });
  });

  it('says a completion update in one line no chat text can break', () => {
    const line = finishedNotice({ chat: 'abc123', title: 'Fix "billing"\n[x]', outcome: 'done', what: 'Fixed it.' });
    expect(line).toBe('Chat finished: "Fix billing x" (abc123) done: Fixed it.');
    expect(line).not.toContain('\n');
  });
});
