import { describe, expect, it } from 'vitest';
import { BackgroundAgents } from './background-agents.js';
import { TurnFinishedError } from './tool-contract.js';

function running(steer: (text: string) => Promise<void>) {
  const agents = new BackgroundAgents();
  let release!: () => void;
  const id = agents.start('worker', async (onSteerReady) => {
    onSteerReady(steer);
    await new Promise<void>((resolve) => { release = resolve; });
    return { output: 'done' };
  });
  return { agents, id, release: () => release() };
}

describe('agent_send', () => {
  it('says finished only when the turn was over', async () => {
    const { agents, id, release } = running(async () => { throw new TurnFinishedError(); });
    expect((await agents.send(id, 'hi')).output).toMatch(/has just finished/);
    release();
  });
  it('says what failed when the message could not be delivered, and does not call a running agent finished', async () => {
    const { agents, id, release } = running(async () => { throw new Error('socket closed'); });
    const result = await agents.send(id, 'hi');
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/still running but did not get the message: socket closed/);
    expect(result.output).not.toMatch(/has just finished/);
    release();
  });
});
