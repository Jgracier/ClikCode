import { describe, expect, it } from 'vitest';
import { dropLeadingSurrogate, dropTrailingSurrogate, hasUnpairedSurrogate, wellFormedJsonStringify, wellFormedText, wellFormedValue } from './well-formed-text.js';

describe('well-formed-text', () => {
  it('replaces only unpaired surrogates, leaving valid pairs and ordinary text alone', () => {
    expect(wellFormedText('plain')).toBe('plain');
    expect(wellFormedText('🚀 rocket')).toBe('🚀 rocket');
    expect(wellFormedText('a\ud83db')).toBe('a\ufffdb');
    expect(wellFormedText('a\udc00b')).toBe('a\ufffdb');
    expect(hasUnpairedSurrogate('a\ud83db')).toBe(true);
    expect(hasUnpairedSurrogate('🚀')).toBe(false);
  });

  it('walks nested arrays and objects and keeps the original when nothing changed', () => {
    const clean = { text: '🚀', nested: [{ a: 'ok' }] };
    expect(wellFormedValue(clean)).toBe(clean);
    const dirty = { dashes: 'truncated \ud83d', list: [{ tail: 'x\udd80' }], n: 3 };
    expect(wellFormedValue(dirty)).toEqual({ dashes: 'truncated \ufffd', list: [{ tail: 'x\ufffd' }], n: 3 });
  });

  it('drops a half pair only at the cut edge', () => {
    expect(dropTrailingSurrogate('🚀')).toBe('🚀');
    expect(dropTrailingSurrogate('🚀x'.slice(0, 1))).toBe('');
    expect(dropLeadingSurrogate('\ude80🚀')).toBe('🚀');
    expect(dropLeadingSurrogate('\ude80x')).toBe('x');
    expect(dropLeadingSurrogate('x\udc00')).toBe('x\udc00');
  });

  it('stringifies JSON with no escaped unpaired surrogate and leaves clean values byte-identical', () => {
    expect(wellFormedJsonStringify({ content: 'cut \ud83d mid-emoji' })).toBe('{"content":"cut \ufffd mid-emoji"}');
    expect(wellFormedJsonStringify({ content: 'cut \udc00 mid-emoji' })).toBe('{"content":"cut \ufffd mid-emoji"}');
    expect(wellFormedJsonStringify({ content: '🚀 ok' })).toBe(JSON.stringify({ content: '🚀 ok' }));
    expect(wellFormedJsonStringify({ literal: '\\ud83d' })).toBe('{"literal":"\\\\ud83d"}');
  });
});
