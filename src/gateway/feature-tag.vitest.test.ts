import { describe, expect, it } from 'vitest';
import { gatewayFeatureHeaders, sessionGatewayFeature } from './feature-tag.js';

describe('gateway feature tag', () => {
  it('names a session\'s own turns chat unless the launching process names its work', () => {
    expect(sessionGatewayFeature({})).toBe('chat');
    expect(sessionGatewayFeature({ CLIKCODE_GATEWAY_FEATURE: 'connector-agent' })).toBe('connector-agent');
    expect(sessionGatewayFeature({ CLIKCODE_GATEWAY_FEATURE: 'bad,name=x' })).toBe('chat');
    expect(gatewayFeatureHeaders('connector-agent')).toEqual({ 'x-tags': 'feature=connector-agent' });
  });
});
