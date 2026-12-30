/** A ClikDeploy key handed to ONE chat by whoever opened it (the ClikDeploy canvas,
 * running its agent on this machine's signed-in subscription: protocol.ts `open.clikdeploy`).
 *
 * That chat's ClikDeploy tools use this key instead of the machine's own sign-in, so they
 * run as the canvas turn that asked -- its account, its grant, its permission mode, recorded
 * as that turn -- and a machine that never signed in to ClikDeploy still gets them. The key
 * is the canvas turn's short-lived one: the platform deletes it when the turn ends, and the
 * next turn's open writes the next one over it.
 *
 * Kept in a file only this user can read, named by the chat, never in a server spec (those
 * are copied into vendor command lines and config files: clikdeploy-session.ts). And sealed:
 * every agent on this machine runs as this user, and a file that says the key as text puts it in
 * the transcript of whichever one prints it (2026-12-10: three chats' keys, from one `cat`). The
 * sealing key is beside them, so this is against showing a key, not against a program out to take it. */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { swallowed } from '../../runtime/lifecycle-log.js';
import { stateDirectory } from '../../session/store/paths.js';

/** `lean`: the chat works through ClikDeploy's tools (the canvas bar's own conversation), so its harness starts with those loaded
 * and everything else behind its tool search, instead of with a coding agent's tools (acp-client.ts, clikdeploy-mcp-serve.ts). */
export interface ChatClikDeployKey { url: string; key: string; lean?: true; quiet?: true }

/** Session ids are ClikCode's own; anything else is refused before it names a file. */
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

/** The platform's turn keys live minutes; a file this old holds a dead one. */
const KEPT_MS = 24 * 60 * 60_000;

const directory = (): string => join(stateDirectory(), 'clikdeploy-chat');
function keyPath(sessionId: string): string | undefined {
  return SAFE_ID.test(sessionId) ? join(directory(), `${sessionId}.sealed`) : undefined;
}

function sealingKey(): Buffer {
  const path = join(directory(), 'seal');
  try { writeFileSync(path, randomBytes(32), { mode: 0o600, flag: 'wx' }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  return readFileSync(path);
}

/** Bound to its chat: one chat's file renamed to another's does not open. */
function seal(sessionId: string, text: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sealingKey(), iv).setAAD(Buffer.from(sessionId));
  return Buffer.concat([iv, cipher.update(text, 'utf8'), cipher.final(), cipher.getAuthTag()]);
}

function unseal(sessionId: string, sealed: Buffer): string {
  const decipher = createDecipheriv('aes-256-gcm', sealingKey(), sealed.subarray(0, 12)).setAAD(Buffer.from(sessionId));
  decipher.setAuthTag(sealed.subarray(-16));
  return Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()]).toString('utf8');
}

/** Dead keys go, and the file an older ClikCode wrote as text for this chat (`<chat>.json`). Another chat's may be in use by a process of
 * that version until its turn ends: it goes when that chat is opened again, or with age. */
function sweep(sessionId: string): void {
  try {
    for (const name of readdirSync(directory())) {
      if (!/\.(?:json|sealed)$/.test(name)) continue;
      const path = join(directory(), name);
      if (name === `${sessionId}.json` || Date.now() - statSync(path).mtimeMs > KEPT_MS) rmSync(path, { force: true });
    }
  } catch (error) { swallowed('integrations/clikdeploy/chat-key', error); }
}

/** Only an https URL (or loopback http, for a local platform) and a non-empty key are kept. */
export function validChatClikDeployKey(value: unknown): ChatClikDeployKey | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { url, key, lean, quiet } = value as { url?: unknown; key?: unknown; lean?: unknown; quiet?: unknown };
  if (typeof url !== 'string' || typeof key !== 'string' || !key.trim() || key.length > 512) return undefined;
  let parsed: URL;
  try { parsed = new URL(url); } catch { /* fallback-ok: no key for this chat: the machine's own sign-in is used */ return undefined; }
  const loopback = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) return undefined;
  return { url: url.replace(/\/+$/, ''), key: key.trim(), ...(lean === true ? { lean: true as const } : {}), ...(quiet === true ? { quiet: true as const } : {}) };
}

export function saveChatClikDeployKey(sessionId: string, value: ChatClikDeployKey): void {
  const path = keyPath(sessionId);
  if (!path) throw new Error('Not a chat id.');
  mkdirSync(directory(), { recursive: true, mode: 0o700 });
  sweep(sessionId);
  writeFileSync(path, seal(sessionId, JSON.stringify(value)), { mode: 0o600 });
}

export function readChatClikDeployKey(sessionId: string | undefined): ChatClikDeployKey | undefined {
  const path = sessionId ? keyPath(sessionId) : undefined;
  if (!path || !sessionId) return undefined;
  try {
    return validChatClikDeployKey(JSON.parse(unseal(sessionId, readFileSync(path))));
  } catch { /* fallback-ok: no key for this chat: the machine's own sign-in is used */
    return undefined; // none written for this chat: the machine's own sign-in
  }
}

/** How long ago this chat's key was handed (written), in ms; undefined when it has none. */
export function chatClikDeployKeyAgeMs(sessionId: string): number | undefined {
  const path = keyPath(sessionId);
  if (!path) return undefined;
  try { return Date.now() - statSync(path).mtimeMs; } catch { /* fallback-ok: no key for this chat */ return undefined; }
}

export function forgetChatClikDeployKey(sessionId: string): void {
  const path = keyPath(sessionId);
  if (path) rmSync(path, { force: true });
}
