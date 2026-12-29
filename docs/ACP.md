# ClikCode over ACP

Start `clikcode acp serve` from an ACP client that launches an agent over
stdio. Give it a local workspace and sign into the desired provider in
ClikCode first. The endpoint uses the normal ClikCode conversation worker.
It accepts text and resource links and relays replies, tool activity,
cancellation, permission requests, and supported form questions. It supports
session load, resume, and close. Configure MCP servers in ClikCode before
opening the session. Image input is currently unavailable on this endpoint.

ClikCode uses a single route for each harness. Harnesses with a native ACP
route talk ACP directly. Aider, Amp, Antigravity, OpenClaw, and Pi use the
local CLI adapter. Codex uses a local adapter backed by its app-server so
ClikCode can keep native compaction, steering, and thread resume.

`clikcode acp adapt <harness>` exposes a CLI-backed harness over stdio.
It uses the same CLI command and parser as an ordinary ClikCode chat.
Configure the vendor's sign-in and permissions first. Tool activity can
stream during the turn, and the answer is sent once its native parser has
settled it. When the CLI provides a native resume contract, the adapter
stores the vendor session ID and can resume it across adapter restarts.

ACP setup and prompt errors reach the requesting client. ClikCode makes
no second attempt over another transport. A saved conversation with a
thread from an incompatible vendor store keeps its history and takes it
up in the selected store when the next turn starts.
