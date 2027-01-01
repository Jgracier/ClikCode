/** The environment of a `claude` run whose model comes from the Gateway: the Gateway's Messages API, the Gateway key, a config directory of its
 * own. Nothing of the user's subscription reaches it (the same scrub as a subscription run, then the Gateway's address and key), and the
 * calls carry `x-tags: feature=<feature>` so the usage log tells this work apart, and `x-clikdeploy-spend: subsidized`: the Gateway serves them from
 * credit, a subscription or a free tier only and refuses (never charges) when none can, so a route can never fall through to a paid source. `spend: 'any'` is the opt-in for an agent whose owner
 * allows paid spend (the connector agent, no daily cap): the Gateway then also serves it from a paid source. `providers` (x-clikdeploy-providers) names the only providers
 * that may serve the run; none = the Gateway chooses. */
import { subscriptionCliEnvironment } from '../../harness/transport/profile-environment.js';
import { gatewayFeatureHeaders } from '../../gateway/feature-tag.js';

export function gatewayCliEnvironment(connection: { baseUrl: string; apiKey: string }, configDir: string, feature: string, base: NodeJS.ProcessEnv = process.env, spend: 'subsidized' | 'any' = 'subsidized', providers: readonly string[] = []): NodeJS.ProcessEnv {
  const environment = subscriptionCliEnvironment(undefined, base);
  environment.ANTHROPIC_BASE_URL = connection.baseUrl;
  environment.ANTHROPIC_AUTH_TOKEN = connection.apiKey;
  environment.CLAUDE_CONFIG_DIR = configDir;
  environment.ANTHROPIC_CUSTOM_HEADERS = `x-tags: ${gatewayFeatureHeaders(feature)['x-tags']}\nx-clikdeploy-spend: ${spend}${providers.length ? `\nx-clikdeploy-providers: ${providers.join(',')}` : ''}`;
  environment.DISABLE_AUTOUPDATER = '1';
  environment.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  return environment;
}

/** The HTTP status a CLI printed inside its error text ("API Error: 429 ...", "status 402", "HTTP 404"). */
export function statusIn(text: string): number | undefined {
  const found = /(?:API Error[: ]+|\bstatus[ :]+|\bHTTP[ /](?:\d\.\d )?)(\d{3})\b/i.exec(text)?.[1];
  const code = found ? Number(found) : undefined;
  return code !== undefined && code >= 400 && code < 600 ? code : undefined;
}
