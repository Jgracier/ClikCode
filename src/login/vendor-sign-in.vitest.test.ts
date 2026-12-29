import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { builtForNewerMacos, terminalReplies, chooseLoginLink, choiceKeys, extractLoginCode, readScreenPrompt, runPiped, runVendorSignIn, type LoginLink, type SignInUi } from './vendor-sign-in.js';
import { extractLoginUrl } from './url.js';

describe('reading a link sign-in', () => {
  it('reads the code each vendor prints, as confirmed from their real logins', () => {
    expect(extractLoginCode('To sign in, open this URL in your browser:\n  https://accounts.x.ai/oauth2/device?user_code=5FCB-TTXG\nConfirm this code in your browser:\n  5FCB-TTXG')).toBe('5FCB-TTXG');
    expect(extractLoginCode('2. Enter this one-time code (expires in 15 minutes)\n   CRLB-RHOR1')).toBe('CRLB-RHOR1');
    expect(extractLoginCode('To authenticate, visit https://github.com/login/device and enter code 3513-924C')).toBe('3513-924C');
    expect(extractLoginCode('', 'https://app.all-hands.dev/oauth/device/verify?user_code=3EQTT6UN')).toBe('3EQTT6UN');
    expect(extractLoginCode('Opening your browser to authenticate...')).toBeUndefined();
    // Cursor: the UUID in its link is not a code.
    expect(extractLoginCode('If your browser didn\'t open, use this link:\nhttps://cursor.com/loginDeepControl?challenge=Yb5&uuid=7002a169-0d5d-4763-9591-2632ba4782e7&mode=login',
      'https://cursor.com/loginDeepControl?challenge=Yb5&uuid=7002a169-0d5d-4763-9591-2632ba4782e7&mode=login')).toBeUndefined();
    expect(extractLoginCode('id 7002A169-0D5D-4763-9591-2632BA4782E7')).toBeUndefined();
  });

  it('finds sign-in links whose path names no auth word on a boundary', () => {
    expect(extractLoginUrl('Opening browser for Kimi device login: https://www.kimi.ai/code/authorize_device?user_code=TUD5-HVED'))
      .toBe('https://www.kimi.ai/code/authorize_device?user_code=TUD5-HVED');
    expect(extractLoginUrl('docs at https://example.com/guide')).toBeUndefined();
    // Drawn inside a box, it ends at the border.
    expect(extractLoginUrl('│ https://authkit.cline.bot/device?user_code=SDRC-GRRT│││╰────')).toBe('https://authkit.cline.bot/device?user_code=SDRC-GRRT');
  });

  it('prefers the link the vendor tried to open where a browser is local, the printed one where none is', () => {
    expect(chooseLoginLink({ printed: 'https://p', opened: 'https://o', local: true })).toBe('https://o');
    expect(chooseLoginLink({ printed: 'https://p', opened: 'https://o', local: false })).toBe('https://p');
    expect(chooseLoginLink({ opened: 'https://o', local: false })).toBe('https://o');
  });
});

describe('reading what a vendor screen waits on, from real screens', () => {
  it('a clack menu: OpenCode\'s login methods', () => {
    const screen = '┌  Add credential\n│\n◆  Login method\n│  ● ChatGPT Pro/Plus (browser)\n│  ○ ChatGPT Pro/Plus (headless)\n│  ○ Manually enter API Key\n└\n';
    const prompt = readScreenPrompt(screen);
    expect(prompt).toEqual({ kind: 'choice', title: 'Login method', choices: ['ChatGPT Pro/Plus (browser)', 'ChatGPT Pro/Plus (headless)', 'Manually enter API Key'], selected: 0, style: 'arrows' });
    expect(choiceKeys(prompt as Extract<typeof prompt, { kind: 'choice' }>, 2)).toBe('\u001b[B\u001b[B\r');
  });

  it('a clack key prompt, and nothing once it is answered', () => {
    expect(readScreenPrompt('┌  Add credential\n│\n◆  Enter your API key\n│  _\n└\n')).toEqual({ kind: 'input', prompt: 'Enter your API key', secret: true });
    expect(readScreenPrompt('◆  Enter your API key\n│  _\n└\n◇  Enter your API key\n│  ▪▪▪▪\n│\n└  Done\n')).toBeUndefined();
  });

  it('an enquirer menu, redrawn on each move: Kiro\'s login methods', () => {
    const screen = '? Select login method ›\n❯ Use with Builder ID\n  Use with Google\n  Use with GitHub\n  Use with Your Organization\n❯ Use with Builder ID\n  Use with Google\n  Use with GitHub\n  Use with Your Organization\n';
    expect(readScreenPrompt(screen)).toMatchObject({ kind: 'choice', title: 'Select login method', choices: ['Use with Builder ID', 'Use with Google', 'Use with GitHub', 'Use with Your Organization'], selected: 0 });
  });

  it('a yes/no question: Aider\'s OpenRouter offer', () => {
    const prompt = readScreenPrompt('No LLM model was specified and no API keys were provided.\nLogin to OpenRouter or create a free account? (Y)es/(N)o [Yes]: ');
    expect(prompt).toEqual({ kind: 'choice', title: 'Login to OpenRouter or create a free account?', choices: ['Yes', 'No'], selected: 0, style: 'yes-no' });
    expect(choiceKeys(prompt as Extract<typeof prompt, { kind: 'choice' }>, 0)).toBe('y\r');
  });

  it('a line waiting for an answer: Hermes, Claude Code', () => {
    expect(readScreenPrompt('Paste your API key: ')).toEqual({ kind: 'input', prompt: 'Paste your API key', secret: true });
    expect(readScreenPrompt('OPENROUTER_API_KEY (or Enter to cancel): ')).toEqual({ kind: 'input', prompt: 'OPENROUTER_API_KEY (or Enter to cancel)', secret: true });
    expect(readScreenPrompt('HF_TOKEN (or Enter to cancel): ')).toEqual({ kind: 'input', prompt: 'HF_TOKEN (or Enter to cancel)', secret: true });
    expect(readScreenPrompt('API key saved.\nBase URL [https://api.deepseek.com/v1]: ')).toEqual({ kind: 'input', prompt: 'Base URL [https://api.deepseek.com/v1]', secret: false, optional: true });
    expect(readScreenPrompt('Paste your API key: *************\nLabel (optional, default: api-key-1):')).toEqual({ kind: 'input', prompt: 'Label (optional, default: api-key-1)', secret: false, optional: true });
    expect(readScreenPrompt('Opening browser to sign in…\nIf the browser didn\'t open, visit: https://claude.com/cai/oauth/authorize?code=true\nPaste code here if prompted > '))
      .toEqual({ kind: 'input', prompt: 'Paste code here if prompted', secret: false });
  });

  it('a numbered menu in a box: Gemini\'s sign-in methods', () => {
    const screen = '╭──────╮\n│ ? Get started │\n│   How would you like to authenticate for this project? │\n│   ● 1. Sign in with Google │\n│     2. Use Gemini API Key │\n│     3. Vertex AI │\n│   No authentication method selected. │\n╰──────╯\n';
    expect(readScreenPrompt(screen)).toEqual({ kind: 'choice', title: 'How would you like to authenticate for this project?', choices: ['Sign in with Google', 'Use Gemini API Key', 'Vertex AI'], selected: 0, style: 'arrows' });
    // Its tips are a numbered list, not a menu: nothing is marked current.
    expect(readScreenPrompt('Tips for getting started:\n1. Create GEMINI.md files to customize your interactions\n2. /help for more information\n3. Ask coding questions\n')).toBeUndefined();
    // Gemini's chat, once signed in, is not a menu.
    expect(readScreenPrompt('? for shortcuts\n>   Type your message or @path/to/file\n/tmp   no sandbox   Auto\n')).toBeUndefined();
  });

  it('a pointer menu with descriptions: Qwen\'s providers', () => {
    const screen = '┌──────┐\n│ Connect a Provider │\n│ │\n│ › Alibaba ModelStudio │\n│   Official recommended setup: Coding Plan, Token Plan, or Standard API Key │\n│ │\n│   Third-party Providers │\n│   Choose a built-in provider and connect with an API key │\n│ │\n│   Custom Provider │\n│   Manually connect a local server, proxy, or unsupported provider │\n│ │\n│ ──────── │\n│ Terms of Services and Privacy Notice: │\n└──────┘\n';
    expect(readScreenPrompt(screen)).toEqual({ kind: 'choice', title: 'Connect a Provider', choices: ['Alibaba ModelStudio', 'Third-party Providers', 'Custom Provider'], selected: 0, style: 'arrows' });
  });

  it('a boxed text field: Qwen\'s and Gemini\'s key boxes', () => {
    expect(readScreenPrompt('┌────┐\n│ │\n│ DeepSeek API Key · Step 1/2 · API Key │\n│ │\n│ Documentation: https://api-docs.deepseek.com/zh-cn/ │\n│ > sk-... │\n│ Enter to submit, Esc to go back │\n└────┘\n'))
      .toEqual({ kind: 'input', prompt: 'DeepSeek API Key: API Key', secret: true });
    expect(readScreenPrompt('┌────┐\n│ DeepSeek API Key · Step 2/2 · Model IDs │\n│ > model-id │\n│ Enter to submit, Esc to go back │\n└────┘\n'))
      .toEqual({ kind: 'input', prompt: 'DeepSeek API Key: Model IDs', secret: false });
    expect(readScreenPrompt('╭────╮\n│ Enter Gemini API Key │\n│ Please enter your Gemini API key. │\n│ ╭──╮ │\n│ │ Paste your API key here │ │\n│ ╰──╯ │\n│ (Press Enter to submit, Esc to cancel, Ctrl+C to clear stored key) │\n╰────╯\n'))
      .toMatchObject({ kind: 'input', secret: true });
    // A one-line box under its label, the hint below it (Cline).
    expect(readScreenPrompt('      Mistral\n\n  API key\n  ╭──────────╮\n  │ Paste your API key here... │\n  ╰──────────╯\n\n     Enter to save, Esc to go back, Ctrl+C to exit\n'))
      .toEqual({ kind: 'input', prompt: 'API key', secret: true });
    // Devin's: a label, a `❭` line holding a placeholder that says more.
    expect(readScreenPrompt('Visit https://app.devin.ai/auth/cli/continue?state=x to sign in, then copy the code and paste it below.\n\nCode:\n❭ Paste the code from the sign-in page\n↵ submit · esc cancel\n'))
      .toEqual({ kind: 'input', prompt: 'Paste the code from the sign-in page', secret: false });
    // Unboxed, as Pi draws it.
    expect(readScreenPrompt(' Enter Anthropic API key\n\n>\n\n (escape/ctrl+c to cancel, enter to submit)\n'))
      .toEqual({ kind: 'input', prompt: 'Enter Anthropic API key', secret: true });
  });

  it('Devin\'s numbered menu, a description under each option', () => {
    const screen = 'Devin CLI\nHow would you like to log in?\n❭ 1 Log in with browser\nRecommended for most users\n2 Paste a token manually\nFor SSH or remote sessions without browser access\n3 Log in with Windsurf for Enterprise\nFor enterprise customers only\n↑↓ select · ↵ confirm · esc cancel\n';
    expect(readScreenPrompt(screen)).toEqual({ kind: 'choice', title: 'How would you like to log in?', choices: ['Log in with browser', 'Paste a token manually', 'Log in with Windsurf for Enterprise'], selected: 0, style: 'arrows' });
  });

  it('Hermes\'s numbered list, answered by typing a number', () => {
    const screen = '  Select provider:\n(●) 1. Nous Portal (Everything your agent needs)\n(○) 2. Fireworks AI\n(○) 3. OpenRouter (Pay-per-use API aggregator)\nChoice [default 1]: ';
    const prompt = readScreenPrompt(screen);
    expect(prompt).toEqual({ kind: 'choice', title: 'Select provider:', choices: ['Nous Portal (Everything your agent needs)', 'Fireworks AI', 'OpenRouter (Pay-per-use API aggregator)'], selected: 0, style: 'number' });
    expect(choiceKeys(prompt as Extract<typeof prompt, { kind: 'choice' }>, 2)).toBe('3\r');
  });

  it('Hermes\'s full-screen radio list, its title scrolled away', () => {
    expect(readScreenPrompt('  ↑↓ navigate  ENTER/SPACE select  ESC cancel\n\n → (●) Nous Portal (Everything your agent needs)\n   (○) Fireworks AI (OpenAI-compatible direct model API)\n   (○) OpenRouter (Pay-per-use API aggregator)\n'))
      .toEqual({ kind: 'choice', title: 'Choose one', choices: ['Nous Portal (Everything your agent needs)', 'Fireworks AI (OpenAI-compatible direct model API)', 'OpenRouter (Pay-per-use API aggregator)'], selected: 0, style: 'arrows' });
  });

  it('Cline\'s cards, the current one marked at its edge', () => {
    const screen = '      Welcome to Cline\n  Connect a model provider to get started.\n\n  ╭──────────────╮\n  │ ☺ Sign in with Cline        → │\n  │   Latest models with regular free promos │\n  ╰──────────────╯\n  ╭──────────────╮\n  │ ✦ Sign in with ChatGPT        │\n  │   Use your ChatGPT Plus subscription │\n  ╰──────────────╯\n  ╭──────────────╮\n  │ ⚷ Bring your own provider     │\n  │   API key or local server (e.g. Ollama) │\n  ╰──────────────╯\n     ↑/↓ navigate, Enter to select, Ctrl+C to exit\n';
    expect(readScreenPrompt(screen)).toEqual({ kind: 'choice', title: 'Connect a model provider to get started.', choices: ['Sign in with Cline', 'Sign in with ChatGPT', 'Bring your own provider'], selected: 0, style: 'arrows' });
  });

  it('Cline\'s long provider list, searchable', () => {
    const screen = '  Choose a provider\n  ╭──────╮\n  │ Search providers... │\n  ╰──────╯\n   Popular\n   ❯ Cline Usage-Billing (OAuth)\n     DeepSeek\n     Anthropic\n   ▼ 220 more\n  Type to search, ↑/↓ navigate, Enter to select, Esc to go back,\n';
    expect(readScreenPrompt(screen)).toEqual({ kind: 'choice', title: 'Popular', choices: ['Cline Usage-Billing (OAuth)', 'DeepSeek', 'Anthropic'], selected: 0, style: 'arrows', searchable: true });
  });

  it('Pi\'s long provider list, its position counter no option', () => {
    const screen = 'Select provider to configure:\n>\n→ Amazon Bedrock • unconfigured\n  Ant Ling • unconfigured\n  Anthropic • unconfigured\n  (1/41)\n';
    expect(readScreenPrompt(screen)).toEqual({ kind: 'choice', title: 'Select provider to configure:', choices: ['Amazon Bedrock • unconfigured', 'Ant Ling • unconfigured', 'Anthropic • unconfigured'], selected: 0, style: 'arrows', searchable: true });
    expect(readScreenPrompt(screen.replace('>\n', '> anth\n'))).toMatchObject({ title: 'Select provider to configure:' });
  });

  it('Cline\'s filtered list, its groups\' headings between the options', () => {
    const screen = '  Choose a provider\n   Popular\n   ❯ OpenAI ChatGPT Subscription (OAuth)\n     OpenAI Compatible\n   Other\n     OpenAI\n     OpenAI Codex CLI (local CLI)\n\n  Type to search, ↑/↓ navigate, Enter to select, Esc to go back,\n';
    expect(readScreenPrompt(screen)).toEqual({ kind: 'choice', title: 'Popular', choices: ['OpenAI ChatGPT Subscription (OAuth)', 'OpenAI Compatible', 'OpenAI', 'OpenAI Codex CLI (local CLI)'], selected: 0, style: 'arrows', searchable: true });
    expect(readScreenPrompt(screen.replace('❯ OpenAI ChatGPT', '  OpenAI ChatGPT').replace('     OpenAI\n', '   ❯ OpenAI\n'))).toMatchObject({ title: 'Popular', selected: 2 });
  });

  it('Vibe\'s cards, the current one marked left of its box', () => {
    const screen = '   Welcome to Mistral Vibe\n   Choose your sign in method\n\n   ┌──────────┐\n > │ Launch browser │\n   │ Sign in to Mistral AI Studio and finish setup automatically. │\n   └──────────┘\n\n   or\n\n   ┌──────────┐\n   │ Use an API key │\n   │ Already have a key? Paste it manually instead. │\n   └──────────┘\n   Use ↑↓ to navigate - Enter Select - Esc Cancel\n';
    expect(readScreenPrompt(screen)).toEqual({ kind: 'choice', title: 'Choose your sign in method', choices: ['Launch browser', 'Use an API key'], selected: 0, style: 'arrows' });
  });

  it('the same cards as a progress view are not a menu (Vibe, waiting on the browser)', () => {
    const screen = '   Launch browser\n   Your browser should open automatically\n   ┌──────┐\n > │   Open browser │\n   │   Failed to open browser for sign-in. │\n   └──────┘\n   ┌──────┐\n   │   Complete sign-in │\n   │   Waiting for authentication... │\n   └──────┘\n   If your browser did not open, copy this URL (press c).\n   Press r to retry - Press m to enter API key manually - Esc to cancel\n';
    expect(readScreenPrompt(screen)).toBeUndefined();
  });

  it('Droid\'s one-line pointer list', () => {
    expect(readScreenPrompt('│ Welcome to Factory CLI │\n╰──────╯\nPlease login with your Factory account to continue.\n> Login\n  Exit\n'))
      .toEqual({ kind: 'choice', title: 'Please login with your Factory account to continue.', choices: ['Login', 'Exit'], selected: 0, style: 'arrows' });
  });

  it('a clack confirm on one line: Goose', () => {
    const prompt = readScreenPrompt('┌   goose-configure\n│\n◆  Share anonymous usage data to help improve goose?\n│  ● Yes / ○ No\n└\n');
    expect(prompt).toEqual({ kind: 'choice', title: 'Share anonymous usage data to help improve goose?', choices: ['Yes', 'No'], selected: 0, style: 'sideways' });
    expect(choiceKeys(prompt as Extract<typeof prompt, { kind: 'choice' }>, 1)).toBe('\u001b[C\r');
  });

  it('nothing while a vendor only waits on the browser', () => {
    expect(readScreenPrompt('To sign in, open this URL in your browser:\n  https://accounts.x.ai/oauth2/device?user_code=5FCB-TTXG\nWaiting for authorization...')).toBeUndefined();
    expect(readScreenPrompt('If your browser didn\'t open, use this link:\nhttps://cursor.com/loginDeepControl?x=1')).toBeUndefined();
    expect(readScreenPrompt('Starting login process...\n')).toBeUndefined();
  });
});

describe('answering a TUI\'s questions to its terminal', () => {
  it('answers what Vibe, Gemini and Cline ask on start', () => {
    expect(terminalReplies('\u001b[c\u001b[6n\u001b[?2026$p\u001b]11;?\u0007\u001b[>0q', { row: 4, column: 9 }))
      .toBe('\u001b[?62;22c\u001b[5;10R\u001b[?2026;2$y\u001b]11;rgb:0000/0000/0000\u001b\\\u001bP>|xterm(388)\u001b\\');
    expect(terminalReplies('plain text', { row: 0, column: 0 })).toBe('');
  });
});

describe.skipIf(process.platform === 'win32')('running a sign-in', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'clikcode-sign-in-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const script = async (body: string): Promise<string> => {
    const path = join(dir, 'vendor');
    await writeFile(path, `#!/bin/sh\n[ -t 0 ] && [ -t 1 ] || { echo "not a tty"; exit 9; }\n${body}`);
    await chmod(path, 0o755);
    return path;
  };
  /** A screen that records what it was asked and answers from `answers`. */
  const ui = (answers: { ask?: string[]; choose?: number[] } = {}, signal?: AbortSignal) => {
    const seen: string[] = [];
    const links: LoginLink[] = [];
    const value: SignInUi = {
      show: (link) => { links.push(link); },
      ask: async (prompt, secret) => { seen.push(`ask ${prompt}${secret ? ' (secret)' : ''}`); return answers.ask?.shift() ?? ''; },
      choose: async (title, choices) => { seen.push(`choose ${title}: ${choices.join(' | ')}`); return answers.choose?.shift(); },
      ...(signal ? { signal } : {}),
    };
    return { value, seen, links };
  };

  it('a link: shown once with its code, no browser opened by the vendor, done when it exits', async () => {
    const vendor = await script('echo "To sign in, open this URL in your browser:"\necho "  https://accounts.example/oauth2/device?user_code=AB12-CD34"\nxdg-open "https://accounts.example/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455"\nsleep 0.6\necho done\n');
    const screen = ui();
    await runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Example', local: false, ui: screen.value });
    expect(screen.links).toEqual([{ url: 'https://accounts.example/oauth2/device?user_code=AB12-CD34', code: 'AB12-CD34' }]);
  });

  it('publishes the whole wrapped Google link, never its first terminal row', async () => {
    const url = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=1071006060591-example.apps.googleusercontent.com&response_type=code&redirect_uri=http%3A%2F%2Flocalhost%3A9000%2Fcallback&scope=email%20profile&state=example';
    const rows = url.match(/.{1,80}/g)!;
    const vendor = await script(rows.map((row) => `printf '    %s\\n' '${row}'; sleep 0.1`).join('\n') + '\nsleep 0.6\necho done\n');
    const screen = ui();
    await runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Example', local: false, ui: screen.value });
    expect(screen.links).toEqual([{ url }]);
  });

  it('where a browser is local, the link the vendor tried to open', async () => {
    const vendor = await script('echo "  https://accounts.example/oauth2/device?user_code=AB12-CD34"\nxdg-open "https://accounts.example/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455"\nsleep 1\n');
    const screen = ui();
    await runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Example', local: true, ui: screen.value });
    expect(screen.links.at(-1)?.url).toBe('https://accounts.example/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455');
  });

  it('a pasted key, as Hermes asks for one, then its label', async () => {
    const vendor = await script('printf "Paste your API key: "\nread key\nprintf "Label (optional, default: api-key-1): "\nread label\n[ "$key" = "sk-123" ] && [ -z "$label" ] || exit 4\necho saved\n');
    const screen = ui({ ask: ['sk-123', ''] });
    await runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Hermes', local: false, ui: screen.value });
    expect(screen.seen).toEqual(['ask Paste your API key (secret)', 'ask Label (optional, default: api-key-1)']);
  });

  it('a rejected key is never in the failure it gives', async () => {
    const vendor = await script('printf "Paste your API key: "\nread key\necho "$key"\nexit 4\n');
    const screen = ui({ ask: ['sk-wrong-key-99'] });
    const failure = await runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Hermes', local: false, ui: screen.value }).catch((error: Error) => error);
    expect(String(failure)).toContain('exited with status 4');
    expect(String(failure)).not.toContain('sk-wrong');
    expect(String(failure)).not.toContain('Paste your API key');
  });

  it('a yes/no question answered in ClikCode', async () => {
    const vendor = await script('printf "Login to OpenRouter or create a free account? (Y)es/(N)o [Yes]: "\nread answer\n[ "$answer" = "y" ] || exit 5\necho ok\n');
    const screen = ui({ choose: [0] });
    await runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Aider', local: false, ui: screen.value });
    expect(screen.seen).toEqual(['choose Login to OpenRouter or create a free account?: Yes | No']);
  });

  it('an Antigravity subscription menu after the Google authorization code', async () => {
    const vendor = await script('printf "Open https://accounts.example/oauth/authorize\\nPaste the authorization code: "\nread code\n[ "$code" = "good-code" ] || exit 4\nprintf "Select a plan for your account:\\n  1. Personal\\n  2. Workspace\\nEnter plan number (1-2, or q to cancel): "\nread plan\n[ "$plan" = "2" ] || exit 5\necho signed in\nsleep 0.5\n');
    const screen = ui({ ask: ['good-code'], choose: [1] });
    screen.value.hide = () => { screen.seen.push('hide authorization link'); };
    await runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Antigravity CLI', local: false, ui: screen.value });
    expect(screen.links).toHaveLength(1);
    expect(screen.seen).toEqual(['ask Paste the authorization code', 'hide authorization link', 'choose Select a subscription: Personal | Workspace']);
    expect(readScreenPrompt('  1. Personal\n  2. Workspace\nSelect subscription: ')).toMatchObject({
      kind: 'choice', title: 'Select a subscription', choices: ['Personal', 'Workspace'], style: 'number',
    });
  });

  it('shows a picker for the only Antigravity subscription after a browser callback', async () => {
    const vendor = await script('echo "Open https://accounts.example/oauth/authorize"\nsleep 0.4\nprintf "Select a plan:\\n  1. Workspace\\nEnter plan number (1-1, or q to cancel): "\nread plan\n[ "$plan" = "1" ] || exit 5\n');
    const screen = ui({ choose: [0] });
    screen.value.hide = () => { screen.seen.push('hide authorization link'); };
    await runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Antigravity CLI', local: false, ui: screen.value });
    expect(screen.links).toHaveLength(1);
    expect(screen.seen).toEqual(['hide authorization link', 'choose Select a subscription: Workspace']);
  });

  it('a screen no reader knows, answered by the catalog\'s steps', async () => {
    const vendor = await script('echo "Welcome. How do you want to authenticate"\nread choice\n[ "$choice" = "2" ] || exit 6\necho "Enter key"\nread key\n[ "$key" = "k-1" ] || exit 7\n');
    const screen = ui({ ask: ['k-1'] });
    await runVendorSignIn({
      binary: vendor, args: [], env: {}, displayName: 'Example', local: false, ui: screen.value,
      steps: [{ when: 'How do you want to authenticate', send: '2{enter}' }, { when: 'Enter key', ask: { prompt: 'API key', secret: true } }],
    });
    expect(screen.seen).toEqual(['ask API key (secret)']);
  });

  it('Claude Code\'s own second Enter after a pasted code is sent for the user, never asked', async () => {
    // claude auth login: the code is accepted, then "Login successful. Press Enter to continue…" waits for one more Enter.
    const vendor = await script('printf "Paste code here if prompted > "\nread code\n[ "$code" = "good-code" ] || exit 4\nprintf "Login successful. Press Enter to continue...\\n"\nread more\necho bye\n');
    const screen = ui({ ask: ['good-code'] });
    const steps = [{ when: 'Login successful. Press Enter to continue', send: '{enter}' }];
    await runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Claude Code', local: false, ui: screen.value, steps });
    // The user was asked for the code once and for nothing else.
    expect(screen.seen).toEqual(['ask Paste code here if prompted']);
  });

  it('a search typed into a long list, then the filtered list read under the same title', async () => {
    const vendor = await script('stty raw -echo\nprintf "Choose a provider\\r\\n❯ Alpha\\r\\n  Beta\\r\\n▼ 9 more\\r\\n"\nq=$(dd bs=1 count=4 2>/dev/null)\n[ "$q" = "zeta" ] || exit 4\nprintf "\\033[2J\\033[HChoose a provider\\r\\n❯ Zeta\\r\\n  Zeta Two\\r\\n"\nk=$(dd bs=1 count=1 2>/dev/null | od -An -c | tr -d " ")\n[ "$k" = "\\\\r" ] || exit 5\n');
    const screen = ui({ choose: [2, 0], ask: ['zeta'] });
    await runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Example', local: false, ui: screen.value });
    expect(screen.seen).toEqual(['choose Choose a provider: Alpha | Beta | Search for another…', 'ask Search Choose a provider', 'choose Choose a provider: Zeta | Zeta Two']);
  });

  it('another list under the same title is a new question (OpenClaw\'s More…)', async () => {
    const enter = 'while :; do k=$(dd bs=1 count=1 2>/dev/null | od -An -c | tr -d " "); [ "$k" = "\\\\r" ] && break; done\n';
    const vendor = await script(`stty raw -echo\nprintf "Model/auth provider\\r\\n❯ OpenAI\\r\\n  More…\\r\\n"\n${enter}printf "\\033[2J\\033[HModel/auth provider\\r\\n❯ Cerebras\\r\\n  DeepSeek\\r\\n"\n${enter}`);
    const screen = ui({ choose: [1, 1] });
    await runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Example', local: false, ui: screen.value });
    expect(screen.seen).toEqual(['choose Model/auth provider: OpenAI | More…', 'choose Model/auth provider: Cerebras | DeepSeek']);
  });

  it('a cancelled choice ends the vendor', async () => {
    const vendor = await script('printf "Continue? [Y/n] "\nread answer\nsleep 30\n');
    await expect(runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Example', local: false, ui: ui({ choose: [] }).value }))
      .rejects.toThrow(/cancelled/);
  });

  it('is done once the vendor writes its credential, though it goes on into its app', async () => {
    const credential = join(dir, 'auth.json');
    const vendor = await script(`echo '{"token":"t"}' > '${credential}'\necho "Welcome to the app"\nsleep 30\n`);
    const { access } = await import('node:fs/promises');
    const started = Date.now();
    await runVendorSignIn({
      binary: vendor, args: [], env: {}, displayName: 'Example', local: false, ui: ui().value,
      signedIn: () => access(credential).then(() => true, () => false), timings: { pollMs: 50, graceMs: 50 },
    });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('never asks what the vendor puts up once its credential is written (Cline\'s model pick)', async () => {
    const credential = join(dir, 'auth.json');
    const vendor = await script(`echo '{"token":"t"}' > '${credential}'\nprintf "Recommended\\r\\n❯ model-a\\r\\n  model-b\\r\\n"\nsleep 30\n`);
    const { access } = await import('node:fs/promises');
    const screen = ui({ choose: [0] });
    const started = Date.now();
    await runVendorSignIn({
      binary: vendor, args: [], env: {}, displayName: 'Example', local: false, ui: screen.value,
      signedIn: () => access(credential).then(() => true, () => false), timings: { pollMs: 50, graceMs: 50 },
    });
    expect(screen.seen).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('a sign-in taken down is cancelled, though its credential changed meanwhile (another process refreshed it)', async () => {
    const controller = new AbortController();
    const vendor = await script('echo "  https://accounts.example/oauth2/device?user_code=AB12-CD34"\nsleep 30\n');
    let polled = 0;
    const run = runVendorSignIn({
      binary: vendor, args: [], env: {}, displayName: 'Example', local: false, ui: ui({}, controller.signal).value,
      // The file says "signed in" the moment it is first asked; the window
      // withdraws the sign-in before the vendor's grace runs out.
      signedIn: async () => { if (++polled === 1) setTimeout(() => controller.abort(), 20); return true; },
      timings: { pollMs: 50, graceMs: 500 },
    });
    await expect(run).rejects.toThrow(/cancelled/);
  });

  it('a ClikCode told to stop (SIGHUP) cancels the sign-in, never a failure or a success', async () => {
    const vendor = await script('trap "exit 0" HUP TERM\necho "  https://accounts.example/oauth2/device?user_code=AB12-CD34"\nwhile :; do sleep 0.1; done\n');
    const screen = ui();
    // A handler of the process's own, as a worker has: the signal does not end the test run.
    const keep = (): void => undefined;
    process.on('SIGHUP', keep);
    try {
      screen.value.show = () => { setTimeout(() => process.emit('SIGHUP', 'SIGHUP'), 20); };
      await expect(runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Example', local: false, ui: screen.value }))
        .rejects.toThrow(/cancelled/);
    } finally { process.off('SIGHUP', keep); }
  });

  it('says what the vendor said when its sign-in fails', async () => {
    const vendor = await script('echo "token rejected"\nexit 3\n');
    await expect(runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Example', local: false, ui: ui().value }))
      .rejects.toThrow(/Example sign-in exited with status 3: token rejected/);
  });

  it('says plainly when the vendor was built for a newer macOS than this one, not the loader\'s last line', async () => {
    const vendor = await script(`printf "dyld: Symbol not found: _ubrk_clone\\r\\n  Referenced from: /usr/local/bin/claude (which was built for Mac OS X 13.0)\\r\\n  Expected in: /usr/lib/libicucore.A.dylib\\r\\n"\nexit 6\n`);
    const error = await runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Claude Code', local: false, ui: ui().value }).then(() => undefined, (e: Error) => e);
    expect(error?.message).toMatch(/Claude Code sign-in exited with status 6: it was built for macOS 13\.0 or newer and this Mac is older/);
    expect(error?.message).not.toContain('libicucore');
  });

  it('recognises that loader message and nothing like it', () => {
    expect(builtForNewerMacos('dyld: Symbol not found: _x\n  Referenced from: /a/b (which was built for Mac OS X 13.0)\n  Expected in: /usr/lib/y.dylib')).toBe('13.0');
    expect(builtForNewerMacos('dyld: Library not loaded: /x\n  Reason: built for macOS 14.2')).toBe('14.2');
    expect(builtForNewerMacos('token rejected')).toBeUndefined();
    expect(builtForNewerMacos('This tool was built for macOS 13.0 only')).toBeUndefined();
  });

  it('stops the vendor when cancelled', async () => {
    const controller = new AbortController();
    const vendor = await script('echo "  https://accounts.example/oauth2/device?user_code=AB12-CD34"\nsleep 30\n');
    const screen = ui({}, controller.signal);
    screen.value.show = () => controller.abort();
    const started = Date.now();
    await expect(runVendorSignIn({ binary: vendor, args: [], env: {}, displayName: 'Example', local: false, ui: screen.value })).rejects.toThrow(/cancelled/);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe('a piped vendor login (no script(1)) that ignores SIGTERM', () => {
  it('is killed once stopped, so it does not outlive the sign-in', async () => {
    const stop = new AbortController();
    const ignoring = 'process.on("SIGTERM", () => undefined); console.log("up"); setInterval(() => undefined, 1000);';
    let up = (): void => undefined;
    const started = new Promise<void>((resolve) => { up = resolve; });
    const exited = runPiped(process.execPath, ['-e', ignoring], {}, (chunk) => { if (chunk.includes('up')) up(); }, () => undefined, stop.signal);
    await started;
    const at = Date.now();
    stop.abort();
    expect(await exited).toBeNull();
    expect(Date.now() - at).toBeLessThan(5_000);
  });
});
