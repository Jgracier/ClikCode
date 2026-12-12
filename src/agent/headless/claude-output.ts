/** One step of a run as its record keeps it: what the agent said, a tool it called with its input, and the tool's answer. */
export type RunStep =
  | { at: string; kind: 'text'; text: string }
  | { at: string; kind: 'call'; id: string; tool: string; input: string }
  | { at: string; kind: 'answer'; id: string; text: string; error?: boolean };
/** Tokens the run used, as Claude Code's result counts them. */
export interface RunUsage { input: number; output: number; cacheRead: number; cacheWrite: number; costUsd?: number; turns?: number }

/** A step's text is kept whole up to this length; a longer one keeps its head and tail with the cut said in between. */
export const STEP_CHARS = 8_000;
const keep = (text: string): string => text.length <= STEP_CHARS ? text : `${text.slice(0, STEP_CHARS - 2_000)}\n[... ${text.length - STEP_CHARS} characters cut ...]\n${text.slice(-2_000)}`;
const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0;
const answerText = (content: unknown): string => typeof content === 'string' ? content
  : Array.isArray(content) ? content.map(part => part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string' ? (part as { text: string }).text : part && typeof part === 'object' && (part as { type?: unknown }).type === 'image' ? '[image]' : '').filter(Boolean).join('\n') : '';

/** Read the CLI's control events, rather than inferring missing tools from model prose. */
export class ClaudeOutput {
  text = '';
  /** Every step in order, unscrubbed: the record file is scrubbed when it is written (run.ts). */
  readonly steps: RunStep[] = [];
  usage?: RunUsage;
  diagnostics = '';
  error?: string;
  initialized = false;
  resultError?: string;
  /** The CLI's own retry notice (system/api_retry): the HTTP status and message its model source answered, before any step ran. */
  refusal?: { status: number; message: string };
  private readonly required: string[];
  constructor(required: string[]) { this.required = required; }
  accept(line: string): void {
    let event: Record<string, unknown>;
    try { event = JSON.parse(line); } catch { this.diagnostics = `${this.diagnostics}\n${line}`.slice(-4_000); return; }
    if (!event || typeof event !== 'object') return;
    if (event.type === 'system' && event.subtype === 'init') {
      this.initialized = true;
      const servers = Array.isArray(event.mcp_servers) ? event.mcp_servers : [];
      const tools = Array.isArray(event.tools) ? event.tools : [];
      for (const name of this.required) {
        const server = servers.find(s => s && typeof s === 'object' && s.name === name);
        // A pending server with cached schemas is usable; pending with no schemas is
        // not enough for this bounded run, whose tools are explicitly alwaysLoad.
        const prefix = `mcp__${name.replace(/[^a-zA-Z0-9_-]/g, '_')}__`;
        const cached = tools.some(t => typeof t === 'string' && t.startsWith(prefix));
        if (server?.status === 'connected' || server?.status === 'pending' && cached) continue;
        this.error = `Required MCP server ${name} is ${server?.status ?? 'missing'}; its tools are unavailable. Retry after tool startup is repaired.`;
        break;
      }
    }
    if (event.type === 'system' && event.subtype === 'api_retry' && typeof event.error_status === 'number' && !this.refusal)
      this.refusal = { status: event.error_status, message: typeof event.error === 'string' ? event.error : '' };
    const at = new Date().toISOString();
    const message = event.message as { content?: unknown } | undefined;
    const parts = message && Array.isArray(message.content) ? message.content as Array<Record<string, unknown>> : [];
    if (event.type === 'assistant') for (const part of parts) {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) this.steps.push({ at, kind: 'text', text: keep(part.text) });
      else if (part?.type === 'tool_use') this.steps.push({ at, kind: 'call', id: String(part.id ?? ''), tool: String(part.name ?? ''), input: keep(JSON.stringify(part.input ?? {})) });
    }
    if (event.type === 'user') for (const part of parts) {
      if (part?.type === 'tool_result') this.steps.push({ at, kind: 'answer', id: String(part.tool_use_id ?? ''), text: keep(answerText(part.content)), ...(part.is_error === true ? { error: true } : {}) });
    }
    if (event.type === 'result') {
      const usage = event.usage as Record<string, unknown> | undefined;
      if (usage && typeof usage === 'object') this.usage = { input: count(usage.input_tokens), output: count(usage.output_tokens), cacheRead: count(usage.cache_read_input_tokens), cacheWrite: count(usage.cache_creation_input_tokens),
        ...(typeof event.total_cost_usd === 'number' ? { costUsd: event.total_cost_usd } : {}), ...(typeof event.num_turns === 'number' ? { turns: event.num_turns } : {}) };
      if (typeof event.result === 'string') this.text = event.result.slice(-20_000);
      else if (Array.isArray(event.errors)) this.text = event.errors.filter(e => typeof e === 'string').join('\n').slice(-20_000);
      // The CLI's own words for why the run failed (its error text, or the result it printed), so a failed run says what failed.
      if (event.is_error === true && !this.error) {
        const said = Array.isArray(event.errors) ? event.errors.filter(e => typeof e === 'string').join(' ') : typeof event.result === 'string' ? event.result : '';
        const cause = typeof event.subtype === 'string' && event.subtype !== 'success' ? `${event.subtype}${said ? ': ' : ''}` : '';
        this.resultError = `Claude Code reported a failed run${cause || said ? ` (${cause}${said.replace(/\s+/g, ' ').slice(0, 300)})` : ''}.`;
      }
    }
  }
  startupError(): string | undefined {
    return this.error ?? (this.required.length && !this.initialized ? 'Claude Code did not confirm the required MCP servers loaded.' : undefined);
  }
}
