import { describe, expect, it } from 'vitest';
import { callToolAllowed, writableTools } from './decisions-writer.js';
import { defaultTools } from '../tools/registry.js';
import { LOAD_MCP_TOOLS } from '../mcp/deferred.js';
import { LOAD_TOOLS } from '../on-demand-tools.js';

describe('writableTools', () => {
  it('lets a writer name what the loaders load, and nothing that runs or sends', () => {
    const writable = writableTools([]);
    expect(writable(LOAD_MCP_TOOLS)).toBe(true);
    expect(writable(LOAD_TOOLS)).toBe(true);
    expect(writable('mcp__clikdeploy__search_tools')).toBe(true);
    expect(writable('mcp__clikdeploy__call_tool')).toBe(true);
    expect(writable('bash')).toBe(false); // unknown to this registry
    const known = writableTools(defaultTools());
    expect(known('bash')).toBe(true);
    expect(known('write_file')).toBe(true);
    expect(known('edit_file')).toBe(true);
  });

  it('runs only read-named platform tools through call_tool', () => {
    expect(callToolAllowed('mcp__clikdeploy__call_tool', { name: 'list_apps' })).toBe(true);
    expect(callToolAllowed('mcp__clikdeploy__call_tool', { name: 'apps_read' })).toBe(true);
    expect(callToolAllowed('mcp__clikdeploy__call_tool', { name: 'apps_manage' })).toBe(false);
    expect(callToolAllowed('mcp__clikdeploy__call_tool', { name: 'delete_app' })).toBe(false);
    expect(callToolAllowed('bash', { command: 'ls' })).toBe(true);
  });
});
