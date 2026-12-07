import { expect, it } from 'vitest';

it('ranks a secret above a key above plain, and an id last', async () => {
  const { copyRank } = await import('./clipboard-watch.js');
  expect(copyRank('Secret Key:7456')).toBeGreaterThan(copyRank('Api key'));
  expect(copyRank('Api key')).toBeGreaterThan(copyRank('Copy'));
  expect(copyRank('Copy')).toBeGreaterThan(copyRank('Access Key ID:SCW1'));
});

it('takes the real wordings of a credential Copy button and not a button that copies something else', async () => {
  const { COPY_KEY_BUTTON, COPIES_OTHER } = await import('./clipboard-watch.js');
  const takes = (name: string): boolean => COPY_KEY_BUTTON.test(name) && !COPIES_OTHER.test(name);
  for (const name of ['Copy', 'Copy client secret', 'Copy client secret to clipboard', 'Copy and close', 'Copy API key', 'Copy to clipboard']) expect(takes(name), name).toBe(true);
  for (const name of ['Copy client ID', 'Copy cURL command', 'Copy link', 'Copy email address']) expect(takes(name), name).toBe(false);
});

it("takes a table's value column, never the secret's id (Entra's client secrets)", async () => {
  const { copyRank } = await import('./clipboard-watch.js');
  expect(copyRank('Value')).toBeGreaterThan(copyRank('Secret ID'));
  expect(copyRank('Secret ID')).toBe(0);
  expect(copyRank('Client secret')).toBe(3);
});

it.skipIf(process.env.CLIKCODE_COMPUTER_SMOKE !== '1')('presses the Value button of the new row, not an older id', async () => {
  const { chromium } = await import('playwright-core');
  const { copyWithSiteButton } = await import('./clipboard-watch.js');
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage();
    const button = (copied: string) => `<button aria-label="Copy to clipboard" onclick="navigator.clipboard ? navigator.clipboard.writeText('${copied}') : 0">c</button>`;
    await page.route('https://entra.test/', route => route.fulfill({ contentType: 'text/html', body: `<table><tr><th>Description</th><th>Value</th><th>Secret ID</th></tr>
      <tr><td>old</td><td>lS7***</td><td>${button('7ee286a7-0000-0000-0000-000000000000')}</td></tr>
      <tr><td>new</td><td>${button('the.new~secretValue123456')}</td><td>${button('259785dc-0000-0000-0000-000000000000')}</td></tr></table>` }));
    await page.goto('https://entra.test/');
    expect((await copyWithSiteButton(page))?.value).toBe('the.new~secretValue123456');
  } finally { await browser.close(); }
}, 60_000);

