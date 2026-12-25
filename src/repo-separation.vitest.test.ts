/** ClikCode is a public repository and a client of ClikDeploy's public API/CLI/tool surface. Nothing that is ClikDeploy's own -- its
 * production hosts and addresses, its internal ids, the operator's personal details -- may sit in a tracked file. The patterns are
 * assembled from pieces so this file does not contain what it forbids. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const j = (...parts: string[]): string => parts.join('');
const FORBIDDEN: Array<[string, RegExp]> = [
  ['a ClikDeploy production host name or SSH alias', new RegExp(j('clikdeploy', '-prod'))],
  ['the production server address', new RegExp(j('157', String.raw`\.173\.`))],
  ['the operator tailnet id', new RegExp(j('tail', '54ec51'))],
  ['the operator personal mailbox', new RegExp(j('gracier', 'digital@'), 'i')],
  ['the operator work mailbox', new RegExp(j('justin', String.raw`(\+[a-z]+)?@clikdeploy\.com`), 'i')],
  ['the platform agent-mail domain', new RegExp(j('agents', String.raw`\.clikdeploy\.com`), 'i')],
  ['an operator phone number', new RegExp(j(String.raw`\+1`, '(873|7192497)'))],
  ['an operator home path', new RegExp(j('/home/', 'justin', '-gracier'))],
  ['an internal ClikDeploy agent or user id', new RegExp(j('cm', '(xh0mzqw|wh2588)'))],
];
// Files that legitimately hold such a pattern: this test, and the one test whose expected value is a hash of a path.
const EXEMPT = new Set(['src/repo-separation.vitest.test.ts', 'src/session/discovery/vendors/session-directory-writers.vitest.test.ts']);

describe('the public repository carries nothing of ClikDeploy\'s own', () => {
  const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0')
    .filter(file => file && !EXEMPT.has(file) && !/\.(png|jpg|jpeg|gif|ico|wasm|gz|dylib|woff2?|tgz|lock)$/.test(file) && file !== 'pnpm-lock.yaml');
  it.each(FORBIDDEN)('has no tracked file with %s', (_label, pattern) => {
    const hits = tracked.filter(file => { try { return pattern.test(readFileSync(file, 'utf8')); } catch { return false; } });
    expect(hits).toEqual([]);
  });
  it('keeps no raw benchmark run output (it records the operator machine paths)', () => {
    expect(tracked.filter(file => /^bench\/harness\/results\/.*\.json$/.test(file))).toEqual([]);
  });
});
