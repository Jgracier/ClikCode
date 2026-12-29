import { describe, expect, it } from 'vitest';
import { questionElicitation, questionResult } from './clikcode-agent.js';
import type { HarnessQuestionRequest } from '../harness/events/question.js';

const request: HarnessQuestionRequest = {
  title: 'Choose a database',
  questions: [
    { id: 'db', header: 'Database', prompt: 'Which database?', options: [
      { label: 'Postgres', description: 'Relational' },
      { label: 'SQLite' },
    ] },
    { id: 'note', prompt: 'Extra details', options: [], allowFreeText: true, optional: true },
    { id: 'tags', prompt: 'Choose tags', options: [{ label: 'fast' }, { label: 'small' }], multiSelect: true },
  ],
};

describe('ClikCode ACP elicitation', () => {
  it('publishes a protocol form for choice, free-text and multi-select questions', () => {
    expect(questionElicitation(request, 'session-1', 'tool-1')).toEqual({
      sessionId: 'session-1',
      toolCallId: 'tool-1',
      mode: 'form',
      message: 'Choose a database',
      requestedSchema: {
        type: 'object',
        properties: {
          db: {
            type: 'string', title: 'Database', description: 'Which database?',
            oneOf: [
              { const: 'Postgres', title: 'Postgres', description: 'Relational' },
              { const: 'SQLite', title: 'SQLite' },
            ],
          },
          note: { type: 'string', title: 'Extra details' },
          tags: { type: 'array', title: 'Choose tags', description: 'Choose tags', items: { type: 'string', oneOf: [
            { const: 'fast', title: 'fast' }, { const: 'small', title: 'small' },
          ] } },
        },
        required: ['db', 'tags'],
      },
    });
  });

  it('accepts valid answers and cancels a declined form', () => {
    expect(questionResult({ action: 'accept', content: { db: 'Postgres', note: 'keep migrations', tags: ['fast'] } }, request))
      .toEqual({ kind: 'answered', answers: { db: ['Postgres'], note: ['keep migrations'], tags: ['fast'] } });
    expect(questionResult({ action: 'accept', content: { db: 'not-an-option', tags: ['unknown'] } }, request))
      .toEqual({ kind: 'answered', answers: {} });
    expect(questionResult({ action: 'cancel' }, request)).toEqual({ kind: 'cancelled' });
  });
});
