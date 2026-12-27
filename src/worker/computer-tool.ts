/** The computer tools run for a harness that is not ClikCode's own agent
 * (through the MCP server or the CLI). They run here, in the chat's worker,
 * because the worker owns the private prompt, the Secrets Manager and the
 * scrubber: the harness gets back only a scrubbed status. */
import { computerEnabled } from '../agent/computer/settings.js';
import { COMPUTER_OFF } from '../agent/computer/settings.js';
import { LoginError } from '../agent/computer/login-error.js';
import { askPrivateLogin, askPrivateSecret } from '../agent/computer/private-login-prompt.js';
import { scrubSecrets } from '../agent/computer/secret-scrubber.js';
import { hotTool, latestTool } from '../agent/computer/hot-tools.js';
import { validateAgainstSchema } from '../agent/schema-validate.js';
import { computerDesktopTool } from '../agent/tools/computer.js';
import { accountUseTool, browserUseTool } from '../agent/tools/computer-web.js';
import { clikDeployStepUpTool } from '../agent/tools/clikdeploy-step-up.js';
import { standalone } from '../agent/mcp/clikdeploy-session.js';
import type { ToolContext, ToolDefinition } from '../agent/tool-contract.js';
import type { TurnObserver } from '../turn/observer.js';
import { toolForCall } from '../agent/computer/tool-names.js';

export const SHARED_COMPUTER_TOOLS: readonly ToolDefinition[] = ([browserUseTool, accountUseTool, computerDesktopTool] as unknown as ToolDefinition[]).map(hotTool);
/** Run here for the private prompt too, but whether computer use is on or not: the ClikDeploy step-up is not a computer tool. */
export const SHARED_ALWAYS_TOOLS: readonly ToolDefinition[] = standalone() ? [] : [clikDeployStepUpTool as unknown as ToolDefinition];

/** A private prompt needs a window that can show it; the caller is not one. */
const NO_WINDOW = 'No chat window is open to show the prompt. Open this chat in the terminal or VS Code.';

export async function runSharedComputerTool(input: {
  observer: TurnObserver; stateDir: string; homeDir: string; tool: string; args: Record<string, unknown>; signal: AbortSignal;
  /** Says the call is still working (a prompt waiting on a person), so the caller does not take the wait for a silent call. */
  progress?: (note: string) => void;
  /** Chat windows that can show a private prompt, the caller not counted. */
  windows: () => number;
}): Promise<{ ok: boolean; output: string }> {
  const name = toolForCall(input.tool, input.args);
  const always = SHARED_ALWAYS_TOOLS.find(candidate => candidate.name === name);
  const tool = always ?? SHARED_COMPUTER_TOOLS.find(candidate => candidate.name === name);
  if (!tool) return { ok: false, output: `Unknown tool "${input.tool}". Available: ${[...SHARED_COMPUTER_TOOLS, ...SHARED_ALWAYS_TOOLS].map(entry => entry.name).join(', ')}.` };
  try {
    if (!always && !await computerEnabled(input.stateDir)) return { ok: false, output: COMPUTER_OFF };
    // The schema of the installed build, not the one this long-running worker started with: a newer build may accept more arguments.
    const problems = validateAgainstSchema(input.args, (always ? tool : (await latestTool(name)) ?? tool).parameters);
    if (problems.length) return { ok: false, output: `Invalid arguments: ${problems.join('; ')}` };
    const needWindow = (): void => { if (input.windows() < 1) throw new LoginError(NO_WINDOW); };
    // A private prompt waits on a person, who may take their time: say so while the answer is still out.
    const asking = <T>(what: string, ask: () => Promise<T>): Promise<T> => {
      input.progress?.(`waiting for the user to answer ${what}`);
      const beat = setInterval(() => input.progress?.(`waiting for the user to answer ${what}`), 60_000);
      beat.unref?.();
      return ask().finally(() => clearInterval(beat));
    };
    const context: Partial<ToolContext> = {
      cwd: process.cwd(), stateDir: input.stateDir, homeDir: input.homeDir, signal: input.signal,
      requestPrivateLogin: async (site, fields, signal) => { needWindow(); return asking('the sign-in prompt', () => askPrivateLogin(input.observer, site, fields, signal)); },
      requestPrivateSecret: async (name, hint, signal) => { needWindow(); return asking(`${name}`, () => askPrivateSecret(input.observer, name, hint, signal)); },
      emitOutput: () => undefined,
    };
    const result = await tool.run(input.args, context as ToolContext);
    return { ok: !result.isError, output: scrubSecrets(result.output) };
  } catch (error) {
    return { ok: false, output: scrubSecrets(error instanceof LoginError || error instanceof Error ? error.message : String(error)) };
  }
}
