import { expect, it } from 'vitest';
import { gatewayCliEnvironment } from './gateway-cli.js';

it('sends the Gateway key and address, the feature tag, and the subsidized-only spend rule, and nothing of the parent\'s credentials', () => {
  const env = gatewayCliEnvironment({ baseUrl: 'https://gw.example', apiKey: 'gw-key' }, '/tmp/cfg', 'connector-agent', { PATH: '/bin', ANTHROPIC_API_KEY: 'parent-key', CLAUDE_CODE_OAUTH_TOKEN: 'parent-token' });
  expect(env.ANTHROPIC_BASE_URL).toBe('https://gw.example');
  expect(env.ANTHROPIC_AUTH_TOKEN).toBe('gw-key');
  expect(env.ANTHROPIC_CUSTOM_HEADERS?.split('\n')).toEqual(expect.arrayContaining(['x-clikdeploy-spend: subsidized', expect.stringMatching(/^x-tags: .*connector-agent/)]));
  expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
});

it('lets the Gateway use a paid source only when the run opts in with spend any', () => {
  const connection = { baseUrl: 'https://gw.example', apiKey: 'gw-key' };
  expect(gatewayCliEnvironment(connection, '/tmp/cfg', 'connector-agent', { PATH: '/bin' }, 'any').ANTHROPIC_CUSTOM_HEADERS?.split('\n')).toContain('x-clikdeploy-spend: any');
  expect(gatewayCliEnvironment(connection, '/tmp/cfg', 'connector-agent', { PATH: '/bin' }).ANTHROPIC_CUSTOM_HEADERS?.split('\n')).toContain('x-clikdeploy-spend: subsidized');
});

it('names the only providers that may serve the run, and none when the agent pins none', () => {
  const connection = { baseUrl: 'https://gw.example', apiKey: 'gw-key' };
  expect(gatewayCliEnvironment(connection, '/tmp/cfg', 'connector-agent', { PATH: '/bin' }, 'any', ['subq', 'openrouter']).ANTHROPIC_CUSTOM_HEADERS?.split('\n')).toContain('x-clikdeploy-providers: subq,openrouter');
  expect(gatewayCliEnvironment(connection, '/tmp/cfg', 'connector-agent', { PATH: '/bin' }).ANTHROPIC_CUSTOM_HEADERS).not.toContain('x-clikdeploy-providers');
});
