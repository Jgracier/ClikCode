/** Browser-host owned video: only the requested page and its popups, never the shared desktop. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { BrowserContext, Page } from 'playwright-core';
import { askHost, readHostJson } from './egress-host.js';
import { SENSITIVE, sensitiveValues } from './sensitive-fields.js';
import { hideKeyLikeText } from './secret-finder.js';
import { showsSecret } from './secret-scrubber.js';
import { showRecordedPointer } from './recorded-pointer.js';
import { quiet, swallowed } from '../../runtime/lifecycle-log.js';

const exec = promisify(execFile);
const KEY = /^[a-z0-9][a-z0-9._-]{0,119}$/i;
const MAX_MS = 15 * 60_000;
const DEMO_GUIDANCE = 'Demonstrate through the visible UI using ordinary clicks, typing and scrolling. Prepare the sequence before recording and batch consecutive UI actions to avoid tool-call gaps. Keep the pointer on relevant controls; do not move it to headings, blank space or unrelated elements just to create motion. Use subtle path variation rather than wide detours. Move directly to the next control when the page is ready; pause only for loading or to read an important prompt or result. Scroll in small readable sections. Complete setup and debugging outside the take. Do not use JavaScript or API shortcuts to stand in for user actions, manufacture results, or hide failures. Existing pointer movement and typing are paced naturally; avoid unnecessary waits.';
type Frame = { file: string; at: number };
type Recording = { page: Page; pages: Set<Page>; pointers: Map<Page, Promise<() => Promise<void>>>; dir: string; frames: Frame[]; started: number; timer?: NodeJS.Timeout; pending?: Promise<void>; withheld: number; bytes: number; stopping?: Promise<unknown>; error?: string };
const marker = (state: string, key: string): string => path.join(state, 'computer', 'video-recordings', `${key}.json`);

/** Fail closed when a frame cannot be inspected. Password and payment inputs are masked in the pixels too. */
export async function safeVideoFrame(page: Page): Promise<Buffer | undefined> {
  try {
    const safe = async (): Promise<boolean> => {
      if ((await sensitiveValues(page, true)).length) return false;
      for (const frame of page.frames()) {
        const text = await frame.locator('body').innerText({ timeout: 1500 });
        if (showsSecret(text) || hideKeyLikeText(text).hidden) return false;
      }
      return true;
    };
    if (!await safe()) return undefined;
    // Mask ordinary text inputs as well: a provider can put its key in an unlabelled input.
    const bytes = await page.screenshot({ type: 'jpeg', quality: 75, timeout: 3000,
      mask: page.frames().map(frame => frame.locator(`${SENSITIVE}, input:not([type=checkbox]):not([type=radio]), textarea`)), maskColor: '#202124' });
    return await safe() ? bytes : undefined;
  } catch { /* fallback-ok: no frame is kept when one cannot be taken masked */ return undefined; }
}

export function videoTimeline(frames: Frame[], ended: number): string {
  return frames.map((frame, i) => `file '${path.basename(frame.file)}'\nduration ${Math.max(0.001, ((frames[i + 1]?.at ?? ended) - frame.at) / 1000).toFixed(3)}\n`).join('')
    + `file '${path.basename(frames[frames.length - 1]!.file)}'\n`;
}

export class HostVideoRecordings {
  private readonly running = new Map<string, Recording>();
  constructor(private readonly state: string, private readonly context: BrowserContext) {
    context.on('page', this.popup);
  }
  private popup = (page: Page): void => {
    void page.opener().then(opener => {
      for (const held of this.running.values()) if (opener && held.pages.has(opener) && !held.stopping) this.attach(held, page);
    }).catch(quiet('agent/computer/video-recordings'));
  };
  private attach(held: Recording, page: Page): void {
    for (const other of this.running.values()) if (other !== held && other.pages.has(page)) throw new Error('This page is already being recorded.');
    held.pages.add(page);
    held.page = page;
    if (!held.pointers.has(page)) {
      const pointer = showRecordedPointer(page);
      held.pointers.set(page, pointer);
      void pointer.catch(() => { if (!page.isClosed()) held.error = 'Could not display the recording pointer. Stop to save the video.'; });
    }
  }
  private async find(target: unknown): Promise<Page> {
    if (typeof target !== 'string' || !/^[a-zA-Z0-9-]+$/.test(target)) throw new Error('A local browser page is required.');
    for (const page of this.context.pages()) {
      try {
        const session = await this.context.newCDPSession(page);
        try { const info = await session.send('Target.getTargetInfo'); if (info.targetInfo.targetId === target) return page; }
        finally { await session.detach(); }
      } catch (error) { if (!page.isClosed()) throw error; }
    }
    throw new Error('That page is no longer open in this browser.');
  }
  private queue: Promise<unknown> = Promise.resolve();
  handle(asked: Record<string, unknown>): Promise<unknown> {
    const result = this.queue.then(() => this.request(asked));
    this.queue = result.catch(quiet('agent/computer/video-recordings'));
    return result;
  }
  private async request(asked: Record<string, unknown>): Promise<unknown> {
    const key = String(asked.key ?? '');
    if (!KEY.test(key)) throw new Error('Invalid recording name.');
    const held = this.running.get(key);
    if (asked.videorec === 'status') return held ? { running: !held.stopping, frames: held.frames.length, withheld: held.withheld, startedAt: new Date(held.started).toISOString(), error: held.error } : { running: false };
    if (asked.videorec === 'attach') { if (held && !held.stopping) this.attach(held, await this.find(asked.target)); return { ok: true }; }
    if (asked.videorec === 'stop') {
      if (!held) throw new Error('No video recording is running for this tab.');
      return held.stopping ??= this.finish(key, held, asked.out);
    }
    if (asked.videorec !== 'start') throw new Error('Recording op must be start, status or stop.');
    if (held) return { running: true, already: true, guidance: DEMO_GUIDANCE };
    if (this.running.size >= 2) throw new Error('Stop an existing video first (at most two recordings).');
    await exec('ffmpeg', ['-version'], { timeout: 5000 });
    const page = await this.find(asked.target);
    for (const recording of this.running.values()) if (recording.pages.has(page)) throw new Error('This page is already being recorded.');
    const root = path.join(this.state, 'computer', 'video-recordings');
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const dir = await fs.mkdtemp(path.join(root, 'frames-'));
    try { await exec('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=0x202124:s=1280x720', '-frames:v', '1', '-threads', '1', path.join(dir, 'blank.jpg')], { timeout: 5000 }); }
    catch (error) { await fs.rm(dir, { recursive: true, force: true }); throw error; }
    const recording: Recording = { page, pages: new Set(), pointers: new Map(), dir, frames: [], started: Date.now(), withheld: 0, bytes: 0 };
    try { await fs.writeFile(marker(this.state, key), JSON.stringify({ hostPid: process.pid }), { mode: 0o600 }); }
    catch (error) { await fs.rm(dir, { recursive: true, force: true }); throw error; }
    this.running.set(key, recording);
    this.attach(recording, page);
    this.schedule(recording);
    return { running: true, maxMinutes: 15, guidance: DEMO_GUIDANCE };
  }
  private schedule(held: Recording): void {
    if (held.stopping || held.error) return;
    if (Date.now() - held.started >= MAX_MS || held.bytes > 150 * 1024 * 1024) { held.error = 'Capture limit reached. Stop to save the video.'; return; }
    const started = Date.now();
    held.pending = this.capture(held).catch((error: unknown) => { swallowed('agent/computer/video-recordings', error); held.error = 'Could not write video frames. Stop to save what was captured.'; }).finally(() => {
      if (!held.stopping && !held.error) held.timer = setTimeout(() => this.schedule(held), Math.max(0, 1000 / 15 - (Date.now() - started)));
    });
  }
  private async capture(held: Recording): Promise<void> {
    if (held.page.isClosed()) held.page = [...held.pages].reverse().find(page => !page.isClosed()) ?? held.page;
    await held.pointers.get(held.page);
    const at = Date.now();
    const bytes = await safeVideoFrame(held.page);
    const name = `${String(held.frames.length).padStart(6, '0')}.jpg`;
    const file = path.join(held.dir, name);
    const data = bytes ?? await fs.readFile(path.join(held.dir, 'blank.jpg'));
    await fs.writeFile(file, data, { mode: 0o600 });
    held.bytes += data.length;
    held.frames.push({ file, at });
    if (!bytes) held.withheld++;
  }
  private async finish(key: string, held: Recording, out: unknown): Promise<unknown> {
    clearTimeout(held.timer);
    await held.pending;
    await Promise.all([...held.pointers.values()].map(async pointer => { const remove = await pointer.catch(quiet('agent/computer/video-recordings')); await remove?.(); }));
    held.pointers.clear();
    const ended = Date.now();
    const output = typeof out === 'string' && out.trim() ? path.resolve(out) : path.join(this.state, 'computer', 'videos', `${key}-${Date.now()}.mp4`);
    try {
      if (!held.frames.length) throw new Error('No frames were captured.');
      if (path.extname(output).toLowerCase() !== '.mp4') throw new Error('Video output must end in .mp4.');
      await fs.writeFile(path.join(held.dir, 'timeline.txt'), videoTimeline(held.frames, ended), { mode: 0o600 });
      const encoded = path.join(held.dir, 'video.mp4');
      await exec('ffmpeg', ['-nostdin', '-y', '-v', 'error', '-f', 'concat', '-safe', '1', '-i', path.join(held.dir, 'timeline.txt'), '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1', '-r', '15', '-c:v', 'libx264', '-threads', '2', '-preset', 'fast', '-crf', '23', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', encoded], { timeout: 120_000, maxBuffer: 16_384 });
      await fs.chmod(encoded, 0o600);
      await fs.mkdir(path.dirname(output), { recursive: true });
      // COPYFILE_EXCL: never overwrite a user's existing recording, including a symlink.
      await fs.copyFile(encoded, output, 1);
      this.running.delete(key);
      await fs.rm(marker(this.state, key), { force: true });
      await fs.rm(held.dir, { recursive: true, force: true });
      return { file: output, frames: held.frames.length, withheld: held.withheld, seconds: (ended - held.frames[0]!.at) / 1000 };
    } catch (error) { held.stopping = undefined; throw error; }
  }
}

export async function joinVideoRecording(state: string, target: string | undefined | (() => Promise<string | undefined>), tab?: string): Promise<void> {
  const key = tab || `worker-${process.pid}`;
  if (!target || !KEY.test(key)) return;
  try {
    const saved = JSON.parse(await fs.readFile(marker(state, key), 'utf8')) as { hostPid: number };
    const host = JSON.parse(await readHostJson(state)()) as { pid: number };
    if (saved.hostPid === host.pid) await askHost(readHostJson(state), { videorec: 'attach', key, target: typeof target === 'function' ? await target() : target }, 5000, 'Video tab selection timed out.');
  } catch (error) { swallowed('agent/computer/video-recordings', error); /* Usually: no current-host recording for this chat. */ }
}
