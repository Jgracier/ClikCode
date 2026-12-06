import { expect, it } from 'vitest';
import { emailVerificationPending, loginOutcomeMessage } from './login-page.js';

it('distinguishes pending email confirmation from a refused password or other verification', () => {
  for (const text of ['Please check your email to confirm your email address.', 'You must verify your email address before logging in.', 'Your email address has not been verified.']) expect(emailVerificationPending(text)).toBe(true);
  for (const text of ['Invalid email or password.', 'Approve this sign-in on your phone.', 'Your account has not been approved by an administrator.']) expect(emailVerificationPending(text)).toBe(false);
  expect(loginOutcomeMessage('email_verification_needed')).toContain('open_email_link');
});
