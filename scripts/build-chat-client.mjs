#!/usr/bin/env node
/** Builds packages/chat-client into packages/chat-client/dist: the chat model
 * as one dependency-free ES module (index.js) and its declarations (types/,
 * entered through index.d.ts), stamped with the commit they were built from.
 *
 * A client outside this repository (the ClikDeploy app) copies dist in whole.
 * `platform: neutral` is the check that it stays usable there: an import of
 * Node or VS Code anywhere in the model fails this build.
 *
 *   node scripts/build-chat-client.mjs [--presentation] [--out <directory>] */
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = join(repo, 'packages/chat-client');
const entry = process.argv.includes('--presentation') ? 'presentation' : 'index';
const dist = join(pkg, entry === 'presentation' ? 'dist/presentation-build' : 'dist');
const outFlag = process.argv.indexOf('--out');
const out = outFlag > 0 ? resolve(process.argv[outFlag + 1]) : undefined;

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });
await build({ entryPoints: [join(pkg, `${entry}.ts`)], bundle: true, format: 'esm', platform: 'neutral', target: 'es2020', outfile: join(dist, 'index.js'), logLevel: 'warning' });
execFileSync(process.execPath, [join(repo, 'node_modules/typescript/bin/tsc'), '-p', join(pkg, 'tsconfig.json'), '--outDir', join(dist, 'types')], { cwd: repo, stdio: 'inherit' });
writeFileSync(join(dist, 'index.d.ts'), `export * from './types/packages/chat-client/${entry}.js';\n`);
// tsc declares every file the entry compiles; keep only those the entry's declarations reach.
const types = join(dist, 'types');
const reached = new Set();
const visit = (file) => {
  if (reached.has(file)) return;
  reached.add(file);
  const emitted = readFileSync(file, 'utf8');
  const declaration = emitted.replace(/[ 	]+$/gm, '');
  if (declaration !== emitted) writeFileSync(file, declaration);
  for (const [, spec] of declaration.matchAll(/(?:from|import\()\s*['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const base = resolve(dirname(file), spec.replace(/\.js$/, ''));
    visit(existsSync(`${base}.d.ts`) ? `${base}.d.ts` : join(base, 'index.d.ts'));
  }
};
visit(join(types, `packages/chat-client/${entry}.d.ts`));
for (const entry of readdirSync(types, { recursive: true, withFileTypes: true })) {
  const file = join(entry.parentPath, entry.name);
  if (entry.isFile() && !reached.has(file)) rmSync(file);
}
for (const dir of readdirSync(types, { recursive: true }).map((path) => join(types, path)).reverse()) {
  if (statSync(dir).isDirectory() && readdirSync(dir).length === 0) rmSync(dir, { recursive: true });
}
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
const dirty = git('status', '--porcelain', '--', 'src', 'packages/vscode/src', 'packages/chat-client') !== '';
writeFileSync(join(dist, 'source.json'), `${JSON.stringify({ commit: git('rev-parse', 'HEAD'), dirty }, null, 2)}\n`);
if (out) {
  rmSync(out, { recursive: true, force: true });
  cpSync(dist, out, { recursive: true });
}
console.log(`chat client built${out ? ` -> ${out}` : ''}`);
