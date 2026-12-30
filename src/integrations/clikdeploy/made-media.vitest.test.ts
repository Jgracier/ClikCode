import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepMadeMedia, readyMadeMedia, MADE_MEDIA_MAX_BYTES } from './made-media.js';

const connection = { url: 'https://platform.example/', key: 'k-123' };
const text = (body: unknown) => ({ content: [{ type: 'text', text: typeof body === 'string' ? body : JSON.stringify(body) }] });
const ready = { id: 'abc123', kind: 'image', status: 'ready', url: '/api/assistant/media/abc123', prompt: 'a fox', show: '![a fox](/api/assistant/media/abc123?kind=image)' };
const answering = (bytes: Uint8Array, type = 'image/png', status = 200) =>
  vi.fn(async () => new Response(bytes, { status, headers: { 'content-type': type } }));
const parsed = (result: { content: Array<{ text: string }> } | undefined) => JSON.parse(result!.content[0]!.text) as Record<string, any>;

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'made-media-')); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe('readyMadeMedia', () => {
  it('names a finished item, directly or one level into data or result', () => {
    expect(readyMadeMedia(ready)).toEqual({ id: 'abc123', path: '/api/assistant/media/abc123' });
    expect(readyMadeMedia({ data: ready })).toEqual({ id: 'abc123', path: '/api/assistant/media/abc123' });
    expect(readyMadeMedia({ result: ready })).toEqual({ id: 'abc123', path: '/api/assistant/media/abc123' });
  });

  it('names nothing for a pending or failed one, another address, another kind, or a query on the address', () => {
    expect(readyMadeMedia({ ...ready, status: 'pending' })).toBeUndefined();
    expect(readyMadeMedia({ ...ready, status: 'failed' })).toBeUndefined();
    expect(readyMadeMedia({ ...ready, url: 'https://evil.example/api/assistant/media/abc123' })).toBeUndefined();
    expect(readyMadeMedia({ ...ready, url: '/api/assistant/media/../../secret' })).toBeUndefined();
    expect(readyMadeMedia({ ...ready, url: '/api/assistant/media/abc123?kind=image' })).toBeUndefined();
    expect(readyMadeMedia({ ...ready, kind: 'document' })).toBeUndefined();
  });
});

describe('keepMadeMedia', () => {
  it('fetches a finished item with the call\'s key, keeps it under the directory, and says where', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
    const get = answering(png);
    const result = await keepMadeMedia(text(ready), connection, { fetch: get, directory: dir });
    expect(get).toHaveBeenCalledWith('https://platform.example/api/assistant/media/abc123', { headers: { authorization: 'Bearer k-123' } });
    const body = parsed(result as never);
    expect(body.savedTo).toBe(join(dir, 'abc123.png'));
    expect(body.savedNote).toContain(join(dir, 'abc123.png'));
    expect(body.show).toBe(ready.show);
    expect([...(await readFile(body.savedTo))]).toEqual([...png]);
    expect((await stat(body.savedTo)).mode & 0o777).toBe(0o600);
  });

  it('names the extension from what the platform sent', async () => {
    const result = await keepMadeMedia(text({ ...ready, kind: 'audio' }), connection, { fetch: answering(new Uint8Array([1, 2]), 'audio/mpeg'), directory: dir });
    expect(parsed(result as never).savedTo).toBe(join(dir, 'abc123.mp3'));
  });

  it('keeps it inside data when the tool\'s answer was wrapped', async () => {
    const result = await keepMadeMedia(text({ success: true, data: ready }), connection, { fetch: answering(new Uint8Array([1])), directory: dir });
    const body = parsed(result as never);
    expect(body.data.savedTo).toBe(join(dir, 'abc123.png'));
    expect(body.savedTo).toBeUndefined();
  });

  it('says it could not be kept, and where it still is, when the fetch or the size fails', async () => {
    const refused = parsed((await keepMadeMedia(text(ready), connection, { fetch: answering(new Uint8Array(), 'text/plain', 403), directory: dir })) as never);
    expect(refused.savedTo).toBeUndefined();
    expect(refused.savedNote).toContain('could not be saved');
    expect(refused.savedNote).toContain('403');
    const empty = parsed((await keepMadeMedia(text(ready), connection, { fetch: answering(new Uint8Array(0)), directory: dir })) as never);
    expect(empty.savedNote).toContain('empty or too large');
    const huge = vi.fn(async () => new Response(new Uint8Array(4), { headers: { 'content-length': String(MADE_MEDIA_MAX_BYTES + 1) } }));
    expect(parsed((await keepMadeMedia(text(ready), connection, { fetch: huge, directory: dir })) as never).savedNote).toContain('larger than the platform keeps');
  });

  it('leaves every other answer exactly as it came, and fetches nothing', async () => {
    const get = vi.fn();
    const pending = text({ ...ready, status: 'pending' });
    const words = text('Nothing to show.');
    const errored = { ...text(ready), isError: true };
    for (const answer of [pending, words, errored, { content: [{ type: 'image', data: 'x' }] }, undefined]) {
      expect(await keepMadeMedia(answer as never, connection, { fetch: get as never, directory: dir })).toBe(answer);
    }
    expect(get).not.toHaveBeenCalled();
  });
});
