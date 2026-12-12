/** Opens an address in the person's own default browser on this computer's desktop, when there is one (the live view's link, so the tab is in front of
 * them as well as a link away). */
import { spawn, type ChildProcess } from 'node:child_process';
import { childEnvironment } from '../../runtime/electron-env.js';
import { quiet } from '../../runtime/lifecycle-log.js';

/** How long an opener gets to say it failed. One that is still running after this is showing the page (a browser started in its place). */
const OPENER_SETTLE_MS = 2_500;

/** Ask the desktop to open an address in the person's default browser. True only when the desktop's opener started and did not report
 * a failure (no handler, no display): never true on hope. `session` is what desktopSession found to add to the environment. */
export async function openOnDesktop(url: string, session: Record<string, string>, options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; start?: typeof spawn; settleMs?: number } = {}): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  const [command, args] = platform === 'darwin' ? ['open', [url]] as const
    : platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] as const
    : ['xdg-open', [url]] as const;
  return new Promise<boolean>(resolve => {
    let child: ChildProcess;
    try { child = (options.start ?? spawn)(command, [...args], { stdio: 'ignore', detached: true, windowsHide: true, env: { ...childEnvironment(command, options.env ?? process.env), ...session } }); }
    catch (error) { quiet('agent/computer/handoff-show')(error); resolve(false); return; }
    const settle = setTimeout(() => resolve(true), options.settleMs ?? OPENER_SETTLE_MS);
    child.once('error', error => { clearTimeout(settle); quiet('agent/computer/handoff-show')(error); resolve(false); });
    child.once('exit', code => { clearTimeout(settle); resolve(code === 0); });
    child.unref();
  });
}
