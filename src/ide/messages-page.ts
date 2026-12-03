/** A page of a chat's messages for a viewer that opened only its tail (`open` with `tail`): the `limit` messages before index
 * `before`, oldest first, with where they start and how many the chat has. Only what a transcript shows (role, text, whether an
 * automatic one): no tool detail, which `activity-details` gives on request. */
export const MESSAGES_PAGE_MAX = 500;

interface PageMessage { role?: unknown; content?: unknown; automatic?: unknown }

export function messagesPage(messages: readonly PageMessage[], before?: number, limit?: number): { from: number; total: number; messages: Array<{ role: string; content: string; automatic?: true }> } {
  const total = messages.length;
  const end = Math.min(total, Math.max(0, Number.isInteger(before) ? (before as number) : total));
  const size = Math.min(MESSAGES_PAGE_MAX, Math.max(1, Number.isInteger(limit) ? (limit as number) : 200));
  const from = Math.max(0, end - size);
  return {
    from,
    total,
    messages: messages.slice(from, end).map((m) => ({
      role: String(m.role ?? ''),
      content: typeof m.content === 'string' ? m.content : '',
      ...(m.automatic ? { automatic: true as const } : {}),
    })),
  };
}
