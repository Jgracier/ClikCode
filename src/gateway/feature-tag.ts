/** What a Gateway call is for, as the Gateway's usage log records it (`AiInvocation.tags`): `X-Tags: feature=<slug>`.
 *
 * Every Gateway call ClikCode makes says which feature made it -- `chat` for a user's own turn, else the ClikCode work
 * (`subagent`, `captcha-vote`, ...) -- so spend is told apart by feature. The Gateway refuses a malformed header with
 * 400 (comma-separated `key=value`, key <= 64 chars), so a slug is lowercase words joined by hyphens, at most 64 chars:
 * never a comma or an `=`. Dependency free: the captcha path imports it without the model client. */

const FEATURE_SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** True for a feature name the Gateway accepts as a tag value. */
export function isGatewayFeature(feature: string): boolean {
  return feature.length <= 64 && FEATURE_SLUG.test(feature);
}

/** The header naming `feature`. Throws on a name that is not a slug: the names are ClikCode's own constants, and a
 * malformed one would have every call it rides on refused. */
export function gatewayFeatureHeaders(feature: string): { 'x-tags': string } {
  if (!isGatewayFeature(feature)) throw new Error(`not a Gateway feature name (lowercase words joined by hyphens, at most 64 characters): ${JSON.stringify(feature)}`);
  return { 'x-tags': `feature=${feature}` };
}

/** The feature a session's own turns carry: `chat` (a person's turn), unless the process that started ClikCode names its work in
 * CLIKCODE_GATEWAY_FEATURE (a platform's connector agent runs `clikcode agent run` with `connector-agent`). A malformed name is
 * ignored rather than having every turn refused. */
export function sessionGatewayFeature(env: NodeJS.ProcessEnv = process.env): string {
  const named = env.CLIKCODE_GATEWAY_FEATURE?.trim();
  return named && isGatewayFeature(named) ? named : 'chat';
}
