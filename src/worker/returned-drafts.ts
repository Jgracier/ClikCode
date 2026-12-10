/** Where words a stopped turn hands back go: to the window that sent them, not to every window.
 *
 * A message held to go into the running turn (a steer that never went in) is handed back when the turn stops
 * or fails (worker-turn.ts). It used to be broadcast, so a message typed in the ClikDeploy canvas came back in
 * an attached terminal's composer (and the canvas, whose words they were, lost them). Each one now goes back to
 * its sender: the very connection when it is still attached; else a surface of the same kind (an editor bridge
 * -- the canvas, VS Code, the phone -- holds a connection only as long as one call, so the bridge attached now,
 * often the one carrying the Stop, speaks for it); else every window, so the words are never simply lost.
 * A message whose sender this worker never knew (sent to an earlier worker) goes to every window, as before.
 * Every `restore-draft` names the ids of what it carries, so a surface takes back only its own. */

export interface ReturnedDraft { id?: string; text: string }
export interface DraftSender<S> { socket: S; bridge: boolean }
export interface DraftDelivery<S> { to: S[]; text: string; ids: string[] }

export function routeReturnedDrafts<S>(input: {
  /** The stopped turn's own prompt, for the window whose Stop asked for it back. */
  own?: { to: S; draft: ReturnedDraft };
  /** Messages held for the turn that never went in, oldest first. */
  held: readonly ReturnedDraft[];
  senderOf: (id: string) => DraftSender<S> | undefined;
  /** The windows attached now. */
  attached: readonly S[];
  isBridge: (socket: S) => boolean;
}): DraftDelivery<S>[] {
  const { attached, isBridge } = input;
  const groups = new Map<string, { to: S[]; texts: string[]; ids: string[] }>();
  const add = (key: string, to: S[], draft: ReturnedDraft) => {
    const group = groups.get(key) ?? { to, texts: [], ids: [] };
    group.texts.push(draft.text);
    if (draft.id) group.ids.push(draft.id);
    groups.set(key, group);
  };
  // One key per destination, so one window is sent one draft (its composer takes it whole).
  const keyOf = (to: S[]) => (to.length === 1 ? `one:${attached.indexOf(to[0]!)}` : to.length === attached.length ? 'all' : to.every(isBridge) ? 'bridges' : 'windows');
  if (input.own) add(keyOf([input.own.to]), [input.own.to], input.own.draft);
  for (const draft of input.held) {
    const sender = draft.id ? input.senderOf(draft.id) : undefined;
    let to: S[];
    if (sender && attached.includes(sender.socket)) to = [sender.socket];
    else if (sender) {
      const same = attached.filter((socket) => isBridge(socket) === sender.bridge);
      to = same.length ? same : [...attached];
    } else to = [...attached];
    if (to.length) add(keyOf(to), to, draft);
  }
  return [...groups.values()].map((group) => ({ to: group.to, text: group.texts.join('\n'), ids: group.ids }));
}
