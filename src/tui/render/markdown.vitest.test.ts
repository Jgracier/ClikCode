import { describe, expect, it, vi } from 'vitest';
import { renderInlineMarkdown, renderInlineMarkdownLive } from './markdown.js';

/** Each step of `text` growing, through the live renderer, against the
 * settled renderer on the same text. */
const streamsAlike = (text: string): void => {
  for (let at = 1; at <= text.length; at += 1) {
    const step = text.slice(0, at);
    expect(renderInlineMarkdownLive(step)).toBe(renderInlineMarkdown(step));
  }
};

describe('renderInlineMarkdownLive', () => {
  it('renders what renderInlineMarkdown does while the text grows', () => {
    streamsAlike('Plain words, then **bold words** and `code` and *em* and [a link](https://example.com) and more words after.');
  });

  it('never settles across a delimiter a later one could pair with', () => {
    streamsAlike('an *open em that closes much later in the text* here');
    streamsAlike('word  \nline break and two  spaces then more');
  });

  it('never settles across marked\'s own bracket and backtick pairing', () => {
    // marked masks `…`, […](…) and <…> over the whole text before matching
    // emphasis, pairing them across what would be the split.
    streamsAlike('_`_[x](y)b aaa`_ and on');
  });

  it('keeps an autolink from hiding an emphasis delimiter', () => {
    streamsAlike('é  )__a@b.coé ![i](p)__***]``]&x_y and the rest');
  });
});


it('encodes absolute local markdown targets as file hyperlinks with their full path', async () => {
  const tty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
  vi.stubEnv('CLIKCODE_HYPERLINKS', '0');
  vi.stubEnv('FORCE_HYPERLINK', '0');
  vi.stubEnv('CLIKDEPLOY_CLIENT', 'mobile');
  vi.stubEnv('TERM', 'xterm-256color');
  vi.resetModules();
  try {
    const { renderInlineMarkdown: render } = await import('./markdown.js');
    const path = '/home/me/demo artifacts/report #1.txt';
    expect(render(`[report](<${path}>)`)).toContain('\u001b]8;;file:///home/me/demo%20artifacts/report%20%231.txt\u001b\\');
    expect(render('[report](/home/me/report.txt:12:3)')).toContain('file:///home/me/report.txt');
    expect(render('[report](/home/me/../secret)')).not.toContain('file://');
    expect(render('[report](javascript:alert)')).not.toContain('\u001b]8;');
  } finally {
    if (tty) Object.defineProperty(process.stdout, 'isTTY', tty);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});
