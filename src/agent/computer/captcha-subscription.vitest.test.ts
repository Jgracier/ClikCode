import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HarnessState } from '../../session/model.js';
import type { ModelClient } from '../model-client.js';
import { captchaRoutes, subscriptionVoters } from './captcha-subscription.js';

const models = { claude: ['claude-haiku-5-5', 'claude-sonnet-5-5'], codex: ['gpt-6-luna', 'gpt-6.1-terra'] };
let state: HarnessState;
vi.mock('../../session/state/read.js', () => ({ readState: async () => state }));
vi.mock('../../harness/accounts/model-catalog.js', () => ({ nativeModelCatalog: async (h: { command: string }) => ({ models: models[h.command as keyof typeof models] }) }));
let dir = '';
const priorPath = process.env.PATH;
const priorSession = process.env.CLIKCODE_SESSION_ID;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'native-voters-'));
  const bin = join(dir, 'bin'); await mkdir(bin);
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const model = args[args.indexOf(args.includes('-m') ? '-m' : '--model') + 1];
const questions = JSON.parse(args[args.includes('-m') ? args.length - 1 : args.indexOf('-p') + 1].split('\\n').slice(1).join('\\n'));
fs.appendFileSync(${JSON.stringify(join(dir, 'turns'))}, JSON.stringify({ model, questions: questions.length }) + '\\n');
const schema = args.includes('--output-schema') ? JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8')) : null;
if (args.includes('-m') && (!schema || schema.properties.answers.minItems !== questions.length || schema.properties.answers.maxItems !== questions.length)) throw new Error('Missing bounded batch response contract');
const answer = JSON.stringify({ answers: questions.map(q => ({ id: q.id, answer: 'yes' })) });
if (args.includes('-o')) fs.writeFileSync(args[args.indexOf('-o') + 1], answer); else process.stdout.write(answer);
`;
  for (const command of ['codex', 'claude']) { const file = join(bin, command); await writeFile(file, script); await chmod(file, 0o755); }
  process.env.PATH = `${bin}:${priorPath}`;
  process.env.CLIKCODE_SESSION_ID = 'chat-codex';
  const account = (id: string, provider: string, env: string) => ({ id, provider, label: id, status: 'ready', quotaState: 'available', authKind: 'vendor-cli', models: [], nativeProfile: { env, path: join(dir, id) } });
  state = { accounts: [account('codex', 'openai', 'CODEX_HOME'), account('claude', 'anthropic', 'CLAUDE_CONFIG_DIR')], sessions: [
    { id: 'chat-codex', route: 'local', nativeHarness: 'codex', accountId: 'codex', updatedAt: '2026-12-01', model: 'gpt-6.1-sol' },
    { id: 'chat-claude', route: 'local', nativeHarness: 'claude', accountId: 'claude', updatedAt: '2026-12-02' },
  ] } as unknown as HarnessState;
});
afterEach(async () => { process.env.PATH = priorPath; if (priorSession === undefined) delete process.env.CLIKCODE_SESSION_ID; else process.env.CLIKCODE_SESSION_ID = priorSession; await rm(dir, { recursive: true, force: true }); });

it('binds the available budget models to the initiating chat even when another is newer', async () => {
  expect((await captchaRoutes(state, 'chat-codex')).map(r => [r.harness, r.account.id, r.model, r.sessionId])).toEqual(models.codex.map(model => ['codex', 'codex', model, 'chat-codex']));
  expect((await captchaRoutes(state, 'chat-claude')).map(r => r.model)).toEqual(models.claude);
});
it('does not fall to another vendor or a different conversation when the bound subscription cannot run', async () => {
  state.accounts[0]!.status = 'needs_login';
  await expect(captchaRoutes(state, 'chat-codex')).rejects.toThrow(/no other signed-in codex/);
  await expect(captchaRoutes(state, 'missing')).rejects.toThrow(/no other chat/);
});
const request = (signal?: AbortSignal) => ({ system: 'Reply yes or no.', items: [{ type: 'text', role: 'user', text: 'Is this red?', images: [{ mimeType: 'image/png', data: 'eA==' }] }], tools: [], onTextDelta: () => undefined, ...(signal ? { signal } : {}) }) as unknown as Parameters<ModelClient['step']>[0];
it('batches a grid into two native model turns while keeping every vote independent', async () => {
  const voters = await subscriptionVoters();
  expect(voters.map(v => v.name)).toEqual(models.codex.map(model => `codex:${model}`));
  const results = await Promise.all(voters.flatMap(v => Array.from({ length: 9 }, () => v.client.step(request()))));
  expect(results.map(r => r.text)).toEqual(Array(18).fill('yes'));
  const turns = (await readFile(join(dir, 'turns'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  expect(turns).toHaveLength(2);
  expect(turns.map(t => t.questions)).toEqual([9, 9]);
});
it('never launches a native process for already cancelled votes', async () => {
  const [voter] = await subscriptionVoters();
  const stopped = new AbortController(); stopped.abort(new Error('cancelled'));
  await expect(voter!.client.step(request(stopped.signal))).rejects.toThrow('cancelled');
  await expect(readFile(join(dir, 'turns'))).rejects.toThrow();
});
