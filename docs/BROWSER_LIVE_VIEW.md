# Live view of an agent's browser tab, with take-over

One idea replaces three: every tab an agent works in can be watched at any time, and the user can take it over and give it back.
It replaces the handoff wait (an agent parks and polls until the user taps Done), the per-call tailnet handoff server, and the
separate `show` server. There is one server (the browser host's desk), one kind of link (a ticket) and one state per tab.

## What the user sees
- A link (a ticket) opens a live view of one tab: view only. A **Take over** button gives the user the mouse and keyboard.
  **Give back** hands the tab to the agent again. Nothing the user types is sent while the agent has the tab.
- The same view opens from the ClikDeploy canvas and phone (the agent's link in chat), any browser, or `clikcode computer browsers open <n>`
  in a plain terminal. The tailnet and this computer by default; from any device (https, through your Tailscale Funnel) only
  after `clikcode computer public on`, and only while the browser runs (a foreground Funnel, gone with its host). No ClikDeploy needed.

## What the agent sees
- Nothing changes while the user only watches.
- When the user takes over, the agent's next browser call on that tab waits (it finishes the step it is in). When the user gives
  back, that call goes on and its result starts with one line saying the user used the tab, for how long, and that the page may
  have changed (what it showed before, what it shows now): observe before acting.
- `handoff` is now "ask for help": it mints the link (one the user may take over with), notes why (a captcha, a code), and
  returns at once. It never waits. The agent carries on with other work or ends its turn; when the user gives the tab back the
  chat is woken (a caller that named its own `resume` reads it from `computer desk finished` instead). `show` mints a watch link.
- Every link is made one way (browser.ts liveViewLinks): `handoff`, `show`, `/browsers open` and `clikcode computer browsers open` alike.
- A user who leaves without giving back (no viewer for 5 minutes) returns the tab to the agent, with a message saying so.

## Security
- A ticket is random, shown once (only its hash is stored), good for **one tab**, expires after 30 minutes and is extended while
  a viewer is connected (never past 12 hours). Without a valid ticket the view answers 404; nothing lists tabs without one.
- The list of every tab is its own ticket kind that only the user (their /browsers or own terminal) can mint, never an agent.
- A link may take the tab over only where the user is the one handed it: their /browsers or terminal, the desktop copy, an
  agent's `handoff`. Each binds to the first browser that opens it.
- Every ticket minted, watch started or ended, take-over and give-back is a lifecycle-log line: ticket id (a hash prefix, not the
  ticket), the tab, who asked, the viewer's device and address, when. Typed text and tickets are never logged; input is logged as
  counts, positions and the kind of element hit (handoff.input).

## Decisions made without asking
- View only until Take over (input is refused by the server, not just hidden).
- 30-minute sliding tickets, 12-hour cap; 5-minute abandoned take-over.
- Funnel stays the only public route, and only by the user's choice; no relay, no ClikDeploy dependency.
- ClikDeploy and the phone app show the link the agent posts for now; a native Watch button there is the same ticket request.

## What needs the user
1. A native Watch/Take over button in the ClikDeploy canvas and phone app needs those apps' chats to call
   `clikcode computer browsers open <id> --json` on the machine (a tab is named by its number, name or the start of its id); until then the link is in chat.
2. The SER8 install restarts the browser hosts and closes open tabs: after the AWS chat finishes.
