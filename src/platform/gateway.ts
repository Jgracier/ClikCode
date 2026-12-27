/** The hosted model service a platform may offer ("the gateway"): its account, its sign-in, and the features that need its account.
 * Generated from the integration's signatures, then kept by hand; the core calls these through the delegating exports below and never names
 * the platform that provides them. With no platform, every call answers as a service that is not there (`unavailable`). */
import type Conf from 'conf';
import type { AgentTurnInput, AgentTurnResult, ModelClient, TokenUsage, UsageReport } from '../agent/model-client.js';
import type { AiHarnessAccount, AiHarnessPermissionMode } from '../harness/definition.js';
import type { HarnessPrompter } from '../harness/prompter.js';
import type { HarnessSession } from '../session/model.js';
import type { HarnessTurnObserver } from '../harness/events/turn-observer.js';
import type { HostedSignIn } from '../hosted-models/types.js';
import type { McpServerSpec } from '../agent/mcp/config.js';
import type { TurnObserver } from '../turn/observer.js';
import type { gatewayConnection } from './gateway-connection.js';
import type { SignInScreen } from '../login/vendor-sign-in.js';
import type { TurnUsage } from '../harness/protocol/turn-usage.js';
import { platforms } from './index.js';

export interface GatewayAgentSession {
    agent: {
        id: string;
        handle: string;
        name: string;
    };
        system: string;
    runId?: string;
        model: string | null;
    effort: string | null;
    permissionMode: string;
    mcp?: {
        path: string;
        apiKey: string;
        expiresAt: string;
        core?: readonly string[];
    };
}

export type GatewayRunOutcome = 'succeeded' | 'failed' | 'cancelled';

export interface AgentSessionTurnInput extends HarnessTurnObserver, Pick<AgentTurnInput, 'onRemembered' | 'onSteersUndelivered' | 'contextLimit'> {
    session: HarnessSession;
    prompt: string;
    prompter?: TurnObserver;
        mcpServers?: readonly McpServerSpec[];
        agentInstructions?: string;
    signal?: AbortSignal;
    images?: readonly string[];
        modelClient: ModelClient;
        currentPermissionMode?: () => Promise<AiHarnessPermissionMode | undefined>;
    currentSandbox?: AgentTurnInput['currentSandbox'];
    currentPlanMode?: AgentTurnInput['currentPlanMode'];
    modelClientForStep?: () => Promise<ModelClient | 'switch' | undefined>;
}

/** What the device sign-in may be given; every part is a seam for a test or a screen. */
export interface GatewayLoginDeps {
  fetch?: typeof fetch; showLink?: (url: string) => void; sleep?: (ms: number) => Promise<void>; now?: () => number; log?: (line: string) => void; pollIntervalMs?: number; timeoutMs?: number;
}
export type Login = (config: Conf, options?: { google?: boolean; github?: boolean }, deps?: GatewayLoginDeps) => Promise<{ email?: string }>;

export interface DeployableModel {
    sourceId: string;
    modelId: string;
    displayName: string;
    parameterCount?: number;
    gated: boolean;
    modality?: string;
}

export interface ModelProviderOffer {
    provider: string;
    name: string;
    modelQuote?: {
        machine: string;
        usdPerHour: number;
        readySeconds?: number;
        billing: 'hourly' | 'per-second';
    };
}

export interface PrivateModelQuote {
    manifest: {
        displayName: string;
        quantizations: Array<{
            label: string;
        }>;
    };
    quant: {
        label: string;
    } | null;
    runtime: {
        name: string;
    };
    vram: {
        totalGb: number;
    };
    sku: {
        displayName: string;
    };
    pricePerHour: number;
        throughput?: {
        decodeTokensPerSec?: number;
        usability?: string;
    };
        servingContext?: {
        tokens?: number;
    };
        warnings?: string[];
}

export type OwnModelOptions = {
    config?: Conf;
    fetchImpl?: typeof fetch;
    timeoutMs?: number;
};

export type OwnModelStart = {
    phase: 'finding-server';
} | {
    phase: 'starting-model';
    elapsedS: number;
    expectedS?: number;
    remainingS?: number;
    overdue?: boolean;
    step?: 'downloading' | 'loading';
    downloadedBytes?: number;
    downloadBytes?: number;
};

export interface OwnModelStatus {
    state: 'running' | 'starting' | 'failed' | 'stopped';
    start?: OwnModelStart;
    detail?: string;
}

export interface GatewayAgent {
    id: string;
    name: string;
    description?: string;
}

export type OwnModelStartEvent = {
    sessionId: string;
    text: string;
} | {
    sessionId: string;
    ended: {
        ok: true;
        text: string;
    } | {
        ok: false;
        text: string;
    };
};

export interface ChoiceOption {
    model: string;
    name: string;
    vendor?: string;
    price?: string;
    limits?: string;
    available?: boolean | null;
}

export interface ChoiceSlot {
    slot: string;
    label: string;
    choice: {
        source: 'account' | 'default';
        selected?: ChoiceOption;
        why?: string;
    };
    options: ChoiceOption[];
}

/** The account commands of `clikcode gateway ...` and `models`/`usage --gateway`: each prints its result. */
export interface GatewayCommands {
  status(config: Conf): Promise<void>;
  usage(config: Conf, options?: { days?: string }): Promise<void>;
  credit(config: Conf, options?: { amount?: string; autoTopup?: string }): Promise<void>;
  models(config: Conf): Promise<void>;
  agreement(config: Conf, options: { acceptVersion?: string }): Promise<void>;
  choices(config: Conf, slot?: string, model?: string): Promise<void>;
}

export interface GatewayService {
  readonly commands: GatewayCommands;
  /** The device sign-in: Google or GitHub, a link to open, polled until the browser finishes. */
  gatewayLogin: Login;
  /** The service's own name, as people read it. */
  readonly label: string;
  gatewaySubscriptionsOn(config: Conf): boolean;
  setGatewaySubscriptions(config: Conf, on: boolean): void;
  subscriptionsHeader(on: boolean): Record<string, string>;
  agentMcpServer(config: Conf, agent: GatewayAgentSession): McpServerSpec | undefined;
  gatewayAgentSession(config: Conf, session: HarnessSession & {
      gatewayAgentId: string;
  }, signal?: AbortSignal, connection?: {
      baseUrl: string;
      apiKey: string;
  }): Promise<GatewayAgentSession & {
      runId: string;
  }>;
  gatewayRunLifecycle(connection: ReturnType<typeof gatewayConnection>, agentId: string, operation: {
      statusRunId: string;
  } | {
      finish: {
          id: string;
          outcome: GatewayRunOutcome;
      };
  }, signal?: AbortSignal): Promise<boolean>;
  routeMcpServers(session: HarnessSession, permissionMode?: AiHarnessPermissionMode | undefined): McpServerSpec[];
  agentTurnUsage(report: TokenUsage & Partial<UsageReport>): TurnUsage;
  runAgentSessionTurn(input: AgentSessionTurnInput): Promise<AgentTurnResult>;
  gatewaySignInHere(screen: SignInScreen | undefined): Promise<void>;
  gatewaySignInWhereShown(config: Conf, prompter: {
      activity?(message: string): void;
      signInScreen?(name: string): SignInScreen;
  }, signal?: AbortSignal, login?: Login, offerLocal?: boolean): Promise<'signed-in' | 'local'>;
  signInGatewayForTurn(config: Conf, prompter: TurnObserver | undefined, signal?: AbortSignal, login?: Login): Promise<boolean>;
  getApiKeyForUrl(config: Conf, url?: string): string | undefined;
  getApiUrl(config: Conf): string;
  localApiKey(account: AiHarnessAccount): string;
  saveGatewayAuth(config: Conf, apiKey: string, user: unknown): void;
  deployPrivateModel(model: DeployableModel, quote: PrivateModelQuote, placement?: {
      provider: string;
      quantLabel: string | null;
  }): Promise<{
      id: string;
      modelId: string;
      status: string;
      gatewayModelId: string;
  }>;
  offeredModelSourceSignIn(): Promise<HostedSignIn | undefined>;
  privateModelProviderOffers(model: DeployableModel, quantLabel: string | null, signal?: AbortSignal): Promise<ModelProviderOffer[]>;
  quotePrivateModel(modelId: string, signal?: AbortSignal): Promise<PrivateModelQuote>;
  quoteSummary(model: Pick<DeployableModel, 'modelId' | 'displayName'>, quote: PrivateModelQuote): {
      title: string;
      body: string;
  };
  searchDeployableModels(query?: string): Promise<DeployableModel[]>;
  alwaysStartOwnModels(config?: Conf<Record<string, unknown>>): boolean;
  idleWords(minutes: number): string;
  ownModelIdleMinutes(options?: OwnModelOptions): Promise<number>;
  ownModelStatus(model: string, options?: OwnModelOptions): Promise<OwnModelStatus>;
  setAlwaysStartOwnModels(enabled: boolean, config?: Conf<Record<string, unknown>>): void;
  setOwnModelIdleMinutes(minutes: number, options?: OwnModelOptions): Promise<number>;
  gatewayAgents(options?: {
      config?: Conf;
      fetchImpl?: typeof fetch;
  }): Promise<GatewayAgent[]>;
  gatewayConversationUsageLabel(costUsd: number | undefined, creditLabel: string | undefined): string | undefined;
  gatewayCreditLabel(config: Conf, options?: {
      fresh?: boolean;
      cachedOnly?: boolean;
      fetchImpl?: typeof fetch;
  }): Promise<string | undefined>;
  followOwnModelStart(sessionId: string, model: string, first?: OwnModelStart): void;
  onOwnModelStart(listener: (event: OwnModelStartEvent) => void): () => void;
  stopFollowingOwnModelStart(sessionId: string): void;
  readChoices: (options: {
      config: Conf;
      fetchImpl?: typeof fetch;
  }) => Promise<ChoiceSlot[]>;
  saveChoice: (options: {
      config: Conf;
      fetchImpl?: typeof fetch;
  }, slot: string, model: string | null) => Promise<ChoiceSlot[]>;
  reviewGatewayModelAgreement(model: string, prompter: HarnessPrompter): Promise<boolean>;
  signInToModelSource(signIn: HostedSignIn, prompter: Pick<HarnessPrompter, 'signInScreen' | 'activity'>, wait?: (ms: number, signal?: AbortSignal) => Promise<void>): Promise<void>;
}

/** How long an idle model of the user's may sit before its GPU is released, in minutes (0: never). */
export const OWN_MODEL_IDLE_CHOICES = [5, 15, 30, 60, 240, 0] as const;

/** What a call says when no platform offers a hosted model service. */
export class GatewayUnavailable extends Error {
  constructor(what = 'a hosted model service') { super(`No platform is signed in that offers ${what}.`); this.name = 'GatewayUnavailable'; }
}
const nothing = (): Promise<never> => Promise.reject(new GatewayUnavailable());
const refuse = (): never => { throw new GatewayUnavailable(); };

/** The service as it is when none is there: nothing is signed in, nothing is offered, and what needs one says so. */
export const unavailable: GatewayService = {
  gatewayLogin: nothing, label: 'hosted model service',
  commands: { status: nothing, usage: nothing, credit: nothing, models: nothing, agreement: nothing, choices: nothing },
  gatewaySubscriptionsOn: () => false, setGatewaySubscriptions: () => undefined, subscriptionsHeader: () => ({}),
  agentMcpServer: () => undefined, gatewayAgentSession: nothing, gatewayRunLifecycle: async () => false, routeMcpServers: () => [],
  agentTurnUsage: refuse, runAgentSessionTurn: nothing,
  gatewaySignInHere: nothing, gatewaySignInWhereShown: nothing, signInGatewayForTurn: async () => false,
  getApiKeyForUrl: () => undefined, getApiUrl: () => '', localApiKey: refuse, saveGatewayAuth: refuse,
  deployPrivateModel: nothing, offeredModelSourceSignIn: async () => undefined, privateModelProviderOffers: async () => [], quotePrivateModel: nothing,
  quoteSummary: refuse, searchDeployableModels: async () => [],
  alwaysStartOwnModels: () => false, idleWords: (minutes) => String(minutes), ownModelIdleMinutes: nothing, ownModelStatus: nothing,
  setAlwaysStartOwnModels: () => undefined, setOwnModelIdleMinutes: nothing,
  gatewayAgents: async () => [], gatewayConversationUsageLabel: () => undefined, gatewayCreditLabel: async () => undefined,
  followOwnModelStart: () => undefined, onOwnModelStart: () => () => undefined, stopFollowingOwnModelStart: () => undefined,
  readChoices: async () => [], saveChoice: nothing, reviewGatewayModelAgreement: async () => false, signInToModelSource: nothing,
};

/** The hosted model service in use: the first platform's that offers one, else none. */
export const gatewayService = (): GatewayService => platforms.first('gateway') ?? unavailable;
/** Whether a platform offers a hosted model service at all. */
export const hasGateway = (): boolean => platforms.first('gateway') !== undefined;

const call = <K extends keyof GatewayService>(name: K): GatewayService[K] =>
  ((...args: unknown[]) => (gatewayService()[name] as unknown as (...a: unknown[]) => unknown)(...args)) as unknown as GatewayService[K];

export const agentMcpServer = call('agentMcpServer');
export const agentTurnUsage = call('agentTurnUsage');
export const alwaysStartOwnModels = call('alwaysStartOwnModels');
export const deployPrivateModel = call('deployPrivateModel');
export const followOwnModelStart = call('followOwnModelStart');
export const gatewayAgentSession = call('gatewayAgentSession');
export const gatewayAgents = call('gatewayAgents');
export const gatewayConversationUsageLabel = call('gatewayConversationUsageLabel');
export const gatewayCreditLabel = call('gatewayCreditLabel');
export const gatewayLogin = call('gatewayLogin');
export const gatewayRunLifecycle = call('gatewayRunLifecycle');
export const gatewaySignInHere = call('gatewaySignInHere');
export const gatewaySignInWhereShown = call('gatewaySignInWhereShown');
export const gatewaySubscriptionsOn = call('gatewaySubscriptionsOn');
export const getApiKeyForUrl = call('getApiKeyForUrl');
export const getApiUrl = call('getApiUrl');
export const idleWords = call('idleWords');
export const localApiKey = call('localApiKey');
export const offeredModelSourceSignIn = call('offeredModelSourceSignIn');
export const onOwnModelStart = call('onOwnModelStart');
export const ownModelIdleMinutes = call('ownModelIdleMinutes');
export const ownModelStatus = call('ownModelStatus');
export const privateModelProviderOffers = call('privateModelProviderOffers');
export const quotePrivateModel = call('quotePrivateModel');
export const quoteSummary = call('quoteSummary');
export const reviewGatewayModelAgreement = call('reviewGatewayModelAgreement');
export const routeMcpServers = call('routeMcpServers');
export const runAgentSessionTurn = call('runAgentSessionTurn');
export const saveGatewayAuth = call('saveGatewayAuth');
export const searchDeployableModels = call('searchDeployableModels');
export const setAlwaysStartOwnModels = call('setAlwaysStartOwnModels');
export const setGatewaySubscriptions = call('setGatewaySubscriptions');
export const setOwnModelIdleMinutes = call('setOwnModelIdleMinutes');
export const signInGatewayForTurn = call('signInGatewayForTurn');
export const signInToModelSource = call('signInToModelSource');
export const stopFollowingOwnModelStart = call('stopFollowingOwnModelStart');
export const subscriptionsHeader = call('subscriptionsHeader');
export const readChoices = call('readChoices');
export const saveChoice = call('saveChoice');

/** The account commands of the hosted service in use (each says so when there is none). */
export const gatewayCommands = (): GatewayCommands => gatewayService().commands;
