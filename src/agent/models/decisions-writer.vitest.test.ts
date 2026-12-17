import { describe, expect, it } from 'vitest';
import { writableTools } from './decisions-writer.js';
import { LOAD_MCP_TOOLS } from '../mcp/deferred.js';
import { LOAD_TOOLS } from '../on-demand-tools.js';

describe('writableTools', () => {
  it('lets a writer name what the loaders load, and nothing that runs or sends', () => {
    const writable = writableTools([]);
    expect(writable(LOAD_MCP_TOOLS)).toBe(true);
    expect(writable(LOAD_TOOLS)).toBe(true);
    expect(writable('mcp__clikdeploy__search_tools')).toBe(true);
    expect(writable('mcp__clikdeploy__call_tool')).toBe(false);
    expect(writable('bash')).toBe(false);
  });
});
