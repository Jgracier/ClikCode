import { describe, expect, it } from 'vitest';
import { defineTool, type ToolDefinition } from './tool-contract.js';
import { CORE_TOOLS, exposeSpecialists } from './on-demand-tools.js';
import { defaultTools } from './tools/registry.js';
const tool = (name: string): ToolDefinition => defineTool<Record<string, never>>({ name, class: 'read', description: `${name} does a thing.`, parameters: { type: 'object', properties: {} }, label: () => name, run: async () => ({ output: '' }) });
describe('exposeSpecialists', () => {
  it('offers the sub-agent tools without a load_tools round trip', () => {
    expect(CORE_TOOLS.has('task')).toBe(true);
    expect(CORE_TOOLS.has('agent')).toBe(true);
    const first = exposeSpecialists(defaultTools()).advertised([]).map((t) => t.name);
    expect(first).toContain('task');
    expect(first).toContain('agent');
  });
  it("does not enumerate the deferred tools in load_tools' description", async () => {
    const { all } = exposeSpecialists([tool('bash'), tool('browser_navigate'), tool('brain_search')]);
    const loader = all.find((t) => t.name === 'load_tools')!;
    expect(loader.description).not.toContain('browser_navigate');
    expect(loader.description).not.toContain('brain_search');
    expect(loader.description).toContain('tool search');
    // Its schema names no fixed set: a tool loaded earlier in the turn is loadable too, and it says which are unknown.
    expect((loader.parameters as { properties: { tools: { items: Record<string, unknown> } } }).properties.tools.items).not.toHaveProperty('enum');
    expect(await loader.run({ tools: ['nope'] }, {} as never)).toMatchObject({ isError: true, output: expect.stringContaining('Unknown tools: nope') });
    expect(await loader.run({ tools: ['brain_search'] }, {} as never)).toMatchObject({ output: expect.stringContaining('Loaded brain_search') });
  });
});
