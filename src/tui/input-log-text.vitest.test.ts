import { describe, expect, it } from 'vitest';
import { inputLogText } from './input-decoder.js';

describe('what cursor.log keeps of a key', () => {
  it('keeps a pasted block only as its size, never its text', () => {
    const paste = '\u001b[200~sk-secret-code#state\u001b[201~';
    expect(inputLogText(paste)).toBe(`paste(${paste.length} chars)`);
    expect(inputLogText(paste)).not.toContain('secret');
  });
  it('still writes control keys as they are', () => {
    expect(inputLogText('\u001b[A')).toBe('"\\u001b[A"');
    expect(inputLogText('\r')).toBe('"\\r"');
  });
});
