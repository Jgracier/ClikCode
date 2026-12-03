/** Read the CLI's control events, rather than inferring missing tools from model prose. */
export class ClaudeOutput {
  text = '';
  diagnostics = '';
  error?: string;
  initialized = false;
  resultError?: string;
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
    if (event.type === 'result') {
      if (typeof event.result === 'string') this.text = event.result.slice(-20_000);
      else if (Array.isArray(event.errors)) this.text = event.errors.filter(e => typeof e === 'string').join('\n').slice(-20_000);
      if (event.is_error === true && !this.error) this.resultError = 'Claude Code reported a failed run.';
    }
  }
  startupError(): string | undefined {
    return this.error ?? (this.required.length && !this.initialized ? 'Claude Code did not confirm the required MCP servers loaded.' : undefined);
  }
}
