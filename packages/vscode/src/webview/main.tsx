/** The chat webview: renders the ChatModel the extension posts, and turns
 * clicks and keys into messages back. Holds no conversation state of its own
 * beyond the composer and which menu is open. */
import { COPIED_MS, NOTICE_MS } from '../../../../src/harness/protocol/timings';
import { Component, render, type ComponentChildren, type JSX } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { chatModelLabel, currentProvider, preparing, reconnecting, turnHasAnswer, type ChatModel } from '../model';
import { applyModelPatch } from '../model-patch';
import type { IdePickItem, IdeSearchFocus, IdeUiResult } from '../protocol';
import type { ToWebview, WebviewMenu } from '../webview-protocol';
import type { Menu } from './composer-parts';

/** A menu the page opens: one the host asks for (`show`), or Chat settings, which is the composer's `mode` menu. */
type PageMenu = WebviewMenu | Extract<Menu, 'mode'>;
import { command, listen, post, request, save, uid } from './bus';
import { ApprovalCard, QuestionCard } from './approvals';
import { Transcript } from './chat';
import { RunningAgents, Working, waitingOnUser } from './turn';
import { useHeldEnd } from './reveal';
import { Composer, type ComposerHandle } from './composer';
import { tildePath } from './format';
import { choose } from './picker';
import { ConversationMark, HistoryMenu, rowState, useConversations } from './screens';
import { afterVisibleFor, useNow } from './clock';
import { followsBottom } from './flow';
import { applyLook } from './look';
import { markMention, SearchBar } from './search';
import { Sheet, type OpenQuestion } from './sheet';
import { focusHere, Icon, IconButton, KeyList, Logo, Popover, Spinner, type ListRow } from './ui';

const REMEDY: Record<NonNullable<ChatModel['remedy']>, { command: string; label: string }> = {
  'install': { command: 'clikcode.install', label: 'Install ClikCode' },
  'update-clikcode': { command: 'clikcode.update', label: 'Update ClikCode' },
  'update-extension': { command: 'clikcode.updateExtension', label: 'Update Extension' },
};

function Banner({ model }: { model: ChatModel }): JSX.Element | null {
  if (model.connection === 'error' || model.connection === 'stopped') {
    return (
      <div class="banner" role="alert">
        <div class="banner-head"><Icon name="warning" /><span>{model.connection === 'stopped' ? 'ClikCode stopped' : 'ClikCode could not start'}</span></div>
        <p>{model.connectionError ?? 'ClikCode stopped.'}</p>
        <div class="banner-actions">
          {model.remedy ? <button type="button" class="primary" onClick={() => command(REMEDY[model.remedy!].command)}>{REMEDY[model.remedy].label}</button> : null}
          <button type="button" class={model.remedy ? 'secondary' : 'primary'} onClick={() => command('clikcode.restart')}>Retry</button>
          <button type="button" class="secondary" onClick={() => command('clikcode.configure')}>Extension settings</button>
          <button type="button" class="link" onClick={() => command('clikcode.showLog')}>Show log</button>
        </div>
      </div>
    );
  }
  return null;
}

const SUGGESTIONS: Array<{ icon: string; title: string; prompt: string }> = [
  { icon: 'book', title: 'Explain this codebase', prompt: 'Give me a tour of this codebase: what it does, how it is organized, and where to start reading.' },
  { icon: 'bug', title: 'Find and fix a bug', prompt: 'Look for a real bug in this project, explain it, and fix it.' },
  { icon: 'beaker', title: 'Write tests', prompt: 'Find the most important untested code in this project and write tests for it.' },
  { icon: 'git-compare', title: 'Review my changes', prompt: '/review' },
];

function Welcome({ model, onPrompt, onMenu }: { model: ChatModel; onPrompt: (text: string) => void; onMenu: (menu: PageMenu) => void }): JSX.Element {
  // The history menu's list and rules: kept current as turns start and end,
  // so a dot stops pulsing when its chat finishes, and marked by each row's
  // one state (working, needs you).
  const { rows } = useConversations(undefined, model.sessionId);
  const recent = rows?.filter((row) => !row.current).slice(0, 3);
  const now = useNow(Boolean(recent?.some((row) => row.activity === 'working')));
  const provider = currentProvider(model);
  const needsSignIn = provider && provider.kind === 'harness' && !provider.signedIn && provider.installed;
  const needsGateway = provider && provider.kind === 'gateway' && !provider.signedIn;
  const folder = model.workspace ? model.workspace.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : undefined;
  return (
    <div class="welcome">
      <div class="welcome-hero">
        <Logo size={44} />
        <h1>What should we build?</h1>
        <p class="muted">
          {provider ? <>{provider.name}{model.model ? <> · {chatModelLabel(model, provider.name)}</> : null}</> : 'ClikCode'}
          {folder ? <> · <span title={model.workspace ? tildePath(model.workspace) : ''}>{folder}</span></> : null}
        </p>
      </div>
      {needsSignIn || needsGateway ? (
        <div class="card signin-card">
          <div class="card-head"><Icon name="key" /><span class="card-title">Sign in to {provider!.name}</span></div>
          <p class="muted">{provider!.name} needs an account before it can answer.</p>
          <div class="banner-actions">
            <button type="button" class="primary" onClick={() => (needsGateway ? choose({ kind: 'provider', provider: 'gateway' }) : choose({ kind: 'add-account', provider: provider!.id })).catch(() => undefined)}>Sign in</button>
            <button type="button" class="secondary" onClick={() => onMenu('accounts')}>Accounts</button>
          </div>
        </div>
      ) : null}
      <div class="suggestions-grid">
        {SUGGESTIONS.map((item) => (
          <button key={item.title} type="button" class="suggestion" onClick={() => onPrompt(item.prompt)}>
            <Icon name={item.icon} /><span>{item.title}</span>
          </button>
        ))}
      </div>
      {recent?.length ? (
        <div class="recent">
          <div class="group-head">Recent<button type="button" class="link small" onClick={() => onMenu('history')}>View all</button></div>
          {recent.map((row) => {
            const state = rowState(row, now);
            return (
              <button key={row.id} type="button" class="recent-row" data-key={row.id} onClick={() => { void request({ method: 'open', mode: 'resume', sessionId: row.id }); }}>
                <ConversationMark row={row} state={state} />
                <span class="recent-title">{row.title}</span>
                <span class="muted">{state.text}</span>
              </button>
            );
          })}
        </div>
      ) : null}
      <p class="welcome-tip muted"><kbd>@</kbd> files · <kbd>/</kbd> commands</p>
    </div>
  );
}

const MAC = /Mac/i.test(navigator.platform);
/** A keyboard shortcut as this platform writes it: `shortcut('N')` is Ctrl+N, or ⌘N on macOS. */
export function shortcut(keys: string): string {
  return MAC ? `⌘${keys.replace(/Shift\+/g, '⇧').replace(/Esc/g, 'Esc')}` : `Ctrl+${keys}`;
}

function MoreMenu({ model, onClose, onMenu }: { model: ChatModel; onClose: () => void; onMenu: (menu: PageMenu) => void }): JSX.Element {
  const item = (key: string, icon: string, label: string, run: () => void, hint?: string): ListRow => ({
    key, onSelect: () => { onClose(); run(); },
    render: () => <div class="row"><span class="row-check"><Icon name={icon} /></span><span class="row-main"><span class="row-label">{label}</span></span>{hint ? <span class="row-end muted">{hint}</span> : null}</div>,
  });
  const heading = (title: string): ListRow => ({ key: `h:${title}`, heading: true, render: () => <>{title}</> });
  const rows: ListRow[] = [
    heading('Chat'),
    item('accounts', 'account', 'Accounts & usage', () => onMenu('accounts')),
    item('settings', 'settings-gear', 'Chat settings', () => onMenu('mode')),
    ...(model.route === 'local' && model.harness
      ? [item('tools', 'plug', 'MCP servers & tools', () => post({ type: 'send', text: '/settings tools', id: uid() }))] : []),
    item('commands', 'symbol-namespace', 'All commands', () => post({ type: 'send', text: '/help', id: uid() }), '/'),
    heading('Open'),
    item('window', 'empty-window', 'Open in new window', () => command('clikcode.openInNewWindow')),
    heading('Help'),
    item('walkthrough', 'book', 'Get started', () => command('clikcode.openWalkthrough')),
    item('doctor', 'pulse', 'Check providers', () => post({ type: 'send', text: '/doctor', id: uid() })),
    item('options', 'gear', 'Extension settings', () => command('clikcode.configure')),
    item('log', 'output', 'Show log', () => command('clikcode.showLog')),
  ];
  return (
    <Popover label="More" onClose={onClose} class="menu more-menu" id="more-menu">
      <KeyList rows={rows} label="More" onEscape={onClose} />
    </Popover>
  );
}

function Header({ model, onMenu, history, setHistory, onError }: { model: ChatModel; onMenu: (menu: PageMenu) => void; history: boolean; setHistory: (open: boolean) => void; onError: (message: string) => void }): JSX.Element {
  const [more, setMore] = useState(false);
  const title = model.title ?? (model.sessionId ? 'New chat' : 'ClikCode');
  return (
    <header class="topbar">
      <span class="title-text" title={title}>{title}</span>
      {model.machine ? <span class="muted" title={`Chat on ${model.machine}`}>· {model.machine}</span> : null}
      <span class="spacer" />
      <IconButton id="new-chat" icon="add" label={`New chat (${shortcut('N')})`} onClick={() => { void request({ method: 'open', mode: 'new' }); }} />
      <span data-popover-anchor><IconButton id="history-button" icon="history" label="Conversations" active={history} onClick={() => { setMore(false); setHistory(!history); }} /></span>
      <span data-popover-anchor><IconButton id="more-button" icon="ellipsis" label="More" active={more} onClick={() => { setHistory(false); setMore(!more); }} /></span>
      {more ? <MoreMenu model={model} onClose={() => setMore(false)} onMenu={onMenu} /> : null}
      {history ? <HistoryMenu model={model} onClose={() => setHistory(false)} onError={onError} /> : null}
    </header>
  );
}

/** A drawing error in the conversation stays there: it is logged, the rest
 * of the panel (the message box, the menus) keeps working, and the next
 * change to the conversation draws it again. One bad value used to blank the
 * whole page. */
class DrawGuard extends Component<{ model: ChatModel; children: ComponentChildren }, { failed?: ChatModel }> {
  override componentDidCatch(error: unknown): void {
    post({ type: 'log', text: `draw failed: ${String((error as Error)?.stack ?? error)}` });
    this.setState({ failed: this.props.model });
  }

  override render(): ComponentChildren {
    if (this.state.failed && this.state.failed === this.props.model) {
      return <div class="notice warning" role="alert"><Icon name="warning" /><span>Part of this conversation could not be drawn. It is in the log (Show log); the chat itself is unaffected.</span></div>;
    }
    return this.props.children;
  }
}

/** Each error reported: a toast's key. */
let toastCount = 0;

/** An error, for NOTICE_MS of the panel being in sight. Keyed by each
 * report: the same message again is a new toast with its own time. */
function Toast({ message, onClose }: { message: string; onClose: () => void }): JSX.Element {
  useEffect(() => afterVisibleFor(NOTICE_MS, onClose), []);
  return <div class="toast" role="alert"><Icon name="error" /><span>{message}</span><IconButton icon="close" label="Dismiss" onClick={onClose} /></div>;
}

/** Answers the extension's probes (integration tests only). */
function probe(message: Extract<ToWebview, { type: 'probe' }>): unknown {
  const elements = [...document.querySelectorAll<HTMLElement>(message.selector)];
  const element = elements[0];
  if (message.action === 'query') {
    return { count: elements.length, text: element?.innerText ?? element?.textContent ?? '', texts: elements.slice(0, 50).map((item) => item.innerText ?? item.textContent ?? ''), disabled: (element as HTMLButtonElement | undefined)?.disabled ?? false, value: (element as HTMLTextAreaElement | undefined)?.value };
  }
  if (!element) {
    return { ok: false, error: `nothing matches ${message.selector} (page: ${document.body.innerText.slice(0, 300).replace(/\s+/g, ' ')})` };
  }
  if (message.action === 'click') { element.scrollIntoView?.({ block: 'nearest' }); element.click(); return { ok: true }; }
  if (message.action === 'type') {
    const input = element as HTMLInputElement | HTMLTextAreaElement;
    input.focus();
    input.value = message.text ?? '';
    input.setSelectionRange?.(input.value.length, input.value.length);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent('keyup', { key: 'End', bubbles: true }));
    return { ok: true };
  }
  element.focus();
  if (message.action === 'paste') {
    const clipboardData = new DataTransfer();
    clipboardData.setData('text/plain', message.text ?? '');
    element.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
    return { ok: true };
  }
  element.dispatchEvent(new KeyboardEvent('keydown', { key: message.text ?? 'Enter', bubbles: true, cancelable: true }));
  return { ok: true };
}

function App(): JSX.Element {
  const [model, setModel] = useState<ChatModel>();
  // The transcript lags the model by a moment at the end of a turn whose text is still being revealed.
  const transcriptModel = useHeldEnd(model);
  const [history, setHistory] = useState(false);
  const [questions, setQuestions] = useState<Array<OpenQuestion & { items?: readonly IdePickItem[] }>>([]);
  const [error, setErrorState] = useState<{ message: string; id: number }>();
  // Stable, as the state setter it replaces was: menus and the composer hold it.
  const setError = useRef((message: string | undefined): void => setErrorState(message === undefined ? undefined : { message, id: ++toastCount })).current;
  const [search, setSearch] = useState<IdeSearchFocus>();
  const composer = useRef<ComposerHandle | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lastScroll = useRef({ top: 0, height: 0 });
  const runningRef = useRef(false);
  runningRef.current = Boolean(model && (model.running || preparing(model)));
  const approvalRef = useRef<string>();
  approvalRef.current = model?.approvals[0]?.id;
  /** The newest message of the user's still waiting -- what Esc takes back. */
  const waitingRef = useRef<{ id: string }>();
  waitingRef.current = model?.queued.filter((item) => !item.command).at(-1);
  /** Text or a tool row. A thought is not an answer, so Esc brings the prompt back. */
  const answeredRef = useRef(false);
  answeredRef.current = Boolean(model && turnHasAnswer(model));

  const answer = (id: string, result: IdeUiResult): void => {
    setQuestions((items) => items.filter((item) => item.id !== id));
    post({ type: 'ui-response', id, result });
  };

  /** The host's `show` menus and the More menu's: history is the page's, the rest the composer's own. */
  const showMenu = (menu: PageMenu): void => {
    if (menu === 'history') setHistory(true);
    else composer.current?.open(menu === 'accounts' ? 'account' : menu);
  };

  useEffect(() => listen((message) => {
    switch (message.type) {
      case 'model':
        setModel(message.model);
        save({ ...(message.model.sessionId ? { sessionId: message.model.sessionId } : {}) }); return;
      case 'patch':
        setModel((previous) => (previous ? applyModelPatch(previous, message.patch) : previous));
        if (message.patch.set.sessionId) save({ sessionId: message.patch.set.sessionId }); return;
      case 'setDraft': composer.current?.setDraft(message.text); return;
      case 'insert': composer.current?.insert(message.text); return;
      case 'mention': requestAnimationFrame(() => composer.current?.mention(message.mention)); return;
      case 'focus': requestAnimationFrame(() => composer.current?.focus()); return;
      case 'show': showMenu(message.menu); return;
      case 'ui-request': setQuestions((items) => [...items.filter((item) => item.id !== message.id), { id: message.id, request: message.request }]); return;
      case 'ui-update': setQuestions((items) => items.map((item) => (item.id === message.id ? { ...item, items: message.items } : item))); return;
      case 'ui-cancel': setQuestions((items) => items.filter((item) => item.id !== message.id)); return;
      case 'search': setSearch(message.focus); return;
      case 'probe': post({ type: 'probeResult', id: message.id, result: probe(message) }); return;
      default: return;
    }
  }), []);

  useEffect(() => {
    const focus = (focused: boolean) => () => post({ type: 'focusChanged', focused });
    const onFocus = focus(true);
    const onBlur = focus(false);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    if (document.hasFocus()) onFocus();
    const onClick = (event: MouseEvent): void => {
      const target = event.target as HTMLElement;
      const file = target.closest<HTMLElement>('[data-file]');
      if (file) {
        event.preventDefault();
        post({ type: 'openFile', path: file.dataset.file!, ...(file.dataset.line ? { line: Number(file.dataset.line) } : {}) });
        return;
      }
      const link = target.closest<HTMLElement>('a[data-href]');
      if (link) { event.preventDefault(); post({ type: 'openLink', href: link.dataset.href ?? '' }); return; }
      if (target.closest('a')) { event.preventDefault(); return; }
      const copy = target.closest<HTMLElement>('[data-copy]');
      if (copy) {
        const code = copy.closest('.codeblock')?.querySelector('code')?.textContent ?? '';
        void navigator.clipboard?.writeText(code).then(() => {
          copy.classList.add('copied');
          setTimeout(() => copy.classList.remove('copied'), COPIED_MS);
        });
      }
    };
    const onKey = (event: KeyboardEvent): void => {
      const target = event.target as HTMLElement;
      if ((event.key === 'Enter' || event.key === ' ') && target.matches('code.file-link')) {
        event.preventDefault();
        post({ type: 'openFile', path: target.dataset.file!, ...(target.dataset.line ? { line: Number(target.dataset.line) } : {}) });
        return;
      }
      // Esc, unless a menu, a sheet or the suggestions already took it.
      // An approval is denied and the turn stops. A waiting message comes
      // back to edit and the turn goes on. With neither, a prompt that has
      // no answer yet comes back, and a turn that has started answering stops.
      if (event.key === 'Escape' && !event.defaultPrevented && runningRef.current) {
        const pending = approvalRef.current;
        const waiting = waitingRef.current;
        if (pending) { event.preventDefault(); post({ type: 'approve', id: pending, approved: false }); post({ type: 'cancel', restoreDraft: !answeredRef.current }); }
        else if (waiting) { event.preventDefault(); post({ type: 'unqueue', id: waiting.id, edit: true }); }
        else { event.preventDefault(); post({ type: 'cancel', restoreDraft: !answeredRef.current }); }
      }
    };
    document.addEventListener('click', onClick);
    document.addEventListener('keydown', onKey);
    post({ type: 'ready' });
    return () => {
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('click', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  // An approval takes the keyboard (y allow, a always, n or Esc deny) when
  // nothing is being typed, as a terminal prompt would; with a draft in the
  // composer it waits for a click or Tab, so the draft's letters stay its own.
  const firstApproval = model?.approvals[0]?.id;
  useEffect(() => {
    if (!firstApproval) return;
    const active = document.activeElement as HTMLElement | null;
    const typing = active?.id === 'composer-input' && composer.current?.hasText();
    if (!typing && (!active || active === document.body || active.id === 'composer-input')) {
      focusHere(document.querySelector<HTMLElement>(`[data-approval="${firstApproval}"]`));
    }
  }, [firstApproval]);

  // A sheet closing hands the keyboard back to the composer.
  const hadQuestion = useRef(false);
  useEffect(() => {
    if (hadQuestion.current && !questions.length && document.hasFocus()) requestAnimationFrame(() => composer.current?.focus());
    hadQuestion.current = questions.length > 0;
  }, [questions.length]);

  // Another conversation, or a message just sent: the bottom is where the
  // reader wants to be (their own prompt, the answer), wherever they had
  // scrolled to before.
  const sessionId = model?.sessionId;
  const sentCount = (model?.submissions.length ?? 0) + (model?.ownTurn && model.pendingPrompt ? 1 : 0);
  const sentBefore = useRef(sentCount);
  useLayoutEffect(() => { stick.current = true; lastScroll.current = { top: 0, height: 0 }; }, [sessionId]);
  useLayoutEffect(() => {
    if (sentCount > sentBefore.current) stick.current = true;
    sentBefore.current = sentCount;
  }, [sentCount]);

  // Follow the conversation while the reader is at the bottom of it.
  useLayoutEffect(() => {
    const element = log.current;
    if (element && stick.current) element.scrollTop = element.scrollHeight;
  });

  // /search: the mention in view, once its conversation is drawn; reading
  // there, the log no longer follows the bottom.
  const searchFocus = search && search.sessionId === model?.sessionId ? search : undefined;
  useLayoutEffect(() => {
    if (markMention(searchFocus) && searchFocus) stick.current = false;
  }, [searchFocus, model?.messages]);
  // Back to the composer when the walk ends.
  useEffect(() => { if (!search && document.hasFocus()) composer.current?.focus(); }, [search]);

  if (!model) return <div class="starting"><Logo size={36} /><span class="muted">Starting ClikCode…</span></div>;

  const empty = !model.messages.length && !model.pendingPrompt && !model.running && !model.notes.length;
  const question = questions[questions.length - 1];
  const sendNow = (text: string): void => post({ type: 'send', text, id: uid() });

  return (
    <div class="app" key={model.sessionId ?? 'new'}>
      <Header model={model} onMenu={showMenu} history={history} setHistory={setHistory} onError={setError} />
      <main class="chat">
        <div class="log" ref={log} onScroll={() => {
          const element = log.current!;
          const next = followsBottom({ follow: stick.current, ...lastScroll.current }, { top: element.scrollTop, height: element.scrollHeight, client: element.clientHeight });
          stick.current = next.follow;
          lastScroll.current = { top: next.top, height: next.height };
        }}>
          <Banner model={model} />
          {model.connection === 'starting' && !model.sessionId ? <div class="starting inline"><Spinner /><span class="muted">Starting ClikCode…</span></div> : null}
          {model.connection === 'ready' && model.sessionId && empty ? <Welcome model={model} onPrompt={sendNow} onMenu={showMenu} /> : null}
          {!empty ? <DrawGuard model={transcriptModel ?? model}><Transcript model={transcriptModel ?? model} reveal={searchFocus?.messageIndex} /></DrawGuard> : null}
        </div>
        {model.approvals[0] ? (
          // One at a time, as the terminal asks: the rest wait their turn.
          <div class="approvals">
            {model.approvals[0].question ? (
              <QuestionCard key={model.approvals[0].id} approval={model.approvals[0]} position={1} total={model.approvals.length}
                onAnswer={(result) => post({ type: 'answerQuestion', id: model.approvals[0]!.id, result })} />
            ) : (
              <ApprovalCard key={model.approvals[0].id} approval={model.approvals[0]} workspace={model.workspace} position={1} total={model.approvals.length}
                onAnswer={(value, note) => {
                  post({ type: 'approve', id: model.approvals[0]!.id, approved: value, ...(note ? { told: note } : {}) });
                  // Denied with a note: the note goes into the running turn, as
                  // a message typed during it does (a steer).
                  if (note) post({ type: 'send', text: note, id: uid() });
                }} />
            )}
          </div>
        ) : null}
        {search ? <SearchBar focus={search} /> : null}
        {model.live || model.background ? <RunningAgents live={model.live ?? { activities: [], background: model.background }} workspace={model.workspace} /> : null}
        {model.running ? <div class="working-pinned" aria-busy="true"><Working live={model.live} asking={waitingOnUser(model)} reconnecting={reconnecting(model)} {...(model.turnUsage ? { usage: model.turnUsage } : {})} /></div> : null}
        <Composer model={model} handle={composer} onError={setError} onOpenHistory={() => setHistory(true)} />
      </main>
      {question ? <Sheet key={question.id} question={question} items={question.items} answer={(result) => answer(question.id, result)}
        onSearch={(query) => post({ type: 'ui-search', id: question.id, query })} /> : null}
      {error ? <Toast key={error.id} message={error.message} onClose={() => setError(undefined)} /> : null}
    </div>
  );
}

window.addEventListener('error', (event) => post({ type: 'log', text: `${event.message} ${event.filename}:${event.lineno}` }));
window.addEventListener('unhandledrejection', (event) => post({ type: 'log', text: `unhandled: ${String((event.reason as Error)?.stack ?? event.reason)}` }));
applyLook();
render(<App />, document.getElementById('app')!);
