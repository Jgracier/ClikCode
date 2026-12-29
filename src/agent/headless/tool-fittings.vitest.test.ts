import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkToolRule, computerToolNames, COMPUTER_TOOLS, filterRequest, filterResponse, toolAllowed } from './tool-fittings.js';
import { computerMcpHandler } from './computer-mcp.js';
import { agentArgs, systemPromptPlacement } from './run.js';
import { checkCaptchaVoters, gatewayVoterNames, parseVoterList } from '../computer/captcha-model.js';
import { computerTunable, setComputerTunable } from '../computer/settings.js';
import { registerComputerAbilities } from '../../cli/register-computer-ops.js';

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('tool rules', () => {
  it('serves everything with no rules, but an opt-in tool only when allowed', () => {
    expect(toolAllowed({}, 'github', 'get_issue')).toBe(true);
    expect(toolAllowed({}, 'clikcode', 'computer_use', true)).toBe(false);
    expect(computerToolNames({})).toEqual(['browser_use', 'account_use']);
    expect(computerToolNames({ allow: ['computer_use'] })).toEqual(['computer_use']);
    expect(computerToolNames({ allow: ['clikcode__*'] })).toEqual(['browser_use', 'account_use', 'computer_use']);
  });
  it('matches server__tool, the bare tool, mcp__server__tool, and a * suffix', () => {
    expect(toolAllowed({ allow: ['github__get_issue'] }, 'github', 'get_issue')).toBe(true);
    expect(toolAllowed({ allow: ['get_issue'] }, 'github', 'get_issue')).toBe(true);
    expect(toolAllowed({ allow: ['mcp__github__get_issue'] }, 'github', 'get_issue')).toBe(true);
    expect(toolAllowed({ allow: ['github__get_*'] }, 'github', 'get_pr')).toBe(true);
    expect(toolAllowed({ allow: ['github__get_*'] }, 'github', 'create_pr')).toBe(false);
    expect(toolAllowed({ allow: ['github__get_issue'] }, 'gitlab', 'get_issue')).toBe(false);
    expect(toolAllowed({ allow: ['*'] }, 'any', 'thing')).toBe(true);
  });
  it('deny wins over allow', () => {
    expect(toolAllowed({ allow: ['github__*'], deny: ['github__delete_*'] }, 'github', 'delete_repo')).toBe(false);
    expect(toolAllowed({ allow: ['github__*'], deny: ['github__delete_*'] }, 'github', 'get_repo')).toBe(true);
    expect(toolAllowed({ deny: ['account_use'] }, 'clikcode', 'account_use')).toBe(false);
    expect(computerToolNames({ allow: ['*'], deny: ['computer_use', 'account_use'] })).toEqual(['browser_use']);
  });
  it('refuses a rule that cannot name a tool', () => {
    expect(checkToolRule(' browser_use ', 'allow-tool')).toBe('browser_use');
    for (const bad of ['', 'a*b', 'has space', 'x;y']) expect(() => checkToolRule(bad, 'allow-tool')).toThrow(/--allow-tool/);
  });
  it('the filter hides tools from the list and refuses calls to them', () => {
    const spec = { server: 'github', command: 'x', allow: ['github__*'], deny: ['delete_repo'] };
    const listing = new Set<unknown>();
    expect(filterRequest(spec, { id: 1, method: 'tools/list' }, listing)).toBeUndefined();
    expect(filterResponse(spec, { id: 1, result: { tools: [{ name: 'get_repo' }, { name: 'delete_repo' }] } }, listing)).toEqual({ id: 1, result: { tools: [{ name: 'get_repo' }] } });
    expect(filterRequest(spec, { id: 2, method: 'tools/call', params: { name: 'delete_repo' } }, listing)).toMatchObject({ id: 2, error: { message: expect.stringContaining('not allowed') } });
    expect(filterRequest(spec, { id: 3, method: 'tools/call', params: { name: 'get_repo' } }, listing)).toBeUndefined();
    // Other responses pass untouched.
    const other = { id: 3, result: { tools: [{ name: 'delete_repo' }] } };
    expect(filterResponse(spec, other, listing)).toBe(other);
  });
});

describe('computer mcp honors the rules', () => {
  const fake = (name: string) => ({ name, description: name, parameters: {}, run: async () => ({ output: name }) }) as never;
  const tools = [fake('browser_use'), fake('account_use'), fake('computer_use')];
  const list = async (options: { allow?: string[]; deny?: string[] }) => ((await computerMcpHandler({ tab: 't', maxCalls: 5, tools, activity: '', ...options })({ jsonrpc: '2.0', id: 1, method: 'tools/list' })) as { result: { tools: Array<{ name: string }> } }).result.tools.map(t => t.name);
  it('lists only the tools served, and refuses a call to another', async () => {
    expect(await list({})).toEqual(['browser_use', 'account_use']);
    expect(await list({ deny: ['account_use'] })).toEqual(['browser_use']);
    expect(await list({ allow: ['computer_use', 'browser_use'] })).toEqual(['browser_use', 'computer_use']);
    const reply = await computerMcpHandler({ tab: 't', maxCalls: 5, tools, activity: '', deny: ['account_use'] })({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'account_use', arguments: {} } });
    expect(reply).toMatchObject({ error: { message: expect.stringContaining('not allowed') } });
  });
  it('will not serve the desktop beside blocked addresses', () => {
    expect(() => computerMcpHandler({ tab: 't', maxCalls: 5, tools, allow: ['computer_use'], blockUrls: ['x'] })).toThrow(/block-url/);
  });
  it('computer tools --json lists name, one line and default', async () => {
    const { computerTools } = await import('../../commands/computer-ops.js');
    const out: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(chunk => { out.push(String(chunk)); return true; });
    await computerTools({ json: true });
    const parsed = JSON.parse(out.join('')) as Array<{ name: string; description: string; default: boolean }>;
    expect(parsed.map(t => t.name)).toEqual(COMPUTER_TOOLS.map(t => t.name));
    expect(parsed.every(t => typeof t.description === 'string' && !t.description.includes('\n') && typeof t.default === 'boolean')).toBe(true);
    expect(parsed.find(t => t.name === 'computer_use')?.default).toBe(false);
  });
});

describe('system prompt', () => {
  const base = { dir: '/tmp/d', config: '/tmp/d/mcp.json', final: '/tmp/d/final.txt', prompt: 'task', servers: {} };
  it('is Claude Code\'s --system-prompt and Codex\'s developer instructions, apart from the task', () => {
    const claude = agentArgs({ ...base, useCodex: false, systemPrompt: 'Be "brief".\nAlways.' });
    expect(claude[claude.indexOf('--system-prompt') + 1]).toBe('Be "brief".\nAlways.');
    expect(claude[claude.indexOf('-p') + 1]).toBe('task');
    const codex = agentArgs({ ...base, useCodex: true, systemPrompt: 'Be "brief".\nAlways.' });
    expect(codex).toContain('developer_instructions="Be \\"brief\\".\\nAlways."');
    expect(codex.at(-1)).toBe('task');
    expect(agentArgs({ ...base, useCodex: false })).not.toContain('--system-prompt');
    expect(agentArgs({ ...base, useCodex: true }).join(' ')).not.toContain('developer_instructions');
  });
  it('goes ahead of the task for a harness with no system prompt', () => {
    expect(systemPromptPlacement('claude', 's')).toEqual({ via: 'system' });
    expect(systemPromptPlacement('codex', 's')).toEqual({ via: 'developer' });
    expect(systemPromptPlacement('opencode', 's')).toEqual({ via: 'prompt', prompt: '<instructions>\ns\n</instructions>' });
  });
});

describe('captcha voters option', () => {
  it('parses a list, none, and refuses names that cannot be models', () => {
    expect(parseVoterList('a, b ,a')).toEqual(['a', 'b']);
    expect(parseVoterList('none')).toEqual([]);
    expect(() => parseVoterList('good,bad name')).toThrow(/"bad name"/);
  });
  it('the option (env) wins over the setting when the catalog is unavailable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'voters-'));
    vi.stubEnv('CLIKCODE_CAPTCHA_GATEWAY_VOTERS', undefined as unknown as string);
    delete process.env.CLIKCODE_CAPTCHA_GATEWAY_VOTERS;
    const catalog = await import('../../gateway/models.js');
    vi.spyOn(catalog, 'gatewayModels').mockRejectedValue(new Error('catalog unavailable'));
    expect(await gatewayVoterNames(dir)).toEqual({ names: [], from: 'default' });
    expect(await setComputerTunable(dir, 'captchaVoters', 'm1,m2')).toBe('m1,m2');
    expect(await computerTunable(dir, 'captchaVoters')).toBe('m1,m2');
    expect(await gatewayVoterNames(dir)).toEqual({ names: ['m1', 'm2'], from: 'setting' });
    vi.stubEnv('CLIKCODE_CAPTCHA_GATEWAY_VOTERS', 'm3');
    expect(await gatewayVoterNames(dir)).toEqual({ names: ['m3'], from: 'option' });
    vi.stubEnv('CLIKCODE_CAPTCHA_GATEWAY_VOTERS', '');
    expect((await gatewayVoterNames(dir)).names).toEqual([]);
    await expect(setComputerTunable(dir, 'captchaVoters', 'x y')).rejects.toThrow(/captchaVoters/);
    expect(await setComputerTunable(dir, 'captchaVoters', 'none')).toBe('none');
    expect(JSON.parse(await readFile(join(dir, 'computer', 'settings.json'), 'utf8')).tunables.captchaVoters).toBe('none');
  });
  it('computer mcp --captcha-voters sets what the solver reads, over the env', async () => {
    vi.stubEnv('CLIKCODE_CAPTCHA_GATEWAY_VOTERS', 'from-env');
    const ops = await import('../../commands/computer-ops.js');
    const serve = await import('./computer-mcp.js');
    vi.spyOn(serve, 'serveComputerMcp').mockResolvedValue();
    const gateway = await import('../../gateway/models.js');
    vi.spyOn(gateway, 'gatewayModels').mockResolvedValue({ models: [{ id: 'listed-a' }] } as never);
    const errors: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { errors.push(String(chunk)); return true; });
    await ops.computerMcp({ tab: 't', captchaVoters: 'listed-a,unknown-b' }, new AbortController().signal);
    expect(process.env.CLIKCODE_CAPTCHA_GATEWAY_VOTERS).toBe('listed-a');
    expect(errors.join('')).toContain('unknown-b left out');
    await ops.computerMcp({ tab: 't', captchaVoters: 'none' }, new AbortController().signal);
    expect(process.env.CLIKCODE_CAPTCHA_GATEWAY_VOTERS).toBe('');
  });
  it('reports models the Gateway does not list, and seats none with no Gateway', async () => {
    expect(await checkCaptchaVoters(['qwen4-max', 'gpt_4.1-mini', 'nope'], async () => [{ id: 'qwen4-max' }, { id: 'gpt-4.1-mini' }]))
      .toEqual({ seated: ['qwen4-max', 'gpt-4.1-mini'], unavailable: [{ name: 'nope', why: 'not listed by the Gateway' }] });
    expect(await checkCaptchaVoters(['a'], async () => { throw new Error('ClikDeploy Gateway is not connected; run x'); }))
      .toEqual({ seated: [], unavailable: [{ name: 'a', why: 'ClikDeploy Gateway is not connected' }] });
    expect(await checkCaptchaVoters(['a'], async () => { throw new Error('timeout'); })).toEqual({ seated: ['a'], unavailable: [], unchecked: true });
  });
});

describe('flag parsing', () => {
  it('agent run and computer mcp take the new options', async () => {
    const ops = await import('../../commands/computer-ops.js');
    const run = vi.spyOn(ops, 'agentRun').mockResolvedValue();
    const mcp = vi.spyOn(ops, 'computerMcp').mockResolvedValue();
    const make = () => { const program = new Command().exitOverride(); registerComputerAbilities(program, program.command('computer')); return program; };
    await make().parseAsync(['node', 'x', 'agent', 'run', '--prompt-file', 'p', '--system-prompt-file', 's', '--allow-tool', 'browser_use', '--allow-tool', 'gh__get_*', '--deny-tool', 'account_use', '--captcha-voters', 'a,b'], { from: 'node' });
    expect(run.mock.calls[0]![0]).toMatchObject({ promptFile: 'p', systemPromptFile: 's', allowTool: ['browser_use', 'gh__get_*'], denyTool: ['account_use'], captchaVoters: 'a,b' });
    vi.spyOn(await import('../../cli/stop-signal.js'), 'serveThenExit').mockImplementation((async (serve: (signal: AbortSignal) => Promise<void>) => serve(new AbortController().signal)) as never);
    await make().parseAsync(['node', 'x', 'computer', 'mcp', '--tab', 't', '--allow-tool', 'computer_use', '--deny-tool', 'x*', '--captcha-voters', 'none'], { from: 'node' });
    expect(mcp.mock.calls[0]![0]).toMatchObject({ tab: 't', allowTool: ['computer_use'], denyTool: ['x*'], captchaVoters: 'none' });
  });
});
