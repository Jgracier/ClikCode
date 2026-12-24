import { describe, expect, it } from 'vitest';
import { textedCode, verificationCode } from './mail-extract.js';

// The cases ClikDeploy's own reader (its lines.ts codeIn, deleted when this became the one reading) was tested with: a code read
// on the platform, in the connector worker and in ClikCode is read by this one function.
describe('the one code reading, for every line', () => {
  it.each([
    ['Your verification code is: 482163', '482163'],
    ['Your verification code is 482163.', '482163'],
    ['Your code is A1B2C3', 'A1B2C3'],
    ["Your Login Code Here is your one-time login code: 48215 This code will expire in 10 minutes. If you didn't request this code", '48215'],
    ["Your login code Enter it on the page you came from. It works once, for 10 minutes. ZC4-MW9 Didn't ask for this?", 'ZC4-MW9'],
    ['color:#112233; width 600', undefined],
    ['Verify new email address: https://ui.idp.vonage.com/mailVerify/abc?continue_to=https%3A%2F%2Fiam%2Fself-service%2Fverification%2Fflow%3Dxyz Regards', undefined],
  ])('%s', (text, code) => { expect(verificationCode(text)).toBe(code); });

  it('reads a spoken code the transcript wrote as digits, like a text', () => {
    expect(textedCode('Your verification code is 4 8 2 1 6 3. Again, 482163.')).toBe('482163');
  });
});
