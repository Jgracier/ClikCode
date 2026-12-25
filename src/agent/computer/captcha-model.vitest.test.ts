/** One-shot vision asks that answer a captcha challenge. A picture of the puzzle goes to the
 * account's own ClikDeploy Gateway model -- the same OpenAI-compatible `/v1/chat/completions`
 * the agent loop uses -- and only its answer comes back. This is ClikCode's built-in solver,
 * the same capability other agents get from an external captcha-solving service, except
 * nothing leaves this machine but the puzzle's pixels: no third party, no key to keep, and
 * the local tab keeps its cookies and signed-in profile. */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ModelClient } from '../model-client.js';
import { askClickPoints } from './captcha-model.js';

let server: http.Server;
let baseUrl: string;
let reply: { status?: number; body?: string; chunks?: Array<string | Record<string, unknown>> };
let received: Array<{ url: string; body: Record<string, unknown> }> = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      received.push({ url: req.url ?? '', body: JSON.parse(raw) as Record<string, unknown> });
      const current = reply;
      if (current.status) { res.writeHead(current.status, { 'content-type': 'application/json' }); res.end(current.body ?? '{}'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const text = JSON.stringify({ id: 'x', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: current.chunks?.join('') ?? '' }, finish_reason: 'stop' }] });
      res.write(`data: ${text}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>(resolve => { server.close(() => resolve()); });
});

beforeEach(() => { received = []; });

const image = { mimeType: 'image/jpeg', data: 'aGk' };

/** A client against the local SSE server, the shape gatewayModelClient returns. */
const clientOf = async (): Promise<ModelClient> => {
  const { OpenAIModelClient } = await import('../models/openai-client.js');
  return new OpenAIModelClient({ baseUrl, apiKey: 'k', model: 'vision-test', vision: true });
};

describe('an ask over the Gateway', () => {
  it('sends the picture with a system prompt and no tools, to every voter, and answers what they share', async () => {
    reply = { chunks: ['```json\n{"points": [{"x": 0.4, "y": 0.6}]}\n```'] };
    const points = await askClickPoints(image, 'Click the odd one out', { modelClientsOf: async () => [await clientOf(), await clientOf()] });
    expect(points).toHaveLength(1);
    expect(points![0]!.x).toBeCloseTo(0.4);
    expect(received).toHaveLength(2);
    const sent = received[0]!;
    expect(sent.url).toBe('/v1/chat/completions');
    expect(sent.body.tools).toBeUndefined();
    const messages = sent.body.messages as Array<{ role: string; content: unknown }>;
    expect(messages[0]!.role).toBe('system');
    // The picture rides on the user message as an inline data part.
    const parts = messages[1]!.content as Array<{ type: string }>;
    expect(parts[0]!.type).toBe('text');
    expect(parts[1]!.type).toBe('image_url');
  });

  it('asks the voters to say a drag puzzle is one (no click spots), so the caller asks for its drags instead', async () => {
    reply = { chunks: ['{"points": []}'] };
    expect(await askClickPoints(image, 'Drag the letter to the place where it fits', { modelClientsOf: async () => [await clientOf(), await clientOf()] })).toEqual([]);
    const sent = (received[0]!.body.messages as Array<{ content: Array<{ type: string; text?: string }> }>)[1]!.content[0]!.text ?? '';
    expect(sent).toMatch(/answered by dragging .* answer \{"points": \[\]\}/);
  });

  it('answers nothing, rather than guessing, when no voter can be reached or none makes sense', async () => {
    const broken = async (): Promise<ModelClient> => {
      const { OpenAIModelClient } = await import('../models/openai-client.js');
      return new OpenAIModelClient({ baseUrl: 'http://127.0.0.1:1', apiKey: 'k', model: 'x' });
    };
    expect(await askClickPoints(image, 'Click the odd one out', { modelClientsOf: async () => [await broken(), await broken()] })).toBeUndefined();
    reply = { chunks: ['I cannot see anything to click.'] };
    expect(await askClickPoints(image, 'Click the odd one out', { modelClientsOf: async () => [await clientOf(), await clientOf()] })).toBeUndefined();
    expect(await askClickPoints(image, 'Click the odd one out', { modelClientsOf: async () => [] })).toBeUndefined();
    // A lone voter agrees with nobody: no spots to click, never its unchecked guess.
    reply = { chunks: ['{"points": [{"x": 0.4, "y": 0.6}]}'] };
    expect(await askClickPoints(image, 'Click the odd one out', { modelClientsOf: async () => [await clientOf()] })).toEqual([]);
  });
});

describe('one outlined square at a time', () => {
  const fake = (text: string | Error): ModelClient => ({ step: async () => { if (text instanceof Error) throw text; return { text } as never; } } as unknown as ModelClient);
  const question = { image: { mimeType: 'image/jpeg', data: 'eA==' }, instruction: 'Select all squares with buses', target: 'buses', size: 4 };

  it('lets the majority of the models that answered decide, and calls a tie or silence no', async () => {
    const { askTileMatch } = await import('./captcha-model.js');
    expect(await askTileMatch(question, { modelClientsOf: async () => [fake('Yes.'), fake('yes'), fake('No')] })).toBe(true);
    expect(await askTileMatch(question, { modelClientsOf: async () => [fake('No'), fake('Yes'), fake('no.')] })).toBe(false);
    // One model failed: a 1-1 split is no answer, and neither is a lone yes (the grid takes both as no).
    expect(await askTileMatch(question, { modelClientsOf: async () => [fake('Yes'), fake(new Error('down')), fake('No')] })).toBeUndefined();
    expect(await askTileMatch(question, { modelClientsOf: async () => [fake('Yes'), fake(new Error('down')), fake(new Error('down'))] })).toBeUndefined();
    expect(await askTileMatch(question, { modelClientsOf: async () => [fake(new Error('down')), fake('maybe')] })).toBeUndefined();
  });

  it('takes one yes when the widget said a matching square is still unselected', async () => {
    const { askTileMatch } = await import('./captcha-model.js');
    // The majority said no last time and the widget refused that: a single voter that sees the target now decides.
    expect(await askTileMatch({ ...question, lenient: true }, { modelClientsOf: async () => [fake('No'), fake('no'), fake('Yes')] })).toBe(true);
    expect(await askTileMatch({ ...question, lenient: true }, { modelClientsOf: async () => [fake('No'), fake('no'), fake('No')] })).toBe(false);
    expect(await askTileMatch(question, { modelClientsOf: async () => [fake('No'), fake('no'), fake('Yes')] })).toBe(false);
  });

  it('asks about the outlined square and says how a split photo counts', async () => {
    const { tileQuestionText } = await import('./captcha-model.js');
    expect(tileQuestionText(question)).toMatch(/red-outlined square contain any part of buses\? The squares together form one photo/);
    expect(tileQuestionText({ ...question, size: 3 })).toMatch(/Each square is a separate photo/);
  });
});

describe('where to click on a free-form challenge', () => {
  it('reads a list of points or a single point, fenced or not, and drops ones outside the picture', async () => {
    const { parsePoints } = await import('./captcha-model.js');
    expect(parsePoints('```json\n{"points": [{"x": 0.2, "y": 0.4}, {"x": 1.4, "y": 0.1}]}\n```')).toEqual([{ x: 0.2, y: 0.4 }]);
    expect(parsePoints('The odd one is the star. {"x": 0.53, "y": 0.4}')).toEqual([{ x: 0.53, y: 0.4 }]);
    expect(parsePoints('{"points": []}')).toEqual([]);
    expect(parsePoints('I cannot tell.')).toBeUndefined();
  });
});

describe('reading text and spoken digits', () => {
  it('reads the typed text, without spaces, and refuses an implausibly long one', async () => {
    const { parseCaptchaText, askCaptchaText } = await import('./captcha-model.js');
    expect(parseCaptchaText('```json\n{"text": "Xk d7DE"}\n```')).toBe('Xkd7DE');
    expect(parseCaptchaText('{"text": "this is far too long to be a code"}')).toBeUndefined();
    const fake = (text: string): ModelClient => ({ step: async () => ({ text }) } as unknown as ModelClient);
    // A reading two voters share wins; two that disagree leave it unread (never the first voter's guess).
    expect(await askCaptchaText({ mimeType: 'image/png', data: 'eA==' }, { modelClientsOf: async () => [fake('{"text":"XKd1DE"}'), fake('{"text":"XKd7DE"}'), fake('{"text":"XKd7DE"}')] })).toBe('XKd7DE');
    expect(await askCaptchaText({ mimeType: 'image/png', data: 'eA==' }, { modelClientsOf: async () => [fake('{"text":"ab12"}'), fake('{"text":"ab1z"}')] })).toBeUndefined();
    expect(await askCaptchaText({ mimeType: 'image/png', data: 'eA==' }, { modelClientsOf: async () => [fake('{"text":"ab12"}')] })).toBeUndefined();
  });

  it('spells the code one character at a time when three voters each misread a different character', async () => {
    const { characterVote } = await import('./captcha-model.js');
    expect(characterVote(['K7mP4x', 'K7np4x', 'k7mP4x'])).toBe('K7mP4x');
    // Two readings, or three that split three ways on a character, settle nothing.
    expect(characterVote(['K7mP4x', 'K7np4x'])).toBeUndefined();
    expect(characterVote(['abc', 'abd', 'abe'])).toBeUndefined();
    expect(characterVote(['abc', 'abcd', undefined])).toBeUndefined();
  });

  it('turns spoken numbers into digits', async () => {
    const { spokenDigits } = await import('./captcha-model.js');
    expect(spokenDigits('Seven, two. oh four 9')).toBe('72049');
    expect(spokenDigits('thank you')).toBe('');
  });
});

describe('the spoken challenge is heard by Cartesia Ink first', () => {
  const connection = { baseUrl: 'https://gw.test', apiKey: 'k' };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  it('asks Cartesia Ink and no other speech model, whatever was refused before', async () => {
    const { askTranscript, TRANSCRIBE_MODEL } = await import('./captcha-model.js');
    expect(TRANSCRIBE_MODEL).toBe('ink-whisper');
    const asked: string[] = [];
    const fetchImpl = (async (_url: string, init: { body: FormData }) => { asked.push(String(init.body.get('model'))); return reply({ text: 'seven two' }); }) as unknown as typeof fetch;
    expect(await askTranscript(Buffer.from('x'), 'audio/mpeg', { connection, fetchImpl, rejected: 3 })).toBe('seven two');
    expect(asked).toEqual(['ink-whisper']);
  });
  it('returns Ink\'s words and names the model that heard', async () => {
    const { askTranscript } = await import('./captcha-model.js');
    const asked: string[] = []; const lines: string[] = [];
    const headers: Array<Record<string, string>> = [];
    const fetchImpl = (async (_url: string, init: { body: FormData; headers: Record<string, string> }) => { asked.push(String(init.body.get('model'))); headers.push(init.headers); return reply({ text: 'hello there friend' }); }) as unknown as typeof fetch;
    expect(await askTranscript(Buffer.from('x'), 'audio/mpeg', { connection, fetchImpl, trace: l => lines.push(l) })).toBe('hello there friend');
    expect(asked).toEqual(['ink-whisper']);
    // Internal work: subsidized-only, tagged apart from agent turns.
    expect(headers[0]).toMatchObject({ 'x-clikdeploy-spend': 'subsidized', 'x-tags': 'feature=captcha-audio' });
    expect(lines[0]).toMatch(/^audio: ink-whisper heard/);
  });
  it('says that Ink gave nothing and asks Ink once more (counted, not silent), never another vendor\'s model', async () => {
    const { askTranscript } = await import('./captcha-model.js');
    const asked: string[] = []; const lines: string[] = [];
    let calls = 0;
    const fetchImpl = (async (_url: string, init: { body: FormData }) => { asked.push(String(init.body.get('model'))); return calls++ === 0 ? reply({ error: 'x' }, 500) : reply({ text: 'seven two' }); }) as unknown as typeof fetch;
    expect(await askTranscript(Buffer.from('x'), 'audio/mpeg', { connection, fetchImpl, trace: l => lines.push(l) })).toBe('seven two');
    expect(asked).toEqual(['ink-whisper', 'ink-whisper']);
    expect(lines.join('\n')).toMatch(/ink-whisper gave nothing \(HTTP 500\)/);
    expect(lines.join('\n')).toMatch(/ink-whisper heard.*asked again/);
    // Two failures end it: no third model to fall to.
    const none = (async () => reply({ error: 'x' }, 500)) as unknown as typeof fetch;
    expect(await askTranscript(Buffer.from('x'), 'audio/mpeg', { connection, fetchImpl: none })).toBeUndefined();
  });
});

describe('a tile vote does not wait behind a slow Gateway voter', () => {
  const slow = (ms: number, text: string) => ({ name: 'slow', key: 'gateway:slow', client: { step: async () => { await new Promise(r => setTimeout(r, ms)); return { text }; } } as unknown as ModelClient });
  const quick = (name: string, text: string) => ({ name, key: `gateway:${name}`, client: { step: async () => ({ text }) } as unknown as ModelClient });
  const question = { image: { mimeType: 'image/png', data: 'x' }, instruction: 'Select all squares with buses', target: 'buses', size: 4 };
  it('settles on the two quick voters that match while the third is still thinking', async () => {
    const { askTileMatch } = await import('./captcha-model.js');
    const began = Date.now();
    expect(await askTileMatch(question, { voters: async () => [slow(3_000, 'no'), quick('a', 'yes'), quick('b', 'yes')] })).toBe(true);
    expect(Date.now() - began).toBeLessThan(1_500);
  });
  it('does not ask the third Gateway voter when the two leaders agree, and counts a seat the settled vote cancelled', async () => {
    const { askTileMatch, newMeter } = await import('./captcha-model.js');
    const asked: string[] = [];
    const seat = (name: string, ms: number, text: string) => ({ name, key: `gateway:${name}`, client: { step: async ({ signal }: { signal: AbortSignal }) => {
      asked.push(name);
      await new Promise<void>((resolve, reject) => { const t = setTimeout(resolve, ms); signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('aborted'), { name: 'AbortError' })); }, { once: true }); });
      return { text };
    } } as unknown as ModelClient });
    const agreeing = newMeter();
    expect(await askTileMatch(question, { meter: agreeing, voters: async () => [seat('a', 50, 'yes'), seat('b', 100, 'yes'), seat('c', 0, 'yes')] })).toBe(true);
    expect(asked).toEqual(['a', 'b']);
    expect(agreeing).toMatchObject({ asks: 2, cancelled: 0 });
    asked.length = 0;
    // A leader slower than the hedge: the third is asked, the two quick ones settle it, and the slow leader's cancelled ask is counted.
    const hedged = newMeter();
    expect(await askTileMatch(question, { meter: hedged, gatewayHedgeMs: 50, voters: async () => [seat('slow', 5_000, 'no'), seat('b', 10, 'yes'), seat('c', 10, 'yes')] })).toBe(true);
    expect(asked).toEqual(['slow', 'b', 'c']);
    expect(hedged).toMatchObject({ asks: 3, cancelled: 1 });
  });
});

describe('a voter that failed sits out', () => {
  it('for an hour when the refusal will not change in minutes (out of credit, no source it may spend), five minutes otherwise', async () => {
    const { benchFor } = await import('./captcha-model.js');
    const { ModelClientError } = await import('../models/gateway-client.js');
    expect(benchFor(new ModelClientError('402', { kind: 'quota', statusCode: 402 }))).toBe(60 * 60_000);
    expect(benchFor(new ModelClientError('no subsidized source', { kind: 'other', statusCode: 404 }))).toBe(60 * 60_000);
    expect(benchFor(new ModelClientError('busy', { kind: 'other', statusCode: 503 }))).toBe(5 * 60_000);
    expect(benchFor(new Error('socket hang up'))).toBe(5 * 60_000);
  });
});

describe('subsidized-only voters', () => {
  it('builds the default roster from live vision sources, excludes unavailable or repeatedly failing models, and keeps healthy reserves', async () => {
    const { subsidizedVisionVoters } = await import('./captcha-model.js');
    const list = {
      auto: null,
      models: [
        { id: 'gpt-4.1-mini', vision: true, sources: [{ id: 'microsoft-foundry', access: 'credit', status: 'serving', attempts7d: 80, successRate7d: 0.99 }] },
        { id: 'qwen4-max', vision: true, sources: [] },
        { id: 'nemotron-3.5-super-vl-120b-a12b', vision: true, sources: [{ id: 'nvidia', access: 'free', status: 'serving', attempts7d: 21, successRate7d: 0 }] },
        { id: 'qwen4-35b-a3b', vision: true, sources: [
          { id: 'ionet', access: 'paid', status: 'serving', attempts7d: 100, successRate7d: 1 },
          { id: 'vercel-gateway', access: 'credit', status: 'serving', attempts7d: 9, successRate7d: 0.9 },
        ] },
        { id: 'glm-5.3-flash', vision: true, sources: [{ id: 'ionet', access: 'paid', status: 'serving' }] },
        { id: 'gemma-4-31b', vision: true, access: 'credit' },
        { id: 'text-only', access: 'credit' },
        { id: 'new-free-vision', vision: true, sources: [{ id: 'new-provider', access: 'free', status: 'serving', attempts7d: 20, successRate7d: 0.95 }] },
        ...Array.from({ length: 8 }, (_, index) => ({ id: `extra-${index}`, vision: true, sources: [{ id: `provider-${index}`, access: 'free', status: 'serving', attempts7d: 10, successRate7d: 0.99 }] })),
      ],
    } as unknown as import('../../gateway/models.js').GatewayModelList;
    expect(subsidizedVisionVoters(list)).toEqual(['gpt-4.1-mini', 'qwen4-35b-a3b', 'gemma-4-31b', 'new-free-vision', 'extra-0', 'extra-1']);
  });

  it('ask subsidized-only, and a voter refused for want of a subsidized source sits out, counted; a spare answers in its place', async () => {
    const { askTileMatch, newMeter, isUnsubsidizedRefusal, unsubsidizedRefusals, resetCaptchaVoters, isBenched, benchFor, CAPTCHA_SUBSIDIZED_ONLY, GATEWAY_VOTERS } = await import('./captcha-model.js');
    const { ModelClientError } = await import('../models/gateway-client.js');
    expect(CAPTCHA_SUBSIDIZED_ONLY).toBe(true);
    // The two metered voters of 2026-12-09 are off the roster.
    expect(GATEWAY_VOTERS).not.toContain('qwen3.6-35b-a3b');
    expect(GATEWAY_VOTERS).not.toContain('gemma-4-26b-a4b');
    resetCaptchaVoters(); unsubsidizedRefusals.clear();
    const refusal = new ModelClientError('Gateway 404: No provider for model x is served from credit, a subscription or a free tier (X-ClikDeploy-Spend: subsidized). (no_provider_matches)', { kind: 'other', statusCode: 404 });
    expect(isUnsubsidizedRefusal(refusal)).toBe(true);
    expect(isUnsubsidizedRefusal(new ModelClientError('busy', { kind: 'other', statusCode: 503 }))).toBe(false);
    // Its only subsidized source is out of credit (a free tier's allowance spent): the same sit-out, an hour long.
    const spent = new ModelClientError('Gateway 503: Every provider that could serve this request is out of credit right now. (no_model_available)', { kind: 'other', statusCode: 503 });
    expect(isUnsubsidizedRefusal(spent)).toBe(true);
    expect(benchFor(spent)).toBe(60 * 60_000);
    const seat = (name: string, answer: string | Error) => ({ name, key: `gateway:${name}`, client: { step: async () => { if (answer instanceof Error) throw answer; return { text: answer }; } } as unknown as ModelClient });
    const meter = newMeter();
    const question = { image: { mimeType: 'image/png', data: 'x' }, instruction: 'Select all squares with buses', target: 'buses', size: 4 };
    expect(await askTileMatch(question, { meter, voters: async () => [seat('metered', refusal), seat('b', 'yes'), seat('c', 'yes'), seat('spare', 'yes')] })).toBe(true);
    expect(meter.unsubsidized).toEqual({ metered: 1 });
    expect(unsubsidizedRefusals.get('metered')).toBe(1);
    expect(isBenched('gateway:metered')).toBe(true);
    resetCaptchaVoters();
  });
});

describe('the whole numbered grid is asked at once', () => {
  const voter = (name: string, text: string) => ({ name, key: `gateway:${name}`, client: { step: async () => ({ text }) } as unknown as ModelClient });
  const question = { image: { mimeType: 'image/jpeg', data: 'x' }, instruction: 'Select all squares with buses', target: 'buses', size: 4 };
  it('names the squares most voters name, 1-based, and says the squares form one photo', async () => {
    const { askGridSquares, gridQuestionText, parseGridSquares } = await import('./captcha-model.js');
    expect(gridQuestionText(question)).toMatch(/4 by 4 grid of 16 squares[\s\S]*form one photo[\s\S]*any part of buses/);
    expect(parseGridSquares('{"squares": [3, 4, 4, 99, "x", 0]}', 16)).toEqual([3, 4]);
    expect(parseGridSquares('no idea', 16)).toBeUndefined();
    const got = await askGridSquares(question, { voters: async () => [voter('a', '{"squares":[2,3,6]}'), voter('b', '{"squares":[3,6,7]}'), voter('c', '{"squares":[3,6]}')] });
    expect(got).toEqual([3, 6]);
  });
  it('is no answer when fewer than two voters gave one, and an empty list is an answer (none match)', async () => {
    const { askGridSquares } = await import('./captcha-model.js');
    expect(await askGridSquares(question, { voters: async () => [voter('a', '{"squares":[1]}'), voter('b', 'I cannot help')] })).toBeUndefined();
    expect(await askGridSquares(question, { voters: async () => [voter('a', '{"squares":[]}'), voter('b', '{"squares": []}')] })).toEqual([]);
  });
});
