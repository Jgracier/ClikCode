import { describe, expect, it } from 'vitest';
import { sameAddress, approvedFile, inOrder, requiredNoValue, withSignInHints, arrangeSnapshot, changedLines, collapseOptions, displayUrl, computerWebTool, findInSnapshot } from './computer-web.js';
import { verificationCode } from '../computer/mail-extract.js';

describe('arrangeSnapshot', () => {
  const longMiddle = Array.from({ length: 900 }, (_, index) => `    - link "Item number ${index} of the long list" [ref=e${100 + index}]`).join('\n');
  const page = [
    '- generic [active] [ref=e1]:',
    '  - banner [ref=e2]:', '    - navigation "Main" [ref=e3]:', '      - link "Models" [ref=e4]',
    '  - main [ref=e5]:', '    - heading "API Keys" [level=1] [ref=e6]', '    - button "Create key" [ref=e7]', longMiddle,
    '  - contentinfo [ref=e8]:', '    - link "Terms" [ref=e9]',
    '  - dialog "Add role" [ref=e10]:', '    - combobox "Role" [ref=e11]', '    - button "Save" [ref=e12]',
  ].join('\n');

  it('puts what is open first, even when it sits at the end of a very long page', () => {
    const out = arrangeSnapshot(page);
    expect(out.startsWith('Open now (dialogs and menus):\n- dialog "Add role" [ref=e10]:\n  - combobox "Role" [ref=e11]\n  - button "Save" [ref=e12]')).toBe(true);
    // The dialog is taken out of the body, not shown twice.
    expect(out.match(/dialog "Add role"/g)).toHaveLength(1);
  });

  it('folds the header and footer, keeps the main area, and trims only the middle of a long page', () => {
    const out = arrangeSnapshot(page.split('\n').filter(line => !/dialog "Add role"|combobox "Role"|button "Save"/.test(line)).join('\n'));
    expect(out).toContain('heading "API Keys"');
    expect(out).toContain('button "Create key" [ref=e7]');
    expect(out).not.toContain('Models');
    expect(out).not.toContain('Terms');
    expect(out).toContain('lines trimmed from the middle');
    expect(out).toContain('Item number 0 ');
    expect(out).toContain('Item number 899 ');
    expect(out).not.toContain('Item number 450 ');
    expect(out).toContain('observe with full: true');
    expect(out.length).toBeLessThan(16_000);
  });

  it('full keeps the header and footer and allows a longer view', () => {
    const out = arrangeSnapshot(page, true);
    expect(out).toContain('Models');
    expect(out).toContain('Terms');
    expect(out).not.toContain('header and footer folded');
  });

  it('folds a long side menu away but keeps a short navigation such as a breadcrumb', () => {
    const menu = Array.from({ length: 40 }, (_, index) => `      - link "Menu item ${index}" [ref=e${200 + index}]`).join('\n');
    const withMenu = ['- generic [ref=e1]:', '  - navigation "Breadcrumb" [ref=e2]:', '    - link "Home" [ref=e3]', '  - navigation "Side" [ref=e4]:', menu, '  - main [ref=e5]:', '    - button "Create key" [ref=e6]'].join('\n');
    const out = arrangeSnapshot(withMenu);
    expect(out).toContain('navigation "Breadcrumb"');
    expect(out).toContain('button "Create key"');
    expect(out).not.toContain('Menu item 0');
    expect(out).toContain('long side menus folded away');
    expect(arrangeSnapshot(withMenu, true)).toContain('Menu item 39');
  });

  it('leaves a short page with no main area exactly as it is', () => {
    const plain = '- generic [ref=e1]:\n  - banner [ref=e2]:\n    - link "Home" [ref=e3]\n  - button "Go" [ref=e4]';
    expect(arrangeSnapshot(plain)).toBe(plain);
  });

  it('opens menus and dropdowns first too', () => {
    const out = arrangeSnapshot('- generic [ref=e1]:\n  - main [ref=e2]:\n    - button "Role" [ref=e3]\n  - listbox [ref=e4]:\n    - option "Compute Admin" [ref=e5]');
    expect(out.startsWith('Open now (dialogs and menus):\n- listbox [ref=e4]:\n  - option "Compute Admin" [ref=e5]')).toBe(true);
  });
});

describe('findInSnapshot', () => {
  const page = ['- generic [ref=e1]:', '  - main [ref=e2]:', '    - dialog "Add role" [ref=e3]:', '      - listbox [ref=e4]:', '        - option "Compute Admin" [ref=e5]', '        - option "Cloud Run Admin" [ref=e6]', '    - button "Other" [ref=e7]'].join('\n');
  it('shows only the lines that mention the words, under the elements that contain them', () => {
    expect(findInSnapshot(page, 'compute admin')).toBe(['- generic [ref=e1]:', '  - main [ref=e2]:', '    - dialog "Add role" [ref=e3]:', '      - listbox [ref=e4]:', '        - option "Compute Admin" [ref=e5]'].join('\n'));
    expect(findInSnapshot(page, 'nothing like this')).toBe('');
  });
  it('falls back to any of the words when no line holds them as a phrase', () => {
    const found = findInSnapshot(page, 'run other');
    expect(found).toContain('option "Cloud Run Admin"');
    expect(found).toContain('button "Other"');
    expect(found).not.toContain('Compute Admin');
    // The phrase wins when a line has it: a word of it elsewhere is not shown.
    expect(findInSnapshot(page, 'cloud run')).not.toContain('button "Other"');
    expect(findInSnapshot(page, 'zz qq')).toBe('');
  });
});

describe('browser_use labels and plan text', () => {
  const label = (args: Record<string, unknown>): string => computerWebTool.label(args as never);
  it('reads like what is happening, not like the call', () => {
    expect(label({ action: 'open', url: 'https://www.huggingface.co/settings/tokens' })).toBe('Open huggingface.co');
    expect(label({ action: 'click', target: 'e12' })).toBe('Click e12');
    expect(label({ action: 'steps', steps: [{ do: 'click', target: 'e1' }, { do: 'fill', target: 'e2', text: 'x' }] })).toBe('2 steps on the page');
    expect(label({ action: 'capture_secret', secret_name: 'salad/api-key' })).toBe('Capture key as salad/api-key');
    expect(label({ action: 'login' })).toBe('Sign in');
    expect(label({ action: 'wait', text: 'API enabled' })).toBe('Wait for "API enabled"');
  });
});

describe('capture_secret failures say what really happened', () => {
  it('says "Not saved" with the real reason, never a generic "check the browser"', async () => {
    const { setComputerEnabled } = await import('../computer/settings.js');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const stateDir = await mkdtemp(join(tmpdir(), 'clikcode-web-plan-'));
    try {
      await setComputerEnabled(stateDir, true);
      const result = await computerWebTool.run({ action: 'capture_secret', target: 'e7', send_to: [{ to: 'nowhere' }] } as never, { stateDir } as never);
      expect(result.isError).toBe(true);
      expect(result.output).toMatch(/^Not saved: /);
      expect(result.output).toContain('browser is closed');
      // Nothing was clicked, so no key can have been created, and the output does not claim one was.
      expect(result.output).not.toContain('may already have created');
      expect(result.output).not.toContain('Check the browser and try again');
    } finally { await rm(stateDir, { recursive: true, force: true }); }
  });
});

describe('changedLines', () => {
  it('shows only the new lines under their parents, and nothing when nothing changed', () => {
    const before = '- main:\n  - heading "Keys" [ref=e1]\n  - button "Create" [ref=e2]';
    const after = `${before}\n  - alert [ref=e3]:\n    - text: Key created`;
    const changed = changedLines(before, after)!;
    expect(changed.count).toBe(2);
    expect(changed.text).toContain('Key created');
    expect(changed.text).not.toContain('heading "Keys"');
    expect(changedLines(before, before)).toMatchObject({ count: 0 });
  });
  it('gives up when most of the page is different, so a new page is shown whole', () => {
    const before = Array.from({ length: 30 }, (_, i) => `- link "Old ${i}" [ref=e${i}]`).join('\n');
    const after = Array.from({ length: 30 }, (_, i) => `- link "New ${i}" [ref=e${i}]`).join('\n');
    expect(changedLines(before, after)).toBeUndefined();
  });
});

describe('displayUrl', () => {
  it('shortens long or secret query values and fragments, and leaves ordinary addresses alone', () => {
    const long = 'a'.repeat(300);
    expect(displayUrl(`https://signup.example.com/?verify_email=${long}`)).toBe('https://signup.example.com/?verify_email=…');
    expect(displayUrl('https://app.example.com/cb?code=abc123&page=2')).toBe('https://app.example.com/cb?code=…&page=2');
    expect(displayUrl(`https://app.example.com/#access_token=${long}`)).toBe('https://app.example.com/#…');
    expect(displayUrl('https://console.example.com/iam/api-keys')).toBe('https://console.example.com/iam/api-keys');
  });
});

describe('arrangeSnapshot with a long list open', () => {
  it('shows the open list folded, not every row of it', () => {
    const rows = Array.from({ length: 250 }, (_, i) => `      - generic [ref=e${i * 2 + 10}]:\n        - button "Country ${i}" [ref=e${i * 2 + 11}]`).join('\n');
    const out = arrangeSnapshot(`- generic [ref=e1]:\n  - main [ref=e2]:\n    - dialog [ref=e3]:\n${rows}\n    - button "Save" [ref=e900]`);
    expect(out).toContain('Open now (dialogs and menus):');
    expect(out).toContain('button "Country 5"');
    expect(out).not.toContain('button "Country 6"');
    expect(out).toContain('244 more like these; choose one by its text');
    expect(out).toContain('button "Save"');
    expect(out.length).toBeLessThan(1_500);
  });
});

describe('collapseOptions', () => {
  it('keeps the chosen option and the first few of a long list, and counts the rest', () => {
    const options = Array.from({ length: 200 }, (_, i) => `      - option "Country ${i}"${i === 150 ? ' [selected]' : ''}`).join('\n');
    const shown = collapseOptions(`- combobox "Country":\n${options}\n- button "Next"`);
    expect(shown).toContain('option "Country 150" [selected]');
    expect(shown).toContain('option "Country 0"');
    expect(shown).not.toContain('Country 100"');
    expect(shown).toContain('more options; choose one by its text');
    expect(shown).toContain('button "Next"');
    expect(shown.split('\n').length).toBeLessThan(15);
    expect(collapseOptions('- combobox:\n  - option "A"\n  - option "B"')).toContain('option "B"');
  });
});

it('shortens a very long link address in the page view', async () => {
  const { observeComputerPage } = await import('./computer-web.js');
  const long = `https://portal.example.com/#${'a%20b'.repeat(400)}`;
  const page = { url: () => 'https://x.example.com/', locator: () => ({ evaluateAll: async () => [] }), ariaSnapshot: async () => `- link "Go" [ref=e1]:\n  - /url: ${long}`, evaluate: async () => '' } as never;
  const shown = (await observeComputerPage(page, false)).output;
  expect(shown.length).toBeLessThan(400);
  expect(shown).toContain('…');
});

describe('a dialog and the page behind it', () => {
  it('keeps the dialog whole and only the top of the page behind it', () => {
    const behind = Array.from({ length: 300 }, (_, i) => `  - link "Item ${i}" [ref=e${i}]`).join('\n');
    const shown = arrangeSnapshot(`- main:\n${behind}\n- dialog "Create key" [ref=e900]:\n  - button "Create" [ref=e901]`);
    expect(shown).toContain('button "Create" [ref=e901]');
    expect(shown).toContain('more lines of the page behind the dialog');
    expect(shown.split('\n').length).toBeLessThan(60);
    // With no dialog the page is shown as before.
    expect(arrangeSnapshot(`- main:\n${behind}`).split('\n').length).toBeGreaterThan(200);
    // And full still shows everything.
    expect(arrangeSnapshot(`- main:\n${behind}\n- dialog "x" [ref=e900]`, true).split('\n').length).toBeGreaterThan(300);
  });
});

describe('profile ask_fields and custom: an agent asks for the details a task needs', () => {
  const withState = async (body: (stateDir: string) => Promise<void>): Promise<void> => {
    const { setComputerEnabled } = await import('../computer/settings.js');
    const { lockCredentialVault } = await import('../computer/credential-vault.js');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const stateDir = await mkdtemp(join(tmpdir(), 'clikcode-web-profile-'));
    try { await setComputerEnabled(stateDir, true); await body(stateDir); } finally { lockCredentialVault(stateDir); await rm(stateDir, { recursive: true, force: true }); }
  };

  it('forget_login removes a site\'s saved login from the vault and answers with a count, never the account', async () => {
    await withState(async (stateDir) => {
      const { saveLoginFields, savedLoginsForSite } = await import('../computer/credential-vault.js');
      await saveLoginFields(stateDir, 'https://login.wordnik.com/', { username: 'private@example.com', password: 'hunter2-saved' });
      const none = await computerWebTool.run({ action: 'forget_login', target: 'wordnik.com', label: 'someone-else' } as never, { stateDir } as never);
      expect(none.output).toContain('No saved login');
      const done = await computerWebTool.run({ action: 'forget_login', target: 'login.wordnik.com', label: 'private@example.com' } as never, { stateDir } as never);
      expect(done.output).toContain('Removed 1 saved login');
      expect(done.output).not.toContain('private@example.com');
      expect(await savedLoginsForSite(stateDir, 'https://login.wordnik.com/')).toEqual([]);
      const missing = await computerWebTool.run({ action: 'forget_login' } as never, { stateDir } as never);
      expect(missing.isError).toBe(true);
    });
  });

  it('add_login asks one private form (website, email, password), saves the login, and never echoes the password', async () => {
    await withState(async (stateDir) => {
      const { savedLoginsForSite } = await import('../computer/credential-vault.js');
      const asked: Array<{ key: string; kind: string; current?: string }[]> = [];
      const requestPrivateLogin = async (_site: string, fields: readonly { key: string; kind: string; current?: string }[]) => { asked.push([...fields]); return { website: 'accounts.google.com', email: 'me@example.com', password: 'pw-secret-1' }; };
      const done = await computerWebTool.run({ action: 'add_login' } as never, { stateDir, requestPrivateLogin } as never);
      expect(done.output).toContain('Saved the login');
      expect(asked[0]!.map(field => field.key)).toEqual(['website', 'email', 'password']);
      expect(asked[0]![0]!.current).toBe('https://accounts.google.com/');
      await computerWebTool.run({ action: 'add_login', url: 'https://accounts.google.com/' } as never, { stateDir, requestPrivateLogin } as never);
      expect(asked[1]!.map(field => field.key)).toEqual(['email', 'password']);
      expect(done.output).toContain('accounts.google.com');
      expect(done.output).not.toContain('pw-secret-1');
      expect((await savedLoginsForSite(stateDir, 'https://accounts.google.com/')).map(login => login.label)).toEqual(['me@example.com']);
      const closed = await computerWebTool.run({ action: 'add_login' } as never, { stateDir, requestPrivateLogin: async () => undefined } as never);
      expect(closed.isError).toBe(true);
    });
  });

  it('asks once, privately, with what is kept offered back, and saves the answers as a named profile', async () => {
    await withState(async (stateDir) => {
      const asked: Array<{ site: string; fields: Array<{ key: string; label: string; required: boolean; current?: string }> }> = [];
      const ctx = { stateDir, requestPrivateLogin: async (site: string, fields: Array<{ key: string; label: string; required: boolean; current?: string }>) => {
        asked.push({ site, fields });
        return { app_name: 'ClikDeploy', privacy_policy_url: 'https://clikdeploy.com/legal/privacy', app_description: '' };
      } } as never;
      const specs = [
        { key: 'app_name', label: 'App name', match: ['app name', 'application name'] },
        { key: 'privacy_policy_url', label: 'Privacy policy URL' },
        { key: 'app_description', label: 'Short description', optional: true },
      ];
      const first = await computerWebTool.run({ action: 'profile', label: 'ClikDeploy OAuth apps', ask_fields: specs } as never, ctx);
      expect(first.isError).toBeFalsy();
      expect(first.output).toContain('ClikDeploy OAuth apps: app_name=ClikDeploy, privacy_policy_url=https://clikdeploy.com/legal/privacy');
      // Optional and left empty: not saved. One prompt, showing the title of the profile prompt.
      expect(first.output).not.toContain('app_description');
      expect(asked).toHaveLength(1);
      expect(asked[0]!.site).toBe('https://profile.clikcode');
      expect(asked[0]!.fields.map(field => [field.key, field.required])).toEqual([['app_name', true], ['privacy_policy_url', true], ['app_description', false]]);
      // Asking again shows what is kept as the current value.
      await computerWebTool.run({ action: 'profile', label: 'ClikDeploy OAuth apps', ask_fields: specs } as never, ctx);
      expect(asked[1]!.fields.find(field => field.key === 'app_name')!.current).toBe('ClikDeploy');
    });
  });

  it('parks missing profile fields in unattended mode without opening a private prompt', async () => {
    await withState(async (stateDir) => {
      const { setUnattended } = await import('../computer/settings.js');
      const { listTasks } = await import('../computer/work-queue.js');
      await setUnattended(stateDir, true);
      let prompts = 0;
      const result = await computerWebTool.run({ action: 'profile', label: 'Missing company details', ask_fields: [{ key: 'registration_number', label: 'Company registration number' }] } as never,
        { stateDir, requestPrivateLogin: async () => { prompts++; throw new Error('Unexpected private prompt'); } } as never);
      expect(prompts).toBe(0);
      expect(result.isError).toBe(true);
      expect(result.output).toContain('Do not ask the user');
      expect(await listTasks(stateDir)).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'needs-human' })]));
    });
  });

  it('saves details the agent already knows with custom, and says why a secret or a bad name is refused', async () => {
    await withState(async (stateDir) => {
      const ctx = { stateDir } as never;
      const saved = await computerWebTool.run({ action: 'profile', label: 'ClikDeploy OAuth apps', custom: { redirect_uri: { label: 'Redirect URI', value: 'https://clikdeploy.com/api/connectors/oauth/callback', match: ['redirect uri', 'callback url'] } } } as never, ctx);
      expect(saved.output).toContain('redirect_uri=https://clikdeploy.com/api/connectors/oauth/callback');
      const secret = await computerWebTool.run({ action: 'profile', custom: { client_secret: { value: 'Zq8xW3vLm9PaRt5YcN2bKd7HgF4jS6eU' } } } as never, ctx);
      expect(secret.isError).toBe(true);
      expect(secret.output).toContain('looks like a key');
      const badName = await computerWebTool.run({ action: 'profile', ask_fields: [{ key: 'App Name', label: 'x' }] } as never, { stateDir, requestPrivateLogin: async () => ({}) } as never);
      expect(badName.isError).toBe(true);
      expect(badName.output).toContain('lower-case');
    });
  });
});

describe('verificationCode', () => {
  it('reads the code a verification email names, and refuses a guess when several numbers compete', () => {
    expect(verificationCode('Your HubSpot verification code is 482913. It expires in 10 minutes.')).toBe('482913');
    expect(verificationCode('Verification code: A7K9QX')).toBe('A7K9QX');
    expect(verificationCode('Use 551234 to sign in to Slack')).toBe('551234');
    expect(verificationCode('Order 123456 and ticket 654321 are ready')).toBeUndefined();
    expect(verificationCode('Welcome aboard, nothing to enter')).toBeUndefined();
  });
});

describe('withSignInHints', () => {
  const stub = (url: string, text = ''): never => ({ url: () => url, evaluate: async () => text }) as never;
  it('names the profile\'s sign-in account at a Google account chooser and flags a consent screen that asks for more than a sign-in', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { saveProfile } = await import('../computer/profiles.js');
    const dir = await mkdtemp(join(tmpdir(), 'clikcode-hints-'));
    try {
      const ok = { output: 'Page: x' };
      expect((await withSignInHints(ok, stub('https://accounts.google.com/v3/signin/accountchooser?x=1'), dir)).output).toContain('no sso_email');
      await saveProfile(dir, { fields: { sso_email: 'me@example.com' } });
      expect((await withSignInHints(ok, stub('https://accounts.google.com/v3/signin/accountchooser?x=1'), dir)).output).toContain('click target "me@example.com"');
      expect((await withSignInHints(ok, stub('https://accounts.google.com/signin/oauth/v3/consent', 'See, edit, share, and permanently delete all the calendars'), dir)).output).toContain('Decline it with Cancel');
      expect((await withSignInHints(ok, stub('https://accounts.google.com/signin/oauth/id', 'Name and profile picture'), dir)).output).toBe('Page: x');
      expect(await withSignInHints(ok, stub('https://example.com/'), dir)).toBe(ok);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe('inOrder', () => {
  it('runs calls made together one after another, and keeps going after one throws', async () => {
    const log: string[] = [];
    const slow = inOrder('chat', async () => { log.push('a start'); await new Promise(resolve => setTimeout(resolve, 30)); log.push('a end'); throw new Error('boom'); });
    const fast = inOrder('chat', async () => { log.push('b'); return 'b'; });
    await expect(slow).rejects.toThrow('boom');
    expect(await fast).toBe('b');
    expect(log).toEqual(['a start', 'a end', 'b']);
  });
});

describe('approvedFile', () => {
  it('lets an upload send only a file the user saved in the profile under a _file name', async () => {
    const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { saveProfile } = await import('../computer/profiles.js');
    const dir = await mkdtemp(join(tmpdir(), 'clikcode-upload-'));
    const ctx = { stateDir: dir } as never;
    const files = join(process.cwd(), 'uploads-test-readable');
    await (await import('node:fs/promises')).mkdir(files, { recursive: true });
    try {
      const logo = join(files, 'logo.png');
      await writeFile(logo, 'x');
      await saveProfile(dir, { fields: {}, custom: { logo_file: { value: logo }, notes: { value: logo } } });
      expect(await approvedFile(ctx, 'logo_file')).toBe(logo);
      await expect(approvedFile(ctx, 'notes')).rejects.toThrow('ending _file');
      await expect(approvedFile(ctx, '/etc/passwd')).rejects.toThrow('ending _file');
      await expect(approvedFile(ctx, 'other_file')).rejects.toThrow('no other_file');
      await saveProfile(dir, { fields: {}, custom: { gone_file: { value: join(files, 'missing.png') } } });
      await expect(approvedFile(ctx, 'gone_file')).rejects.toThrow('not on this computer');
    } finally { await rm(dir, { recursive: true, force: true }); await rm(files, { recursive: true, force: true }); }
  });
});

describe('splitCodeFields', () => {
  const box = (label: string, over: Record<string, unknown> = {}) => ({ password: false, maxlength: 1, label, placeholder: '', hint: { autocomplete: '', text: label }, ...over });
  it('finds a code split over single-character boxes that calls itself a code', async () => {
    const { splitCodeFields } = await import('./computer-web.js');
    const six = Array.from({ length: 6 }, (_, index) => box(`Digit ${index + 1}`));
    expect(splitCodeFields(six)).toHaveLength(6);
    expect(splitCodeFields(six.map((item, index) => index ? item : box('x', { hint: { autocomplete: 'one-time-code', text: 'x' } })))).toHaveLength(6);
  });
  it('ignores ordinary single boxes, too few or too many, and boxes that are not codes', async () => {
    const { splitCodeFields } = await import('./computer-web.js');
    expect(splitCodeFields(Array.from({ length: 3 }, (_, index) => box(`Digit ${index}`)))).toEqual([]);
    expect(splitCodeFields(Array.from({ length: 12 }, (_, index) => box(`Digit ${index}`)))).toEqual([]);
    expect(splitCodeFields(Array.from({ length: 5 }, (_, index) => box(`Initial ${index}`)))).toEqual([]);
    expect(splitCodeFields(Array.from({ length: 6 }, (_, index) => box(`Digit ${index}`, { maxlength: 6 })))).toEqual([]);
  });
});

describe('requiredNoValue', () => {
  it('a required box with no profile value says so at once; an optional one is just left empty', () => {
    expect(requiredNoValue({ label: 'Registration number', step: { target: 'e4' }, required: true })).toBe('required, no profile value: Registration number');
    expect(requiredNoValue({ label: '', step: { target: 'e4' }, required: true })).toBe('required, no profile value: e4');
    expect(requiredNoValue({ label: 'VAT', step: { target: 'e5' }, required: false })).toBe('VAT left empty: the profile has no such detail.');
  });
});

describe('inOrder across tabs', () => {
  it('two named tabs of one chat run at the same time; calls on one tab keep their order', async () => {
    const log: string[] = [];
    const gate = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    const a1 = inOrder('state#a', async () => { log.push('a1 start'); await gate(60); log.push('a1 end'); });
    const a2 = inOrder('state#a', async () => { log.push('a2 start'); });
    const b1 = inOrder('state#b', async () => { log.push('b1 start'); await gate(10); log.push('b1 end'); });
    await Promise.all([a1, a2, b1]);
    expect(log.indexOf('b1 end')).toBeLessThan(log.indexOf('a1 end'));
    expect(log.indexOf('b1 start')).toBeLessThan(log.indexOf('a1 end'));
    expect(log.indexOf('a1 end')).toBeLessThan(log.indexOf('a2 start'));
  });
});

describe('a stopped call', () => {
  it('keeps the queue until the stopped work has ended, within a bound', async () => {
    const log: string[] = [];
    let finish = (): void => undefined;
    const work = new Promise<void>(resolve => { finish = () => { log.push('work ended'); resolve(); }; });
    const stopped = inOrder('stop-chat', async hold => { hold(work); return 'Stopped.'; });
    const next = inOrder('stop-chat', async () => { log.push('next ran'); });
    expect(await stopped).toBe('Stopped.');
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(log).toEqual([]);
    finish();
    await next;
    expect(log).toEqual(['work ended', 'next ran']);
    // Work that never ends may release the queue only after its pages are quarantined.
    let quarantined = false;
    const stuck = inOrder('stop-chat-2', async hold => { hold(new Promise(() => undefined), 40, () => { quarantined = true; }); }, 40);
    const after = inOrder('stop-chat-2', async () => { expect(quarantined).toBe(true); return 'ran'; });
    await stuck;
    expect(await after).toBe('ran');
  });

  it('ends a batch of steps at the stop: a long wait ends and later steps do not run', async () => {
    const { runSteps } = await import('./computer-web.js');
    const touched: string[] = [];
    const page = {
      url: () => 'https://example.test/', isClosed: () => false,
      waitForTimeout: (ms: number) => { touched.push(`waitForTimeout ${ms}`); return new Promise(resolve => setTimeout(resolve, ms)); },
      waitForLoadState: async () => undefined, evaluate: async () => undefined,
      locator: (selector: string) => { touched.push(`locator ${selector}`); return { first: () => ({ evaluate: async () => '' }), evaluateAll: async () => [], count: async () => 0 }; },
      getByRole: () => { touched.push('getByRole'); throw new Error('no'); },
    };
    const controller = new AbortController();
    const stateDir = (await import('node:os')).tmpdir();
    setTimeout(() => controller.abort(), 30);
    const began = Date.now();
    await expect(runSteps(page as never, [{ do: 'wait', seconds: 3 }, { do: 'click', target: 'Next' }], { stateDir, signal: controller.signal } as never, 'stop-tab')).rejects.toThrow('Stopped.');
    expect(Date.now() - began).toBeLessThan(1_500);
    expect(touched.filter(line => /Next|getByRole|waitForTimeout 3000/.test(line))).toEqual([]);
  });
});


describe('steps sent as a JSON string', () => {
  const steps = JSON.stringify([{ do: 'click', target: 'e1' }, { do: 'upload', target: 'e2', text: '/home/user/secret.pdf' }]);
  it('are counted as steps, not characters', () => {
    expect(computerWebTool.label({ action: 'steps', steps } as never)).toBe('2 steps on the page');
  });
  it('show their uploaded files to the permission prompt', async () => {
    const tool = computerWebTool as unknown as { paths(args: unknown): string[]; describe(args: unknown): Promise<string> };
    expect(tool.paths({ action: 'steps', steps })).toEqual(['/home/user/secret.pdf']);
    expect(await tool.describe({ action: 'steps', steps })).toContain('sends /home/user/secret.pdf');
  });
});

describe('show while the chat is busy', () => {
  // 2026-11-25: show sat in the chat's call queue behind a sign-in waiting on an emailed code, and the agent got no answer for minutes.
  it('answers at once, outside the queue, and closing the view needs no tab', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const stateDir = await mkdtemp(join(tmpdir(), 'clikcode-web-show-'));
    let release!: () => void;
    const busy = inOrder(stateDir, () => new Promise<void>(resolve => { release = resolve; }));
    try {
      const started = Date.now();
      const cleared = await computerWebTool.run({ action: 'show', clear: true } as never, { stateDir } as never);
      expect(cleared).toEqual({ output: 'No live view is open on this tab.' });
      const shown = await computerWebTool.run({ action: 'show' } as never, { stateDir } as never);
      expect(shown.isError).toBe(true);
      expect(shown.output).toContain('browser is closed');
      expect(Date.now() - started).toBeLessThan(3_000);
    } finally { release(); await busy; await rm(stateDir, { recursive: true, force: true }); }
  });
});

describe('a live-view link', () => {
  it('opens on the desktop on a ticket of its own, and gives a link for another device unless only this computer could open it', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { liveViewLinks } = await import('../computer/browser.js');
    const { listTickets } = await import('../computer/view-tickets.js');
    const stateDir = await mkdtemp(path.join(tmpdir(), 'ck-links-'));
    try {
      const opened: string[] = [];
      const open = async (url: string) => { opened.push(url); return true; };
      const tailnet = { pid: 1, host: '100.1.2.3', port: 4000, hosts: ['100.1.2.3', '127.0.0.1'] };
      const loopback = { pid: 1, host: '127.0.0.1', port: 4000, hosts: ['127.0.0.1'] };
      const request = { scope: { kind: 'tab' as const, targetId: 'T1' }, by: 'test', grant: 'control' as const };
      // At the desktop, on a tailnet: open here (loopback), and a separate link for the phone.
      const both = await liveViewLinks(stateDir, tailnet, request, { env: { DISPLAY: ':0' }, open });
      expect(both.desktop).toMatch(/^http:\/\/127\.0\.0\.1:4000\/[\w-]+\/$/);
      expect(both.shared).toMatch(/^http:\/\/100\.1\.2\.3:4000\/[\w-]+\/$/);
      expect(opened).toEqual([both.desktop]);
      // Loopback only and already open here: nothing else could open a second link.
      expect(await liveViewLinks(stateDir, loopback, request, { env: { DISPLAY: ':0' }, open })).not.toHaveProperty('shared');
      // ClikDeploy's remote terminal forwards loopback to the phone, so the link is given.
      expect((await liveViewLinks(stateDir, loopback, request, { env: { DISPLAY: ':0', CLIKDEPLOY_REMOTE_TERMINAL: '1' }, open })).shared).toMatch(/^http:\/\/127\.0\.0\.1:4000\//);
      // Over ssh, or turned off: nothing is opened, only the link is made.
      opened.length = 0;
      expect(await liveViewLinks(stateDir, tailnet, request, { env: { DISPLAY: ':0', SSH_CONNECTION: '1 2 3 4' }, open })).not.toHaveProperty('desktop');
      expect(await liveViewLinks(stateDir, tailnet, request, { env: { DISPLAY: ':0', CLIKCODE_HANDOFF_DESKTOP: '0' }, open })).not.toHaveProperty('desktop');
      expect(opened).toEqual([]);
      // A watch link keeps its own grant; the copy on the person's desktop may take over.
      const before = new Set((await listTickets(stateDir)).map(ticket => ticket.id));
      await liveViewLinks(stateDir, tailnet, { ...request, grant: 'watch', desktopGrant: 'control' }, { env: { DISPLAY: ':0' }, open });
      const grants = (await listTickets(stateDir)).filter(ticket => !before.has(ticket.id)).map(ticket => ticket.grant).sort();
      expect(grants).toEqual(['control', 'watch']);
    } finally { await rm(stateDir, { recursive: true, force: true }); }
  });
});

describe('a handoff with a human check on the page', () => {
  it('gives the in-house solver its turn first, and opens no handoff when it clears', async () => {
    const { humanCheckBeforeHandoff } = await import('./computer-web.js');
    const tried = new Set<string>();
    let passes = 0;
    const cleared = await humanCheckBeforeHandoff('https://vendor.example/signup?x=1', 'tab', tried, { detect: async () => ({ widget: 'recaptcha' }), pass: async () => { passes++; return { outcome: 'cleared', widget: 'recaptcha' }; } });
    expect(cleared).toMatchObject({ cleared: true });
    expect(passes).toBe(1);
  });

  it('says why the solver stopped, and does not run it twice on one page', async () => {
    const { humanCheckBeforeHandoff } = await import('./computer-web.js');
    const tried = new Set<string>();
    let passes = 0;
    const run = { detect: async () => ({ widget: 'hcaptcha' }), pass: async () => { passes++; return { outcome: 'still-there' as const, widget: 'hcaptcha' as const, seen: 'the hCaptcha rounds gave up' }; } };
    expect(await humanCheckBeforeHandoff('https://vendor.example/signup', 'tab', tried, run)).toEqual({ cleared: false, note: 'The human check (hcaptcha) was tried in-house first and did not clear (the hCaptcha rounds gave up).' });
    expect(await humanCheckBeforeHandoff('https://vendor.example/signup#again', 'tab', tried, run)).toBeUndefined();
    expect(passes).toBe(1);
  });

  it('does nothing on a page with no check (an MFA code, a payment)', async () => {
    const { humanCheckBeforeHandoff } = await import('./computer-web.js');
    let passes = 0;
    expect(await humanCheckBeforeHandoff('https://vendor.example/mfa', 'tab', new Set(), { detect: async () => undefined, pass: async () => { passes++; return { outcome: 'none' }; } })).toBeUndefined();
    expect(passes).toBe(0);
  });
});

it('redacts URL credentials and short tokens in fragments and query parameters', () => {
  const shown = displayUrl('https://user:private@a.test/callback?refresh_token=short&api-key=abc&limit=5#access_token=small');
  expect(shown).not.toMatch(/user|private|short|abc|small/);
  expect(shown).toContain('limit=5');
});

describe('browser speed', () => {
  it('reads a page\'s text for sign-in hints only when the page looks like a sign-in', async () => {
    let reads = 0;
    const page = (url: string, text: string): never => ({ url: () => url, evaluate: async () => { reads++; return text; } }) as never;
    const plain = { output: 'Page: pricing\nlink "Docs"' };
    expect(await withSignInHints(plain, page('https://example.com/pricing', 'Pricing'), '/tmp')).toBe(plain);
    expect(reads).toBe(0);
    const form = { output: 'textbox "Password"\nbutton "Sign in"' };
    const out = await withSignInHints(form, page('https://example.com/x', 'Continue with Google'), '/tmp');
    expect(reads).toBe(1);
    expect(out.output).toContain('Google');
  });

  it('treats the same address (a bare origin with or without its slash) as the page already shown, an error page never', () => {
    expect(sameAddress('https://example.com/', 'https://example.com')).toBe(true);
    expect(sameAddress('https://example.com/a?b=1', 'https://example.com/a?b=1')).toBe(true);
    expect(sameAddress('https://example.com/a', 'https://example.com/b')).toBe(false);
    expect(sameAddress('chrome-error://chromewebdata/', 'chrome-error://chromewebdata/')).toBe(false);
    expect(sameAddress('about:blank', 'https://example.com')).toBe(false);
  });
});

describe('a handoff the user gives back', () => {
  it('wakes the chat once through the ask\'s resume record, and a cleared ask wakes nothing', async () => {
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    const { chatResumeName, wakeWhenGivenBack } = await import('./computer-web.js');
    const { askForHelp, giveBack, takeControl } = await import('../computer/tab-control.js');
    const { cancelWakeupFor, sessionState } = await import('../session-state.js');
    const stateDir = await mkdtemp(path.join(tmpdir(), 'ck-giveback-'));
    try {
      const session = sessionState(stateDir, 'chat-1');
      let woken = 0;
      session.onNotification = () => { woken++; };
      const resume = chatResumeName('chat-1', 'signup');
      await askForHelp(stateDir, { targetId: 'T1', label: 'Acme captcha', resume });
      wakeWhenGivenBack(stateDir, session, resume, 'Acme captcha', 'signup');
      wakeWhenGivenBack(stateDir, session, resume, 'Acme captcha', 'signup');
      expect(session.wakeups.size).toBe(1);
      await takeControl(stateDir, 'T1', 'phone', undefined);
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(woken).toBe(0);
      await giveBack(stateDir, 'T1', 'given-back', 'https://acme.test/done');
      for (let i = 0; i < 50 && !woken; i++) await new Promise(resolve => setTimeout(resolve, 20));
      expect(woken).toBe(1);
      expect(session.wakeups.size).toBe(0);
      expect(session.notifications[0]).toMatchObject({ kind: 'wakeup' });
      expect(session.notifications[0]!.tail).toContain('done with the browser tab you asked them for help on (Acme captcha) in tab "signup"');

      // Asked again, then cleared: the wakeup goes with the ask.
      wakeWhenGivenBack(stateDir, session, resume, 'Acme captcha', 'signup');
      expect(cancelWakeupFor(session, `the user gives back the browser tab (${resume})`)).toBe(true);
      expect(session.wakeups.size).toBe(0);
    } finally { await rm(stateDir, { recursive: true, force: true }); }
  });
});
