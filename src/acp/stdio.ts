import { createInterface } from 'node:readline';

type Id = string | number | null;
type Params = Record<string, unknown>;

export class AcpError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

export async function serveAcp(
  handle: (method: string, params: Params) => Promise<unknown>,
  close: () => Promise<void>,
  input: NodeJS.ReadableStream = process.stdin,
  output: (line: string) => void = process.stdout.write.bind(process.stdout),
  onResponse?: (id: string, result: unknown) => void,
): Promise<void> {
  const write = (frame: object): void => { output(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n'); };
  const fail = (id: Id, code: number, message: string): void => write({ id, error: { code, message } });
  const lines = createInterface({ input, crlfDelay: Infinity });
  const inFlight = new Set<Promise<void>>();
  lines.on('line', (line) => {
    if (!line.trim()) return;
    let data: unknown;
    try { data = JSON.parse(line); } catch { fail(null, -32700, 'Invalid JSON'); return; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) { fail(null, -32600, 'Invalid request'); return; }
    if ('id' in data && typeof data.id === 'string' && !('method' in data) && ('result' in data || 'error' in data)) {
      if ('jsonrpc' in data && data.jsonrpc === '2.0') onResponse?.(data.id, 'result' in data ? data.result : undefined);
      return;
    }
    const request = data as { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
    const id = request.id === null || typeof request.id === 'string' || typeof request.id === 'number' ? request.id : undefined;
    if (request.jsonrpc !== '2.0' || typeof request.method !== 'string' || ('id' in request && id === undefined)) {
      fail(id ?? null, -32600, 'Invalid request');
      return;
    }
    if (request.params !== undefined && (!request.params || typeof request.params !== 'object' || Array.isArray(request.params))) {
      if (id !== undefined) fail(id, -32602, 'Invalid parameters');
      return;
    }
    const method = request.method;
    const task = Promise.resolve().then(() => handle(method, (request.params ?? {}) as Params)).then(
      (result) => { if (id !== undefined) write({ id, result: result ?? null }); },
      (error: unknown) => {
        if (id !== undefined) fail(id, error instanceof AcpError ? error.code : -32603, error instanceof Error ? error.message : 'Request failed');
      },
    );
    inFlight.add(task);
    void task.finally(() => inFlight.delete(task));
  });
  await new Promise<void>((resolve) => lines.once('close', resolve));
  await close();
  await Promise.allSettled(inFlight);
}

export function acpFrame(method: string, params: object): void {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
}

export function promptBlocks(value: unknown): Array<{ type: string; [key: string]: unknown }> {
  if (!Array.isArray(value) || !value.length) throw new AcpError(-32602, 'A prompt is required');
  if (!value.every((block) => block && typeof block === 'object' && typeof block.type === 'string')) {
    throw new AcpError(-32602, 'Invalid prompt content block');
  }
  return value;
}

export function promptText(value: unknown, allowEmptyText = false): string {
  const text = promptBlocks(value).map((block) => {
    if (block?.type === 'text' && typeof block.text === 'string') return block.text;
    if (block?.type === 'resource_link' && typeof block.uri === 'string') return block.uri;
    throw new AcpError(-32602, 'This endpoint accepts text and resource links only');
  }).join('\n');
  if (!allowEmptyText && !text.trim()) throw new AcpError(-32602, 'A prompt is required');
  return text;
}
