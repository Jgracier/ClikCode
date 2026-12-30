/** ClikDeploy as a platform ClikCode can sign in to: the one object the core sees (platform/index.ts). Each capability answers for this
 * computer now, from its saved sign-in, and is empty when there is none.
 *
 * The list is read at startup, so this module loads only what is small: the sign-in files and the data about its destinations. Everything
 * that runs a command, opens a connection or drives a browser is loaded the first time it is used. */
import type { Authenticator, Platform, SecretRoutes } from '../../platform/platform.js';
import type { LineProvider } from '../../agent/computer/line-provider.js';
import type { ConsentPlatform } from '../../agent/computer/oauth-platform.js';
import { clikDeploySessionServer, clikDeployToolsAtOpen, SERVE_COMMAND } from './session.js';
import { holdChatTurnKey } from './turn-key.js';
import { readChatClikDeployKey, saveChatClikDeployKey, validChatClikDeployKey } from './chat-key.js';
import { clikDeployGateway } from './gateway/service.js';
import { DESTINATIONS, VENDOR_MFA_DESTINATION, adopt, owns, reshape, vendorMfaAccountFor } from './secrets-shape.js';

/** `import()` once, on first use. */
const once = <T>(load: () => Promise<T>): (() => Promise<T>) => { let loaded: Promise<T> | undefined; return () => loaded ??= load(); };

const secrets = once(() => import('./secrets.js'));
const linesModule = once(() => import('./lines.js'));
const oauth = once(() => import('./oauth.js'));
let loadedVault: typeof import('./vault.js') | undefined;
const vault = once(async () => loadedVault = await import('./vault.js'));

const lineProvider = once(async () => (await linesModule()).clikDeployLineProvider());
const lines: LineProvider = {
  id: 'clikdeploy',
  lines: async (env) => (await lineProvider()).lines(env),
  read: async (env, query) => (await lineProvider()).read(env, query),
};

const consent: ConsentPlatform = {
  appNames: ['ClikDeploy'],
  ownsCallback: (url) => url.protocol === 'https:' && /(^|\.)clikdeploy\.com$/i.test(url.hostname),
  start: async (connector, signal, values) => (await oauth()).CLIKDEPLOY_PLATFORM.start(connector, signal, values),
  status: async (connector, signal) => (await oauth()).CLIKDEPLOY_PLATFORM.status(connector, signal),
};

const secretRoutes: SecretRoutes = {
  destinations: DESTINATIONS, adopt, reshape, owns,
  problem: async (item, template, at, lookups) => (await secrets()).clikDeploySecrets.problem(item, template, at, lookups),
  send: async (request) => (await secrets()).clikDeploySecrets.send(request),
  state: async (id, signal) => (await secrets()).clikDeploySecrets.state(id, signal),
  declaredValues: async (id, signal) => (await secrets()).clikDeploySecrets.declaredValues(id, signal),
  authKind: async (id, signal) => (await secrets()).clikDeploySecrets.authKind(id, signal),
  handBrowserSession: async (page, integration, options) => (await secrets()).clikDeploySecrets.handBrowserSession(page, integration, options),
};

const authenticator: Authenticator = {
  destination: VENDOR_MFA_DESTINATION,
  code: async (account, signal) => (await secrets()).clikDeployAuthenticator.code(account, signal),
  accounts: async (signal) => (await secrets()).clikDeployAuthenticator.accounts(signal),
  accountFor: vendorMfaAccountFor,
};

export const clikDeployPlatform: Platform = {
  id: 'clikdeploy',
  serve: { command: SERVE_COMMAND, run: async (signal) => (await import('./mcp-serve.js')).clikDeployMcpServe(signal) },
  mcpServer(options) {
    const server = clikDeploySessionServer();
    if (!server) return undefined;
    return options?.permissionMode ? { ...server, env: { ...server.env, CLIKDEPLOY_PERMISSION_MODE: options.permissionMode } } : server;
  },
  async tools() { return [(await import('./step-up.js')).clikDeployStepUpTool as never]; },
  lines,
  consent,
  vault: {
    read: async (name) => (await vault()).readAccountSecret(name),
    push: async (stateDir, options) => (await vault()).pushVault(stateDir, options),
    pull: async (stateDir) => (await vault()).pullVault(stateDir),
    list: async () => (await vault()).listAccountSecrets(),
    remove: async (name) => (await vault()).removeAccountSecret(name),
    // Nothing is held in memory until the vault has been used.
    forget: () => { loadedVault?.forgetHeldAccountSecrets(); },
  },
  gateway: clikDeployGateway,
  secrets: secretRoutes,
  authenticator,
  chat: {
    hold: holdChatTurnKey,
    accept(sessionId, handed) {
      const key = validChatClikDeployKey(handed);
      if (!key) throw new Error('The ClikDeploy key for this chat is not valid.');
      saveChatClikDeployKey(sessionId, key);
    },
    lean: (sessionId) => readChatClikDeployKey(sessionId)?.lean === true,
    quiet: (sessionId) => readChatClikDeployKey(sessionId)?.quiet === true,
    fingerprint: clikDeployToolsAtOpen,
  },
};
