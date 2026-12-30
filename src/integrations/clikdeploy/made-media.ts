/** A picture, a voice or a video the platform made for this person (its `generate_media` tool): the file is kept on THIS machine.
 *
 * The platform keeps what a model made and answers its address, which only the signed-in person can fetch. A terminal cannot draw it
 * and an agent cannot open it, so the tool's answer is followed here: a finished item is fetched with the same key the call used, written
 * under ClikCode's own state directory, and the answer names where it is (`savedTo`), so the agent can tell the person the path.
 * Anything else the tool said stays as it was (including the line the canvas draws it from). A refusal, a video still being made and an
 * answer that is not this tool's are left alone. */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stateDirectory } from '../../session/store/paths.js';

type Json = Record<string, any>;

/** The address of one kept item on the platform (its owner only). */
const MEDIA_PATH = /^\/api\/assistant\/media\/([A-Za-z0-9_-]{1,64})$/;
/** The most a made file may be: the platform keeps no more than this, so a larger answer is not what it said. */
export const MADE_MEDIA_MAX_BYTES = 50 * 1024 * 1024;
const EXTENSIONS: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/ogg': 'ogg', 'audio/aac': 'aac', 'audio/flac': 'flac',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
};

export interface MadeMediaFetch { (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }): Promise<Response> }

/** The ready item a tool answer names, from its text, one level of `data`/`result` deep; undefined for anything else. */
export function readyMadeMedia(answer: unknown): { id: string; path: string } | undefined {
  const bodies: unknown[] = [answer];
  if (answer && typeof answer === 'object') for (const key of ['data', 'result']) bodies.push((answer as Json)[key]);
  for (const body of bodies) {
    if (!body || typeof body !== 'object') continue;
    const { url, status, kind } = body as Json;
    const match = typeof url === 'string' ? MEDIA_PATH.exec(url) : null;
    if (match && status === 'ready' && (kind === 'image' || kind === 'audio' || kind === 'video')) return { id: match[1]!, path: url };
  }
  return undefined;
}

/**
 * Follow a platform tool result: when it is a finished made item, fetch it with the call's key and keep it on this machine. Returns the
 * result with `savedTo` and a one-line `savedNote` added to the same JSON; every other result, and any failure to fetch or write, is
 * returned exactly as it came (a file that could not be kept is still on the platform, and the answer says so).
 */
export async function keepMadeMedia(
  result: Json | undefined,
  connection: { url: string; key: string },
  options: { fetch?: MadeMediaFetch; directory?: string; signal?: AbortSignal } = {},
): Promise<Json | undefined> {
  if (!result || result.isError === true) return result;
  const parts = result.content as Array<{ type?: string; text?: string }> | undefined;
  const at = parts?.findIndex((part) => part?.type === 'text' && typeof part.text === 'string' && part.text.includes('/api/assistant/media/')) ?? -1;
  if (!parts || at < 0) return result;
  let answer: Json;
  try { answer = JSON.parse(parts[at]!.text!) as Json; } catch { return result; } // fallback-ok: a tool that answered in words is not this tool's answer
  const ready = readyMadeMedia(answer);
  if (!ready) return result;
  const body = (answer.data && typeof answer.data === 'object' ? answer.data : answer.result && typeof answer.result === 'object' ? answer.result : answer) as Json;
  try {
    const get = options.fetch ?? ((url, init) => fetch(url, init));
    const res = await get(`${connection.url.replace(/\/+$/, '')}${ready.path}`, { headers: { authorization: `Bearer ${connection.key}` }, ...(options.signal ? { signal: options.signal } : {}) });
    if (!res.ok) throw new Error(`the platform answered ${res.status}`);
    const length = Number(res.headers.get('content-length') ?? 0);
    if (length > MADE_MEDIA_MAX_BYTES) throw new Error('the file is larger than the platform keeps');
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength === 0 || bytes.byteLength > MADE_MEDIA_MAX_BYTES) throw new Error('the file is empty or too large');
    const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    const extension = EXTENSIONS[type] ?? String(body.kind ?? 'bin');
    const directory = options.directory ?? join(stateDirectory(), 'media');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, `${ready.id}.${extension}`);
    await writeFile(file, bytes, { mode: 0o600 });
    body.savedTo = file;
    body.savedNote = `Saved on this machine at ${file}. In a terminal, tell the person this path.`;
  } catch (error) {
    body.savedNote = `It could not be saved on this machine (${error instanceof Error ? error.message : String(error)}); it is still kept on the platform.`;
  }
  const next = [...parts];
  next[at] = { ...parts[at], text: JSON.stringify(answer) };
  return { ...result, content: next };
}
