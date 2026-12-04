import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { catalogTurn } from './catalog-turn.js';
vi.mock('../../runtime/lazy-bridge.js', async original => ({
  ...await original<typeof import('../../runtime/lazy-bridge.js')>(),
  localHarnessForCommand: () => ({ command: 'fixture', displayName: 'Fixture', acp: {} }),
  harnessAcpLaunch: () => ({ binary: process.execPath, modeArgv: ['-e', agent], optionArgv: [], env: {}, optionPlacement: 'after' }),
}));
const agent = `
const fs = require('node:fs');
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.method === 'initialize') send({ id:m.id,result:{ protocolVersion:1,agentCapabilities:{} } });
 else if (m.method === 'session/new') {
  fs.writeFileSync('servers.json',JSON.stringify(m.params.mcpServers));
  send({id:m.id,result:{sessionId:'fixture',models:{currentModelId:'budget',availableModels:[{modelId:'budget',name:'Budget'}]}}});
 } else if (m.method === 'session/prompt') {
  send({method:'session/update',params:{sessionId:'fixture',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'worked'}}}});
  send({id:m.id,result:{stopReason:'end_turn'}});
 }
});`;
it('runs an additional harness through ACP with only the task servers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'catalog-helper-'));
  try {
    expect(await catalogTurn({ harness: 'fixture', model: 'budget', prompt: 'work', dir, environment: { HOME: dir, CLIKCODE_HOME: dir },
      servers: { task: { command: 'fixture-server', args: ['task'], env: { TASK: 'one' } } }, signal: AbortSignal.timeout(5000) })).toBe('worked');
    expect(JSON.parse(await readFile(join(dir, 'servers.json'), 'utf8'))).toEqual([{ name: 'task', command: 'fixture-server', args: ['task'], env: [{ name: 'TASK', value: 'one' }] }]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
