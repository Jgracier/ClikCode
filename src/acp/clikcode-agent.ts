import type Conf from 'conf';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { readState } from '../session/state/read.js';
import { captureStdout, IdeBridge } from '../ide/bridge.js';
import type { IdeEvent, IdeRequest } from '../ide/protocol.js';
import type { HarnessQuestionRequest, HarnessQuestionResult } from '../harness/events/question.js';
import { AcpError, promptText, serveAcp } from './stdio.js';
import { acpActivityUpdate } from './activity.js';

interface Turn {
  id: string;
  text: string;
  stopped: boolean;
  started: boolean;
  sent: string;
  failure?: string;
  done: (stopReason: string) => void;
  fail: (error: Error) => void;
}
interface Session {
  bridge: IdeBridge;
  turn?: Turn;
}

export async function runClikCodeAcp(config: Conf): Promise<void> {
  const write = process.stdout.write.bind(process.stdout);
  const previousOutputMode = process.env.CLIKCODE_OUTPUT_MODE;
  const originalWrite = process.stdout.write;
  process.env.CLIKCODE_OUTPUT_MODE = 'json';
  captureStdout({ send: () => {} });

  const send = (frame: object) => write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  const sessions = new Map<string, Session>();
  const bridges = new Set<IdeBridge>();
  const loading = new Set<string>();
  const approvals = new Map<string, { session: Session; id: string }>();
  const clientResponses = new Map<string, { session: Session; resolve: (result: unknown) => void }>();
  const openings = new Map<string, (error?: Error, sessionId?: string) => void>();
  let initialized = false;
  let closed = false;
  let clientCanElicit = false;

  const update = (sessionId: string, item: object): void => {
    send({ method: 'session/update', params: { sessionId, update: item } });
  };
  const append = (sessionId: string, text: string): void => {
    if (text) update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
  };

  async function open(cwd: string, existingId?: string): Promise<string> {
    let sessionId = existingId ?? '';
    const openId = randomUUID();
    let session: Session;
    const bridge = new IdeBridge(config, { send: (event: IdeEvent) => {
      // The bridge can synchronously report readiness while being constructed.
      if (event.type === 'ready') return;
      const turn = session?.turn;
      if (event.type === 'result' && event.requestId === openId) {
        const complete = openings.get(openId);
        openings.delete(openId);
        const id = (event.data as { sessionId?: unknown } | undefined)?.sessionId;
        if (!event.ok || typeof id !== 'string') complete?.(new Error(event.error ?? 'Could not open conversation'));
        else complete?.(undefined, id);
      }
      if (!turn) return;
      if (event.type === 'turn-start' && event.submissionId === turn.id) {
        turn.started = true;
      } else if (event.type === 'send-complete' && event.id === turn.id) {
        if (turn.stopped) turn.done('cancelled');
        else if (turn.failure || !turn.started) turn.fail(new Error(turn.failure ?? 'ClikCode did not start the submitted turn'));
        else if (turn.text !== turn.sent) turn.fail(new Error('The harness replaced an answer that ACP had already streamed'));
        else turn.done('end_turn');
      } else if (event.type === 'notice' && event.level === 'error') {
        turn.failure = event.message;
      } else if (event.type === 'sign-in') {
        turn.failure = 'Sign in to the selected harness in ClikCode before using ACP';
        bridge.handle({ type: 'sign-in-result', id: event.id, error: turn.failure });
      } else if (event.type === 'sign-in-link' && !event.done) {
        turn.failure = 'Sign in to the selected harness in ClikCode before using ACP';
        bridge.handle({ type: 'sign-in-cancel', id: event.id });
      } else if (event.type === 'ui-request') {
        turn.failure = 'This request needs a choice in ClikCode';
        bridge.handle({ type: 'ui-response', id: event.id, result: { cancelled: true } });
      } else if (event.type === 'worker') {
        const worker = event.event;
        if (worker.type === 'delta') {
          turn.text = worker.mode === 'append' ? turn.text + worker.text : worker.text;
          if (turn.text.startsWith(turn.sent)) {
            append(sessionId, turn.text.slice(turn.sent.length));
            turn.sent = turn.text;
          }
        } else if (worker.type === 'turn-error' || worker.type === 'submit-rejected') {
          turn.failure = worker.message;
        } else if (worker.type === 'waiting-stop' && worker.stopped && worker.turn?.sendId === turn.id) {
          turn.stopped = true;
        } else if (worker.type === 'question-request') {
          if (!clientCanElicit) {
            bridge.handle({ type: 'question-response', id: worker.id, result: { kind: 'cancelled' } satisfies HarnessQuestionResult });
          } else {
            const requestId = randomUUID();
            clientResponses.set(requestId, { session, resolve: (result) => {
              bridge.handle({ type: 'question-response', id: worker.id, result: questionResult(result, worker.request) });
            } });
            send({ id: requestId, method: 'elicitation/create', params: questionElicitation(worker.request, sessionId, randomUUID()) });
          }
        } else if (worker.type === 'approval-request') {
          const id = randomUUID();
          approvals.set(id, { session, id: worker.id });
          clientResponses.set(id, { session, resolve: (result) => {
            const choice = (result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome;
            session.bridge.handle({ type: 'approval-response', id: worker.id, approved: choice?.outcome === 'selected' && choice.optionId === 'allow' });
          } });
          send({ id, method: 'session/request_permission', params: {
            sessionId,
            toolCall: {
              toolCallId: worker.callId ?? worker.id, title: worker.title, kind: 'other', status: 'pending',
            },
            options: [
              { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
            ],
          } });
        } else if (worker.type === 'activity') {
          const item = acpActivityUpdate(worker.event);
          if (item) update(sessionId, item);
        }
      }
    } });
    session = { bridge };
    bridges.add(bridge);
    try {
      sessionId = await new Promise<string>((resolve, reject) => {
        openings.set(openId, (error, id) => error || !id ? reject(error ?? new Error('Missing session ID')) : resolve(id));
        bridge.handle({ type: 'open', requestId: openId, workspace: cwd, mode: existingId ? 'resume' : 'new', sessionId: existingId });
      });
      sessions.set(sessionId, session);
      return sessionId;
    } catch (error) {
      bridges.delete(bridge);
      await bridge.shutdown();
      throw error;
    }
  }

  function cancel(session: Session): void {
    const turn = session.turn;
    if (!turn) return;
    turn.stopped = true;
    for (const [id, approval] of approvals) {
      if (approval.session !== session) continue;
      approvals.delete(id);
      const resolve = clientResponses.get(id);
      clientResponses.delete(id);
      resolve?.resolve(undefined);
    }
    session.bridge.handle({ type: 'cancel', restoreDraft: false, trigger: 'programmatic', sendId: turn.id } satisfies IdeRequest);
  }

  try {
    await serveAcp(async (method, params) => {
      if (method === 'initialize') {
        initialized = true;
        const capabilities = params.clientCapabilities as Record<string, any> | undefined;
        clientCanElicit = Boolean(capabilities?.elicitation?.form);
        return { protocolVersion: 1, agentInfo: { name: 'clikcode', version: '1' },
          agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } }, authMethods: [] };
      }
      if (closed || !initialized) throw new AcpError(-32600, 'Initialize the connection first');
      if (method === 'session/close') {
        const sessionId = params.sessionId;
        const session = typeof sessionId === 'string' ? sessions.get(sessionId) : undefined;
        if (!session) return {};
        cancel(session);
        for (const [id, pending] of clientResponses) if (pending.session === session) {
          clientResponses.delete(id);
          pending.resolve(undefined);
        }
        sessions.delete(sessionId as string);
        bridges.delete(session.bridge);
        await session.bridge.shutdown();
        return {};
      }
      if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
        if (typeof params.cwd !== 'string' || !isAbsolute(params.cwd)) throw new AcpError(-32602, 'An absolute workspace path is required');
        if (params.mcpServers !== undefined && (!Array.isArray(params.mcpServers) || params.mcpServers.length)) {
          throw new AcpError(-32602, 'Configure MCP servers in ClikCode before using ACP');
        }
        if (method === 'session/new') return { sessionId: await open(params.cwd) };
        const sessionId = params.sessionId;
        if (typeof sessionId !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(sessionId)
            || sessions.has(sessionId) || loading.has(sessionId)) {
          throw new AcpError(-32602, 'Expected a saved conversation ID that is not already open');
        }
        loading.add(sessionId);
        try {
          const saved = (await readState({ transcripts: [sessionId] })).sessions.find((chat) => chat.id === sessionId);
          if (!saved || saved.foldedInto || saved.movedTo || saved.workspace !== params.cwd) {
            throw new AcpError(-32602, 'No saved conversation with that ID in this workspace');
          }
          await open(params.cwd, sessionId);
          if (method === 'session/load') {
            for (const message of saved.messages ?? []) {
              if (message.automatic || (message.role !== 'user' && message.role !== 'assistant')) continue;
              update(sessionId, {
                sessionUpdate: message.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk',
                content: { type: 'text', text: message.content },
              });
            }
          }
          return {};
        } finally {
          loading.delete(sessionId);
        }
      }
      if (method !== 'session/prompt' && method !== 'session/cancel') throw new AcpError(-32601, 'Method not supported');
      const session = typeof params.sessionId === 'string' ? sessions.get(params.sessionId) : undefined;
      if (!session) throw new AcpError(-32602, 'Unknown session');
      if (method === 'session/cancel') { cancel(session); return; }
      if (session.turn) throw new AcpError(-32600, 'Session already has an active prompt');
      if (session.bridge.workerTurnRunning) throw new AcpError(-32600, 'ClikCode already has a turn running in this session');
      const text = promptText(params.prompt);
      if (/^[!/]/.test(text.trimStart())) throw new AcpError(-32602, 'ClikCode terminal commands are not available over ACP');
      try {
        const stopReason = await new Promise<string>((done, fail) => {
          const id = randomUUID();
          session.turn = { id, text: '', stopped: false, started: false, sent: '', done, fail };
          session.bridge.handle({ type: 'send', id, text });
        });
        return { stopReason };
      } finally {
        delete session.turn;
        for (const [id, approval] of approvals) if (approval.session === session) {
          approvals.delete(id);
          const resolve = clientResponses.get(id);
          clientResponses.delete(id);
          resolve?.resolve(undefined);
        }
        for (const [id, pending] of clientResponses) {
          if (pending.session !== session) continue;
          pending.resolve(undefined);
          clientResponses.delete(id);
        }
      }
    }, async () => {
      closed = true;
      for (const finish of openings.values()) finish(new Error('ACP connection closed'));
      openings.clear();
      for (const pending of clientResponses.values()) pending.resolve(undefined);
      clientResponses.clear();
      for (const session of sessions.values()) {
        cancel(session);
        session.turn?.fail(new Error('ACP connection closed'));
      }
      await Promise.allSettled([...bridges].map((bridge) => bridge.shutdown()));
    }, process.stdin, write, (id, result) => {
      const resolve = clientResponses.get(id);
      if (!resolve) return;
      clientResponses.delete(id);
      approvals.delete(id);
      resolve.resolve(result);
    });
  } finally {
    process.stdout.write = originalWrite;
    if (previousOutputMode === undefined) delete process.env.CLIKCODE_OUTPUT_MODE;
    else process.env.CLIKCODE_OUTPUT_MODE = previousOutputMode;
  }
}

export function questionElicitation(request: HarnessQuestionRequest, sessionId: string, toolCallId: string): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const question of request.questions) {
    const options = question.options.map((option) => ({
      const: option.label,
      title: option.label,
      ...(option.description ? { description: option.description } : {}),
    }));
    const property: Record<string, unknown> = {
      type: question.multiSelect ? 'array' : 'string',
      title: question.header ?? question.prompt,
      ...(question.secret ? { format: 'password' } : {}),
    };
    if (question.multiSelect) property.items = { type: 'string', ...(options.length ? { oneOf: options } : {}) };
    else if (options.length) property.oneOf = options;
    if (question.initial && !question.multiSelect) property.default = question.initial;
    if (options.length) property.description = question.prompt;
    properties[question.id] = property;
    if (!question.optional) required.push(question.id);
  }
  return {
    sessionId,
    toolCallId,
    mode: 'form',
    message: request.title,
    requestedSchema: { type: 'object', properties, ...(required.length ? { required } : {}) },
  };
}

export function questionResult(raw: unknown, request: HarnessQuestionRequest): HarnessQuestionResult {
  if (!raw || typeof raw !== 'object' || (raw as { action?: unknown }).action !== 'accept') return { kind: 'cancelled' };
  const content = (raw as { content?: unknown }).content;
  if (!content || typeof content !== 'object' || Array.isArray(content)) return { kind: 'answered', answers: {} };
  const values = content as Record<string, unknown>;
  const answers: Record<string, readonly string[]> = {};
  for (const question of request.questions) {
    const rawValue = values[question.id];
    const selected = Array.isArray(rawValue) ? rawValue : rawValue === undefined || rawValue === null ? [] : [rawValue];
    const allowed = question.options.map((option) => option.label);
    const answer = selected
      .filter((value): value is string => typeof value === 'string')
      .filter((value) => !allowed.length || allowed.includes(value) || question.allowFreeText);
    if (answer.length) answers[question.id] = answer;
  }
  return { kind: 'answered', answers };
}
