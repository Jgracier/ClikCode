import { describe, expect, it } from 'vitest';
import { recordedActivityEvent } from '../harness/protocol/activity-normalize.js';
import { maskSecretText, maskSecretValue, StreamMask } from './secret-mask.js';

// Made up, and built at run time so the source holds nothing a scanner would flag.
const HEX = '9f3ac1d27b'.repeat(4);
const WORDY = ['made', 'up', 'value', '0987'].join('');
const CD_KEY = ['cd', 'live', 'a1B2c3D4'.repeat(8)].join('_');

describe('maskSecretText', () => {
  it('masks the environment of a process, whatever its values look like', () => {
    const env = [`GITHUB_TOKEN=${WORDY}`, `DEPLOY_REGISTRY_PASSWORD=plainword`, `GIT_HOOK_SECRET=${HEX}`, `REGISTRY_PASSWORD_HASH=${WORDY}`, `DATABASE_URL=postgres://app:${WORDY}@db:5432/app`, 'NODE_ENV=production', 'CLIKDEPLOY_BUILD_SHA=9c4a6a61993ced7d65ea'];
    const out = maskSecretText(env.join('\n'));
    for (const value of [WORDY, 'plainword', HEX]) expect(out).not.toContain(value);
    expect(out).toContain('GITHUB_TOKEN=[secret]');
    expect(out).toContain('postgres://app:[secret]@db:5432/app');
    expect(out).toContain('NODE_ENV=production');
    expect(out).toContain('CLIKDEPLOY_BUILD_SHA=9c4a6a61993ced7d65ea');
    // docker inspect, and /proc/<pid>/environ.
    expect(maskSecretText(JSON.stringify({ Env: env }))).not.toContain(WORDY);
    expect(maskSecretText(env.join('\0'))).not.toContain(WORDY);
  });

  it('masks a key file, plain and as JSON inside JSON', () => {
    const file = JSON.stringify({ url: 'https://clikdeploy.example', key: CD_KEY });
    expect(maskSecretText(file)).toBe('{"url":"https://clikdeploy.example","key":"[secret]"}');
    expect(maskSecretText(JSON.stringify({ text: JSON.stringify({ client_secret: HEX }) }))).not.toContain(HEX);
    expect(maskSecretValue({ file: { content: file, lines: 1 } })).toEqual({ file: { content: '{"url":"https://clikdeploy.example","key":"[secret]"}', lines: 1 } });
    expect(maskSecretValue({ password: `${WORDY}Zz1` })).toEqual({ password: '[secret]' });
  });

  it('leaves source code as it is', () => {
    const code = [
      'const token = getToken(user);', 'token: tokenFor(user),', 'MAX_TOKENS=4096', 'apiKey: process.env.OPENAI_API_KEY,', 'const API_KEY = process.env.API_KEY ?? config.auth.key2;',
      'TOKEN=$(cat /run/token)', 'PASSWORD="$DB_PASSWORD"', 'export API_TOKEN=${API_TOKEN:-}', 'GITHUB_TOKEN=<your token>', 'TOKEN_TTL_MS=30000', 'CACHE_KEY=list:v2:users1', 'PWD=/home/me/project1',
      'secretRef: revoke_authorized_app_v2,', 'password: z.string().min(8)', 'commit 3c78a4725f0e9d1c2b3a4f5e6d7c8b9a0f1e2d3c', 'git clone https://x-access-token:$GITHUB_TOKEN@github.com/a/b',
      '"tokenizer": "cl100k_base"', 'tokens: 128000', 'sk-learn-pipeline', "import { hideKeyLikeText } from './secret-scrubber.js';", '--token-file /etc/clikdeploy/token1',
    ].join('\n');
    expect(maskSecretText(code)).toBe(code);
  });

  it('stays fast on a long line', () => {
    const at = Date.now();
    for (const line of ['a.b-'.repeat(250_000), 'A'.repeat(1_000_000), 'token '.repeat(150_000), 'http://a:'.repeat(50_000)]) maskSecretText(line);
    expect(Date.now() - at).toBeLessThan(3_000);
  });
});

describe('recordedActivityEvent', () => {
  it('keeps no credential from a tool call in the chat record', () => {
    const event = { kind: 'tool-done' as const, label: '$ cat .env', output: ['A=1', `DB_PASSWORD=${WORDY}`], diff: [{ path: '.env', hunks: [{ lines: [` DB_PASSWORD=${WORDY}`, '+A=2'] }] }] as never };
    const out = recordedActivityEvent(event);
    expect(JSON.stringify(out)).not.toContain(WORDY);
    expect(out.output).toEqual(['A=1', 'DB_PASSWORD=[secret]']);
    const plain = { kind: 'tool-done' as const, label: '$ ls', output: ['a.ts'] };
    expect(recordedActivityEvent(plain)).toMatchObject(plain);
  });
});

describe('StreamMask', () => {
  it('finds a secret cut in two by the read', () => {
    const mask = new StreamMask();
    const out = mask.push(`one\nGITHUB_TOKEN=${WORDY.slice(0, 5)}`) + mask.push(`${WORDY.slice(5)}\ntwo`) + mask.end();
    expect(out).toBe('one\nGITHUB_TOKEN=[secret]\ntwo');
  });

  it('shows a waiting line, and goes on from it', () => {
    const mask = new StreamMask();
    expect(mask.push('progress 10%')).toBe('');
    expect(mask.idle()).toBe('progress 10%');
    expect(mask.idle()).toBe('');
    expect(mask.push(' 100%\n')).toBe(' 100%\n');
  });

  it('holds a private key until it is whole', () => {
    const mask = new StreamMask();
    const word = ['PRIVATE', 'KEY'].join(' ');
    const out = mask.push(`before\n-----BEGIN ${word}-----\nAAAAB3Nz`) + mask.push('aC1yc2E\nBBBB') + mask.idle() + mask.push(`\n-----END ${word}-----\nafter\n`) + mask.end();
    expect(out).toBe('before\n[secret]\nafter\n');
  });
});
