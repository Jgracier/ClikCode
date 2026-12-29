import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { ACP_SESSION_ID, adapterSessions } from './adapter-sessions.js';
import { nativeTurnFailure } from '../harness/protocol/turn-result.js';
import { localHarnessForCommand } from '../runtime/lazy-bridge.js';
import { harnessTurnTransport } from '../harness/transport/select.js';
import type { HarnessSession } from '../session/model.js';
import { acpActivityUpdate } from './activity.js';
import { createCliAcpPrompt } from './cli-prompt.js';
import { requestAcpPrompt } from './prompt.js';
import { acpFrame, AcpError, promptBlocks, promptText, serveAcp } from './stdio.js';

/** Expose the worker's CLI adapter to ACP clients over stdin/stdout. */
export async function runCliAcpAdapter(command: string): Promise<void> {
  const harness = localHarnessForCommand(command);
  if (!harness?.turn || harnessTurnTransport(harness) !== 'acp-cli') {
    throw new Error('Choose a catalog harness that runs through the CLI adapter.');
  }
  const spec = harness.turn;
  const permissionMode = harness.permissionModes?.includes('ask') ? 'ask'
    : harness.permissionModes?.includes('auto') ? 'auto' : undefined;
  const records = adapterSessions(harness);
  const sessions = new Map<string, { active?: { controller: AbortController; done: Promise<void> } }>();
  const resumable = !spec.stateless && Boolean(spec.resumeArgv || spec.resumeIdPrefix || spec.resumeKeyPrefix);
  let initialized = false;
  let closed = false;
  return serveAcp(async (method, params) => {
    if (method === 'initialize') {
      initialized = true;
      return { protocolVersion: 1, agentInfo: { name: 'clikcode-cli-adapter' }, agentCapabilities: {
        loadSession: false, sessionCapabilities: { close: {}, ...(resumable ? { resume: {} } : {}) },
      }, authMethods: [] };
    }
    if (closed || !initialized) throw new AcpError(-32600, 'Initialize the connection first');
    if (method === 'session/new' || method === 'session/resume') {
      const cwd = params.cwd;
      if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw new AcpError(-32602, 'An absolute workspace path is required');
      if (params.mcpServers !== undefined && (!Array.isArray(params.mcpServers) || params.mcpServers.length)) {
        throw new AcpError(-32602, 'This CLI adapter cannot configure MCP servers');
      }
      if (method === 'session/resume') {
        const id = params.sessionId;
        if (!resumable || typeof id !== 'string' || !ACP_SESSION_ID.test(id)) throw new AcpError(-32602, 'Invalid session ID');
        const saved = await records.load(id);
        if (!saved || saved.cwd !== cwd || (saved.used && !saved.nativeId)) throw new AcpError(-32602, 'No resumable CLI conversation in this workspace');
        if (closed) throw new AcpError(-32600, 'Connection closed');
        if (!sessions.has(id)) sessions.set(id, {});
        return {};
      }
      const sessionId = randomUUID();
      await records.create(sessionId, cwd);
      if (closed) throw new AcpError(-32600, 'Connection closed');
      sessions.set(sessionId, {});
      return { sessionId };
    }
    if (method !== 'session/prompt' && method !== 'session/cancel' && method !== 'session/close') {
      throw new AcpError(-32601, 'Method not supported');
    }
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const session = sessions.get(sessionId);
    if (!session && method === 'session/close') return {};
    if (!session) throw new AcpError(-32002, 'Unknown session');
    if (method === 'session/cancel' || method === 'session/close') {
      session.active?.controller.abort();
      if (method === 'session/close') {
        sessions.delete(sessionId);
        await session.active?.done;
      }
      return {};
    }
    if (session.active) throw new AcpError(-32600, 'Session already has an active prompt');
    const prompt = promptBlocks(params.prompt);
    promptText(prompt);
    const active = new AbortController();
    let finish!: () => void;
    session.active = { controller: active, done: new Promise((resolve) => { finish = resolve; }) };
    const update = (item: object): void => acpFrame('session/update', { sessionId, update: item });
    try {
      return await records.lock(sessionId, async () => {
        if (active.signal.aborted) return { stopReason: 'cancelled' };
        const saved = await records.load(sessionId);
        if (!saved || (saved.used && (!resumable || !saved.nativeId))) {
          throw new AcpError(-32602, 'The CLI did not provide a resumable conversation. Start a new session.');
        }
        const now = new Date().toISOString();
        const native: HarnessSession = {
          id: sessionId, route: 'local', nativeHarness: harness.command, workspace: saved.cwd,
          provider: harness.provider, accountId: null, model: null, effort: '',
          status: 'active', createdAt: now, updatedAt: now,
          ...(saved.nativeId ? { nativeSessionId: saved.nativeId } : {}),
        };
        let streamError: string | undefined;
        const adapter = createCliAcpPrompt({
          harness, session: native, permissionMode: permissionMode ?? 'ask', model: null,
          environment: permissionMode ? harness.permissionEnv?.[permissionMode] ?? {} : {}, images: [], run: {},
          checkpoint: { persistNow: async () => {}, touch: () => {}, response: () => {} },
          sharedObserver: {
            onActivity: (event) => {
              const item = acpActivityUpdate(event);
              if (item) update(item);
            },
            onThought: (text) => update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } }),
          },
          onOutputStart: () => {},
          onStreamError: (error) => { streamError = error.message; },
        }, active.signal);
        const reply = await requestAcpPrompt(adapter.request, sessionId, prompt);
        if (reply.stopReason === 'cancelled') {
          if (native.nativeSessionId && !native.nativeSessionPreallocated) {
            await records.save(sessionId, { ...saved, used: true, nativeId: native.nativeSessionId });
          }
          return reply;
        }
        const turn = reply.result;
        // Keep a confirmed thread even when the vendor reports a turn error.
        const nativeId = turn.nativeSessionId ?? (native.nativeSessionPreallocated ? undefined : native.nativeSessionId);
        await records.save(sessionId, { ...saved, used: Boolean(nativeId || !turn.isError), nativeId });
        if (turn.isError) throw nativeTurnFailure(harness, turn).failure;
        if (streamError) throw new Error(streamError);
        // ACP text is append-only. A CLI may redraw the answer or print banners
        // and notices. The native parser's final answer is authoritative.
        if (turn.text) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: turn.text } });
        return { stopReason: reply.stopReason };
      });
    } finally {
      delete session.active;
      finish();
    }
  }, async () => {
    closed = true;
    for (const session of sessions.values()) session.active?.controller.abort();
  });
}
