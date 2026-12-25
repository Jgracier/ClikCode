# ClikCode and ClikDeploy: what lives where

ClikCode is this public project: one agent runtime for your own computer (terminal, editor, browser, secrets vault, local and hosted models, other vendors' coding agents). ClikDeploy is the platform it can sign in to (accounts, the Gateway, connectors, builds, compute). ClikCode works with no ClikDeploy account.

## Rules

1. **Capabilities here, policy there.** ClikCode knows how to open a page, fill a form, hold a secret, read a code or run a model. Anything that decides what to do for a platform (which vendors, which retries, what counts as published, prompts for a platform's own agents) belongs to that platform, as its own data, never here.
2. **ClikCode never contains:** a secret or key, an internal hostname or address, an internal account, agent or connection id, a person's name, email address or phone number, a list of vendors to work, or code that imports or schedules ClikDeploy's pipelines. Tests and docs use placeholders (`example.com`, `+1 555 0100`, `dev@devbox.tail-fake.ts.net`). `scripts/vendor-sandbox.mjs` keeps live checks away from a real user's home.
3. **One direction of knowledge.** A program that uses ClikCode (such as ClikDeploy's connector worker) runs the `clikcode` CLI and reads its JSON. ClikCode does not import it, call it or wait on it.
4. **No second copy.** Where code is shared, one side owns it and the other carries a generated, hash-checked byte copy (`src/agent/computer/mail-extract.ts` is ClikCode's; `src/local-models/shared/` is generated from ClikDeploy's). A hand edit of a copy fails its test.

## How they talk

| Direction | Surface |
| --- | --- |
| A program to ClikCode | the CLI: `clikcode computer ...` (pages, tabs, secrets, profile, email, egress, `mcp`), `clikcode agent run`; JSON on stdout |
| ClikCode to ClikDeploy | only as the signed-in user, with that user's own key: the `clikdeploy` CLI, the MCP proxy `clikcode clikdeploy-mcp-serve`, secret destinations (`send_to: clikdeploy-*`, the secret on stdin), the Gateway endpoint (`CLIKCODE_GATEWAY_URL`) |
| Release | ClikDeploy publishes ClikCode (npm, the editor extension, the GitHub copy) from its hosted repo; ClikCode has no CI of its own. Push only to ClikDeploy |

A secret destination is a command with slots, chosen by the user (`clikcode computer destination add`). The agent cannot add one.

## Add a tool the right way

1. Decide: could any ClikCode user want it? Yes: it is a capability, name it without any ClikDeploy word. No: it is a platform policy, build it in that platform and call it through the surfaces above.
2. Put the code in the layer it belongs to (`src/agent/computer/` for computer tools), expose it on the CLI and the browser tool, and add its test.
3. A new place to send a secret is one data row in `src/agent/computer/secret-destinations.ts`, not a new code path.
4. Run live checks through `scripts/vendor-sandbox.mjs`; never against a real home directory.
5. Do not add the platform's tool names, prompts or vendor lists to a doc or a test fixture.

More: [README](../README.md), [AGENTS.md](../AGENTS.md), [COMPUTER_USE.md](./COMPUTER_USE.md) (the computer tools).
