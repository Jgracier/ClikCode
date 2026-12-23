import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeCatalogFile, claudeModelAliases, claudeModelLabel, claudeModelTable, parseClaudeCatalogConfig } from './claude-models.js';

/** The shape of the catalog's cc config, as Claude Code 2.1.357 keeps it (cache/model-catalog). */
const CONFIG = {
  id: 'cc',
  models: [
    { id: 'claude-opus-5-5', name: 'Opus 5.5', section: 'main' },
    { id: 'claude-fable-5-2', name: 'Fable 5.2', section: 'main' },
    { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', section: 'main' },
    { id: 'claude-haiku-5-5', name: 'Haiku 5.5', section: 'main' },
    { id: 'claude-opus-5', name: 'Opus 5', section: 'overflow' },
  ],
  provider_alias_targets: {
    fable: { default: 'claude-fable-5-2', per_provider: {} }, haiku: { default: 'claude-haiku-5-5' },
    opus: { default: 'claude-opus-5-5', per_provider: {} }, sonnet: { default: 'claude-sonnet-5-5' },
  },
};

describe("Claude Code's own model catalog", () => {
  it('reads what each alias resolves to, in the order the catalog lists the models', () => {
    const table = parseClaudeCatalogConfig(CONFIG)!;
    expect(table.aliases).toEqual({ opus: 'claude-opus-5-5', fable: 'claude-fable-5-2', sonnet: 'claude-sonnet-5-5', haiku: 'claude-haiku-5-5' });
    expect(claudeModelAliases(table)).toEqual(['opus', 'fable', 'sonnet', 'haiku']);
    expect(claudeModelAliases(undefined)).toEqual([]);
  });

  it('names a model the way Claude Code names it, never an older one of the family', () => {
    const table = parseClaudeCatalogConfig(CONFIG)!;
    expect(table.displayNames[table.aliases.opus!]).toBe('Opus 5.5');
    expect(table.displayNames['claude-opus-5']).toBe('Opus 5');
  });

  it('finds nothing in a config with no alias targets', () => {
    expect(parseClaudeCatalogConfig({ models: [] })).toBeUndefined();
    expect(claudeCatalogFile({ version: 2 })).toBeUndefined();
  });

  it('reads the config from the served copy and from the published document', () => {
    expect(claudeCatalogFile({ fetchedAt: 5, catalog: { surface: 'cc', config: CONFIG } })).toEqual({ config: CONFIG, fetchedAt: 5, served: true });
    expect(claudeCatalogFile({ fetchedAt: 9, document: { surfaces: { cc: { model_selector_config: [CONFIG] } } } })).toEqual({ config: CONFIG, fetchedAt: 9, served: false });
  });

  it('takes the served copy over the published one, the newest of each, and labels from what it read', async () => {
    const root = await mkdtemp(join(tmpdir(), 'cc-claude-catalog-'));
    try {
      const directory = join(root, 'cache', 'model-catalog');
      await mkdir(directory, { recursive: true });
      const renamed = (config: typeof CONFIG, opus: string) => ({ ...config, models: config.models.map((model) => (model.id === 'claude-opus-5-5' ? { ...model, name: opus } : model)) });
      await writeFile(join(directory, 'published-abc.json'), JSON.stringify({ fetchedAt: 30, document: { surfaces: { cc: { model_selector_config: [renamed(CONFIG, 'Published')] } } } }));
      await writeFile(join(directory, 'u-o-cc.json'), JSON.stringify({ fetchedAt: 10, catalog: { config: renamed(CONFIG, 'Served old') } }));
      await writeFile(join(directory, 'u2-o-cc.json'), JSON.stringify({ fetchedAt: 20, catalog: { config: renamed(CONFIG, 'Served new') } }));
      await writeFile(join(directory, 'u-o-cc.badges.json'), JSON.stringify({ fetchedAt: 99, catalog: { config: { models: [] } } }));
      expect((await claudeModelTable(root))?.displayNames['claude-opus-5-5']).toBe('Served new');
      expect(claudeModelLabel('opus')).toBe('Served new');
      expect(await claudeModelTable(join(root, 'nowhere'))).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

/** Against this machine's own Claude Code catalog, when there is one: the proof
 * that this reads a real catalog rather than a fixture shaped like one. */
const configDir = process.env.CLAUDE_CONFIG_DIR?.trim() || join(homedir(), '.claude');
describe.runIf(existsSync(join(configDir, 'cache', 'model-catalog')))("this machine's Claude Code catalog", () => {
  it('yields a table whose aliases all have names', async () => {
    const table = await claudeModelTable(configDir);
    expect(table).toBeDefined();
    for (const alias of ['opus', 'sonnet', 'haiku']) {
      expect(table!.aliases[alias], alias).toMatch(/^claude-/);
      expect(claudeModelLabel(alias), alias).toMatch(new RegExp(`^${alias}`, 'i'));
    }
  });
});
