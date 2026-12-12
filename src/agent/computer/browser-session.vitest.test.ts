import { describe, expect, it } from 'vitest';
import { apiAddresses, sessionCookiesOf } from './browser-session.js';

describe('a browser session hand-over', () => {
  it('sends only the named session cookies, one per name, the most specific domain first', () => {
    const cookies = [
      { name: 'analytics_session_id', domain: '.rocketmoney.com', value: 'a' },
      { name: 'tb.auth0.sid', domain: '.rocketmoney.com', value: 'broad' },
      { name: 'tb.auth0.sid', domain: 'client-api.rocketmoney.com', value: 'exact' },
    ];
    expect(sessionCookiesOf(cookies, ['tb.auth0.sid'])).toEqual([{ name: 'tb.auth0.sid', domain: 'client-api.rocketmoney.com', value: 'exact' }]);
    expect(sessionCookiesOf(cookies, ['missing'])).toEqual([]);
  });

  it('reads the fixed https API addresses only', () => {
    expect(apiAddresses({ http: { baseUrl: 'https://client-api.rocketmoney.com', allowedOrigins: ['https://{region}.x.test', 'http://plain.test', 'https://api2.rocketmoney.com'] } }))
      .toEqual(['https://client-api.rocketmoney.com', 'https://api2.rocketmoney.com']);
  });
});
