/** Codex app-server rejects a text input above this one-megabyte ceiling. */
export const CODEX_APP_SERVER_INPUT_LIMIT_BYTES = 1_048_576;

/** Recall, role, compaction and resource notes are appended after thread take-up. */
export const CODEX_PROMPT_HEADROOM_BYTES = 16 * 1024;
/** Validate the text block sent through Codex's app-server protocol. Images are
 * separate localImage path blocks, not base64 embedded in this text field. */
export function assertCodexPromptWithinLimit(prompt: string): void {
  if (Buffer.byteLength(prompt, 'utf8') > CODEX_APP_SERVER_INPUT_LIMIT_BYTES) {
    throw new Error('This request and its carried context exceed Codex’s input limit. Shorten the request or start a new chat.');
  }
}
