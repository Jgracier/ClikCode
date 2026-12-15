import { describe, expect, it } from 'vitest';
import { defineTool, type ToolDefinition } from './tool-contract.js';
import { exposeSpecialists } from './on-demand-tools.js';
const tool = (name: string): ToolDefinition => defineTool<Record<string, never>>({ name, class: 'read', description: `${name} does a thing.`, parameters: { type: 'object', properties: {} }, label: () => name, run: async () => ({ output: '' }) });
describe('exposeSpecialists', () => {
  it("does not enumerate the deferred tools in load_tools' description", () => {
    const { all } = exposeSpecialists([tool('bash'), tool('browser_navigate'), tool('brain_search')]);
    const loader = all.find((t) => t.name === 'load_tools')!;
    expect(loader.description).not.toContain('browser_navigate');
    expect(loader.description).not.toContain('brain_search');
    expect(loader.description).toContain('tool search');
    // The names are still what it accepts, and it still says which are unknown.
    expect((loader.parameters as { properties: { tools: { items: { enum: string[] } } } }).properties.tools.items.enum.sort()).toEqual(['brain_search', 'browser_navigate']);
  });
});
