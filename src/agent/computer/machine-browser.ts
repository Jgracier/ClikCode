/** The browser of a machine that is not this computer, over one ssh stream.
 *
 * A connected machine (ClikCode Remote knows it) or a rented one (ClikDeploy's compute started it) runs its own ClikCode. This process
 * opens ONE ssh to it -- `ssh <target> clikcode computer mcp --forward N` -- and speaks to that process in the same MCP it would
 * speak to a local one: the same browser_use and account_use tools, the same answers, the same tab ids. What it forwards is also how
 * this side's browser host reaches that machine's own host: the egress socket (a request line in, an answer line out) and a tab's live
 * stream (tab-stream.ts's records), byte for byte over the same stream, each request its own small connection id.
 *
 * The ssh is started once and reused while it lives; it is ended when it dies or when the owning process exits. Nothing here copies
 * cookies or a profile: the machine's own Chrome keeps its sign-ins, and this side only ever sends what it would send a local host.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { quiet, swallowed } from '../../runtime/lifecycle-log.js';
import { validateSshTarget } from '../../remote/shell.js';
import { SSH_PIPE } from '../../remote/ssh.js';

/** One ssh stream to a machine's ClikCode, and the requests on it. */
export class MachineStream {
  private child: ChildProcessWithoutNullStreams | undefined;
  private buffer = '';
  private readonly waiting = new Map<string, (line: string) => void>();
  private started: Promise<void> | undefined;
  constructor(readonly target: string, private readonly argv: (target: string) => readonly string[]) {}

  /** Starts the ssh if it is not up. The remote command is `argv(target)`; what it runs is on the machine. */
  private start(): Promise<void> {
    if (this.started) return this.started;
    this.started = (async () => {
      const [command, ...args] = this.argv(this.target);
      const child = spawn(command!, args, { stdio: [SSH_PIPE, SSH_PIPE, SSH_PIPE] }) as ChildProcessWithoutNullStreams;
      this.child = child;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => this.receive(chunk));
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk: string) => { swallowed('agent/computer/machine-browser', new Error(chunk.slice(-300))); });
      child.once('error', (error) => this.lost(error.message));
      child.once('close', () => this.lost('the ssh to the machine ended'));
    })();
    return this.started;
  }

  private lost(why: string): void {
    this.child = undefined;
    this.started = undefined;
    for (const [id, answer] of this.waiting) { this.waiting.delete(id); answer(JSON.stringify({ error: why })); }
  }

  private receive(chunk: string): void {
    this.buffer += chunk;
    for (let end = this.buffer.indexOf('\n'); end >= 0; end = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      let reply: { id?: unknown };
      try { reply = JSON.parse(line) as { id?: unknown }; } catch { continue; } // fallback-ok: a line that is not a reply (a shell's own words) is not one
      const answer = typeof reply.id === 'string' ? this.waiting.get(reply.id) : undefined;
      if (!answer) continue;
      this.waiting.delete(reply.id as string);
      answer(line);
    }
  }

  /** One request, answered by its line (or an error, as the remote host's own answer). */
  request(asked: Record<string, unknown>, ms: number): Promise<string> {
    return this.start().then(() => new Promise<string>((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => { this.waiting.delete(id); reject(new Error('The machine did not answer in time.')); }, ms);
      this.waiting.set(id, (line) => { clearTimeout(timer); resolve(line); });
      this.child!.stdin.write(`${JSON.stringify({ id, ...asked })}\n`);
    }));
  }

  /** Starts a second stream for raw bytes (a tab's live view), its own ssh so a long one never holds the request stream. */
  raw(): ChildProcessWithoutNullStreams | undefined {
    return this.child;
  }

  stop(): void {
    const child = this.child;
    this.lost('stopped');
    child?.kill('SIGTERM');
  }
}

/** The streams of this process, one per machine target, kept for its life. */
const streams = new Map<string, MachineStream>();

/** The stream to `target` (started on first use), running `argv` there. */
export function machineStream(target: string, argv: (target: string) => readonly string[]): MachineStream {
  let stream = streams.get(target);
  if (!stream) { stream = new MachineStream(target, argv); streams.set(target, stream); process.once('exit', () => stream!.stop()); }
  return stream;
}

/** Keeps one local port carried to a port on the machine: one ssh `-L` in a process of its own, the same plain ssh as every
 * remote call (never a prompt). It lives as long as this process; the caller reads the address it got back. */
export function forwardPort(target: string, localPort: number, remotePort: number): ChildProcessWithoutNullStreams {
  return spawn('ssh', [
    '-N', '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3',
    '-L', `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`, '--', validateSshTarget(target),
  ], { stdio: ['ignore', 'ignore', 'pipe'] }) as unknown as ChildProcessWithoutNullStreams;
}

/** A free local port for a forward (bound and released, as any port picker). */
export async function freeLocalPort(): Promise<number> {
  const { createServer } = await import('node:net');
  return new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });
}

/** Ends every machine stream (a command that is done with the machines). */
export function stopMachineStreams(): void {
  for (const stream of streams.values()) stream.stop();
  streams.clear();
}

/** The MCP server for a machine: `clikcode computer mcp` there, with this side's own forwarding port. */
export const machineMcpArgv = (forwardPort: number) => (target: string): readonly string[] => [
  'ssh', '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new', '--', target,
  `exec clikcode computer mcp --forward ${forwardPort}`,
];

/** The MCP spec of a machine's desktop driver: `clikcode computer mcp --allow-tool computer_use` on the machine serves
 * only its own cua-driver, so the tool acts on that machine's screen with that machine's permissions and installed driver. */
export const machineDesktopSpec = (target: string): McpServerSpecLike => ({
  name: 'clikcode-computer',
  transport: 'stdio',
  command: 'ssh',
  args: [
    '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', '-o', 'StrictHostKeyChecking=accept-new', '--', validateSshTarget(target),
    // The machine's own ClikCode: its own node and bin when ClikCode Remote installed it there, else PATH.
    'PATH="$HOME/.local/share/clikcode/node/bin:$HOME/.local/bin:$PATH" exec clikcode computer mcp --tab desktop --allow-tool computer_use',
  ],
  env: {},
});

/** What machine-browser.ts needs of an MCP server spec (agent/mcp/config.ts), so these modules do not depend on each other's types. */
export interface McpServerSpecLike {
  name: string;
  transport: 'stdio';
  command: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}

/** Where the machine's host writes what this side reads: its egress socket, on the forwarded port. */
export const machineHostRecord = (forwardPort: number): { egressSocket: string } => ({ egressSocket: `tcp://127.0.0.1:${forwardPort}` });

export { quiet };
