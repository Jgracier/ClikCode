import { afterEach, describe, expect, it } from 'vitest';
import { forgetSecrets, registerSecret } from './secret-scrubber.js';
import { needsCover, pageOf, stepPicturesDir, STEP_PICTURES_ENV } from './step-pictures.js';

afterEach(() => forgetSecrets());

describe('what a step picture covers', () => {
  it('covers a held secret in any form and a key-shaped value, not ordinary words', () => {
    registerSecret('short-held-value-1');
    expect(needsCover('Your key: short-held-value-1')).toBe(true);
    expect(needsCover('0123456789abcdef0123456789abcdef01234567')).toBe(true);
    expect(needsCover('Create a new API key for your project')).toBe(false);
    expect(needsCover('   ')).toBe(false);
  });

  it('records a page by its origin and path only', () => {
    expect(pageOf('https://app.example.test/keys?token=abc#x')).toBe('https://app.example.test/keys');
    expect(pageOf('about:blank')).toBe('about:');
    expect(pageOf('not a url')).toBe('');
  });

  it('reads the directory from the environment the commands set', () => {
    expect(stepPicturesDir({})).toBeUndefined();
    expect(stepPicturesDir({ [STEP_PICTURES_ENV]: '/tmp/pictures' })).toBe('/tmp/pictures');
  });
});
