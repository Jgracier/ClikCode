import { quiet } from '../runtime/lifecycle-log.js';
import { ExpectedRefusal } from '../cli/expected-refusal.js';
import { browserProvider, captchaSolvingAllowed, computerEnabled, generatedPasswordsAllowed, setBrowserProvider, setCaptchaSolving, setComputerEnabled, setGeneratedPasswords } from '../agent/computer/settings.js';
import { stateDirectory } from '../session/store/paths.js';
import { emitResult } from '../cli/structured-output.js';
import { isJsonDefaultMode } from '../cli/output-mode.js';
import { closeComputerBrowser, closeComputerPage, frontComputerPage, releaseComputerBrowser, stopCloudBrowser } from '../agent/computer/browser.js';
import { loginFields, loginFieldSummary, pageControls } from '../agent/computer/login-fields.js';
import { lockCredentialVault } from '../agent/computer/credential-vault.js';
import { randomUUID } from 'node:crypto';
import { WorkerClient } from '../worker/client.js';
import { listWorkerRecords } from '../worker/registry.js';
import { resolveChat } from './ai/harness.js';

export async function computerStatus(): Promise<void> {
  const enabled = await computerEnabled(stateDirectory());
  if (isJsonDefaultMode()) return emitResult({ computer: { enabled } });
  process.stdout.write(enabled
    ? 'Computer use is on. The agent can open URLs and control the desktop when a task needs it.\n'
    : 'Computer use is off. Run `clikcode computer on` to make it available.\n');
}

/** `clikcode computer passwords on|off`: may the browser tool make up and keep a strong password for a signup form. */
export async function computerGeneratedPasswords(setting: string | undefined): Promise<void> {
  const dir = stateDirectory();
  if (setting === 'on' || setting === 'off') await setGeneratedPasswords(dir, setting === 'on');
  else if (setting) throw new Error('Say on or off: clikcode computer passwords on');
  const allowed = await generatedPasswordsAllowed(dir);
  if (isJsonDefaultMode()) return emitResult({ computer: { generatedPasswords: allowed } });
  process.stdout.write(allowed
    ? 'Generated passwords are on (the default): for a signup form the browser tool makes up a strong, unique password for that site, keeps it in Secrets Manager with the login, and never shows it. Turn off with `clikcode computer passwords off`.\n'
    : 'Generated passwords are off: a signup form uses the profile password if there is one, else asks you for the password privately. Turn on with `clikcode computer passwords on`.\n');
}

export async function computerUnattended(setting: string | undefined): Promise<void> {
  const { setUnattended, unattendedEnabled } = await import('../agent/computer/settings.js');
  const dir = stateDirectory();
  if (setting === 'on' || setting === 'off') await setUnattended(dir, setting === 'on');
  else if (setting) throw new Error('Say on or off: clikcode computer unattended on');
  const on = await unattendedEnabled(dir);
  if (isJsonDefaultMode()) return emitResult({ computer: { unattended: on } });
  process.stdout.write(on
    ? 'Unattended is on: a password, code or account choice the browser tool would ask you for is parked in the queue (needs-human, with the reason) and the agent goes on to the next vendor. See them with `clikcode computer queue --status needs-human`.\n'
    : 'Unattended is off: the browser tool asks you privately. Turn on with `clikcode computer unattended on`.\n');
}

/** `clikcode computer captcha on|off`: whether ClikCode solves a human-check puzzle itself (the default) with the
 * account's own Gateway vision model, playing its answer back at a visitor's pace. */
export async function computerCaptcha(setting: string | undefined): Promise<void> {
  const dir = stateDirectory();
  if (setting === 'stats') {
    const { captchaTally, captchaCost, heldOffHosts, weakKinds, voterScores, routeTally, logFailures } = await import('../agent/computer/captcha-log.js');
    const [tally, cost, heldOff, skipped, voters, routes, logFailed] = await Promise.all([captchaTally(dir), captchaCost(dir), heldOffHosts(dir), weakKinds(dir).then(kinds => [...kinds].sort()), voterScores(dir), routeTally(dir), logFailures(dir)]);
    if (isJsonDefaultMode()) return emitResult({ computer: { captchaTally: tally, routes, logFailures: logFailed, captchaCost: cost, heldOff, skippedKinds: skipped, voters } });
    if (!tally.length) { process.stdout.write('No human checks have been met in the last 30 days.\n'); return; }
    process.stdout.write('Human checks met in the last 30 days (family: cleared of runs, average seconds):\n');
    for (const row of tally) process.stdout.write(`  ${row.family}: ${row.cleared} of ${row.runs}, ${Math.round(row.seconds / row.runs)}s\n`);
    if (routes.length) {
      process.stdout.write('reCAPTCHA routes (cleared of tried, average seconds and asks; why the others ended):\n');
      for (const row of routes) process.stdout.write(`  ${row.route}: ${row.cleared} of ${row.runs}, ${Math.round(row.seconds / row.runs)}s, ${Math.round(row.asks / row.runs)} asks; ${Object.entries(row.reasons).sort((a, b) => b[1] - a[1]).map(([why, n]) => `${why} ${n}`).join(', ') || 'none failed'}\n`);
    }
    if (logFailed) process.stdout.write(`Captcha records that could not be written: ${logFailed}.\n`);
    if (cost.asks) process.stdout.write(`Model asks: ${cost.asks} (${cost.subscription} on your own subscription, the rest on Gateway credit). Most asked: ${cost.models.slice(0, 5).map(row => `${row.model} ${row.asks}`).join(', ')}.\n`);
    if (voters.length) { process.stdout.write('Voters, by how often they sided with an accepted answer:\n'); for (const row of voters) process.stdout.write(`  ${row.roster}: ${row.model} ${Math.round(100 * row.right / row.asked)}% of ${row.asked}\n`); }
    if (heldOff.length) process.stdout.write(`Left alone for now (three refusals in a row): ${heldOff.join(', ')}.\n`);
    if (skipped.length) process.stdout.write(`hCaptcha kinds skipped because they never cleared: ${skipped.join('; ')}.\n`);
    return;
  }
  if (setting === 'on' || setting === 'off') await setCaptchaSolving(dir, setting === 'on');
  else if (setting) throw new Error('Say on, off or stats: clikcode computer captcha on');
  const on = await captchaSolvingAllowed(dir);
  if (isJsonDefaultMode()) return emitResult({ computer: { captchaSolving: on } });
  process.stdout.write(on
    ? 'Captcha solving is on (the default): when a human check asks a puzzle, pictures of it go to your own Gateway models (and, for the hard ones, your signed-in Claude or Codex subscription) and the answer is played like a visitor would -- no external solving service, nothing leaves this machine but the puzzle. Turn off with `clikcode computer captcha off`.\n'    : 'Captcha solving is off: a check that wants more than one press is left for you. Turn on with `clikcode computer captcha on`.\n');
}

/** `clikcode computer headless on|off`: run ClikCode's browser with no window. A Linux computer with no display does this by itself. */
export async function computerHeadless(setting: string | undefined): Promise<void> {
  const { headlessSetting, setHeadless } = await import('../agent/computer/settings.js');
  const dir = stateDirectory();
  if (setting === 'on' || setting === 'off') {
    await setHeadless(dir, setting === 'on');
    if (await browserProvider(dir) !== 'browser-use') await closeComputerBrowser(dir);
  }
  else if (setting) throw new Error('Say on or off: clikcode computer headless on');
  const on = await headlessSetting(dir);
  if (isJsonDefaultMode()) return emitResult({ computer: { headless: on } });
  process.stdout.write(on
    ? 'Headless is on: ClikCode\'s browser runs with no window. Turn off with `clikcode computer headless off`.\n'
    : 'Headless is off: ClikCode\'s browser has a window (Linux with no display, or CLIKCODE_BROWSER_HEADLESS=1, still runs without one). On Linux the window is on a hidden display unless `clikcode computer display visible`. Turn on with `clikcode computer headless on`.\n');
}

/** `clikcode computer display visible|hidden`: where ClikCode's own browser puts its window on Linux. Hidden (the default) is a virtual
 * display; visible is the desktop the user sits at. Only the setting changes here: the running browser holds every chat's tabs, so it is
 * left alone and the setting is read the next time one starts. */
export async function computerDisplay(setting: string | undefined): Promise<void> {
  const { browserDisplay, headlessSetting, parseBrowserDisplay, setBrowserDisplay } = await import('../agent/computer/settings.js');
  const { runningHostDisplay } = await import('../agent/computer/browser-host.js');
  const { desktopSession, shouldRunHeadless } = await import('../agent/computer/browser-launch.js');
  const dir = stateDirectory();
  const wanted = parseBrowserDisplay(setting);
  if (wanted) await setBrowserDisplay(dir, wanted);
  else if (setting) throw new Error('Say visible or hidden: clikcode computer display visible');
  const display = await browserDisplay(dir);
  const running = await runningHostDisplay(dir);
  const desktop = desktopSession() !== undefined;
  const headless = shouldRunHeadless({ setting: await headlessSetting(dir) });
  if (isJsonDefaultMode()) return emitResult({ computer: { display: { setting: display, ...(running ? { running } : {}), desktop, headless } } });
  process.stdout.write(`${displayStatusText({ display, running, desktop, headless, platform: process.platform })}\n`);
}

/** What `clikcode computer display` prints: the setting, what it will do from here, and what the browser running now is doing. */
export function displayStatusText(state: { display: 'visible' | 'hidden'; running: 'visible' | 'hidden' | 'headless' | undefined; desktop: boolean; headless: boolean; platform: NodeJS.Platform }): string {
  const lines = [state.display === 'visible'
    ? 'Display is visible: ClikCode\'s browser opens its window on your desktop with EVERY tab in it, background agents\' and connector workers\' included, and any of them can come to the front while you type. Go back with `clikcode computer display hidden`. To watch one tab instead, use its live view (`clikcode computer browsers watch <n>`).'
    : 'Display is hidden (the default): ClikCode\'s browser runs out of sight on a virtual display, so it never takes your screen or keyboard. To watch or act in one tab, open its live view: `clikcode computer browsers` lists every tab, `clikcode computer browsers watch <n>` opens one on your desktop (or ask the agent to show it). `clikcode computer display visible` puts the whole browser window, with EVERY tab including background agents\', on your desktop: the live view is the better way to watch.'];
  if (state.platform !== 'linux') lines.push('On macOS and Windows the browser window is always on the desktop; this setting only changes Linux.');
  else if (state.headless) lines.push('Headless is on (`clikcode computer headless`, CLIKCODE_BROWSER_HEADLESS, or no display at all), and it wins: the browser has no window anywhere.');
  else if (state.display === 'visible' && !state.desktop) lines.push('No desktop session can be seen from this terminal (no DISPLAY or WAYLAND_DISPLAY): a browser started from here stays hidden. One started from a chat on your desktop is visible.');
  const wantedNow = state.platform !== 'linux' ? 'visible' : state.display;
  if (state.running === undefined) lines.push('No browser is running: the setting applies when the next one starts.');
  else if (state.running === wantedNow) lines.push(`The browser running now is ${state.running}.`);
  else lines.push(`The browser running now is ${state.running} and was left as it is, because every chat\'s tabs are in it: the setting applies the next time the browser starts. To apply it now, close the browser with \`clikcode computer off\` (this closes every chat\'s tabs and locks saved logins), then \`clikcode computer on\`; the next browser call starts it ${state.display}.`);
  return lines.join('\n');
}

/** `clikcode computer desk`: the one address for everything in the browser that waits on the user, and what is waiting there now. */
export async function computerDesk(): Promise<void> {
  const dir = stateDirectory();
  const desk = await import('../agent/computer/handoff-desk-store.js');
  const info = await desk.readDeskInfo(dir);
  const waiting = (await desk.listDeskItems(dir)).filter(item => item.status === 'waiting');
  const { listNotices, noticesText } = await import('../agent/computer/notices.js');
  const notices = await listNotices(dir);
  if (isJsonDefaultMode()) return emitResult({ computer: { desk: { serving: Boolean(info), ...(info ? { address: desk.deskAddress(info), public: Boolean(info.public), ...(info.publicWhy ? { notPublicBecause: info.publicWhy } : {}) } : {}), waiting: waiting.map(item => ({ id: item.id, label: item.label, kind: item.kind, ...(item.host ? { host: item.host } : {}), minutes: Math.round((Date.now() - item.createdAt) / 60_000) })), notices } } });
  const noticeLines = noticesText(notices, Date.now(), 'Dismiss one: clikcode notify --clear --key <key>');
  if (noticeLines.length) process.stdout.write(`${noticeLines.join('\n')}\n\n`);
  if (!info) {
    process.stdout.write('The handoff desk is not being served. It starts with ClikCode\'s browser, on a computer that is on a Tailscale network: use the browser once (any browser_use call), then run this again.\n');
    return;
  }
  process.stdout.write(`Handoff desk (opens ${desk.deskReach(info)}; the address does not change until its week is up): ${desk.deskAddress(info)}\n`);
  if (!waiting.length) { process.stdout.write('Nothing is waiting on you.\n'); return; }
  process.stdout.write(`${waiting.length} waiting:\n`);
  for (const item of waiting) process.stdout.write(`  ${item.label} [${item.kind}]${item.host ? ` at ${item.host}` : ''}, ${Math.round((Date.now() - item.createdAt) / 60_000)} min: ${desk.deskItemAddress(info, item.id)}\n`);
}

/** `clikcode computer tab-stream <tab id>`: one agent tab's live view over stdin/stdout (tab-stream.ts), for the ClikDeploy agent's
 * remote desktop. Runs until stdin closes or the tab does; the tab itself stays open. */
export async function computerTabStream(id: string): Promise<void> {
  const dir = stateDirectory();
  const { computerPageById } = await import('../agent/computer/browser.js');
  const page = /^[A-Fa-f0-9]{8,64}$/.test(id) ? await computerPageById(dir, id) : undefined;
  if (!page) { await releaseComputerBrowser(dir); process.stderr.write(`No open agent tab has the id ${id}.\n`); process.exitCode = 2; return; }
  const { stdioSocket } = await import('../agent/computer/tab-stream.js');
  const { LiveView } = await import('../agent/computer/handoff-live.js');
  const socket = stdioSocket(process.stdin, process.stdout);
  const ended = new Promise<void>(resolve => { socket.onClose(resolve); });
  const view = new LiveView(page, socket, () => undefined, () => undefined, { watch: true });
  page.once('close', () => socket.close());
  await view.start();
  await ended;
  await view.stop().catch(quiet('commands/computer'));
  await releaseComputerBrowser(dir);
}

/** Browser Use Cloud is opt-in. `auto` keeps the local browser first and lets a tab move to the cloud when a page blocks it;
 * `on` runs every tab there; `off` stops the billed session and returns to local only. */
export async function computerBrowserUse(setting: string | undefined): Promise<void> {
  const dir = stateDirectory();
  const cloud = await import('../agent/computer/browser-use-cloud.js');
  if (setting === 'view') {
    if (process.env.CLIKCODE_WORKER_PID || !process.stdin.isTTY) throw new Error('The Browser Use live-control link is available only from your interactive terminal.');
    const url = await cloud.browserUseLiveUrl(dir);
    if (isJsonDefaultMode()) return emitResult({ computer: { browser: { liveUrl: url } } });
    process.stdout.write(`Open this live browser link on your computer or phone to handle the page, then return to the chat:\n${url}\n`);
    return;
  }
  if (setting && !['on', 'auto', 'off'].includes(setting)) throw new Error('Use `clikcode computer browser-use auto|on|off|view`.');
  const current = await browserProvider(dir);
  const wanted = setting === 'on' ? 'browser-use' : setting === 'auto' ? 'auto' : setting === 'off' ? 'local' : current;
  if (wanted !== current) {
    if (wanted !== 'local' && !(await cloud.browserUseStatus(dir)).configured) throw new Error('Save your Browser Use API key in ClikCode Secrets as `browser-use/api-key` first (`clikcode computer store browser-use/api-key`). The browser tool never receives the key in chat.');
    // Leaving the cloud stops its billed session; a stop that fails leaves the setting as it was, so it can be retried.
    if (wanted === 'local') await stopCloudBrowser(dir);
    else await releaseComputerBrowser(dir);
    await setBrowserProvider(dir, wanted);
  }
  const provider = await browserProvider(dir);
  const status = await cloud.browserUseStatus(dir);
  if (isJsonDefaultMode()) return emitResult({ computer: { browser: { provider, ...status } } });
  const session = status.active ? ' A cloud session is running now.' : '';
  const terms = 'Pages and anything typed into a cloud tab are handled by Browser Use Cloud; local Chrome cookies are never copied. A session costs $0.02/hour (one minute minimum) and stops by itself when its last tab closes or after 10 idle minutes.';
  process.stdout.write(provider === 'browser-use' ? `Browser Use Cloud runs every tab.${session} ${terms} Stop with \`clikcode computer browser-use off\`.\n`
    : provider === 'auto' ? `Local browser first; a tab moves to Browser Use Cloud only when the agent asks for it on a page the local browser cannot get past.${session} ${terms}\n`
    : `The local ClikCode browser is used for everything (default). Browser Use Cloud is ${status.configured ? 'configured' : 'not configured'}; turn it on with \`clikcode computer browser-use auto\`.\n`);
}

export async function computerSetEnabled(enabled: boolean): Promise<void> {
  await setComputerEnabled(stateDirectory(), enabled);
  if (!enabled) { await closeComputerBrowser(stateDirectory()); lockCredentialVault(stateDirectory()); }
  if (isJsonDefaultMode()) return emitResult({ computer: { enabled } });
  process.stdout.write(enabled
    ? 'Computer use is on. The agent can open URLs and control the desktop when a task needs it.\n'
    : 'Computer use is off for new ClikCode agent turns.\n');
}

/** Safe form metadata for a vendor agent. Never reads input values or takes a screenshot. */
export async function computerInspect(): Promise<void> {
  if (!await computerEnabled(stateDirectory())) throw new Error('Computer use is off.');
  const page = await frontComputerPage(stateDirectory());
  try {
    const site = new URL(page.url()).origin;
    const fields = await loginFields(page);
    const controls = await pageControls(page);
    if (isJsonDefaultMode()) return emitResult({ computer: { site, fields: fields.map(({ label, kind }) => ({ label, kind })), controls } });
    process.stdout.write(`${loginFieldSummary(site, fields, controls)}\n`);
  } finally { await page.context().browser()?.close().catch(quiet('commands/computer')); }
}

/** Ask for a site's credentials in the attached chat panel. This command's
 * stdout carries status only; the UI answer goes directly to its worker. */
export async function computerLogin(chat?: string, options: { url?: string; newAccount?: boolean; manage?: boolean } = {}): Promise<void> {
  const { url, newAccount, manage } = options;
  const workerPid = Number(process.env.CLIKCODE_WORKER_PID);
  const fromTurn = Number.isSafeInteger(workerPid) && workerPid > 0
    ? (await listWorkerRecords()).find(record => record.pid === workerPid)?.sessionId
    : undefined;
  const sessionId = chat ? await resolveChat(chat) : fromTurn;
  if (!sessionId) throw new Error('Use `clikcode computer login --chat <chat>` from outside a ClikCode chat.');
  if (fromTurn && sessionId !== fromTurn) throw new ExpectedRefusal('A running chat can request a private login only in its own chat.');
  const client = await WorkerClient.attach(sessionId);
  const id = randomUUID();
  try {
    const result = await new Promise<{ ok: boolean; message: string }>((resolve, reject) => {
      let timer = setTimeout(() => { done(); reject(new Error('This chat is still running an older ClikCode worker. Try again after its current turn finishes.')); }, 5_000);
      const done = (): void => { clearTimeout(timer); client.off('event', onEvent); client.off('close', onClose); };
      const onClose = (): void => { done(); reject(new Error('The ClikCode chat disconnected.')); };
      const onEvent = (event: import('../worker/protocol.js').WorkerEvent): void => {
        if (event.type === 'computer-login-started' && event.id === id) {
          clearTimeout(timer);
          timer = setTimeout(() => { done(); reject(new Error('The private login prompt expired.')); }, 10 * 60_000);
          return;
        }
        if (event.type !== 'computer-login-result' || event.id !== id) return;
        done(); resolve(event);
      };
      client.on('event', onEvent);
      client.on('close', onClose);
      client.send({ type: 'computer-login', id, ...(url ? { url } : {}), ...(newAccount ? { newAccount: true as const } : {}), ...(manage ? { manage: true as const } : {}) });
    });
    if (!result.ok) throw new Error(result.message);
    if (isJsonDefaultMode()) emitResult({ computer: { login: result.message } });
    else process.stdout.write(`${result.message}\n`);
  } finally { client.close(); }
}

/** Run one computer tool in the current chat's worker. For a harness with no MCP, a script,
 * or a person at a shell: the output is the same scrubbed status the MCP server returns. */
export async function computerTool(tool: string, args: Record<string, unknown>, chat?: string): Promise<void> {
  const { callWorkerTool } = await import('./computer-tool-client.js');
  const result = await callWorkerTool({ ...(chat ? { chat } : {}), tool, args });
  if (isJsonDefaultMode()) emitResult({ computer: { ok: result.ok, output: result.output } });
  else process.stdout.write(`${result.output}\n`);
  if (!result.ok) process.exitCode = 1;
}

/** Remove saved logins for a site without a prompt or a chat; only the count is printed. */
export async function computerLoginsRemove(site: string, account?: string): Promise<void> {
  const { forgetSavedLogins } = await import('../agent/computer/credential-vault.js');
  const removed = await forgetSavedLogins(stateDirectory(), site, account);
  if (isJsonDefaultMode()) return emitResult({ computer: { removed, site } });
  process.stdout.write(removed ? `Removed ${removed} saved login${removed === 1 ? '' : 's'} for ${site}.\n` : `No saved login for ${site}.\n`);
}

/** The vault's saved secrets, by name only: no chat or worker is needed to look at your own files. */
export async function computerSecrets(remove?: string, backfill?: { owner?: string }, backup?: { export?: string; import?: string; overwrite?: boolean }): Promise<void> {
  if (backup?.export || backup?.import) return computerSecretsBackup(backup);
  const { deleteNamedSecret } = await import('../agent/computer/credential-vault.js');
  const stateDir = stateDirectory();
  if (remove) {
    const removed = await deleteNamedSecret(stateDir, remove);
    if (isJsonDefaultMode()) return emitResult({ computer: { deleted: removed, name: remove } });
    process.stdout.write(removed ? `Deleted "${remove}".\n` : `No secret named "${remove}".\n`);
    return;
  }
  const { namedSecretInfo, backfillSecretMeta } = await import('../agent/computer/credential-vault.js');
  if (backfill) {
    const done = await backfillSecretMeta(stateDir, backfill.owner);
    if (isJsonDefaultMode()) return emitResult({ computer: { backfilled: done } });
    process.stdout.write(`Recorded a vendor${backfill.owner ? ' and owner' : ''} on ${done.length} secret${done.length === 1 ? '' : 's'}.\n`);
    return;
  }
  const info = await namedSecretInfo(stateDir);
  if (isJsonDefaultMode()) return emitResult({ computer: { secrets: info.map(item => item.name), details: info } });
  process.stdout.write(info.length ? `${info.map(({ name, meta }) => `  ${name}${meta ? `  (${[meta.vendor, meta.owner, meta.env, `saved ${meta.createdAt.slice(0, 10)}`, meta.rotatedAt ? `rotated ${meta.rotatedAt.slice(0, 10)}` : ''].filter(Boolean).join(', ')})` : ''}`).join('\n')}\n` : 'No secrets are saved.\n');
}

/** `--audit`: what is untidy in the vault, by name only. */
export async function computerVaultAudit(): Promise<void> {
  const { auditVault } = await import('../agent/computer/credential-vault.js');
  const audit = await auditVault(stateDirectory());
  if (isJsonDefaultMode()) return emitResult({ computer: { audit } });
  const lines = [
    `Twin names (one key saved under two spellings): ${audit.twins.length ? audit.twins.map(names => names.join(' = ')).join('; ') : 'none'}`,
    `Odd names (no vendor/, or dated or numbered): ${audit.oddNames.length ? audit.oddNames.join(', ') : 'none'}`,
    `Keys with no site recorded: ${audit.noUrl.length}${audit.noUrl.length ? ` (${audit.noUrl.slice(0, 12).join(', ')}${audit.noUrl.length > 12 ? ', …' : ''}); clikcode computer secrets --backfill fills in what the name or a saved login tells, --url name=https://site does the rest` : ''}`,
    `Sign-ins missing an account or a password: ${audit.incompleteLogins.length ? audit.incompleteLogins.map(login => `${login.site} (${login.method})`).join(', ') : 'none'}`,
    `No owner recorded: ${audit.noOwner.length} secret${audit.noOwner.length === 1 ? '' : 's'}${audit.noOwner.length ? ' (clikcode computer secrets --backfill --owner <email>)' : ''}`,
    `Logins the site rejected: ${audit.rejectedLogins.length ? audit.rejectedLogins.map(login => `${login.site} (${login.label})`).join(', ') : 'none'}`,
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

/** `--url name=https://site`: records the site a saved key is for. */
export async function computerSecretUrl(assignment: string): Promise<void> {
  const at = assignment.indexOf('=');
  if (at < 1) throw new Error('Give it as name=https://site, for example acme/key=https://acme.com.');
  const { setSecretUrl } = await import('../agent/computer/credential-vault.js');
  await setSecretUrl(stateDirectory(), assignment.slice(0, at), assignment.slice(at + 1));
  if (isJsonDefaultMode()) return emitResult({ computer: { url: assignment.slice(0, at) } });
  process.stdout.write(`Recorded the site for "${assignment.slice(0, at)}".\n`);
}

/** `--sync <user@host>`: both computers end up with every login, secret and profile of the two. */
export async function computerVaultSync(target: string): Promise<void> {
  const { syncVault, tailscaleTransport } = await import('../agent/computer/vault-sync.js');
  const result = await syncVault(stateDirectory(), tailscaleTransport(target));
  if (isJsonDefaultMode()) return emitResult({ computer: { synced: target, ...result } });
  process.stdout.write(`Synced with ${target}: it gained ${result.sent.added} secret${result.sent.added === 1 ? '' : 's'}, this computer gained ${result.received.added} and updated ${result.received.updated}.\n`);
}

/** The other end of `--sync`: reads the sender's vault on standard input, merges it, and answers with this vault as it was. */
export async function computerVaultExchange(): Promise<void> {
  const { exchangeVault } = await import('../agent/computer/vault-sync.js');
  let input = '';
  for await (const chunk of process.stdin) input += String(chunk);
  process.stdout.write(await exchangeVault(stateDirectory(), input));
}

/** `--export <file>` / `--import <file>`: an encrypted backup of the whole vault, under a passphrase typed hidden. A terminal is required, so the
 * passphrase never passes through an agent, a pipe or a log; nothing is printed but counts. */
async function computerSecretsBackup(backup: { export?: string; import?: string; overwrite?: boolean }): Promise<void> {
  if (backup.export && backup.import) throw new Error('Say --export or --import, not both.');
  if (!process.stdin.isTTY) throw new Error('A backup passphrase is typed hidden: run this in a terminal.');
  const { MIN_PASSPHRASE, readVaultBackup, writeVaultBackup } = await import('../agent/computer/vault-backup.js');
  const stateDir = stateDirectory();
  const { default: path } = await import('node:path');
  if (backup.export) {
    const file = path.resolve(backup.export);
    const { existsSync } = await import('node:fs');
    if (existsSync(file)) throw new Error(`${file} already exists; choose a new file name.`);
    const first = await readHidden(`Backup passphrase (at least ${MIN_PASSPHRASE} characters, typed hidden): `);
    if (first !== await readHidden('Again: ')) throw new Error('The two passphrases differ. Nothing was written.');
    const counts = await writeVaultBackup(stateDir, file, first);
    if (isJsonDefaultMode()) return emitResult({ computer: { exported: file, ...counts } });
    process.stdout.write(`Wrote ${file}: ${counts.logins} login${counts.logins === 1 ? '' : 's'}, ${counts.secrets} secret${counts.secrets === 1 ? '' : 's'}, ${counts.records} other record${counts.records === 1 ? '' : 's'}. Keep the passphrase; without it the file cannot be opened.\n`);
    return;
  }
  const passphrase = await readHidden('Backup passphrase (typed hidden): ');
  const result = await readVaultBackup(stateDir, path.resolve(backup.import!), passphrase, { ...(backup.overwrite ? { overwrite: true } : {}) });
  if (isJsonDefaultMode()) return emitResult({ computer: { imported: backup.import, ...result } });
  process.stdout.write(`Restored ${result.added} item${result.added === 1 ? '' : 's'}${result.skipped ? `; ${result.skipped} already here ${backup.overwrite ? '' : 'were kept (use --overwrite to replace them)'}` : ''}.\n`);
}

/** Autofill profiles: list them, set fields (`--set phone=719-555-0123`), pick one with `--label`, or `--delete` by label. */
const PROFILE_QUESTIONS: readonly [string, string][] = [['given_name', 'First name'], ['family_name', 'Last name'], ['email', 'Email'], ['phone', 'Phone (with area code)'], ['address_line1', 'Street address'], ['address_line2', 'Apartment / suite (Enter to skip)'], ['city', 'City'], ['state', 'State'], ['postal_code', 'Zip / postal code'], ['country', 'Country'], ['organization', 'Company (Enter to skip)']];

export async function computerProfile(options: { label?: string; set?: string[]; custom?: string[]; delete?: string; create?: boolean; secret?: string }): Promise<void> {
  const { defaultProfile, describeProfile, listProfiles, removeProfile, saveProfile, saveProfileSecret } = await import('../agent/computer/profiles.js');
  const stateDir = stateDirectory();
  const emit = (text: string, data: unknown): void => { if (isJsonDefaultMode()) emitResult({ computer: { profiles: data } }); else process.stdout.write(`${text}\n`); };
  if (options.delete) {
    const target = (await listProfiles(stateDir)).find(profile => profile.label.toLowerCase() === options.delete!.toLowerCase());
    const removed = target ? await removeProfile(stateDir, target.id) : false;
    return emit(removed ? `Deleted "${options.delete}".` : `No profile named "${options.delete}".`, { deleted: removed });
  }
  if (options.create) {
    if (!process.stdin.isTTY) throw new Error('Creating a profile asks questions: run it in a terminal, or use --set key=value.');
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    const label = options.label ?? ((await rl.question('Profile name [Personal]: ')).trim() || 'Personal');
    const fields: Record<string, string> = {};
    for (const [key, question] of PROFILE_QUESTIONS) { const answer = (await rl.question(`${question}: `)).trim(); if (answer) fields[key] = answer; }
    rl.close();
    const saved = await saveProfile(stateDir, { label, fields });
    return emit(`Saved. ${describeProfile(saved)}`, [saved]);
  }
  if (options.secret) {
    if (!process.stdin.isTTY) throw new Error('A secret is typed hidden: run this in a terminal.');
    const profiles = await listProfiles(stateDir);
    const target = options.label ? profiles.find(profile => profile.label.toLowerCase() === options.label!.toLowerCase()) : defaultProfile(profiles);
    if (!target) throw new Error(options.label ? `No profile named "${options.label}".` : 'Say which profile: --label <name>.');
    const value = await readHidden(`${options.secret} for "${target.label}" (typed hidden): `);
    await saveProfileSecret(stateDir, target.id, options.secret, value);
    return emit(`Saved. ${describeProfile((await listProfiles(stateDir)).find(profile => profile.id === target.id) ?? target)}`, { saved: options.secret });
  }
  if (options.set?.length) {
    const fields = Object.fromEntries(options.set.map(pair => { const at = pair.indexOf('='); if (at < 1) throw new Error(`Use key=value, for example phone=719-555-0123 (got "${pair}").`); return [pair.slice(0, at), pair.slice(at + 1)]; }));
    const saved = await saveProfile(stateDir, { ...(options.label ? { label: options.label } : {}), fields });
    return emit(`Saved. ${describeProfile(saved)}`, [saved]);
  }
  if (options.custom?.length) {
    const custom = Object.fromEntries(options.custom.map(pair => { const at = pair.indexOf('='); if (at < 1) throw new Error(`Use key=value, for example app_name="My App" (got "${pair}").`); return [pair.slice(0, at).trim(), { value: pair.slice(at + 1) }]; }));
    const saved = await saveProfile(stateDir, { ...(options.label ? { label: options.label } : {}), fields: {}, custom });
    return emit(`Saved. ${describeProfile(saved)}`, [saved]);
  }
  const all = await listProfiles(stateDir);
  emit(all.length ? all.map(describeProfile).join('\n') : 'No profile is saved. Set one: clikcode computer profile --label Personal --set given_name=Ada --set phone=719-555-0123', all);
}

export async function computerDestinations(): Promise<void> {
  const { describeKnown, loadDestinations } = await import('../agent/computer/secret-destinations.js');
  const all = await loadDestinations(stateDirectory());
  if (isJsonDefaultMode()) return emitResult({ computer: { destinations: all } });
  process.stdout.write(`${describeKnown(all).split('; ').map(line => `  ${line}`).join('\n')}\n`);
}

export async function computerDestinationAdd(name: string, command: string[], options: { stdin?: string; about?: string; token?: string; path?: string; method?: string; header?: string[]; vaultSlot?: string[]; optionalSlot?: string[] }): Promise<void> {
  const { addDestination } = await import('../agent/computer/secret-destinations.js');
  const headers: Record<string, string> = {};
  for (const line of options.header ?? []) { const at = line.indexOf(':'); if (at < 1) throw new Error('--header is name: value'); headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim(); }
  if (!options.token && (options.path || options.method || options.header?.length)) throw new Error('--path, --method and --header go with --token.');
  await addDestination(stateDirectory(), name, {
    run: command,
    ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
    ...(options.about ? { about: options.about } : {}),
    ...(options.vaultSlot?.length ? { vaultSlots: options.vaultSlot } : {}),
    ...(options.optionalSlot?.length ? { optionalSlots: options.optionalSlot } : {}),
    ...(options.token ? { request: { token: options.token, path: options.path ?? '', ...(options.method ? { method: options.method.toUpperCase() } : {}), ...(Object.keys(headers).length ? { headers } : {}) } } : {}),
  });
  if (isJsonDefaultMode()) return emitResult({ computer: { destination: name, added: true } });
  process.stdout.write(`Added "${name}". The agent can now send keys there with send_to.\n`);
}

export async function computerDestinationRemove(name: string): Promise<void> {
  const { removeDestination } = await import('../agent/computer/secret-destinations.js');
  const removed = await removeDestination(stateDirectory(), name);
  if (isJsonDefaultMode()) return emitResult({ computer: { destination: name, removed } });
  process.stdout.write(removed ? `Removed "${name}".\n` : `"${name}" is not one you added.\n`);
}

/** The person's saved payment cards: list them (as a wallet shows them), --add one typed hidden at this terminal, --delete one. */
export async function computerCard(options: { add?: boolean; delete?: string; label?: string }): Promise<void> {
  const { describeSavedCard, listCards, removeCard, saveCard } = await import('../agent/computer/payment-cards.js');
  const stateDir = stateDirectory();
  const emit = (text: string, data: unknown): void => { if (isJsonDefaultMode()) emitResult({ computer: { cards: data } }); else process.stdout.write(`${text}\n`); };
  if (options.delete) {
    const gone = await removeCard(stateDir, options.delete);
    return emit(gone ? `Removed ${gone.brand} ending ${gone.last4}.` : `No single saved card matches "${options.delete}" (give its last four digits or its label).`, { removed: Boolean(gone) });
  }
  if (options.add) {
    // Typed hidden at a terminal, never passed as an argument: an argument lands in the shell history and the process list.
    if (!process.stdin.isTTY) throw new Error('A card is typed hidden: run this in a terminal.');
    const number = await readHidden('Card number (typed hidden): ');
    const expiry = await readHidden('Expiry MM/YY (typed hidden): ');
    const code = await readHidden('Security code (typed hidden; leave empty to be asked each time): ');
    const name = await readHidden('Name on card (typed hidden; may be empty): ');
    const saved = await saveCard(stateDir, { number, expiry, code, ...(name.trim() ? { name } : {}), ...(options.label ? { label: options.label } : {}) });
    return emit(`Saved ${describeSavedCard(saved)}.`, { saved: { brand: saved.brand, last4: saved.last4, expMonth: saved.expMonth, expYear: saved.expYear, hasCode: saved.hasCode } });
  }
  const cards = await listCards(stateDir);
  emit(cards.length ? cards.map(card => describeSavedCard(card)).join('\n') : 'No payment card is saved. Add one with: clikcode computer card --add', cards.map(({ brand, last4, expMonth, expYear, label, hasCode }) => ({ brand, last4, expMonth, expYear, label, hasCode })));
}

/** One line typed without being echoed. */
async function readHidden(question: string): Promise<string> {
  const { createInterface } = await import('node:readline/promises');
  const { Writable } = await import('node:stream');
  let muted = false;
  const out = new Writable({ write(chunk, _encoding, done) { if (!muted) process.stderr.write(chunk); done(); } });
  const rl = createInterface({ input: process.stdin, output: out, terminal: true });
  const asked = rl.question(question);
  muted = true;
  const answer = await asked;
  rl.close();
  process.stderr.write('\n');
  return answer;
}

/** The vendor set-up queue: list it, or record a task. */
export async function computerQueue(options: { status?: string; reason?: string; set?: string; vendor?: string; kind?: string; note?: string; owner?: string }): Promise<void> {
  const { describeTask, listTasks, saveTask, summarizeTasks } = await import('../agent/computer/work-queue.js');
  const stateDir = stateDirectory();
  if (options.set) {
    if (!options.vendor) throw new Error('Say which vendor: --vendor <name>.');
    const saved = await saveTask(stateDir, { vendor: options.vendor, status: options.set as never, ...(options.kind ? { kind: options.kind as never } : {}), ...(options.reason ? { reason: options.reason as never } : {}), ...(options.note ? { note: options.note } : {}), ...(options.owner ? { owner: options.owner } : {}) });
    return void process.stdout.write(`Recorded. ${describeTask(saved)}\n`);
  }
  const all = await listTasks(stateDir, { ...(options.status ? { status: options.status as never } : {}), ...(options.reason ? { reason: options.reason as never } : {}) });
  if (isJsonDefaultMode()) return emitResult({ computer: { tasks: all } });
  process.stdout.write(`${summarizeTasks(all)}\n${all.map(describeTask).join('\n')}\n`);
}

/** `clikcode computer email connect|status|disconnect [--address a@b]`: the mailboxes the browser tool reads emailed codes and links from. */
export async function computerEmail(action: 'connect' | 'status' | 'disconnect', options: { address?: string; check?: boolean } = {}): Promise<void> {
  const dir = stateDirectory();
  const { emailStatus, disconnectEmail } = await import('../agent/computer/email-api.js');
  const address = options.address?.trim() || undefined;
  if (action === 'disconnect') {
    const status = await emailStatus(dir);
    if (!address && status.mailboxes.length > 1) throw new Error(`Several mailboxes are connected (${status.mailboxes.map(m => m.email).join(', ')}): name the one to forget with --address.`);
    const removed = await disconnectEmail(dir, address);
    return isJsonDefaultMode() ? emitResult({ email: { disconnected: removed, ...(address ? { address } : {}) } }) : void process.stdout.write(removed ? `Mailbox disconnected${address ? `: ${address}` : ''}.\n` : 'No such mailbox was connected.\n');
  }
  if (action === 'connect') {
    const { connectEmail } = await import('../agent/computer/email-consent.js');
    const { openComputerPage } = await import('../agent/computer/browser.js');
    const { profileEmail } = await import('../agent/computer/profiles.js');
    const email = address ?? (await profileEmail(dir));
    const done = await connectEmail(dir, await openComputerPage(dir, 'email'), { email, progress: line => line && process.stdout.write(line) }).finally(async () => { await closeComputerPage(dir, 'email').catch(quiet('commands/computer')); await releaseComputerBrowser(dir); });
    return isJsonDefaultMode() ? emitResult({ email: { connected: true, address: done.email } }) : void process.stdout.write(`Mailbox connected${done.email ? `: ${done.email}` : ''}.\n`);
  }
  const status = await emailStatus(dir);
  const health = options.check ? await (await import('../agent/computer/email-api.js')).emailHealth(dir, { address }) : undefined;
  if (isJsonDefaultMode()) return emitResult({ email: { ...status, ...(health ? { health } : {}) } });
  process.stdout.write(status.connected ? `${status.mailboxes.map(m => `Mailbox connected: ${m.email}${m.default ? ' (default)' : ''} (since ${m.connectedAt.slice(0, 10)}).`).join('\n')}\n` : 'No mailbox connected. Run `clikcode computer email connect`.\n');
  if (health) process.stdout.write(health.readable ? 'Mailbox API readable.\n' : `Mailbox API unavailable: ${health.reason}\n`);
}

/** `clikcode computer oauth-connect <connector>`: connects a ClikDeploy connector by pressing through the vendor's consent in the ClikCode browser. */
export async function computerOauthConnect(connector: string, flags: { tab?: string; egress?: string } = {}): Promise<void> {
  const { oauthConnectOutcome } = await import('./computer-ops.js');
  const json = isJsonDefaultMode();
  const outcome = await oauthConnectOutcome(connector, { ...flags, ...(json ? {} : { progress: (line: string) => { if (line) process.stdout.write(line); } }) });
  if (json) emitResult({ computer: { oauthConnect: { connector, ...outcome } } });
  else process.stdout.write(outcome.ok ? `Connected ${connector}: ClikDeploy shows an active connection.\n` : `Not connected: ${outcome.stop.message}\n`);
  if (!outcome.ok) process.exitCode = 1;
}

/** `clikcode computer sms <user@host>|off|test|twilio:…`: where texted one-time codes are read from (agent/computer/sms-code.ts). */
export async function computerSms(setting: string | undefined): Promise<void> {
  const dir = stateDirectory();
  const { applyTwilioSetting, askMessages, askTwilio, setSmsSource, setTwilioSms, smsSource, twilioSms } = await import('../agent/computer/sms-code.js');
  // twilio:+<number>:<AC account sid>, twilio:add:+<number>, twilio:remove:+<number> or twilio:off: the Twilio numbers; anything else is the Mac.
  const twilioSetting = /^twilio:(.+)$/i.exec(setting ?? '')?.[1];
  if (twilioSetting) await setTwilioSms(dir, applyTwilioSetting(await twilioSms(dir), twilioSetting));
  else if (setting === 'off') await setSmsSource(dir, undefined);
  else if (setting && setting !== 'test') await setSmsSource(dir, setting);
  const [target, twilio] = await Promise.all([smsSource(dir), twilioSms(dir)]);
  const checks: string[] = [];
  if (setting) {
    // A read of the last day's incoming texts: proves the source answers, and says how many arrived, never what they say.
    const since = Math.floor(Date.now() / 1000) - 86_400;
    if (twilio) { const answer = await askTwilio(dir, twilio, since); checks.push('error' in answer ? answer.error : `Twilio answers: ${answer.rows.split('\n').filter(Boolean).length} incoming texts to ${twilio.number} in the last day are readable.`); }
    if (target) { const answer = await askMessages(target, since); checks.push('error' in answer ? answer.error : `The Mac answers: ${answer.rows.split('\n').filter(Boolean).length} incoming texts in the last day are readable.`); }
  }
  const check = checks.join(' ') || undefined;
  if (isJsonDefaultMode()) return emitResult({ computer: { sms: target ?? null, smsTwilio: twilio ?? null, ...(check ? { check } : {}) } });
  const where = [twilio ? `the Twilio number ${twilio.number}${twilio.others?.length ? ` (and ${twilio.others.join(', ')})` : ''}` : '', target ?? ''].filter(Boolean).join(' and ');
  process.stdout.write(where ? `Texted codes are read from ${where}.${check ? ` ${check}` : ''}\n` : 'No phone is set up to read texted codes. Run: clikcode computer sms twilio:+<number>:<account sid>, or clikcode computer sms <user@host>\n');
}

/** `clikcode computer cards [usage-only|off|uses]`: the standing rule for cards in unattended sign-ups (agent/computer/card-rule.ts). */
export async function computerCards(setting: string | undefined): Promise<void> {
  const dir = stateDirectory();
  const { cardRule, cardUses, setCardRule, MAX_RULE_USES_PER_DAY } = await import('../agent/computer/card-rule.js');
  if (setting === 'usage-only' || setting === 'off') await setCardRule(dir, setting);
  else if (setting && setting !== 'uses') throw new Error('Say usage-only, off or uses: clikcode computer cards usage-only');
  const rule = await cardRule(dir);
  const uses = setting === 'uses' ? await cardUses(dir) : [];
  if (isJsonDefaultMode()) return emitResult({ computer: { cardRule: rule, ...(setting === 'uses' ? { uses } : {}) } });
  process.stdout.write(rule === 'usage-only'
    ? `Cards: a saved card may go into a payment page with no prompt when the page itself says nothing is charged until something is used, and names no subscription, renewal or amount due today; at most ${MAX_RULE_USES_PER_DAY} a day, each written down (clikcode computer cards uses). Turn off with: clikcode computer cards off\n`
    : 'Cards: every use needs your approval in a private prompt, and none in an unattended run. Turn on the standing rule with: clikcode computer cards usage-only\n');
  for (const use of uses) process.stdout.write(`  ${use.at.slice(0, 16)}  ${use.host}  ${use.card}  ${use.why}\n`);
}

/** `clikcode computer egress list|add|remove|check`: the network ways out a vendor's browser work can leave through (agent/computer/egress.ts).
 * Home is this computer's own connection and always first; a vendor stopped by a captcha wall is tried again through the next one. */
export async function computerEgress(action: 'list' | 'add' | 'remove' | 'check', name?: string, options: { ssh?: string; proxy?: string } = {}): Promise<void> {
  const dir = stateDirectory();
  const { addEgress, egressList, removeEgress } = await import('../agent/computer/settings.js');
  const describe = (entry: { name: string; ssh?: string; proxy?: string }): string => entry.ssh ? `ssh tunnel through ${entry.ssh}` : entry.proxy ? `proxy ${entry.proxy}` : 'this computer\'s own connection';
  if (action === 'add') {
    if (!name) throw new Error('Name the egress: clikcode computer egress add <name> --ssh <host> (or --proxy socks5://host:port)');
    await addEgress(dir, { name, ...(options.ssh !== undefined ? { ssh: options.ssh } : {}), ...(options.proxy !== undefined ? { proxy: options.proxy } : {}) });
  } else if (action === 'remove') {
    if (!name) throw new Error('Name the egress to remove: clikcode computer egress remove <name>');
    if (!await removeEgress(dir, name)) throw new Error(`No egress is named "${name}".`);
  }
  if (action === 'check') {
    const { checkEgress, tunnelManager } = await import('../agent/computer/egress.js');
    try {
      const results = await checkEgress(dir);
      if (isJsonDefaultMode()) return emitResult({ computer: { egressCheck: results } });
      for (const row of results) process.stdout.write(`${row.name.padEnd(12)} ${row.ok ? `ok  ${row.ip}` : `failed: ${row.error}`}  (${row.via}, ${(row.ms / 1000).toFixed(1)}s)\n`);
      if (results.some(row => !row.ok)) process.exitCode = 1;
    } finally { tunnelManager(dir).closeAll(); }
    return;
  }
  const list = await egressList(dir);
  if (isJsonDefaultMode()) return emitResult({ computer: { egress: list } });
  process.stdout.write(`Ways out, in the order a vendor stopped by a captcha is tried:\n${list.map((entry, index) => `  ${index + 1}. ${entry.name}: ${describe(entry)}`).join('\n')}\n`);
  if (list.length === 1) process.stdout.write('Only home is set up. Add one with: clikcode computer egress add <name> --ssh <host>\n');
}

/** `clikcode computer browsers [watch|show|close|front] [n]`: every tab ClikCode's browser has open, and the actions on one. */
export async function computerBrowsers(action: string | undefined, which: string | undefined): Promise<void> {
  const dir = stateDirectory();
  const { browsersOverview, browsersText } = await import('../agent/computer/browsers-overview.js');
  if (!action || action === 'list') {
    const overview = await browsersOverview(dir);
    if (isJsonDefaultMode()) return emitResult({ computer: { browsers: overview } });
    process.stdout.write(`${browsersText(overview, BROWSERS_HOW)}\n`);
    return;
  }
  const done = await browserTabAction(dir, action, which, { stay: true });
  if (isJsonDefaultMode()) return emitResult({ computer: { browsers: done } });
  process.stdout.write(`${done.text}\n`);
  // The command's connection to the browser would keep it running after the view ends; Chrome and its tabs stay as they are.
  if (done.wait) { await done.wait; await releaseComputerBrowser(dir); }
}

export const BROWSERS_HOW = 'Open them: clikcode computer browsers open (every tab, in your browser) · open <n> (one tab live: watch it, click and type in it) · front <n> · close <n>. A tab is named by its number, tab name or id. --json for all of it.';

/** One action on one tab, for the CLI and `/browsers`. `stay`: the live view is served by this process for as long as it runs, so a
 * command waits (until Ctrl-C or the tab closes); the TUI, which keeps running, returns at once. */
export async function browserTabAction(dir: string, action: string, which: string | undefined, options: { stay?: boolean } = {}): Promise<{ text: string; tab?: string; address?: string; opened?: boolean; wait?: Promise<void> }> {
  const { browsersOverview, pickTab } = await import('../agent/computer/browsers-overview.js');
  if (!['open', 'watch', 'show', 'close', 'front'].includes(action)) throw new Error('Say open, close or front and a tab: clikcode computer browsers open 2');
  const { readDeskInfo, deskAddress, deskLocalAddress, deskTabAddress } = await import('../agent/computer/handoff-desk-store.js');
  // A lane's desk is served by that lane's host: `open` alone is the main desk; a named tab uses its own lane's.
  let info = await readDeskInfo(dir);
  // The desk, served by the browser host, has every tab at one address: nothing to serve from here, and the link outlives this process.
  let here = info?.hosts?.includes('127.0.0.1') ? deskLocalAddress(info) : undefined;
  const openHere = async (address: string): Promise<boolean> => {
    const { openOnDesktop } = await import('../agent/computer/handoff-show.js');
    const { desktopSession, remoteSession } = await import('../agent/computer/browser-launch.js');
    const session = remoteSession() ? undefined : desktopSession();
    return session ? openOnDesktop(address, session) : false;
  };
  const elsewhereOf = (): string => (info && here && info.host !== '127.0.0.1' ? `\nFrom your phone or another computer on your tailnet: ${deskAddress(info)}` : '');
  if (action === 'open' && !which) {
    if (!here) throw new Error('ClikCode\'s browser is not running (or started before this version): use the browser once, then run this again.');
    const opened = await openHere(here);
    return { address: here, opened, text: `${opened ? 'Opened every agent tab in your browser' : 'Every agent tab, live'}: ${here}${opened ? '' : '\nOpen it in a browser on this computer.'}${elsewhereOf()}` };
  }
  if (!which) throw new Error(`Name the tab: clikcode computer browsers ${action} <n> (its number in the list).`);
  const tab = pickTab(await browsersOverview(dir), which);
  if (tab.lane !== 'main') { info = await readDeskInfo(dir, undefined, tab.lane); here = info?.hosts?.includes('127.0.0.1') ? deskLocalAddress(info) : undefined; }
  const label = `tab ${tab.n} (${tab.name ? `"${tab.name}", ` : ''}${tab.url.slice(0, 80)})`;
  if (action === 'close') {
    const { closeTabById } = await import('../agent/computer/tab-registry.js');
    if (tab.waiting) throw new Error(`${label} is waiting on you (${tab.waiting.label}); finish or close it on the handoff desk${tab.waiting.address ? `: ${tab.waiting.address}` : ''}.`);
    return { tab: tab.id, text: await closeTabById(dir, tab.id) ? `Closed ${label}.` : `Could not close ${label}: the browser did not answer.` };
  }
  if (action === 'front') {
    const { activateBrowserTarget } = await import('../agent/computer/tab-registry.js');
    if (!await activateBrowserTarget(dir, tab.id)) throw new Error(`The browser did not bring ${label} to the front.`);
    const { runningHostDisplay } = await import('../agent/computer/browser-host.js');
    const where = await runningHostDisplay(dir, undefined, tab.lane) === 'visible' ? 'in the browser window on your desktop' : 'in the browser (its window is hidden: watch it with clikcode computer browsers watch)';
    return { tab: tab.id, text: `${label} is in front ${where}.` };
  }
  if (here) {
    // A tab waiting on the user opens with its Done button; any other as a watch.
    const address = tab.waiting?.address && info && tab.waiting.address.startsWith(deskAddress(info)) ? here + tab.waiting.address.slice(deskAddress(info).length) : deskTabAddress(here, tab.id);
    const opened = await openHere(address);
    return { tab: tab.id, address, opened, text: `${opened ? 'Opened a live view of' : 'Live view of'} ${label}${opened ? ' in your browser' : ''}: ${address}\nYou can click and type in it; the agent's work there goes on. The link keeps working while the tab is open.${opened ? '' : ' Open it in a browser on this computer.'}` };
  }
  if (tab.liveView) return { tab: tab.id, address: tab.liveView, text: `${label} already has a live view: ${tab.liveView} (open it in a browser on this computer).` };
  // A browser host from before the desk listened on this computer: serve the view from here.
  const { computerPageById } = await import('../agent/computer/browser.js');
  const { serveLiveView } = await import('../agent/computer/handoff-serve.js');
  const { openOnDesktop } = await import('../agent/computer/handoff-show.js');
  const { desktopSession, remoteSession } = await import('../agent/computer/browser-launch.js');
  const page = await computerPageById(dir, tab.id);
  if (!page) throw new Error(`${label} is no longer open.`);
  const server = await serveLiveView({ host: '127.0.0.1', watch: true, ownHostOnly: true, page: async () => page });
  // The list shows it as open, as a chat's show is: written down under this process, which serves it, and taken back when it ends.
  const { recordWatchView, forgetWatchView } = await import('../agent/computer/browsers-overview.js');
  await recordWatchView(dir, tab.id, server.address).catch(quiet('commands/computer'));
  page.once('close', () => { void forgetWatchView(dir, tab.id); });
  const session = remoteSession() ? undefined : desktopSession();
  const opened = session ? await openOnDesktop(server.address, session) : false;
  const text = `${opened ? 'Opened a live view of' : 'Serving a live view of'} ${label}${opened ? ' on your desktop' : ''}: ${server.address}\nIt answers only on this computer. You can click and type in it; the agent's work there goes on.${options.stay ? ' Ctrl-C ends the view (the tab stays open).' : ' It lasts while this ClikCode window is open.'}`;
  if (!options.stay) return { tab: tab.id, address: server.address, opened, text };
  const keep = setInterval(() => undefined, 60_000);
  const wait = new Promise<void>(resolve => {
    const end = (): void => { clearInterval(keep); void forgetWatchView(dir, tab.id).then(() => server.stop()).catch(quiet('commands/computer')).finally(resolve); };
    process.once('SIGINT', end);
    page.once('close', end);
  });
  return { tab: tab.id, address: server.address, opened, text, wait };
}
