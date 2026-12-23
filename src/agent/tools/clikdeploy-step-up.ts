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
import { fallback } from '../../runtime/lifecycle-log.js';
import { defineTool } from '../tool-contract.js';
import { openTransport } from '../mcp/transport.js';
import { chatClikDeployConnection, clikDeployConnectionId, type ClikDeployConnection } from '../mcp/clikdeploy-session.js';
import { registerSecret, scrubSecrets } from '../computer/secret-scrubber.js';
import { keyRefusal, toolRefusal } from '../mcp/clikdeploy-refusal.js';
import { PERMISSION_MODE_HEADER } from '../../gateway/mcp.js';

type Args = { action: 'unlock' | 'call'; tool?: string; arguments?: Record<string, unknown>; password?: boolean };
type Json = Record<string, unknown>;

export const CLIKDEPLOY_STEP_UP_TOOL = 'clikdeploy_step_up';

/** The key this chat's ClikDeploy tools call with, and whether it is already unlocked, asked BEFORE the person is: a key ClikDeploy
 * refuses (ended, revoked, not a super admin's) must never cost them a code. A key it does not know (401) is passed over for the next,
 * as the tools' proxy passes over it (clikDeployConnection: one choice for both), so the code unlocks the key the tools use. */
async function chatKey(signal?: AbortSignal): Promise<{ connection: ClikDeployConnection; unlocked: boolean }> {
  const refused = new Set<string>();
  for (;;) {
    const connection = chatClikDeployConnection(process.env, refused);
    const handed = connection.chat === true;
    const response = await fetch(`${connection.url}/api/admin/2fa`, { headers: { authorization: `Bearer ${connection.key}` }, signal: signal ?? AbortSignal.timeout(20_000) });
    const text = await response.text().catch(fallback('agent/tools/clikdeploy-step-up', ''));
    if (response.status === 401 && !refused.has(clikDeployConnectionId(connection))) {
      refused.add(clikDeployConnectionId(connection));
      // Every key refused, the best one is chosen again: said below.
      if (!refused.has(clikDeployConnectionId(chatClikDeployConnection(process.env, refused)))) continue;
    }
    if (response.status === 401 || response.status === 403) throw new Error(keyRefusal(response.status, text, handed));
    if (!response.ok) throw new Error(`ClikDeploy could not be asked about this chat's key (HTTP ${response.status}).`);
    let data: { enabled?: unknown; unlocked?: unknown } | undefined;
    try { data = (JSON.parse(text) as { data?: typeof data }).data; } catch { /* fail-open-ok: an older platform: the unlock itself says */ }
    if (data?.enabled === false) throw new Error('Two-factor authentication is not set up for this ClikDeploy account. Set it up in the console (or `clikdeploy admin 2fa enroll`) first.');
    return { connection, unlocked: data?.unlocked === true };
  }
}

/** Sends the code with the key; ClikDeploy holds the unlock for that key itself (clikdeploy lib/auth/admin-mfa.ts). */
async function unlock({ url, key, chat }: ClikDeployConnection, code: string, signal?: AbortSignal): Promise<void> {
  const response = await fetch(`${url}/api/admin/2fa/unlock`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ code }), signal: signal ?? AbortSignal.timeout(20_000),
  });
  const text = await response.text().catch(fallback('agent/tools/clikdeploy-step-up', ''));
  if (response.status === 401 || response.status === 403) throw new Error(keyRefusal(response.status, text, chat === true));
  if (!response.ok) throw new Error(response.status === 400 ? 'ClikDeploy rejected the authenticator code.' : `ClikDeploy authenticator unlock failed (HTTP ${response.status}).`);
}

/** The admin tool, with the arguments the model gave it: no `confirm` is added. ClikDeploy's confirmation is decided by the chat's
 * permission mode, sent as the tools' proxy sends it (in ask the person approved this call; in auto a destructive one is still held for
 * an explicit confirm). A key the chat was handed carries no mode: its canvas turn runs under its own. */
async function adminCall({ url, key, chat }: ClikDeployConnection, password: string | undefined, name: string, args: Json, signal?: AbortSignal): Promise<unknown> {
  const headers: Record<string, string> = { authorization: `Bearer ${key}` };
  const mode = chat ? undefined : await (await import('../../commands/clikdeploy-mcp-serve.js')).chatPermissionMode({ ...process.env, CLIKCODE_WORKER_PID: String(process.pid) });
  if (mode) headers[PERMISSION_MODE_HEADER] = mode;
  const transport = openTransport({ name: 'clikdeploy', transport: 'http', url: `${url}/mcp?toolmode=search`, headers }, {});
  try {
    const options = { timeoutMs: 30_000, ...(signal ? { signal } : {}) };
    const initialized = await transport.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'clikcode', version: '1' } }, options);
    if (typeof initialized.protocolVersion === 'string') transport.setProtocolVersion(initialized.protocolVersion);
    transport.notify('notifications/initialized');
    if (password) headers['x-superadmin-password'] = password;
    return await transport.request('tools/call', { name: 'call_tool', arguments: { name, arguments: args } }, options);
  } finally { delete headers['x-superadmin-password']; await transport.close(); }
}

export const clikDeployStepUpTool = defineTool<Args>({
  name: CLIKDEPLOY_STEP_UP_TOOL, class: 'exec',
  description: 'Privately ask the user for a ClikDeploy authenticator code and unlock admin changes for one hour for the ClikDeploy key this chat uses (action: unlock). For a specific protected admin tool, action: call executes that tool with a private super admin password if required. Never ask the user to paste either credential into chat or a shell command. The password applies only to this one tool call. Use the ordinary ClikDeploy tool first: where it can, it asks for the authenticator code itself and runs again. Use unlock only when it still answers ADMIN_MFA_REQUIRED, and call only when it requires the super admin password.',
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
      // The key is asked about first: a dead key, or one that is not a super admin's, is said plainly and costs no code.
      const { connection, unlocked } = await chatKey(ctx.signal);
      /** False when the person cancelled. */
      const askAndUnlock = async (hint: string): Promise<boolean> => {
        const code = await ctx.requestPrivateSecret!('ClikDeploy authenticator', hint, ctx.signal);
        if (!code) return false;
        registerSecret(code);
        await unlock(connection, code, ctx.signal);
        return true;
      };
      if (args.action === 'unlock') {
        if (unlocked) return { output: 'ClikDeploy admin changes are already unlocked for this chat\'s ClikDeploy key. Retry the protected action.' };
        if (!await askAndUnlock('Enter the current authenticator code to unlock admin changes.')) return { output: 'Authenticator unlock cancelled.', isError: true };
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
      let result = await adminCall(connection, password, args.tool, values, ctx.signal);
      let failure = toolRefusal(result);
      if (failure?.code === 'ADMIN_MFA_REQUIRED') {
        if (!await askAndUnlock(`Enter the authenticator code to run ${action}.`)) return { output: 'ClikDeploy step-up cancelled.', isError: true };
        result = await adminCall(connection, password, args.tool, values, ctx.signal);
        failure = toolRefusal(result);
      }
      if (failure) return { output: scrubSecrets(failure.text), isError: true };
      return { output: scrubSecrets(JSON.stringify(result).slice(0, 12_000)) };
    } catch (error) { return { output: scrubSecrets(error instanceof Error ? error.message : String(error)), isError: true }; }
  },
});
