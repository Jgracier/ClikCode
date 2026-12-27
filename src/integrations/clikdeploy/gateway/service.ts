/** ClikDeploy's hosted model service, as the one object the core sees (platform/gateway.ts GatewayService).
 * What returns a promise loads its module on first use, so starting the CLI does not load the network stack; what answers at once is imported here. */
import type { GatewayService } from '../../../platform/gateway.js';
import * as agentSessionModule from './agent-session.js';
import * as credentials from './credentials.js';
import * as usageLabel from './usage-label.js';
import * as turnUsage from './turn-usage.js';
import * as mcp from './mcp.js';
import * as ownModelStarts from './own-model-starts.js';
import * as ownModelsModule from './own-models.js';
import * as privateModelsModule from './private-models.js';
import * as subscriptions from './subscriptions.js';

/** `name` of a module already loaded, looked up when called. */
const now = <M, K extends keyof M>(module: M, name: K): M[K] =>
  ((...args: unknown[]) => (module[name] as unknown as (...a: unknown[]) => unknown)(...args)) as unknown as M[K];

/** `name` of a module loaded when first called. */
const lazy = <M, K extends keyof M>(load: () => Promise<M>, name: K): M[K] =>
  (async (...args: unknown[]) => ((await load())[name] as unknown as (...a: unknown[]) => unknown)(...args)) as unknown as M[K];

const account = () => import('./account-commands.js');
const agreement = () => import('./agreement.js');
const choices = () => import('./choices.js');
const harness = () => import('./harness.js');
const signIn = () => import('./sign-in-for-turn.js');

export const clikDeployGateway: GatewayService = {
  label: 'ClikDeploy Gateway',
  gatewayLogin: lazy(() => import('./login.js'), 'gatewayLogin'),
  commands: {
    status: lazy(account, 'aiGatewayStatus'), usage: lazy(account, 'aiGatewayUsage'), credit: lazy(account, 'aiGatewayCredit'), models: lazy(account, 'aiGatewayModels'),
    agreement: lazy(() => import('./agreement-command.js'), 'gatewayAgreement'), choices: lazy(() => import('./choices-command.js'), 'gatewayChoices'),
  },
  gatewaySubscriptionsOn: now(subscriptions, 'gatewaySubscriptionsOn'), setGatewaySubscriptions: now(subscriptions, 'setGatewaySubscriptions'), subscriptionsHeader: now(subscriptions, 'subscriptionsHeader'),
  agentMcpServer: now(agentSessionModule, 'agentMcpServer'), gatewayAgentSession: now(agentSessionModule, 'gatewayAgentSession'), gatewayRunLifecycle: now(agentSessionModule, 'gatewayRunLifecycle'),
  routeMcpServers: now(mcp, 'routeMcpServers'), agentTurnUsage: now(turnUsage, 'agentTurnUsage'), runAgentSessionTurn: lazy(harness, 'runAgentSessionTurn'),
  gatewaySignInHere: lazy(signIn, 'gatewaySignInHere'), gatewaySignInWhereShown: lazy(signIn, 'gatewaySignInWhereShown'), signInGatewayForTurn: lazy(signIn, 'signInGatewayForTurn'),
  getApiKeyForUrl: now(credentials, 'getApiKeyForUrl'), getApiUrl: now(credentials, 'getApiUrl'), localApiKey: now(credentials, 'localApiKey'), saveGatewayAuth: now(credentials, 'saveGatewayAuth'),
  deployPrivateModel: now(privateModelsModule, 'deployPrivateModel'), offeredModelSourceSignIn: now(privateModelsModule, 'offeredModelSourceSignIn'),
  privateModelProviderOffers: now(privateModelsModule, 'privateModelProviderOffers'), quotePrivateModel: now(privateModelsModule, 'quotePrivateModel'),
  quoteSummary: now(privateModelsModule, 'quoteSummary'), searchDeployableModels: now(privateModelsModule, 'searchDeployableModels'),
  alwaysStartOwnModels: now(ownModelsModule, 'alwaysStartOwnModels'), idleWords: now(ownModelsModule, 'idleWords'), ownModelIdleMinutes: now(ownModelsModule, 'ownModelIdleMinutes'), ownModelStatus: now(ownModelsModule, 'ownModelStatus'),
  setAlwaysStartOwnModels: now(ownModelsModule, 'setAlwaysStartOwnModels'), setOwnModelIdleMinutes: now(ownModelsModule, 'setOwnModelIdleMinutes'),
  gatewayAgents: lazy(() => import('./agents.js'), 'gatewayAgents'), gatewayConversationUsageLabel: now(usageLabel, 'gatewayConversationUsageLabel'), gatewayCreditLabel: lazy(() => import('./credit-label.js'), 'gatewayCreditLabel'),
  followOwnModelStart: now(ownModelStarts, 'followOwnModelStart'), onOwnModelStart: now(ownModelStarts, 'onOwnModelStart'), stopFollowingOwnModelStart: now(ownModelStarts, 'stopFollowingOwnModelStart'),
  readChoices: lazy(choices, 'readChoices'), saveChoice: lazy(choices, 'saveChoice'),
  reviewGatewayModelAgreement: lazy(agreement, 'reviewGatewayModelAgreement'), signInToModelSource: lazy(() => import('./model-source-sign-in.js'), 'signInToModelSource'),
};
