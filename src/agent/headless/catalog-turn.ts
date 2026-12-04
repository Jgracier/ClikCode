/** One bounded helper turn through the harness's declared protocol. */
import { harnessAcpLaunch, localHarnessForCommand, nativeHarnessTurnArgv } from '../../runtime/lazy-bridge.js';
import { runAcpTurn } from '../../harness/transport/acp-client.js';
import { withTurnMcpServers } from '../../harness/transport/acp-mcp-servers.js';
import { captureNativeHarnessTurn } from '../../harness/transport/native/turn.js';
import { nativeTurnResult } from '../../harness/protocol/turn-result.js';
import { nativeMcpConfig } from '../../harness/transport/native/mcp-config.js';
import { piRpcPrompt } from '../../harness/transport/native/pi-rpc.js';
import { ampUserMessage } from '../../harness/transport/native/amp-stream.js';
import { streamJsonUserMessage } from '../../harness/transport/native/background-wait.js';
import type { McpServerEntry } from './run.js';

export async function catalogTurn(input: { harness: string; model: string; prompt: string; dir: string; environment: Record<string, string>; servers?: Record<string, McpServerEntry>; images?: string[]; signal: AbortSignal }): Promise<string> {
  const harness = localHarnessForCommand(input.harness);
  if (!harness) throw new Error(`No harness definition for ${input.harness}.`);
  const servers = Object.entries(input.servers ?? {}).map(([name, entry]) => ({ name, transport: 'stdio' as const, command: entry.command, args: entry.args ?? [], env: entry.env ?? {} }));
  return withTurnMcpServers(servers, async () => {
    const launch = harnessAcpLaunch(harness, { model: input.model, permissionMode: 'ask' });
    if (launch) {
      const result = await runAcpTurn({ binary: launch.binary, command: harness.command, displayName: harness.displayName,
        argv: launch.modeArgv, extraArgv: launch.optionArgv, optionPlacement: launch.optionPlacement,
        cwd: input.dir, environment: { ...input.environment, ...launch.env }, prompt: input.prompt,
        model: input.model, acp: harness.acp, modelProviderSeparator: harness.modelProviderSeparator,
        plansListModels: harness.freePlan?.listed, permissionMode: 'ask', images: input.images, signal: input.signal,
        // Only tools explicitly supplied for this helper get unattended approval.
        onApproval: async title => servers.some(server => title.startsWith(`mcp__${server.name}__`) || title.startsWith(`${server.name}:`)),
      });
      return result.text;
    }
    if (servers.length && !harness.turn?.mcpConfigArgv?.length) throw new Error(`${harness.displayName} has no declared per-turn MCP transport for connector helpers.`);
    const config = await nativeMcpConfig(harness);
    try {
      const argv = [...config.argv, ...nativeHarnessTurnArgv(harness, { prompt: input.prompt, model: input.model, workspace: input.dir, permissionMode: 'ask', images: input.images })];
      const stdinText = harness.turn?.stdinFormat === 'pi-rpc' ? await piRpcPrompt(input.prompt, input.images ?? [])
        : harness.turn?.stdinFormat === 'amp-json' ? ampUserMessage(input.prompt)
        : harness.turn?.stdinFormat === 'stream-json' ? streamJsonUserMessage(input.prompt) : input.prompt;
      const output = await captureNativeHarnessTurn(harness, argv, input.environment, { cwd: input.dir, signal: input.signal,
        ...(harness.turn?.promptInput === 'stdin' ? { stdinText } : {}) });
      const result = nativeTurnResult(harness, output.stdout, { exitCode: output.exitCode, stderr: output.stderr });
      if (result.isError) throw new Error(result.errorMessage ?? `${harness.displayName} helper failed.`);
      return result.text;
    } finally { await config.dispose(); }
  });
}
