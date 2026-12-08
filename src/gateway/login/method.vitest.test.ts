import { describe, expect, it } from 'vitest';
import { pickSignInMethod } from './method.js';

describe('pickSignInMethod', () => {
  const menu = ['Sign in with ChatGPT (browser)', 'Sign in with ChatGPT (headless / device code)', 'Provide an API key'];
  it('browser where a callback reaches, device where it does not, for every wording of a method menu', () => {
    for (const title of ['Login method', 'Sign-in method', 'How would you like to log in?', 'Authentication method']) {
      expect(pickSignInMethod(title, menu, true)).toBe(0);
      expect(pickSignInMethod(title, menu, false)).toBe(1);
    }
  });
  it('a word like "code" does not make a browser option the device one, and other questions stay the person\'s', () => {
    expect(pickSignInMethod('Login method', ['Browser (paste authorization code)', 'API key'], false)).toBeUndefined();
    expect(pickSignInMethod('Pick a model', menu, false)).toBeUndefined();
  });
});
