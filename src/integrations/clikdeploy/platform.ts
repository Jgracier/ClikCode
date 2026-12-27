/** ClikDeploy as a platform ClikCode can sign in to: the one object the core sees (platform/index.ts). Each capability answers for this
 * computer now, from its saved sign-in, and is empty when there is none. */
import type { Platform } from '../../platform/platform.js';
import { clikDeploySessionServer, clikDeployToolsAtOpen } from './session.js';
import { clikDeployLineProvider } from './lines.js';
import { CLIKDEPLOY_PLATFORM } from './oauth.js';
import { forgetHeldAccountSecrets, listAccountSecrets, pullVault, pushVault, readAccountSecret, removeAccountSecret } from './vault.js';
import { clikDeployAuthenticator, clikDeploySecrets } from './secrets.js';
import { holdChatTurnKey } from './turn-key.js';
import { readChatClikDeployKey, saveChatClikDeployKey, validChatClikDeployKey } from './chat-key.js';

export const clikDeployPlatform: Platform = {
  id: 'clikdeploy',
  mcpServer(options) {
    const server = clikDeploySessionServer();
    if (!server) return undefined;
    return options?.permissionMode ? { ...server, env: { ...server.env, CLIKDEPLOY_PERMISSION_MODE: options.permissionMode } } : server;
  },
  async tools() { return [(await import('./step-up.js')).clikDeployStepUpTool as never]; },
  lines: clikDeployLineProvider(),
  consent: CLIKDEPLOY_PLATFORM,
  vault: { read: readAccountSecret, push: pushVault, pull: pullVault, list: listAccountSecrets, remove: removeAccountSecret, forget: forgetHeldAccountSecrets },
  secrets: clikDeploySecrets,
  authenticator: clikDeployAuthenticator,
  chat: {
    hold: holdChatTurnKey,
    accept(sessionId, handed) {
      const key = validChatClikDeployKey(handed);
      if (!key) throw new Error('The ClikDeploy key for this chat is not valid.');
      saveChatClikDeployKey(sessionId, key);
    },
    lean: (sessionId) => readChatClikDeployKey(sessionId)?.lean === true,
    fingerprint: clikDeployToolsAtOpen,
  },
};
