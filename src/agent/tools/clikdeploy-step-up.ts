/** Private ClikDeploy step-up. Answers go from the window to this worker and
 * directly to ClikDeploy; neither the code nor password is a model argument.
 *
 * ClikDeploy holds the unlock itself, for an hour, for the person AND the key
 * that sent the code (clikdeploy lib/auth/admin-mfa.ts "the admin unlock"), and
 * every admin route reads it. So the code is sent with the key this chat's
 * ClikDeploy tools use: the key the chat was handed (a canvas turn's: the
 * person's chat) or else this machine's sign-in. The same key is then unlocked
 * on the tool path and on its direct calls alike, and no other key is.
 *
 * It is registered on its own, never with the computer tools: it has nothing
 * to do with computer use, and a chat must not lose it when computer use is
 * off or its tools are deferred (mcp-serve.ts, turn-runtime.ts). */
import Conf from 'conf';
import { defineTool } from '../tool-contract.js';
import { openTransport } from '../mcp/transport.js';
import { getApiKeyForUrl } from '../../gateway/credentials.js';
import { chatClikDeployConnection } from '../mcp/clikdeploy-session.js';
import { registerSecret, scrubSecrets } from '../computer/secret-scrubber.js';
import { keyRefusal } from '../mcp/clikdeploy-refusal.js';

type Args = { action: 'unlock' | 'call'; tool?: string; arguments?: Record<string, unknown>; password?: boolean };
type Json = Record<string, unknown>;

export const CLIKDEPLOY_STEP_UP_TOOL = 'clikdeploy_step_up';

/** The receipt ClikDeploy returns (`token`) is kept for a platform not yet holding the unlock itself; it is the machine's, never a handed key's. */
function rememberReceipt(config: Conf, codeConfig: Conf, url: string, key: string, token: string): void {
  config.set('adminMfaToken', token);
  // A Gateway chat uses ClikCode's config, while the standalone CLI uses its
  // own. Share it only if both are the same ClikDeploy identity.
  if (config !== codeConfig && getApiKeyForUrl(codeConfig, url) === key) codeConfig.set('adminMfaToken', token);
}

function responseError(value: unknown): { code: string; text: string } | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const result = value as Json;
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content.filter((item): item is { text: string } => Boolean(item && typeof item === 'object' && typeof (item as Json).text === 'string')).map(item => item.text).join('\n');
  let data: Json | undefined;
  try { data = JSON.parse(text) as Json; } catch { /* fail-open-ok: plain text */ }
  if (result.isError === true || data?.error === true) {
    const code = String(data?.code ?? (/ADMIN_MFA_REQUIRED/.test(text) ? 'ADMIN_MFA_REQUIRED' : ''));
    return { code, text: `${code} ${String(data?.message ?? data?.detail ?? text)}`.trim() };
  }
  return undefined;
}

/** Whether `key` can be unlocked at all, asked BEFORE the person is: a key ClikDeploy refuses (ended, revoked, not a super admin's) must
 * never cost them a code. Throws the plain reason; returns whether the key is already unlocked. */
async function checkKey(url: string, key: string, handed: boolean, signal?: AbortSignal): Promise<{ unlocked: boolean }> {
  const response = await fetch(`${url}/api/admin/2fa`, { headers: { authorization: `Bearer ${key}` }, signal: signal ?? AbortSignal.timeout(20_000) });
  const text = await response.text().catch(() => '');
  if (response.status === 401 || response.status === 403) throw new Error(keyRefusal(response.status, text, handed));
  if (!response.ok) throw new Error(`ClikDeploy could not be asked about this chat's key (HTTP ${response.status}).`);
  let data: { enabled?: unknown; unlocked?: unknown } | undefined;
  try { data = (JSON.parse(text) as { data?: typeof data }).data; } catch { /* fail-open-ok: an older platform: the unlock itself says */ }
  if (data?.enabled === false) throw new Error('Two-factor authentication is not set up for this ClikDeploy account. Set it up in the console (or `clikdeploy admin 2fa enroll`) first.');
  return { unlocked: data?.unlocked === true };
}

/** Sends the code with `key`; ClikDeploy opens the unlock for that key. The receipt, when the platform sends one. */
async function unlock(url: string, key: string, code: string, handed: boolean, signal?: AbortSignal): Promise<string | undefined> {
  const response = await fetch(`${url}/api/admin/2fa/unlock`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ code }), signal: signal ?? AbortSignal.timeout(20_000),
  });
  const text = await response.text().catch(() => '');
  let body: { data?: { token?: string }; token?: string } = {};
  try { body = JSON.parse(text) as typeof body; } catch { /* fail-open-ok: no receipt */ }
  if (response.status === 401 || response.status === 403) throw new Error(keyRefusal(response.status, text, handed));
  if (!response.ok) throw new Error(response.status === 400 ? 'ClikDeploy rejected the authenticator code.' : `ClikDeploy authenticator unlock failed (HTTP ${response.status}).`);
  const token = String(body.data?.token ?? body.token ?? '');
  return token || undefined;
}

async function adminCall(url: string, key: string, token: string | undefined, password: string | undefined, name: string, args: Json, signal?: AbortSignal): Promise<unknown> {
  const headers: Record<string, string> = { authorization: `Bearer ${key}`, ...(token ? { 'x-admin-mfa': token } : {}) };
  const transport = openTransport({ name: 'clikdeploy', transport: 'http', url: `${url}/mcp?toolmode=search`, headers }, {});
  try {
    const options = { timeoutMs: 30_000, ...(signal ? { signal } : {}) };
    const initialized = await transport.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'clikcode', version: '1' } }, options);
    if (typeof initialized.protocolVersion === 'string') transport.setProtocolVersion(initialized.protocolVersion);
    transport.notify('notifications/initialized');
    if (password) headers['x-superadmin-password'] = password;
    return await transport.request('tools/call', { name: 'call_tool', arguments: { name, arguments: { ...args, confirm: true } } }, options);
  } finally { delete headers['x-superadmin-password']; await transport.close(); }
}

export const clikDeployStepUpTool = defineTool<Args>({
  name: CLIKDEPLOY_STEP_UP_TOOL, class: 'exec',
  description: 'Privately ask the user for a ClikDeploy authenticator code and unlock admin changes for one hour for the ClikDeploy key this chat uses (action: unlock). For a specific protected admin tool, action: call executes that tool with a private super admin password if required. Never ask the user to paste either credential into chat or a shell command. The password applies only to this one tool call. Use the ordinary ClikDeploy tool first; use call only after it specifically requires step-up.',
  parameters: { type: 'object', additionalProperties: false, required: ['action'], properties: {
    action: { type: 'string', enum: ['unlock', 'call'] },
    tool: { type: 'string', description: 'Exact admin_* tool name to retry after a step-up refusal.' },
    arguments: { type: 'object', description: 'The same non-secret arguments as the refused tool call.' },
    password: { type: 'boolean', description: 'Ask privately for the super admin password for this one call.' },
  } },
  label: args => args.action === 'unlock' ? 'Unlock ClikDeploy admin' : `Run ${args.tool ?? 'ClikDeploy admin tool'} with private step-up`,
  describe: async args => args.action === 'unlock' ? 'Verify a private authenticator code with ClikDeploy, unlocking admin changes for this chat\'s ClikDeploy key for an hour.'
    : `Run ClikDeploy ${args.tool ?? 'admin tool'} with fields ${Object.keys(args.arguments ?? {}).join(', ').slice(0, 200)}${args.password ? ' and a privately entered super admin password' : ''}.`,
  async run(args, ctx) {
    try {
      if (!ctx.requestPrivateSecret) throw new Error('This chat cannot show private prompts. Open it in the terminal or VS Code.');
      const { url, key, config, codeConfig, chat } = chatClikDeployConnection();
      const askAndUnlock = async (hint: string): Promise<string | undefined | null> => {
        const code = await ctx.requestPrivateSecret!('ClikDeploy authenticator', hint, ctx.signal);
        if (!code) return null;
        registerSecret(code);
        const token = await unlock(url, key, code, chat === true, ctx.signal);
        if (token) {
          registerSecret(token);
          if (!chat) rememberReceipt(config, codeConfig, url, key, token);
        }
        return token;
      };
      // The key is asked about first: a dead key, or one that is not a super admin's, is said plainly and costs no code.
      const { unlocked } = await checkKey(url, key, chat === true, ctx.signal);
      if (args.action === 'unlock') {
        if (unlocked) return { output: 'ClikDeploy admin changes are already unlocked for this chat\'s ClikDeploy key. Retry the protected action.' };
        if ((await askAndUnlock('Enter the current authenticator code to unlock admin changes.')) === null) return { output: 'Authenticator unlock cancelled.', isError: true };
        return { output: 'ClikDeploy admin changes are unlocked for an hour for this chat\'s ClikDeploy key. Retry the protected action.' };
      }
      if (!args.tool || !/^admin_[a-z0-9_]+$/.test(args.tool)) throw new Error('Name the exact built-in admin_* tool that requested step-up.');
      const values = args.arguments ?? {};
      if (Object.keys(values).some(key => /password|totp|code|token/i.test(key))) throw new Error('Keep credentials out of tool arguments; this tool asks privately.');
      const action = `${args.tool} ${JSON.stringify(values).slice(0, 300)}`;
      let password: string | undefined;
      if (args.password) {
        password = await ctx.requestPrivateSecret('ClikDeploy super admin', `Enter the super admin password to run ${action}. It is used for this action only.`, ctx.signal);
        if (!password) return { output: 'ClikDeploy step-up cancelled.', isError: true };
        registerSecret(password);
      }
      // The key's live unlock is ClikDeploy's to know: try, and only when it asks for the code, ask the person once and try again.
      let token = chat ? undefined : (config.get('adminMfaToken') as string | undefined);
      let result = await adminCall(url, key, token, password, args.tool, values, ctx.signal);
      let failure = responseError(result);
      if (failure?.code === 'ADMIN_MFA_REQUIRED') {
        const opened = await askAndUnlock(`Enter the authenticator code to run ${action}.`);
        if (opened === null) return { output: 'ClikDeploy step-up cancelled.', isError: true };
        token = opened ?? token;
        result = await adminCall(url, key, token, password, args.tool, values, ctx.signal);
        failure = responseError(result);
      }
      if (failure) return { output: scrubSecrets(failure.text), isError: true };
      return { output: scrubSecrets(JSON.stringify(result).slice(0, 12_000)) };
    } catch (error) { return { output: scrubSecrets(error instanceof Error ? error.message : String(error)), isError: true }; }
  },
});
