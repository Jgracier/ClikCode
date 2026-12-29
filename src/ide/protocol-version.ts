/** The version of the protocol `clikcode ide-bridge` speaks, and the oldest
 * one an editor extension built from this source still accepts -- the one
 * place either is written. The bridge sends `IDE_PROTOCOL.version` in its
 * `ready` event; the VS Code extension bundles this file (it imports nothing)
 * and compares (packages/vscode/src/compat.ts):
 *
 *   bridge older than `oldestSupported` (or no `protocol` at all, i.e. a
 *     ClikCode from before this field)  -> "Update ClikCode"
 *   bridge newer than `version`           -> "Update the ClikCode extension"
 *
 * Bump `version` ONLY for a change an editor built against the previous one
 * cannot handle: a request or event removed, renamed or reshaped. A new
 * optional field or a new event type needs no bump -- both sides ignore what
 * they do not know (see bridge-client.ts isIdeEvent). Raise `oldestSupported`
 * when this source stops handling an older bridge's messages.
 *
 * `revision` counts ADDITIVE requests within a version -- ones an older
 * bridge would not answer correctly, so the editor asks for them only when
 * the bridge's `ready` carries this revision or later. A bridge older than
 * `oldestRevision` (absent: 1) is refused like an older protocol, with
 * "Update ClikCode": the editor keeps no screens for it.
 *   1  the chat, the pickers, `query slash-commands`
 *   2  `query` for providers, models, conversations, accounts, chat settings
 *      and the Gateway; `choose`; unknown queries answered with an error
 *   3  the bridge leaves for a newer installed build once quiet, saying so
 *      first (`host-retiring`, or `retiring` from a one-chat bridge): an
 *      event only, so an older editor just sees the bridge close
 *   4  `export-chat`, `import-chat` and `mark-moved`: a chat moved to
 *      another machine (session/move.ts)
 *   5  `chat-have`, and `export-chat` with `since`: a move sends only what
 *      the target lacks (a chat moving back to a machine that holds its old
 *      copy). Asked only of a target at 5; an older source ignores `since`
 *      and sends the whole chat, which any target reads
 *   6  `reclaim-moved`: a chat that moved on from this machine goes on here
 *      again, the client opening it reaching no machine it went to
 *   7  the `session-delta` feature (open's `features`): `session` events and
 *      relayed snapshots after the first whole one carry only the messages
 *      the editor lacks (`messagesFrom`, session-delta.ts). An older bridge
 *      ignores the feature and sends every event whole, which any editor reads
 *   8  `subagent`: read recorded child messages/tools and send supported steering
 *  10  `activity-details`: retrieve shortened call detail on expansion
 *   9  Hosted AI: `query hosted` / `hosted-plan` and `choose hosted` (hosted-models/): models that run on
 *      this computer or on ClikDeploy, in one list
 *  11  every bridge serves its chats inside the `{ chat }` envelope (bridge-mux.ts) without being asked:
 *      the one-chat mode and CLIKCODE_IDE_MULTIPLEX are gone. The oldest revision accepted, since an
 *      older bridge started without that variable would answer as a one-chat bridge
 *  12  `upload-*` and `send.attachments`: a chat on another device sends files to this machine, and the
 *      turn that names them takes them (an image is shown to the model, any other file is kept for the agent)
 *  13  `open.clikdeploy`: the key the opened chat's ClikDeploy tools run as (the ClikDeploy canvas's turn)
 *  14  `open.tail` (with `session-delta`): only the last N messages of a long chat come over on open; `messages-page`:
 *      the earlier ones, a page at a time, on request (messages-page.ts)
 *  15  the `subagent-rows` feature (open's `features`): what each running sub-agent has said and done is pushed as it grows, as `worker`
 *      events `subagent-rows` (the rows from `from` on replace what the editor holds for `parentId`; `running: false` is the last),
 *      read where the harness keeps them (worker/subagent-feed.ts). An older bridge ignores the feature: `subagent` (revision 8) reads one on request
 *  16  `ui-closed` and `sign-in-input-accepted`: acknowledgement of a particular prompt or sign-in question;
 *      `sign-in-answer.inputId` binds a retried answer to that question instead of the next one
 *  17  `choose roles` and `chat-settings.roles`: a chat's optional roles (session/roles.ts), Orchestrator among them
 *  18  `browser-pages`, `browser-open` and `browser-login`: the tabs ClikCode's browser has open, a control link for one
 *      (browser-pages.ts), and a login saved for a page. An older bridge answers none of them
 *
 * ClikCode and the extension are published separately (the CLI first, in the
 * same ClikDeploy run), so a bump reaches npm before the extension that
 * expects it.
 */
export const IDE_PROTOCOL = {
  version: 1,
  revision: 18,
  oldestSupported: 1,
  oldestRevision: 11,
} as const;
