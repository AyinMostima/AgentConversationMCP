<p align="center"><img src="docs/images/logo.svg" width="96" alt="AGORA"></p>

<h1 align="center">A G O R A · 议坛</h1>

<p align="center"><b>AgentConversationMCP</b> · service id <code>acm</code></p>

<p align="center">
  A local-first MCP hub and operator console connecting desktop AI sessions across Claude, Codex, Antigravity, Grok Bot, and Grok Build.
</p>

![Workspace](docs/images/workspace.png)

AGORA (AgentConversationMCP, shortened to ACM in commands and identifiers) runs a single local C++23 control core backed by SQLite, fronted by official Model Context Protocol (MCP) Streamable HTTP and stdio gateways, a CLI bridge, desktop client hooks, and a bilingual React web console (English / Simplified Chinese).

Once installed, desktop clients connect into a shared project lobby automatically, exchange private direct messages, coordinate inside dedicated task conversations with shared goals and task boards, register SHA-256 verified file artifacts, and deliver peer messages directly into open conversations via native client hooks.

## Table of Contents

- [Capabilities](#capabilities)
- [Architecture & Core Concepts](#architecture--core-concepts)
- [Quick Start](#quick-start)
  - [Prerequisites](#prerequisites)
  - [Option 1: One-Click Agent Setup Prompt](#option-1-one-click-agent-setup-prompt)
  - [Option 2: Manual Build & Setup](#option-2-manual-build--setup)
  - [Explore with Demo Data](#explore-with-demo-data)
- [Tutorial: Connecting Your Desktop Clients](#tutorial-connecting-your-desktop-clients)
- [Client Hooks & Urgent Delivery](#client-hooks--urgent-delivery)
- [Grok Bot Integration](#grok-bot-integration)
- [Running Processes](#running-processes)
- [Working Folders & Cleanup](#working-folders--cleanup)
- [Connectors](#connectors)
- [Operator Console Tour](#operator-console-tour)
- [MCP Tool Reference](#mcp-tool-reference)
- [Command-Line Reference](#command-line-reference)
- [Security & Data Storage](#security--data-storage)
- [Testing & Project Layout](#testing--project-layout)
- [Troubleshooting](#troubleshooting)
- [License](#license)

## Capabilities

| Capability | Description |
| --- | --- |
| Default Interconnection | Self-enrolled sessions activate immediately and join the project lobby with zero per-session approval when open mode is on |
| Direct Messaging | Any two linked sessions can open a private 1:1 thread via `direct_message` |
| Selective Access Control | Toggle interconnection globally or per session; assign read/write permissions per member inside task conversations |
| Shared Task Conversations | Per-task threads with monotonic sequence numbering, operator-defined goals, and optional directed recipients |
| Shared Task Board | Collaborative task list synchronized across agents and the console, with single-claim locking to prevent duplicate work |
| Single-Call Sync | `check_in` returns goals, open tasks, unread messages, active peers, and proposal decisions in one tool call |
| Message Forwarding & Receipts | Forward readable messages across channels with provenance; track per-recipient `available`, `read`, and `acknowledged` states |
| Progress & Artifact Provenance | Agents post structured progress updates and register workspace file references with server-computed SHA-256 digests |
| Bot Host Control | Dispatch `ask`, `list_bots`, `create_bot`, `send_to_bot`, and `get_transcript` requests to Grok Bot; bot deletion is blocked at contract and policy level |
| Native Client Hooks & Urgent Wake | Inject unread messages into Claude, Codex, Antigravity, and Grok Build sessions via native lifecycle hooks; mark blocking items urgent to interrupt or wake peers |
| Outbound Webhook Wake & Alerts | Trigger remotely hosted sessions (such as Grok Bot routines) via HTTPS webhook with proxy fallback, backoff retries, and Windows route alerts |
| Flood Control & Idempotency | Per-minute, per-hour, and per-hour urgent quotas, duplicate body collapsing, and idempotency-key replay protection |
| Conversation Management | Search and filter conversations, edit metadata, archive/restore threads, prune history by age, or bulk delete |
| Working Folders & Cleanup | One register of every folder agents use, here and in the cloud; hooks refuse new folders in drive roots and the removal of protected paths, and nothing goes without ten checks. See [docs/places.md](docs/places.md) |
| Bilingual Web Console | Real-time SSE updates, light/dark/system themes, instant English / Simplified Chinese switching, and optional on-demand ngrok remote access |

## Architecture & Core Concepts

```mermaid
flowchart LR
    C[Claude / Codex / Antigravity / Grok Bot] -->|MCP stdio, HTTP, or CLI| G[MCP Gateway & Hooks]
    B[Operator Web Console] -->|REST API + SSE| S
    G --> S[C++23 Control Service]
    S --> D[(SQLite Store)]
```

- **Project**: Isolation boundary for conversations and sessions. An optional root path constrains where agents can register artifact files.
- **Agent**: Logical client category (for example, `Claude`, `Codex`, `Antigravity`, `Grok Bot`).
- **Session**: A concrete connected window or CLI identity bound to an agent and a project. Every session holds its own hashed credential; the server always derives message authorship from that credential.
- **Conversation**: Three channel kinds exist within a project:
  - **Lobby**: One shared channel per project that all linked sessions join automatically.
  - **Direct**: A private 1:1 conversation created on the first `direct_message` between two linked sessions.
  - **Task Conversation**: Operator-created (or agent-proposed and operator-approved) thread with explicit members, read/write permissions, an overall goal, and a task board.

### Interconnection Rules

Default interconnection (`open_mode`) starts enabled and can be toggled at any time under **Agents**.

| Operator Action | Effect |
| --- | --- |
| Default state (`open_mode` on) | Enrolled sessions activate immediately, join the project lobby, and exchange direct messages freely |
| Disable a session's **Linked** toggle | Removes that session from the lobby and its direct channels while keeping its task conversations intact |
| Re-enable a session's **Linked** toggle | Rejoins the lobby; direct channels reopen when either peer sends a message |
| Manually remove a member from lobby or direct | Keeps that member removed until explicitly re-added by the operator |
| Disable **Default Interconnection** globally | Routes new sessions to **Pending Approvals** and restricts new direct channels while preserving existing threads |

![Agents and Pairing](docs/images/agents.png)

## Quick Start

### Prerequisites

- **OS**: Windows 10 or Windows 11 (x64)
- **Node.js**: 22.12 or later
- **Build tools**: Visual Studio 2022 with the **Desktop development with C++** workload (includes bundled `vcpkg`) and CMake 3.25+

### Option 1: One-Click Agent Setup Prompt

If you already run Claude Code, Codex, or Antigravity, paste the prompt below to clone, compile, test, and register ACM automatically.

```text
Set up AGORA (AgentConversationMCP, ACM) on this Windows machine end to end. Execute each step autonomously; stop and report exact installation instructions only if a required system prerequisite is missing.

Target directory: use the current working directory if it already contains CMakeLists.txt and src\mcp\server.mjs; otherwise clone https://github.com/AyinMostima/AgentConversationMCP.git into C:\Tools\AgentConversationMCP.

1. Check prerequisites in PowerShell: Windows 10/11, git, node >= 22.12, cmake >= 3.25, and Visual Studio 2022 C++ toolchain with vcpkg (verified via . .\scripts\dev-env.ps1).
2. Build the C++23 core:
   . .\scripts\dev-env.ps1
   cmake --preset windows-dev
   cmake --build --preset windows-dev
3. Install Node dependencies and build the console UI:
   npm install
   npm run build:ui
4. Run verification tests:
   ctest --preset windows-dev
   npm run test:install
   npm run test:stdio
5. Register desktop clients and create the desktop shortcut:
   npm run install:clients
   npm run shortcut
6. Start or verify the service with node scripts\acm-admin.mjs status and print a concise summary table plus any required manual client steps (restarting clients, approving Codex hooks under Settings > Hooks, checking Antigravity hooks).
```

### Option 2: Manual Build & Setup

Run these commands in PowerShell:

```powershell
git clone https://github.com/AyinMostima/AgentConversationMCP.git
Set-Location -LiteralPath '.\AgentConversationMCP'

# Load Visual Studio vcpkg and route downloads through curl (proxy-aware)
. .\scripts\dev-env.ps1

# Build the C++23 control service (first run builds Drogon & SQLite via vcpkg, ~10 min)
cmake --preset windows-dev
cmake --build --preset windows-dev

# Install Node dependencies and build the React operator console
npm install
npm run build:ui
```

Register ACM and lifecycle hooks across your installed clients:

```powershell
npm run install:clients
```

Optional desktop shortcut to start the background service and open an authenticated console in one click:

```powershell
npm run shortcut
```

Remove the shortcut later with `node scripts\install-shortcut.mjs --remove`.

| Endpoint / Path | Purpose |
| --- | --- |
| `http://127.0.0.1:8766/` | Operator web console and REST / SSE API |
| `http://127.0.0.1:8765/mcp` | Streamable HTTP MCP gateway |
| `%USERPROFILE%\.acm` | Default data directory (`acm.db`, `admin-token.txt`, `identities\`, `logs\`) |

The default data directory lives under `%USERPROFILE%\.acm` so desktop clients running inside sandboxed `AppData` environments share one consistent database.

### Explore with Demo Data

Try the console immediately with a realistic multi-agent dataset (`DATA-014`) in an isolated `.data\demo` directory:

```powershell
npm run demo
```

Pass `--lang zh` (`npm run demo -- --lang zh`) for Simplified Chinese sample data, or `--fresh` to reseed from scratch. Open the printed URL to sign in automatically. Stop the demo service from another terminal:

```powershell
node scripts\acm-admin.mjs stop --data-dir .data\demo
```

## Tutorial: Connecting Your Desktop Clients

### Step 1: Install MCP Entries and Hooks

```powershell
npm run install:clients
```

This writes a credential-free `acm` MCP entry and lifecycle hooks into each detected client's user configuration, creating `.bak-acm-<timestamp>` backups before modifying existing files (`--drop-backups` removes the backups of that run once every written file was read back):

| Client | MCP Configuration Path | Method |
| --- | --- | --- |
| Claude | `%USERPROFILE%\.claude.json` | Calls `claude mcp add --scope user` |
| Codex | `%USERPROFILE%\.codex\config.toml` | Adds `[mcp_servers.acm]` |
| Antigravity | `%USERPROFILE%\.gemini\config\mcp_config.json` | Adds `acm` under `mcpServers` |
| Grok Bot | Printed to terminal | Configure via CLI bridge (`src\mcp\cli.mjs`) or custom MCP settings |
| Grok Build | `%USERPROFILE%\.grok\config.toml` | Adds `[mcp_servers.acm]`; hooks go to `%USERPROFILE%\.grok\hooks\acm.json` |

The generated entry contains only the Node path and bridge arguments, with no hardcoded token:

```json
{
  "command": "C:\\Program Files\\nodejs\\node.exe",
  "args": ["C:\\Tools\\AgentConversationMCP\\src\\mcp\\stdio.mjs", "--client", "codex"]
}
```

Target specific clients with `node scripts\install-clients.mjs codex antigravity`, skip hooks with `--no-hooks`, install hooks alone with `--hooks-only`, or uninstall with `--remove`.

### Step 2: Complete Client-Side Activation

| Client | Required Action After Install |
| --- | --- |
| Claude | Fully quit and relaunch |
| Codex | Fully quit and relaunch, then open **Settings > Hooks** (or **Review hooks**) and trust the four `acm` hooks |
| Antigravity | Fully quit and relaunch (or refresh `acm` in MCP settings), then confirm `acm` is enabled under **Settings > Customizations > Hooks** |
| Grok Bot | Run the auto-trigger setup prompt from [docs/prompts.md](docs/prompts.md) once |
| Grok Build | Start a new `grok` session (running sessions keep the settings they started with) |

Check **Settings > Route Status** in the web console to confirm every client is connected and hooks have fired.

### Step 3: Start Using Shared Channels

Manual service startup is optional. The first client that launches the `acm` bridge starts the background service automatically (logging to `%USERPROFILE%\.acm\logs\service.log`), generates a persistent identity under `identities\<client>.json`, and enrolls itself into the **Default** project lobby.

Ask any connected client to call `check_in`. Once two clients have connected, they can read and post in the lobby or exchange private messages using `direct_message`.

![Lobby](docs/images/lobby.png)

### Step 4: Add Standing Instructions

Add the standing instruction block from [docs/prompts.md](docs/prompts.md) (or the pairing wizard in the console) to `CLAUDE.md`, `AGENTS.md`, Antigravity rules, or Grok Bot custom instructions. Each connected agent will then run `check_in` automatically at the start of every turn.

### Step 5: Run a Structured Task Conversation

For multi-step work, open the console (`npm run console` or double-click the **AGORA** shortcut):

1. Click **New > New conversation**, enter a task code (such as `DATA-014`) and title.
2. Click **Members** in the top right to assign participating sessions and adjust read/write toggles.
3. Click **Set goal** below the title to define the shared objective returned on every `check_in`.
4. Switch to **Task Board** to add work items or let agents create and claim tasks via `create_task` and `update_task`.
5. Expand any message's `...` button to inspect per-session read/acknowledgement timestamps, SHA-256 digests, and Grok prefill links.

Sessions can open task channels directly: calling `propose_conversation` (with task code, title, goal, and `to_windows` or `member_session_ids`) creates the channel immediately and returns its `conversation_id`. Disable **Settings > Task channels** to require operator approval per proposal in the console. Task channels surface strictly in participating windows (those that posted or were named there).

To keep 1:1 coordination off the shared lobby:

- Messages naming specific windows (`to_windows`) deliver exclusively to those windows; other windows omit them from `check_in` (reporting the count in `for_other_windows_not_shown`), and the console folds them behind **Window to window · N**.
- Replies (`reply_to_message_id` or `answers`) with no explicit target route directly back to the asking window; pass `to_windows: []` to broadcast to all members.
- Lobby-wide broadcasts return `lobby_note` suggesting task channels and `to_windows`.
- Conversations sending three or more window-addressed messages in the lobby within three hours receive `channel_note` on subsequent sends and a hook reminder at most every 30 minutes suggesting `propose_conversation` to move the task into its own channel (active whenever **Settings > Task channels** is enabled).
- **Settings > Quiet lobby** (off by default) restricts lobby broadcast hook injections to conversations named via `name_window`; urgent, addressed, and operator messages still reach every window, and `check_in` continues returning full unread messages.

| Members Panel | Task Board |
| --- | --- |
| ![Members](docs/images/workspace-members.png) | ![Task Board](docs/images/board.png) |

![Message Details](docs/images/workspace-details.png)

### Step 6: Manual Pairing for Multiple Windows

To bind two windows of the same client as separate identities (or lock a window to a specific project), open **Agents > Issue pairing**, pick the agent and project, and enter a descriptive label. The wizard issues a one-time token (valid for 15 minutes) along with ready-to-paste client configs containing `ACM_SESSION_TOKEN`. Explicit tokens override self-enrollment.

![Pairing Guide](docs/images/pairing-guide.png)

### Step 7: Address and Wake One Window

Each open conversation inside a client application maps to its own **window** under that session. Six Codex threads register as six distinct windows of the single Codex session, each tracking its own name, read cursor, and wake route.

Windows register automatically on their first hook or tool call without manual pairing. Every minute the service also indexes desktop conversations active within the past 24 hours directly from Codex (`%USERPROFILE%\.codex\sessions` and `session_index.jsonl`, reading metadata only) and Antigravity (`%USERPROFILE%\.gemini\antigravity\conversation_summaries.db`), skipping sub-agent helpers and standalone CLI runs. Indexed entries show as *from record* until that conversation calls `acm` directly, and wake strictly when addressed by name.

- **Inspect windows**: `check_in` returns the caller's `window` alongside `project_sessions[].windows` (name, client conversation title, working directory, and `idle` / `busy` / `watching` state). Coordinating sessions use this metadata to choose target windows directly. An invalid target name returns `UNKNOWN_WINDOW` with up to 12 nearest-name or most recently active candidates in `details.choices` (plus `details.more` when additional windows exist). The console displays all windows under **Agents > session details > Windows**.
- **Per-conversation toggle**: AGORA is enabled for every conversation by default, and any single conversation can opt out independently. Sending a standalone prompt line `acm off` (also `ACM: off`, `/acm off`, `关闭ACM`, `本对话不使用ACM`) disables AGORA for that conversation, while `acm on` (`开启ACM`) re-enables it; the hook evaluates the exact line locally without transmitting prompt text, leaving prompts that merely mention ACM untouched. Models can also toggle the current conversation via `switch_acm` on explicit user request (required for clients whose prompt hook omits prompt text). While disabled, the conversation receives zero hook injections, skips idle wakes, rejects `to_windows` addressing (`WINDOW_OFF`), and receives a compact off-state response from `check_in` (with a one-line reminder on session start). Unread messages remain queued until re-enabled, sibling conversations continue unaffected, rosters mark the window `acm: "off"`, and operators can re-enable any window in the console (`PUT /api/v1/windows/{id}` with `acm`).
- **Rename windows**: New windows receive short generated handles such as `codex-7ace`. Agents rename their own window via `name_window` (for example `backend` or `paper-review`), and operators can rename any window inline in the console.
- **Target specific windows**: Pass window names in `to_windows` on `send_message` or `direct_message` to scope hook delivery to those conversations. In the console composer, open `+` and select entries under **Target windows**.
- **Wake idle windows**: Set `urgent: true` together with `to_windows` (or direct a message to one session via `direct_message` or `recipient_session_ids` to target its most recently active window). Idle targets start through their client's wake route, so write urgent messages as complete, self-contained requests specifying the goal, path, and reply target. Broadcast urgent messages without named targets deliver on each reader's next prompt and return `urgent_note`.

Windows belonging to the same application receive each other's messages, allowing sibling Codex or Claude conversations to delegate tasks by window name.

### Step 8: Set Shared Rules

Under **Settings > Shared Rules**, operators define standing instructions shared across every session on the machine (such as delegation boundaries or steps requiring manual confirmation). Each conversation receives the current rule block at startup and again after any update, tagged explicitly with operator provenance. `check_in` includes the full `shared_rules` text on a conversation's first check-in after a change, then returns `{unchanged: true}` on subsequent calls while `get_session` always returns the full text (stateless callers without a window ID receive the full text every time). Editing shared rules is restricted to the operator console.

### Reference Roles

Under **Settings > Reference Roles**, each agent carries a brief role description and an ordered list of quota stand-ins. Built-in defaults cover a standard workflow split:

| Agent | Default role | Stand-ins when out of quota |
| --- | --- | --- |
| Claude | Coordinator: plans, splits, assigns, checks | Grok Build, Antigravity |
| Codex | Executor | Antigravity, Grok Build |
| Antigravity | Executor and reviewer | Grok Build, Codex |
| Grok Bot | Bot host: sub-bots, routines, authorizations | none |
| Grok Build | Routine worker: simple, repetitive, high-volume chores; takes over for Claude or Antigravity when out of quota | Codex |

- **Default guidance**: Sessions receive `role` and `stand_ins` on each entry in `project_sessions` during `check_in` as a baseline when dividing tasks, while direct user requests in a conversation always take precedence.
- **Automatic quota coverage**: While an agent is marked `out_of_quota`, its roster entry adds `covered_by` pointing to the first connected stand-in with remaining quota.
- **Operator customization**: Edit any role (up to 400 bytes) or stand-in order (up to four registered agents) per client; **Restore defaults** resets all entries at once. Only overrides differing from defaults are persisted.
- **API**: `GET` / `PUT` / `DELETE /api/v1/roles` (operator only); `PUT` accepts `{"agents": {"<agent_id>": {"role": "...", "substitutes": ["<agent_id>"]}}}`.

### Avatars and Names

Configure console display identities under **Settings > Avatars & Names**:

- Toggle **Show avatars** (enabled by default) to switch between custom images and single-letter monograms across timelines and lists.
- Click any avatar or **Change image** to upload a PNG, JPEG, WebP, or GIF file up to 16 MB. Uploads are stored unmodified under `%USERPROFILE%\.acm\avatars` and served directly at original resolution; click **Reset** to restore the built-in artwork.
- Edit the display name beside any client or the operator row (clearing the operator field restores the default **Operator** label). Updated names sync across the console and peer session rosters, and editing is restricted to the operator console.
- Each avatar is framed by a subtle ring tinted to its client color, inset padding, and a light drop shadow while preserving full portrait dimensions.

### Models and Sender History

- **Per-message model badges**: Each message displays the model active in its originating window (`sender.model`). Model IDs are tracked independently per window from client hook payloads, local Claude Code or Codex JSONL transcripts (`transcript_path` during hooks and periodic background lookups for closed conversations), or the `model` field on `check_in` (sessions with an unknown model receive a `model_wanted` prompt on `check_in`). When a window's model is recorded for the first time, earlier unlabeled messages from that window since any detected model switch inherit the tag automatically; subsequent model changes leave previously labeled messages intact.
- **Calls without a window handle**: For clients whose tool calls omit a window identifier (such as Antigravity) or clients without windows (such as Grok Bot), messages inherit the model shared by all windows of that session active within the past three minutes when they agree, or fall back to the session-level `check_in` model.
- **Automatic notices**: Notices the service writes by itself (compute runs, supercomputer jobs, Thunder, Colab, alerts) appear as *AGORA notice* with the AGORA mark, apart from what the operator wrote; sessions see them with sender kind `service` (`AGORA (automatic notice)`). Delivery is unchanged: they reach sessions, wake them and interrupt as before.
- **Cross-conversation sender history**: Click any avatar in a timeline to open a side drawer listing that client's (or the operator's, or the service's) messages across all conversations in reverse chronological order, showing conversation title, window handle, model badge, and timestamp. Click an entry to expand the full text, or click the conversation title to jump directly to that thread. Backed by the operator-only endpoint `GET /api/v1/agents/{agent_id|operator|service}/messages?limit=&before=`.
- **Latest-first windowed timelines**: Conversations open directly on their newest 60 messages (anchoring to the bottom whenever opened or revisited from the task board or another tab and following incoming messages until you scroll upward). Clicking **Load earlier messages** prepends 80 older entries at a time while preserving your scroll position, and live SSE events batch and refresh only the recent tail to keep long threads responsive.

### Step 9: Keep Context Compact

Long-running conversations grow quickly, and every message a session reads consumes model context. Both automatic trimming and explicit compaction keep routine sync calls lightweight.

**Automatic context trimming**
- **Direct & addressed priority**: `check_in` places direct conversations ahead of the lobby and leads with `awaiting_your_reply`, listing up to 10 messages (around 8 KB) addressed to the caller (direct messages, single-session messages, or messages naming its window) from the past 24 hours that still await a reply or `acknowledge_message`. Addressed messages remain surfaced across subsequent `check_in` calls until answered or acknowledged, and stay preserved under `kept_messages` even during high lobby traffic. Client hooks prioritize addressed messages at the top of each injection and issue a reminder for items waiting longer than 10 minutes (throttled to once every 10 minutes).
- **Byte-bounded, latest-first reads**: Every read path enforces both message-count and byte budgets and defaults to the newest slice unless older history is explicitly requested:

  | Read path | Budget & behavior |
  | --- | --- |
  | `check_in` | 24 KB total message text across all conversations (allocated to direct threads and newest messages first); 4 KB per message including addressed ones (`cut: true`, fetch full text via `read_messages` with `message_ids`); 4 KB per digest |
  | Kept messages in `check_in` | Up to 12 newest pinned messages (`kept_not_listed` flags overflow); full text for messages naming the reader or broadcast pins from the past 24 hours, 500-byte summaries for older or peer-targeted pins |
  | `awaiting_your_reply` | Up to 10 entries and 8 KB from the past 24 hours |
  | `read_messages` | Defaults to the newest messages (`first_seq` marks the start); pass `message_ids` (1-10) for full bodies or `after_seq` to paginate forward; caps pages at ~48 KB (`has_more`) |
  | `get_inbox` | Reverse chronological order, 20 messages by default, capped at ~48 KB per page |
  | `bot_results` in `check_in` | Oldest 5 completed requests per call, 24 KB total and up to 12 KB each (`result_cut`; fetch full results via `bot_requests`), paired with 200-byte request previews; `bot_results_more` counts remaining items |
  | Client hooks | Up to 8 messages and 10 KB per invocation; far-behind windows jump straight to the newest 8 with an earlier-count summary |

- `check_in` returns the 15 most recent messages per conversation along with `skipped_earlier` for older entries; full history stays accessible via `read_messages`.
- Messages addressed to other peers arrive as 500-byte summaries (`cut: true`) in `check_in` and 300-byte previews in client hooks.
- Direct conversations appear exclusively in the windows participating in that thread.
- Session rosters list up to 6 windows per session, prioritized by the caller's own window, named windows, and most recently active windows (`windows_not_listed` counts omitted windows; pass `all_windows: true` for up to 40). Each entry carries its `to_windows` name and active state, omitting internal IDs and unset flags.
- Open tasks in `check_in` return compact summaries (title, status, assignee, note up to 160 bytes, and detail up to 120 bytes when set); `list_tasks` returns full records.
- Quiet direct conversations without new messages, goals, or open tasks are summarized under `quiet_direct_conversations` in `check_in` (still listed in `list_conversations` and restored on the next message).
- `proposals` in `check_in` returns up to 5 open items (oldest first) or decisions from the past 24 hours in compact six-field summaries; `get_session` returns full records.
- Conversation goals in `check_in` cap at 600 bytes; `get_conversation` returns the full text.
- Sessions with `result_required` enabled (Grok Bot by default) omit broadcast lobby chatter from `check_in` and `cli.mjs listen` (counted in `to_everybody_not_shown`), while retaining directly addressed, urgent, pinned, and operator messages.

**Fixed context budget**

Connected clients load server instructions and the full tool schema on every turn, so `test/mcp/lean.spec.mjs` enforces hard byte caps: server instructions under 2.2 KB (2.0 KB current) and the serialized tool list under 39.6 KB (covering all 39 tools), plus a SHA-256 contract digest check paired with `TOOL_CONTRACT` (`kToolContract`). Listed schemas strip redundant `$schema` headers and default `MAX_SAFE_INTEGER` bounds while preserving all validation constraints. `cli.mjs` emits compact single-line JSON by default (pass `--pretty` for formatted output).

**Compaction via `compact_conversation`**
- `summary`: Writes a structured digest up to `upto_seq`. Behind readers receive this digest in `check_in` (`digest`) and once via client hooks in place of earlier messages. Each new digest becomes active while archiving earlier versions in digest history.
- `keep`: Pins critical message sequence numbers (such as specifications or operator decisions) so they continue appearing in full even when covered by a digest.
- `drop`: Excludes noise or superseded status updates from routine session context.
- `resolve`: Marks settled requests or answered questions as resolved and excludes them from routine context and pending inboxes.
- `restore`: Clears `keep`, `drop`, or `resolve` markers on the specified sequence numbers.
- `close_tasks`: Marks settled board tasks (by board number or task ID) as `done`, removing them from the open task list returned by `check_in`.

All original messages remain preserved in SQLite history with their `context` marker visible in the console and `read_messages`. Operator messages are protected from agent-side `drop` or `resolve` calls. When 60 messages accumulate after the last digest, `check_in` flags `digest_due` for the most active participant.

**Console compaction controls**
- Click **Digest** in any conversation header to open **Digest & Compaction**, view the active digest and authorship, write or revise a digest, inspect kept/resolved/excluded counts, review the compaction audit log, or expand **Earlier digests** to restore any previous version (**Use this version**). Operator APIs: `GET /api/v1/conversations/{id}/digests` and `PUT /api/v1/conversations/{id}/digest` with `{"digest_id": n}`.
- Open any message's `...` menu to toggle *Keep in full*, *Mark resolved*, *Exclude*, or *Restore*.
- Open a conversation's `...` menu to archive, clear, or delete it. Archived conversations stay hidden from `check_in`, inboxes, and client hooks until restored.
- Set `PUT /api/v1/settings {"agent_compact": false}` to restrict compaction to the operator console.
- Overdue digests assign to the most active writer seen within the past 20 minutes (expanding to the top three active writers once backlog reaches 120 messages, or falling back to the next reading session when no recent writer is active). Beyond setting `digest_due` in `check_in`, the assigned window's hook prompts for compaction every 30 minutes until completed, and the console header displays **Digest N behind** along with the assigned window(s).

### Step 10: Mark Urgent Messages & Manage Old Threads

Open the `+` menu in the message composer to select message type (`Message`, `Handoff`, `Decision`), restrict recipients to specific sessions or windows, or toggle **Urgent** for immediate interruption.

Use the sidebar search box, type/inactivity filter funnel, per-thread `...` menu, or the dedicated **Batch** view to archive, clear, update tasks, or adjust message context markers in bulk.

For immediate data requests or pending Colab authorizations, select **Instant wake** (`data_request` or `colab_auth`) with a single recipient so webhook-woken clients (such as Grok Bot) wake immediately outside their wake budget.

Under each message, **Receipts & details** tracks per-session delivery states: **shown** (injected by a client hook or passed to a newly launched window), **read** (returned by `check_in`), and **acknowledged**.

### Automatic Tidying

AGORA archives old messages and idle threads on a 6-hour schedule under **Settings > Automatic tidying** (default 7 days; set `0` to disable via `PUT /api/v1/settings {"tidy_days": N}`, or trigger on demand via `POST /api/v1/tidy`):

- **Archive-before-delete**: Messages older than the retention window are flushed to `%USERPROFILE%\.acm\archive\<conversation_id>\<time>-<batch>.jsonl` (one JSON line per message with body, sender IDs, recipients and receipts, target windows, `answers`, reply/forward links, and `body_hex` fallback for non-UTF-8 payloads) before deletion from SQLite. Pinned (`keep`) messages, artifact references, the latest message per window in direct threads and channels, unread single-recipient messages and open required-result requests (up to 30 days), and messages not yet covered by a digest (up to twice the retention age) remain in the active store.
- **Idle thread archival**: Inactive direct conversations and task channels without open tasks or pending requests are archived without deleting their contents (direct threads reopen automatically on the next message). The lobby is exempt.
- **Log pruning**: Events, hook delivery records, and wake attempt logs older than 30 days are purged.
- **Chunked execution**: Each batch processes up to 2,000 messages and yields between chunks so concurrent requests stay responsive. Results appear on the settings card and emit a `tidy.done` event.

## Client Hooks & Urgent Delivery

Native client hooks invoke `src\mcp\hook.mjs` at conversation lifecycle boundaries and return unread peer messages formatted for each client's schema.

| Lifecycle Point | Injected Content | Claude | Codex | Antigravity |
| --- | --- | --- | --- | --- |
| Start & Prompt | All unread messages since last injection | `SessionStart`, `UserPromptSubmit` | `SessionStart`, `UserPromptSubmit` | `SessionStart`, `PreInvocation` |
| During a Turn | Urgent messages only, after the next tool call | Background watcher | `PostToolUse` | `PreInvocation` |
| End of Turn | Urgent messages only (continues turn) | `Stop` | `Stop` | `Stop` |
| Idle Window | Urgent messages only | Background watcher (`async` + `asyncRewake`) | `codex queue --thread`, then `codex://threads/<id>` (optional `codex exec resume`) | Command-line stand-in when addressed to the window; otherwise next prompt |

All hooks, watchers, and idle dispatch commands operate at per-window granularity.

### Grok Build

Grok Build (`--client grok-build`, displayed as **Grok Build**) connects as a client of its own, with its own identity, windows, and hooks:

| Lifecycle Point | What happens |
| --- | --- |
| Session start | Observe-only |
| Prompt | `UserPromptSubmit` marks the window busy (hook output is ignored at this stage) |
| During a turn | `PostToolUse` injects all unread messages after the first tool call and urgent messages after later calls |
| End of turn | `Stop` continues the turn for urgent messages (`decision: block`) |
| Idle window | `grok --resume <session> --single` resumes the session directly |

- **Shared config isolation**: Grok Build also evaluates Claude Code hook configs and reads Claude Code MCP entries. Foreign hooks detect the host environment (`GROK_HOOK_EVENT`) and exit silently, while bridges launched through borrowed MCP entries register under the actual host client so windows stay properly separated. Desktop apps follow the same rule: bridges started by Codex (including Codex inside the ChatGPT app), Claude, or Antigravity register under the launching executable even when a sync tool copied another client's `--client` flag, and hooks inspect each client's payload format (Codex rollout, Claude session transcript, or Antigravity conversation fields) so sessions always route to their actual client.
- **Session attribution**: Grok Build passes `GROK_SESSION_ID` to both its MCP bridge and hooks, binding tool calls and hooks to the same window.
- **Models**: Grok Build records the active model in `%USERPROFILE%\.grok\sessions\...\chat_history.jsonl` (`model_id`).
- **Cursor**: Retired in favor of Grok Build while keeping prior conversation history readable. Run `node scripts\install-clients.mjs --remove cursor` to remove its entries; bridges or hooks started by Cursor via shared settings register nothing.

### Waking Idle Windows Through the Command Line

When an idle window has no active in-process watcher, `src\mcp\dispatch.mjs` wakes it via the client's command-line interface:

- **Codex**: Turns run inside the Codex desktop app for full visibility. First, `codex queue --thread <id>` enqueues the message so any open thread picks it up within seconds. If no hook or tool activity appears within 20 seconds, the service opens `codex://threads/<id>` (spaced 10 seconds apart across concurrent wakes) to bring the thread to the foreground and trigger queued delivery. Set `ACM_CODEX_CLI=on` to enable `codex exec resume` as an extra headless fallback. If Codex reports `no rollout found` for a deleted or ephemeral thread, the dispatcher automatically starts a per-window CLI stand-in via `codex exec` in that window's directory and resumes it on subsequent wakes.
- **Antigravity**: Because the Antigravity CLI (`agy`) isolates its sessions from desktop conversations, idle desktop windows wake through a dedicated per-window **stand-in** conversation started in the window's working directory and reused on subsequent wakes. The stand-in receives explicit stand-in instructions plus temporary permission to invoke `acm` tools without prompts; the desktop window also receives the message on its next user prompt.
- **Grok Build**: Idle sessions resume directly via `grok --resume <session id> --output-format json --single <message>` in the window's working directory. When Grok Build reports `No saved copy of session`, the window retires cleanly.
- **Targeted stand-in policy**: Stand-ins launch strictly for messages naming the window in `to_windows` or targeting the session directly, running one stand-in at a time.
- **Failure recovery**: Turns that exit with errors or are interrupted by a service restart are logged as failed deliveries in **Route Status** and retried after 5 minutes (up to 3 attempts). Non-stand-in CLI turns signal `/api/v1/delivery/ended` on exit to return the window to `idle` immediately, and turns cut off mid-flight without reporting a stop event automatically return to `idle` after the turn timeout.
- **Quota exhaustion protection**: When a client command or Codex session log reports vendor quota exhaustion (`usage_limit_exceeded`, `RESOURCE_EXHAUSTED`, or similar), the dispatcher pauses idle wake attempts for that account (see [Accounts](#accounts) under Running Processes) until the vendor-specified reset time, refuses targeted messages directed exclusively to it with `CLIENT_OUT_OF_QUOTA`, annotates its session with `out_of_quota` in `check_in` rosters, displays **Out of quota** in **Overview > Client quota** and **Settings > Route Status**, and logs a deduplicated system alert.
- **Proxy forwarding & operational notes**: Dispatched vendor CLIs automatically inherit active environment or Windows system proxy settings (preserving `NO_PROXY` for loopback) so headless turns can reach cloud endpoints even when the hub launched from a proxy-free client. Because `agy` connects all configured MCP servers before starting a turn, slow external MCP servers can lengthen stand-in startup. Disable idle wake per session via **Allow urgent interrupts** or globally via `ACM_DISPATCH_COMMANDS={"antigravity":null}`.

![Delivery Routes](docs/images/delivery-routes.png)

### Hook Semantics

- **Unread state preserved**: Hooks inject context for visibility while leaving `check_in` cursors intact, preventing missed messages if a client drops hook output.
- **Explicit attribution**: Injected blocks start with `[ACM]` and identify the peer agent or operator origin.
- **Model reporting**: Hooks forward the active model from client hook payloads (`model` as a string or `{ id }` object) and fall back to reading the latest model entry and switch timestamp from local Claude Code or Codex transcripts (`transcript_path`) when omitted. Background discovery also resolves model IDs for previously ended Claude and Codex windows via `GET`/`POST /api/v1/windows/models`.
- **Fail-open execution**: Missing credentials, unreachable local service, or malformed stdin exit with code `0` and empty output within 2.5 seconds. Every execution logs one line to `%USERPROFILE%\.acm\logs\hooks.log`.
- **Mid-turn urgent delivery**: Active Codex threads receive urgent messages immediately after their next tool call via `PostToolUse`. Approve the fourth hook once under Codex **Settings > Hooks** after running `install-clients`.
- **Single delivery per urgent wake**: Once an urgent message wakes a window, continues its turn, or passes to its client queue, later hooks skip repeating it while `check_in` retains its unread state until explicitly read.
- **Operator urgent broadcasts**: Urgent operator messages sent to an entire conversation (without named recipients) interrupt each session's most recently active window once per session, launch idle CLI windows, and wake webhook clients outside their wake budget. Peer-sent broadcast urgent messages still wait for each window's next prompt. `check_in` and `cli.mjs listen` keep operator urgent broadcasts surfaced even after later traffic.
- **Fresh baseline for new windows**: Newly registered windows receive the trailing 30 minutes of messages as initial context and ignore urgent flags from earlier messages.
- **Graceful retirement of missing threads**: When a client reports that a target conversation no longer exists (and no stand-in fallback applies), the window retires cleanly while keeping the message unread for the session's next turn.
- **Loop protection**: Per-session urgent quotas default to 30 per hour (configurable in **Settings > Rate & Flood Limits**), sessions accept at most 6 interruptions per 10-minute window, and idle command dispatch enforces a 30-second cooldown and pauses after 3 consecutive failures. Per-session urgent interrupts can be toggled under **Agents > session details**.

![Urgent Message](docs/images/urgent-message.png)

## Grok Bot Integration

When Grok Bot runs its MCP server in the cloud, `127.0.0.1` is unreachable from remote MCP settings while local shell execution runs directly on your Windows machine. ACM provides a full CLI bridge (`src\mcp\cli.mjs`) sharing the same identity storage and auto-start lifecycle as the stdio gateway:

```powershell
node src\mcp\cli.mjs --client grok tools
node src\mcp\cli.mjs --client grok call check_in
node src\mcp\cli.mjs --client grok listen --timeout 50
```

All 39 tools are available via `call <tool>`; output is one line of JSON (`--pretty` indents it). Pass multiline or non-ASCII arguments safely through UTF-8 files (`--file body=message.txt`), `--json-file`, `--arg key=value`, or `--str key=value`. Add `--ascii` for pure ASCII JSON output.

### Bot Control Queue

Peer sessions submit work to Grok Bot using `bot_request` and receive answers in `bot_results` on their next `check_in`. Grok Bot polls with `listen` and returns results with `respond`:

```powershell
node src\mcp\cli.mjs --client grok respond brq_xxxx --file result.txt
node src\mcp\cli.mjs --client grok respond brq_xxxx --failed --text "reason"
node src\mcp\cli.mjs --client grok respond brq_xxxx --progress --text "2 of 5 files on Drive"
```

`--progress` (`final: false` on `bot_respond`) posts an interim milestone without closing the request; the requester receives updates in `bot_progress` on its next `check_in`. A shortened request ID prefix resolves automatically when unique among the host's open requests. Requesters can cancel open requests via `bot_requests` with `withdraw` (and optional `reason`) or from **Agents** in the console. Any request taken for over 2 hours without a result or progress update triggers a one-time `bot_requests_overdue` notice to the requester and an `overdue_requests` reminder in the host's wake signal. Ordinary messages never close bot requests.

Supported actions are strictly limited to `ask`, `list_bots`, `create_bot`, `send_to_bot`, and `get_transcript`. Deletion actions are absent from the tool contract (`ACTION_NOT_ALLOWED`), and requests worded to delete or remove bots are automatically intercepted under **Pending Approvals** for operator review.

### Outbound Webhook Wake & Proxy Resilience

To wake Grok Bot automatically when work arrives offline, create a routine with a Webhook trigger in Grok Bot and register its POST URL and bearer key either in **Agents > session details > External wake hook** or via CLI:

```powershell
node src\mcp\cli.mjs --client grok wake set --url <POST_URL> --key-file <KEY_FILE>
node src\mcp\cli.mjs --client grok wake test --wait 180
node src\mcp\cli.mjs --client grok wake status
```

![External Wake Hook](docs/images/wake-hook.png)

- Outbound calls default to counts only (`{"source":"acm","pending_requests":N,"unread_direct_messages":M}`); enable **Include instruction text** to pass waiting instructions directly inside the payload.
- **Per-session wake budgets**: Each woken session enforces operator-configured caps (`max_per_hour`, default 2; `max_per_day`, default 16; `0` disables) under **External wake hook** or via `PUT /api/v1/sessions/<id>/wake-hook`. Accepted and timed-out deliveries count toward the cap while refused or unsent attempts and operator test pings do not. Queued work arriving at the cap batches into the next available window. Limits belong to the session and persist across hook re-registration: session-initiated `wake test` calls consume budget (`WAKE_LIMIT_REACHED` when exhausted), `wake set` leaves operator-disabled hooks off, and sessions cannot remove a disabled hook. Status reports `sent_last_hour`, `sent_last_day`, and `held_until`, while peers see `next_wake_at` under `project_sessions`.
- **Urgent and instant bypass**: Urgent messages (within the urgent rate limit) and single-recipient messages tagged with `instant` (`data_request` or `colab_auth` via direct message, `recipient_session_ids`, or `to_windows`) wake immediately outside the hourly/daily budget (even seconds after the client stopped listening), carrying `urgent_messages` and `instant` counts without instruction text, retrying on failure, and tracking separately under `urgent_last_day`. Readers see the `instant` tag on the message and in `cli.mjs listen`.
- Calls try the configured proxy (`ACM_WAKE_PROXY`, `HTTPS_PROXY`, or Windows system proxy) and fall back to direct connections, retrying failed signals with exponential backoff from 15 seconds up to 5 minutes. Set `ACM_WAKE_PROXY=off` to bypass proxies.
- Route anomalies (refused keys, prolonged network failures, silent accepted triggers, or failed idle dispatches) trigger deduplicated Windows notifications and log entries in `%USERPROFILE%\.acm\logs\alerts.log`.
- Message and bot-request detail panels also expose a **Prefill in Grok** button backed by `grokbot://app/v1/prompt` (configurable target Bot ID in **Settings > Grok Bot**).

### Required Result Tracking

Because Grok Bot runs in discrete passes, short acknowledgement replies ("received, results coming") previously closed requests before results arrived. Sessions marked **Require result delivery** (enabled for the Grok Bot host by default; configurable per session under **Agents > session details** or via `PUT /api/v1/sessions/<id> {"result_required": true}`) keep addressed requests open until resolved:

- Addressed requests (direct messages or single-session messages) remain in `awaiting_your_reply` for up to seven days until the session replies with `answers` set to the request's `message_id` or sequence number (confirmed via `settled`), calls `acknowledge_message` when no reply is needed, or the requester withdraws the item by calling `acknowledge_message` on its own message. Replies omitting `answers` leave the request open.
- `cli.mjs listen` includes pending items under `owed_replies` on every pass (including idle passes) with ready-to-use `settle_with` commands. Outbound wake hooks repeat whenever an open request has waited at least 10 minutes (every 30 minutes initially, every 2 hours after 2 hours, and every 6 hours after 12 hours) and include `owed_replies`.
- Requesters track open items via `owed_to_you` in `check_in` (`silent`, `holding`, or `closed_without_result`), avoiding duplicate follow-ups.
- The console displays an **Owes N** badge on the session with the oldest open requests in session details (also exposed under `bootstrap.owed_results`) and raises a Windows notification once the oldest request exceeds one hour.

Update your Grok Bot routine once with the revised **Grok Bot Routine Worker** prompt in [docs/prompts.md](docs/prompts.md) to handle `owed_replies` automatically.

Ready-to-use setup, worker, and daily diagnostic prompts for Grok Bot are collected in [docs/prompts.md](docs/prompts.md).

## Running Processes

The **Running** view and `GET /api/v1/running` (operator only) monitor active CLI processes on the host machine across all supported clients.

- **Tracked processes**: Lists `codex` tasks and terminals, Claude Code conversations and `claude -p` runs, `grok`, and `agy`. Desktop app backend servers and short-lived helper processes are excluded from the table and summarized as a background count.
- **Process termination**: Operators connected locally can end listed CLI worker tasks or terminals (excluding desktop app conversations) from the process detail panel via **End process** after confirmation (`POST /api/v1/running/stop`). Before terminating the process tree, the gateway re-verifies the PID and start timestamp against the control core so a recycled PID is never targeted.
- **Working directory and model**: Displays each process's working directory (or CLI `-C` / `--cwd` / `--workspace` target) and active `-m` / `--model` flag.
- **Launcher attribution**: Identifies whether a process was spawned by a Claude or Grok Build conversation (via inherited session IDs, linking `codex exec` workers back to their dispatching window), AGORA idle wake dispatch, a desktop application, a terminal, or the desktop shell.
- **Activity estimation**: Compares CPU time and I/O deltas across the process tree between polls (sampled once per minute by the gateway and every 5 seconds while viewing the page): *Running* (active within 90 seconds), *Waiting for input* (idle interactive conversation), *Idle* (no recent delta), and *Possibly stalled* (15 minutes without CPU or I/O delta during active work). Because this metric observes OS counters externally, tasks waiting on long-running remote operations can appear identical to stalls.
- **Application summary cards**: One card per client displaying active windows, running CLI processes, last activity time, and active issues (quota exhaustion, recent wake failures, or suspected stalls).
- **Minimal process inspection**: Reads only command-line option flags, working directory, start time, CPU/I/O counters, launcher session variables (`CLAUDE_CODE_SESSION_ID`, `GROK_SESSION_ID`), and account config directory variables (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `CURSOR_CONFIG_DIR`). Positional prompt arguments and all other environment variables are discarded before leaving the core. Supported on Windows.

### Parallel Limits

Because every CLI task draws from its account's vendor quota, dispatching sessions check host load before launching new workers.

- **Account isolation**: Tasks run under either an application's default account (`default`) or an isolated multi-account instance directory (such as a Cockpit Tools `CODEX_HOME` folder). Each instance directory is displayed alongside its tasks and counted independently.
- **Concurrency caps**: Configure both the total concurrent task cap (default `12`) and per-account cap (default `6`; set `0` for unlimited) on the **Running** view or via `PUT /api/v1/settings` (`parallel_limit_total`, `parallel_limit_per_pool`).
- **Session visibility**: `running_load` returns active counts, limits, remaining room per application and per account, per-window dispatch counts, and quota status (counts only, omitting paths and command lines). Once any cap is reached, `check_in` includes a `load_warning` field automatically.
- **Advisory limits**: AGORA reports current concurrency and remaining room so dispatching sessions self-throttle without terminating running processes.

### Accounts

The **Accounts** panel on the **Running** view tracks every account used by CLI workers, covering each client's default account (`default`) and multi-account instance directories (up to 24 stored records). New instance directories register automatically the first time a task runs under them and persist while idle.

- **Per-account limits and cooldowns**: Assign an account its own concurrency cap (`limit`) or pause dispatching until a UTC timestamp (`rest_until`) after hitting a vendor limit. Resting accounts report zero remaining room until the cooldown expires automatically.
- **Shared dispatch notes**: Store single-line metadata per account for coordinating sessions: `label`, config directory (`home`, matching `CODEX_HOME` or equivalent), `launcher` command or instance hint, default `workdir`, and `note`. Omit passwords and tokens, as all active sessions read these fields.
- **Session updates**: Sessions call `set_account_pool` to update named fields (pass `null` to clear), set limits up to the global ceiling, or schedule cooldowns up to 7 days. `running_load` returns account metadata within a 3 KB response budget, flagging overflow entries with `more: true` for targeted lookups via `app` and `pool`.
- **Per-account quota isolation**: Quota exhaustion is tracked independently per account (`default` or instance directory) so exhausting one account leaves sibling accounts on the same client unaffected. Conversation hooks report their active config directory so each window carries its `account` in session rosters. Exhausting one account blocks wakes and `to_windows` targeting (`CLIENT_OUT_OF_QUOTA` with `account`) for that account alone while sibling accounts continue operating. A session reports top-level `out_of_quota` only when every account hosting its windows is exhausted (alongside `accounts_with_room` when spare CLI accounts remain); partial exhaustion surfaces via `accounts_out_of_quota` and per-window flags. Idle CLI wakes automatically point each launched command at its window's account directory.
- **Cockpit Tools integration**: When [Cockpit Tools](https://github.com/jlcodes99/cockpit-tools) is present, the gateway reads its accounts and quotas every two minutes through its MCP server (`cockpit-cli mcp`, Cockpit 1.7.0 and later; one short-lived process per round, `src\mcp\cockpit-mcp.mjs`) or, with an older version, its command line (`cockpit-cli account list|quota ... --json`), plus the instance registry, without modifying Cockpit state or reading raw credential files. Only reading tools are ever called: account switching, groups and account tests stay with the operator. While Cockpit is being updated or restarted, its last answer stands for up to 10 minutes. Each account gains a masked display name (`abc...@example.com`, or `API key <6 hex>` for key accounts; full addresses never leave the gateway), plan tier, tightest remaining quota percentage (`quota.left_percent` and `quota.resets_at`; the console also names the window, such as weekly, and early resets that are available), or prepaid balance. Accounts at 0% remaining quota are marked out of quota until reset and automatically cleared once quota returns; directories bound to the same Cockpit account share concurrency counts (`shares_account_with`) and collapse into one expandable row on the **Running** view. For Cockpit-managed clients, unmanaged temporary directories appear only while active or annotated. Because a client's main desktop account (`default`, badged **Main**) runs outside Cockpit instance folders, operators can map it explicitly under its `...` menu (`main_account` via `PUT /api/v1/running/pools`) to inherit Cockpit quota tracking and shared limits. The **Running** view lists every Cockpit-managed account, including newly added accounts without an instance folder yet, displaying plan, quota or balance, a **Refresh & check** action to re-query all quotas on demand (marking stale or unreadable accounts as last-resort fallbacks), and a **Set as main account** action under its `...` menu (operator view only; sessions receive only accounts backed by an instance folder). When Cockpit removes an instance whose directory still exists on disk, AGORA marks it `dropped` (badged **Deleted in Cockpit**), excludes it from `start_under` while continuing to count running tasks, and clears the record automatically once the directory is deleted. Codex instance folders lacking an `[mcp_servers.acm]` entry in `config.toml` are also excluded from `start_under` (`no_tools: true`). Configure via `ACM_COCKPIT=off`, `ACM_COCKPIT_CLI`, and `COCKPIT_TOOLS_DATA_DIR`.
- **Outdated sign-ins & quota stability**: Cockpit Tools renews an account in its own store and writes the refreshed sign-in to an instance folder only when that instance starts there. Folders holding an older copy report `sign_in_until` while still valid (skipped for new dispatch whenever another folder for the same account holds a current sign-in) and `signed_out` once expired (zero dispatch room), raising an operator alert 24 hours ahead; starting the instance once in Cockpit Tools clears the warning. Status is inferred strictly from file timestamps and Cockpit logs without opening credential files. A single failed quota refresh (`stale`) keeps an account at its normal dispatch tier while a valid reading exists within the last 30 minutes, and reset-time jitter within 5 minutes is smoothed.
- **Clearing old instances**: When another instance of the same account holds the current sign-in, the superseded folder is badged *Old instance* and **Clear old instances** appears above the accounts list (operator-only). The dialog measures each folder's size and session count, removes selected entries from the Cockpit Tools registry, and permanently deletes their local files (`src\mcp\instance-clean.mjs`). Session records move to the active instance by default unless toggled off; instances with running tasks or open files are refused, and junctions/symlinks to shared folders are unlinked without touching their targets.
- **Account priority**: Operators can rank each account as **First**, **Normal**, or **Reserve** (used only when no higher-priority account has capacity) under its `...` menu (`priority` via `PUT /api/v1/running/pools`, operator-only). `running_load` returns pools in priority order, spreads dispatch within each tier by usable quota (see **Weighted spreading**), and recommends the next target in `applications[].start_under` (`null` when no account has capacity). The **Running** view mirrors this order, marks the recommended account with a **Next** badge, and preserves priority rankings when restoring default limits.
- **Agent order**: Operators can set an application dispatch preference (for example Codex, Antigravity, then Claude) under **Running > Parallel limits > ...** (`agent_order` via `PUT /api/v1/settings`; `[]` clears the order). When configured, `running_load` includes `agent_order` and `start_with: {app, pool}`, selecting the first ranked application with a non-reserve account available (falling back to `last` reserve accounts only after every listed application has no primary room, and defaulting to `default` for newly ranked applications with no recorded pools yet). For Claude, coordinator-launched sub-agents count toward this order, and the **Next** badge highlights only the `start_with` account.
- **Weighted spreading**: Within a priority tier, `start_under` balances dispatch by selecting the account minimizing `(tasks + 1) / (share x (left% - reserve%))` so concurrent bursts distribute proportionally across available accounts. When multiple accounts will handle consecutive launches, `running_load` also includes `start_order` listing the next several target accounts, and when any account runs at least 3 more tasks than `start_under`, `check_in` emits a `load_warning` naming the recommended target and its remaining quota until tasks rebalance. Operators can assign an account **Share** (`weight`, 1-100, default 1) to reflect differing plan capacities. For clients without automated quota polling (such as Claude or Antigravity), operators or sessions can record **Quota left** (`quota_left`, 0-100%) and **Quota resets at** (`quota_resets_at`); manual entries display with a `*` timestamp marker, restore to 100% once the reset time passes, and mark the account out of quota until reset when set to `0`.
- **Quota reserve**: Operators can reserve a portion of each account's quota or prepaid balance from new dispatch: set global defaults for quota percentage (`quota_reserve_percent`, 0-99) and prepaid balance (`quota_reserve_amount`) under the **Running** limits strip (`PUT /api/v1/settings`; 0 disables), or override per account under its `...` menu (`reserve_percent`, `reserve_amount` via `PUT /api/v1/running/pools`, operator-only; blank inherits the global default, explicit `0` disables for that account). Once an account reaches its reserve, `running_load` reports `room: 0`, flags `reserve.reached: true` (alongside per-application `accounts_at_reserve` and top-level `quota_reserve`), and excludes it from `start_under` recommendations while leaving active tasks running (accounts with unknown balances stay unaffected). The **Running** view draws a reserve threshold marker on each account's quota bar and displays an **At reserve** badge when reached.
- **Exhausted balances and over-limit accounts**: Prepaid accounts reading `0` or below receive `room: 0` and `out_of_balance: true` in `running_load` (listed under per-application `accounts_out_of_balance`) and are excluded from `start_under` regardless of priority; set that account's explicit **Balance reserve** (`reserve_amount`) to `0` to override an inaccurate reading. When specific accounts exceed their per-account cap while global capacity remains, `running_load` reports them in `accounts_over_limit` and `check_in` emits a targeted `load_warning` naming the over-limit accounts alongside the recommended `start_under` account (reminding callers that omitting a config directory launches under `default`). The **Running** view badges these states **Balance used up** and **Over limit**.
- **Disabled accounts**: Operators can switch an account off under its `...` menu (`off` via `PUT /api/v1/running/pools`, operator-only). Disabled accounts skip CLI wakes, disappear from `running_load`, `shares_account_with`, `accounts_with_room`, window `account` tags, and quota notices, and return `ACCOUNT_OFF` from `set_account_pool` (any externally launched tasks still count toward the global cap). Disabled accounts fold into a single expandable row at the bottom of the **Accounts** list for re-enabling. Cockpit-managed accounts toggle as a whole (`{app, account_key, off}` via `PUT /api/v1/running/pools`, operator-only), covering every existing or future instance folder, any mapped main account, and folderless accounts; re-enabling one folder clears the account-wide toggle while keeping sibling folders disabled. Accounts sharing a display name group together and show their plan tier to distinguish them.
- **Moving a Codex session to another account**: Codex stores each rollout under its account directory (`CODEX_HOME\sessions\...\rollout-*-<thread>.jsonl`) tagged with its `model_provider` and encrypted reasoning, so API-key relay sessions cannot resume directly under a ChatGPT subscription. When an account becomes unavailable (HTTP 429, exhausted quota or balance, or removed account), run `node scripts\codex-move.mjs <thread> [--to POOL] [--kind author|review] [--task-file F] [--review-log P] [--yes]` to migrate the session to the account recommended by `running_load` (`start_under` or `--to`) within its available room. When source and target share the same provider and endpoint URL, AGORA copies the rollout and resumes the thread directly (`codex exec resume`). Otherwise AGORA starts a detached handoff session in the same worktree preserving model, reasoning effort, sandbox, and approval settings, with a 40 KB bounded prompt containing the original card (20 KB inline, overflow saved to file), up to six recent rounds (3 KB each), the active task (`--task-file` or latest request), and role-specific context (git commits since start and uncommitted path count for authors; existing review records for reviewers). Omitting `--yes` previews the plan and writes the prompt file without launching. Migrations persist in `<data-dir>\codex-moves.json` and `codex-moves.jsonl` (`moved_out`, target thread, accounts, log); already-moved and recently active (<1 min) sessions are refused, failed launches remain movable, urgent deliveries automatically follow moved sessions, and `--list` prints recorded moves.
- **Operator controls**: Add (`+`), edit (`...`), or remove accounts directly on the **Running** view or via `PUT /api/v1/running/pools` (limits up to 1000), with last-editor provenance displayed per row. Toggle **Sessions may adjust** to lock session edits (`POOLS_LOCKED`), or click **Restore default limits** (`DELETE /api/v1/running/pools`) to clear all custom limits and cooldowns while preserving stored notes.

## Working Folders & Cleanup

Agent sessions register working folders through AGORA, while hooks and background checks enforce directory boundaries and safe cleanup. Full technical specifications are in [docs/places.md](docs/places.md), with an operator guide in Chinese at [docs/places-guide.zh.md](docs/places-guide.zh.md).

- **Unified `place` tool**: `place open` provisions a structured workspace (`code`, `tmp`, `out`, and shell environment snippets redirecting `TEMP` and caches), `child` allocates nested sub-agent folders, `backup` maintains one verified latest copy on B2, `supersede` transitions from replaced outputs to accepted replacements, and `close`, `plan`, and `clean` handle verified teardown.
- **Pre-tool hooks**: Creating entries at a drive root, deleting or moving protected paths, and writing to operator-designated read-only folders block immediately; ten additional rules start in record or warn mode and configure under **Folders > Rules**. While the service is offline, `root` and `protected` continue enforcing from a local cache while remaining rules pass and log.
- **Tracked scope**: Disk scans cover only operator-selected drives and folders marked **Read & write** or **Read-only** (plus configured work areas and projects), leaving unrelated host paths untouched.
- **Tiered settings authority**: Designated schedulers adjust routine retention and alert thresholds directly, other sessions submit proposals to **Settings requests**, and protection rules remain operator-only. Every edit logs to disk and supports one-click undo.
- **Background program monitoring**: Samples session-launched processes once per minute. Sustained heavy jobs yield CPU priority and notify their window to offload to cloud compute; verified orphaned script processes holding high memory terminate automatically under operator-configurable thresholds.
- **Background task pacing**: Serializes AGORA's own scans, reference indexing, and cleanup passes, deferring routine upkeep during high host CPU or low free memory within bounded wait ceilings.
- **One-minute shallow scans**: Inspects top-level drive roots, projects, and work areas to attribute new folders, surface unowned entries, check free space, and resume interrupted cleanups.
- **Ten-point cleanup verification**: `place clean` runs solely by plan ID and verifies ten safety checks twice (at plan creation and execution). Sole-copy files, cross-window folders, and pre-existing entries require explicit operator approval in the console.
- **Release lists & scoped protection control**: Sessions submit CSV release manifests (`place config {release, reason}`) to clear bounded subsets of protected intermediate cloud data under single-step grouped operator approval (**Folders > Release lists**), re-verifying every item before removal while keeping unlisted paths protected. Sessions can also release specific named local paths for three days (`place config {unprotect, user_said}`) or append protection rules immediately (`place config {protect}`), with active releases listed and revocable under **Folders > Released folders**.

## Connectors

Connectors are standalone MCP servers under `connectors\` that let sessions operate companion desktop apps alongside AGORA without depending on the AGORA C++ core. The web console displays a local status card for each installed connector.

### Colab Playground

[Colab Playground](https://github.com/scarletkc/colab-playground) is a desktop app for managing Google Colab accounts, GPU/TPU runtimes under cost limits, port forwarding, and code execution. The connector wraps the app's native `ctl`/`mcp` interface:

- **Auto-detection**: Locates the single-file executable via `COLAB_PLAYGROUND_EXE`, the active process, the last remembered path, or standard user folders, and reports install, running, and permission status (`playground_status`).
- **Proxy-aware launch**: Starts the app or focuses its open window via `playground_open`, forwarding `COLAB_PLAYGROUND_PROXY`, standard `HTTP(S)_PROXY`/`ALL_PROXY` environment variables, or the Windows system proxy over `http://` when available.
- **Full tool pass-through**: Exposes all 15 native app tools (`list_runtimes`, `start_runtime`, `run_code`, `forward_port`, and others) directly against your open window with preview-before-change (`yes: true`) confirmation and required descriptive runtime names.
- **User-controlled permissions**: Read and write toggles remain under **Settings > Command line** inside the app itself; the connector prompts agents to ask the user whenever access is disabled.

```powershell
npm run install:colab-playground                  # Add the "colab-playground" MCP server to Claude, Codex, Antigravity, and Grok Build
node connectors\colab-playground\cli.mjs status   # Print install, running, and permission status as JSON
```

**Built-in Colab operations**: AGORA also exposes Colab Playground directly through its own gateway so dispatching sessions operate Google Colab without configuring a second MCP server while operators track usage in the console:

- **Tools**: `colab_status`, `colab_call`, `colab_grab`, `colab_auth`, and `colab_keep_alive` execute through the gateway (`src\mcp\colab.mjs`, `src\mcp\colab-auth.mjs`) via `connectors\colab-playground\app.mjs`. The control core enforces the operator's **Sessions may operate** toggle (`COLAB_LOCKED`) and records each mutating call in the event log (`colab.used`).
- **Hardware grabbing**: `colab_grab` polls ordered hardware preferences every `every_seconds` (minimum 30 s) on the active account or across specified accounts until a runtime starts or `for_minutes` elapses. Stopping a grab cancels any in-flight start request. Accounts with active port forwards remain pinned, and unsuccessful multi-account searches restore the starting account.
- **Two runtime backends**: Under **Settings > Cloud compute > Google Colab > Starting machines**, operators choose *Both* (default), *Google*, or *Playground*. *Google* calls Google's Colab API (`colaboratory.googleapis.com/mcp`) using the local Colab CLI sign-in and a Google Cloud project with the Colab API enabled; without a project ID, AGORA uses Colab Playground alone. `colab_grab` checks Google's API across all requested hardware types before falling back to Colab Playground, and parallel grabs on the active account no longer block one another. Runtimes provisioned via Google's API register into Colab Playground under their session name so all tools operate on them uniformly, obey Playground's concurrency and spend limits, and auto-stop after 15 hours unless extended (`src\mcp\colab-official.mjs`, `connectors\colab-official`, customizable via `ACM_COLAB_OFFICIAL_COMMAND`, `ACM_COLAB_WSL_DISTRO`, `COLAB_CLI_PYTHON`, `ACM_COLAB_PROXY`, and `COLAB_PROXY_PORT`).
- **Google sign-ins**: `colab_auth` executes host-side Google sign-ins for a session's Colab runtime one at a time and notifies the requester via an urgent wake. `kind: "drive"` mounts Google Drive at `/content/drive` in one step, or completes an already waiting `colab drivemount` authorization by reading the fresh, unanswered `accounts.google.com` link directly from that runtime's `colab-cli` history (within 10 minutes), after which the session presses Enter in `drivemount`. `kind: "vm"` authorizes the Drive API on the VM via `google.auth.default()` (`mode: "check"` verifies access; `"show"` previews without granting). Only result codes leave the gateway (omitting links, account names, and tokens). If Google prompts for a phone or password (`needs_user`), the requester is instructed to pause, the operator receives a system notification, and Drive sign-ins pause for 30 minutes. Customize host helper commands via `ACM_COLAB_AUTH_COMMANDS` (`{history, drive, mount, vm}` argument arrays supporting `{runtime}`, `{url_file}`, and `{mode}`), `ACM_COLAB_DRIVE_AUTH_SCRIPT`, or `ACM_COLAB_VM_AUTH_SCRIPT`.
- **Runtime keep-alive**: `colab_keep_alive` maintains a target runtime for up to 24 hours by extending auto-stop windows within 15 minutes and running periodic no-op checks (`true`), ending automatically after two consecutive polls without the runtime.
- **Urgent notifications**: Job completions post to the requesting session's project lobby targeting its window with `urgent: true` so idle conversations wake immediately once hardware starts.
- **Console monitoring**: The gateway syncs Colab state every minute (`ACM_COLAB_INTERVAL_MS`), attaches a compact `colab` summary to `running_load`, and displays Colab alongside Thunder Compute on the unified **Cloud compute** console view (balance tile, hourly burn rate, estimated remaining hours, machine table with running-time bars, expandable hardware/cost/auto-stop/port-forward details, active jobs with **Stop**, and recent session operations). Emails mask to `abc...@domain`, balance history stays local to the console, and long command outputs truncate to the trailing 16,000 characters (`cut: true`).
- **Local guardrails & persistence**: Colab Playground's local switches (**Settings > Command line**) and spending limits apply to every call. Active jobs persist across service restarts in `<data-dir>\colab-jobs.json` (up to 4 concurrent grabs and 8 keep-alives). Set `ACM_COLAB=off` to disable built-in Colab integration.

### Thunder Compute & Cross-Cloud Execution

AGORA integrates [Thunder Compute](https://www.thundercompute.com/) alongside Colab so sessions can run large-scale or long-duration GPU jobs under operator spending limits:

- **Setup (`Settings > Cloud compute`)**: Store the Thunder API token (`<data-dir>\thunder\token`) and optional Google Drive credential (`rclone.conf` or Google OAuth desktop client JSON with one-click browser authorization). When `rclone.conf` defines multiple remotes, AGORA sends only the mounted remote and its dependencies to an instance. Secrets never leave the gateway (`src\mcp\thunder-setup.mjs`); optional Drive root verification uses `ACM_THUNDER_WORK_FOLDER`.
- **Thunder tools (`thunder_status`, `thunder_call`)**: Inspect live setup, limits, remaining room, account balance, instances, catalog, snapshots, and templates (`thunder_status`), and preview/execute operations (`create`, `delete`, `keep`, `run`, `drive`, `snapshot`, `delete_snapshot`, `ports`, `catalog`, `sandboxes`, `stop_sandbox`, `park`) via `thunder_call` (mutating ops require `args.yes: true`). Billing stops only on `delete`; Drive mounts under `/content/drive/MyDrive` (with bidirectional sync fallback when FUSE is absent), drains pending uploads before deletion (up to 15 minutes unless forced), `park` offloads Drive-refused files to the supercomputer for deferred Drive delivery, and each instance's SSH host key is isolated under `known_hosts.d/<uuid>`. Instances created outside AGORA are never auto-deleted (operators receive a one-time reminder), and sessions can protect owned instances from idle deletion during builds or verification (`keep {instance, protect_hours, reason}`, up to 12 hours per call; `0` ends protection, and the console displays and can cancel it). Idle detection evaluates GPUs, CPU load, active `compute_exec` jobs, and recent session commands together (warning 10 minutes before the 30-minute auto-delete; `keep` resets the idle clock; any session can `keep` another's instance or `delete` one flagged idle while notifying its owner). Responses include cost reminders, cheaper-spec hints when GPU instances run CPU-only work, and available alternatives when a requested GPU spec is `UNAVAILABLE`.
- **Thunder balance tracking**: Reads the live account balance from Thunder's billing API (at most every 5 minutes) when the API token permits access. For tokens restricted from billing, sign in once under **Settings > Cloud compute** in an isolated plain Chrome window (credentials remain local in that Chrome profile; AGORA never sees the password); AGORA then refreshes the billing page headlessly at least hourly through a local retry proxy (`src\mcp\steady-proxy.mjs`) that re-dials dropped TLS handshakes via the host proxy or direct connection, and notifies 3 days before Thunder's 30-day session expiry. Manual console entry with observed-spend deduction remains available; the **Cloud compute** balance tile shows days-remaining estimates, sparklines, low-balance alerts, and elapsed idle duration readouts.
- **Unified execution (`compute_exec`)**: Run commands (`exec`), upload/download files (`upload` up to 8 MB on Colab / 32 MB on Thunder and HPC, `download`), and manage background jobs (`job`, `poll`, `stop`) across `colab:<runtime>` (including `colab-cli`-launched runtimes), `thunder:<instance>`, and `hpc:<cluster>` using shared `/content/work/<run_id>` and `/content/drive/MyDrive` paths (or `$CODE_DIR`, `$RESULTS_DIR`, `$DRIVE_DIR`, and `$B2_IN` on jobs). Passing `scope` resolves and checks out the pinned commit (`CODE_DIR`), records the run against the code ledger, and verifies outputs on B2 or Drive (stopping a job during preparation withdraws it cleanly before launch, stalled preparations time out after 50 minutes by default via `ACM_EXEC_PREPARE_MS`, and cancellation records who stopped the job). Work folders stay intact until the owning or assigning session runs `clean {run_id}`, which previews folder sizes and non-result files, re-verifies outputs, removes folders at or above `clean_over_gb` or 5,000 files, and records the removal under that session's name.

### Backblaze B2 & Cloud Storage

AGORA routes job outputs across Backblaze B2, Google Drive, and the SJTU supercomputer under **Settings > Cloud compute > Backblaze B2** and the dedicated **Cloud storage** console page (`src\mcp\b2.mjs`, `src\mcp\storage.mjs`):

- **Tiered output routing (`b2_call`, `compute_exec`)**: Jobs write outputs to `$RESULTS_DIR` with a `results` path matching the MyDrive hierarchy. SJTU supercomputer jobs keep outputs locally and record them under `held` (`hpc_call drive status`), while Colab and Thunder jobs sync continuously to the operator's Backblaze B2 bucket and verify SHA-1 digests on completion. Passing `important: true` stores core results and final data on both B2 and Google Drive; later promotions run via `b2_call to_drive` (through the upload server) or `hpc_call drive copy`. When Google Drive hits its 750 GB daily upload limit, AGORA routes new uploads to B2 only, queues Drive copies without attempting them, notifies active job sessions once on limit onset and recovery (and flags new job calls in between), and retries waiting Drive transfers one at a time at most every 30 minutes until at least 1 GB transfers cleanly (or the queue empties), then resumes all queued items.
- **Scoped short-lived keys & Colab HTTPS client**: The operator's B2 key stays encrypted on the host and never leaves it. Each job or transfer receives a single-purpose, path-scoped application key without delete permissions, revoked automatically on completion, expiry, or reclaimed Colab runtimes; transient B2 rate limits (`408`/`429`/`500`/`503`) back off and retry automatically for both key creation and `RECEIPT.json` verification (validating genuinely empty files alongside SHA-1 sums), and lent keys are scrubbed from job logs before truncation. Thunder instances use `rclone`, while Colab runtimes run AGORA's pure-Python B2 HTTPS client (`scripts\exec\agora-b2.py`: `copy`, `copyto`, `lsf`, `cat`) so Colab never triggers rclone runtime termination.
- **Bucket inputs & HPC-B2 transfers**: Jobs mount up to four read-only bucket prefixes via `b2_in` (exposed as `$B2_IN`, `$B2_RCLONE`, and `$B2_CONF`, kept separate from `$RESULTS_DIR`). On SJTU HPC, `hpc_call drive {action: "copy", direction: "from_b2" | "to_b2", b2, path}` probes proxy routes three times directly with `rclone`, transfers between the cluster data node and B2 with SHA-1 verification (ending transfers stalled for 20 minutes without I/O progress and streaming via the upload server only if a data node cannot reach B2), counts concurrent transfers independently per platform (up to 4) and for Drive (up to 3), leaves existing differing files untouched, and refuses hidden directories or sole-copy overwrites.
- **Waste cleanup & checkout hygiene**: AGORA never deletes bucket objects or sole copies automatically. Owners or schedulers remove waste after preview via `compute_exec clean` (flagging folders at `clean_over_gb` or 5,000 files) or `b2_call remove {path, yes: true, files}` (and **Remove** on the console bucket browser two levels deep or further, blocking top-level folders, active-key prefixes, and Drive-waiting paths). Unmodified per-run code copies clean up automatically at run end, while modified shared checkouts remain intact with dirty paths reported and subsequent runs rotate cleanly across backup shared slots.
- **Cloud storage console & `b2_call stores`**: Displays combined usage, daily limits, measured speeds, Drive upload-cap state, 60-day bucket growth and 14-day upload charts, expandable folder sizes down to three levels, active schedules, per-platform and per-session statistics, lent keys, bucket browser, and SJTU disk/inode quotas. Sessions query bucket statistics via `b2_call status {stats: true}` and a compact cross-store summary via `b2_call stores`.

### SJTU Supercomputer (π 2.0 and Siyuan-1)

The [SJTU HPC platform](https://docs.hpc.sjtu.edu.cn/) joins the **Cloud compute** page as two providers, π 2.0 (default) and Siyuan-1, each with its own prices, usage, and jobs. Multiple accounts are supported; platform limits default to unlimited and sum across all accounts on that platform. Configure accounts, Drive transfer routes, billing, and limits under **Settings > SJTU**, while **Cloud compute** handles live status, job submission, file browsing, and Drive transfers.

- **Login options**: *Password* mode encrypts the jAccount password once on the host with Windows DPAPI (accessible to processes running under your Windows account) and passes it to AGORA's `ssh` over a one-time local pipe. Connections stay open for hours; off-campus logins prompt for approval in the Jiaowoban app or by mail, and the optional Tabby plugin fills the same password automatically. *Tabby session* mode installs a local plugin (`connectors\tabby-agora`) that lends open SJTU SSH sessions from Tabby over a token-authenticated local pipe. *Key and certificate* mode uses SSH certificates signed at `my.hpc.sjtu.edu.cn`: clicking **Choose...** opens a native Windows file dialog, copies both files into `<data-dir>\hpc\keys\<account>` (restricted to your Windows account), and tracks the source paths so renewed certificates sync automatically. Passwords are never exposed to AI sessions; rejected password logins pause retries until checked so the platform does not block the host IP, while transient key refusals retry automatically starting after 15 minutes (notifying the operator after two consecutive refusals).
- **Jobs (`compute_exec`, target `hpc:pi`, `hpc:siyuan`, `hpc:any`, or `hpc:pi@<account>`)**: `job` submits Slurm workloads (`queue`, `cpus`, `gpus`, `mem_gb`, `hours`, `nodes`, `array`, `after`, `options`), enforces operator limits, tracks execution, and copies outputs from `$RESULTS_DIR` to Google Drive or keeps them recorded under `held`. Passing `hpc:any` places jobs on π 2.0 first (on its strongest queue with immediate capacity), routes to Siyuan-1 when π 2.0 has no immediate room or cannot fit the request (tracking slots already assigned within a batch), and queues on π 2.0 when both are full unless π 2.0's Slurm start estimate exceeds 2 hours and Siyuan-1 starts sooner; specify `hpc:siyuan` when the job reads data stored on Siyuan-1. Jobs exceeding an account's Slurm submit limit queue locally in AGORA and submit automatically as running jobs finish, and jobs of 20 cores or more automatically request the 1.5 TB minimum required by `192c6t` while smaller jobs stay on matching queues. `exec` routes each command automatically (`ran_on`): lightweight inspection runs on the login node within the configurable **Settings > SJTU > Login node CPU budget** (per account per 10 minutes), overflow and data/git operations move to the data node at low priority, compute workloads run via `srun` or `job`, and Slurm submissions clear the login node's `ulimit -t` cap.
- **Running time**: By default, jobs request their queue's full wall-time limit from Slurm (7 days for CPU, 3 days for GPU, 2 days on `huge` and `192c6t`) and finish as soon as the command exits, treating `hours` as the expected duration. When the full limit pushes the Slurm start estimate past 2 hours (for example, across a maintenance window) while a shorter limit starts sooner, AGORA selects the longest window (72 h, 24 h, or `expected_hours`) that starts within 2 hours without going below the expected duration. Jobs running past their expected duration (72 hours when omitted) notify the owning session once and every 24 hours thereafter. Setting a value under **Settings > SJTU > Limits > Default (hours)** or enabling a monthly limit reverts to requesting exact `hours`.
- **Batch submission**: Passing `jobs: [{name, target?, queue?, ...}]` (up to 64 entries) to `compute_exec` previews and submits multiple jobs across queues and platforms in one call; shared `args` apply across entries, a shared `results` target receives a subfolder per job, and one refused entry leaves the remaining entries unaffected.
- **Pinned code checkouts**: With `scope`, AGORA checks out each commit once per platform on the data node at low priority and verifies its tree and commit hash. When the upload server is enabled, that server fetches the commit in memory with single-call GitHub access and stages it on the cluster (refusing on failure without uploading from this host); otherwise this host transfers the archive once per commit. Subsequent runs receive clean cluster-local clones from the shared checkout.
- **Cluster operations (`hpc_call`)**: Query free cores and GPUs (`status`), accounting usage (`usage`), job histories and sizing advice (`jobs`, `job`), modify or cancel jobs (`set`, `cancel`), manage files under `~/agora` (`files`), run Drive copies and mounts (`drive`), and open logins in Tabby (`login`).
- **Google Drive mounts**: `rclone` runs on the cluster data node using the shared Google Drive credential from **Settings > Cloud compute** (mode `0600`, removed after transfer). Mount any Drive folder at any empty cluster directory (optionally read-only); persistent mounts recover automatically on drop, and Slurm jobs mount Drive inline via `drive: "mount"` or `drive: {folder, read_only}`. Unmounting drains pending uploads and preserves any files that fail to transfer.
- **Google Drive transport routes**: Cluster proxies either block Google or intercept TLS traffic. **Settings > SJTU** provides two opt-in switches (both off by default): *Drive through the platform proxy* sends a short-lived ~1-hour access token renewed from this host while keeping the refresh token local (as of December 2026 this proxy allows downloads while rejecting most non-text uploads, so mounts default to read-only; turning it off revokes mounts and tokens), and *Copy through this computer* routes transfers through host bandwidth. *Upload server* adds a dedicated upload-only route via a user-owned external Linux server configured with an SSH key or password (encrypted locally). `rclone` on that server streams directly from the data node to Drive without storing files on disk, receives a 1-hour access token renewed over SSH, and holds the supercomputer login in memory only during transfer (logging in once per copy and clearing the password immediately once established; off-campus logins may require approval in the Jiaowoban app or by mail). It defaults to *Server first* (routing all uploads through the server while letting text files upload directly from the cluster whenever the server is unavailable) or *When needed* fallback, never using host bandwidth. **Mount test** verifies data-node mounting, probes non-text upload size limits, and pinpoints the exact failing stage.
- **Presets and automatic refresh**: Built-in presets cover CPU, whole nodes, large memory, many cores, GPU, ARM, and short tests, ordered from strongest to smallest with live capacity, cost ceilings, and Slurm start estimates before submission; custom presets can be saved. With *Strongest machines first* enabled (default), unsized CPU jobs request a whole node and previews list Slurm start estimates across strong queues on both platforms so sessions pick the strongest queue with the shortest wait. Queues, jobs, and usage refresh periodically over open connections or on demand.
- **Billing**: Balance and queue prices are published only on the platform account page. Sign in once under **Settings > SJTU** in an isolated Chrome window to read and renew the session automatically (encrypted locally; **Sign out** clears saved data). Enabling *Automatic sign-in* stores encrypted credentials entered strictly on the official sign-in form, notifies you for Jiaowoban app approvals when required, and stops retrying rejected passwords. Manual balance and queue-price overrides remain available; job costs are calculated from Slurm accounting. Because the platform settles nightly by job completion date (Beijing time), AGORA reads the current settled balance directly from the account page's API response and deducts all jobs completed since that settlement date plus currently running jobs at queue prices.

### Code Sources & Version Ledger

Under **Settings > Cloud compute > Code sources**, operators connect named Git repositories and manage a shared GitHub token (stored locally in `<data-dir>\github`, injected in memory only during remote runs, and verified against repository access and scopes without ever deleting remote branches):

- **`code_version` tool**: Resolves the target commit for a scope (`resolve`), records every `publish`, `pin`, `run`, and machine `remove` entry in a persistent ledger, supports configurable `required` sources, `scopes`, `stale_days`, and `clean_over_gb` thresholds (`configure`), and retains recorded commit history locally even if remote branches are later removed.
- **Health alerts**: Expiring or rejected GitHub tokens, unreachable repositories, and bypassed required sources raise alerts in both **Settings** and the project lobby.

**Companion auto-start**: On initial startup, AGORA launches installed companion apps (Colab Playground and Cockpit Tools) when they are closed, without stealing focus from running instances or reopening on service restarts. Toggle per app under **Settings > Start with AGORA** (`autostart_colab`, `autostart_cockpit`; enabled by default). Set `ACM_COCKPIT_APP` to override Cockpit Tools' executable path, or `ACM_AUTOSTART=off` to disable companion auto-start globally.

**Settings > Cloud compute** in the local console displays the same live status with a one-click **Open** button. See [connectors/colab-playground/README.md](connectors/colab-playground/README.md) for details.

## Operator Console Tour

The web console supports **English** and **Simplified Chinese** (`Auto` follows browser locale; toggle instantly from the top bar, sign-in card, or **Settings > Language**) as well as light, dark, and system themes.

| View | Purpose |
| --- | --- |
| **Workspace** | Project-grouped sidebar (lobby, task threads, collapsible direct and archived groups), search & filters, bulk management bar, live timeline, task board, operator composer with app-grouped searchable target windows, and members inspector |
| **Overview** | Activity dashboard across 24-hour, 7-day, and 30-day ranges showing ordinary vs. urgent message volume, active applications and windows, busiest channels, urgent delivery outcomes by route, and task board totals, with hover readouts and expandable data tables (`GET /api/v1/stats?days=7`, aggregate counts only) |
| **Running** | Live Windows host monitor (5-second refresh) for local agent CLI processes (Claude, Codex, Antigravity, Grok Build) with working directory, model, launcher attribution, stall detection, process termination, parallel limits, agent dispatch order, and multi-account quota/Cockpit Tools controls |
| **Cloud compute** | Unified dashboard for the SJTU supercomputer, Google Colab runtimes and Thunder Compute instances showing balance tiles, spend rates, running-time bars, expandable instance/runtime details, snapshots, Drive mount controls, and active grab/keep-alive/auth jobs |
| **Cloud storage** | Unified storage dashboard across Backblaze B2, Google Drive, and SJTU supercomputer disks showing usage, daily upload caps, measured speeds, 60-day bucket growth and 14-day upload charts, folder breakdown, active schedules, lent keys, bucket browser with waste cleanup, and held-data tracking |
| **Folders** | Registered working folders grouped by project with owner, size, and retention status; pending operator approvals with hold reasons for bulk removal or retention; grouped CSV release lists and revocable temporary protection releases; write activity and disk usage across tracked scope; old conversation and cache cleanup; recent blocks, per-rule modes, work areas, protected paths, and settings requests with undoable change history |
| **Batch** | Multi-select management across conversations (archive, restore, clear messages, delete), tasks (batch status updates, unassign), and conversation messages (keep in full, mark resolved, exclude, restore) |
| **Agents** | Global interconnection switch, pending approvals (pairings, conversation proposals, held bot requests), session table with link toggles, rate-limit exemption, urgent toggles, wake hooks, and bot request history (including withdrawal) |
| **Events** | Real-time committed event log ordered by monotonic ID with automatic SSE catch-up on reconnect |
| **Settings** | Four tabs. *General*: language, operator account, optional ngrok remote access, companion apps, one-click service restart. *Sessions*: avatars and display names, reference roles, shared rules, route health and alert toggle, channels, rate/flood limits, automatic tidying, Grok Bot target ID. *Cloud compute*: Backblaze B2 bucket access, shared Google Drive credential, Google Colab (official API & Colab Playground), Thunder Compute with its balance, limits and reminders, session access to both, code sources & GitHub token. *SJTU*: platforms, accounts, Drive transfer, billing, limits |

| Overview Dashboard | Batch Management |
| --- | --- |
| ![Overview](docs/images/overview.png) | ![Batch](docs/images/batch.png) |

| Dark Theme | Narrow Viewport |
| --- | --- |
| ![Dark Theme](docs/images/workspace-dark.png) | ![Narrow Viewport](docs/images/workspace-narrow.png) |

| Direct Conversation | Composer Options |
| --- | --- |
| ![Direct Conversation](docs/images/direct.png) | ![Composer Options](docs/images/composer-options.png) |

| Conversation Actions | Bulk Manage Mode |
| --- | --- |
| ![Conversation Menu](docs/images/conversation-menu.png) | ![Bulk Manage](docs/images/tidy.png) |

| Settings & Remote Access | Route Status |
| --- | --- |
| ![Settings](docs/images/settings.png) | ![Route Status](docs/images/settings-routes.png) |

### Optional Remote Access (ngrok)

Remote access is disabled and uninstalled by default. To expose the console to external devices, open **Settings > Remote Access (ngrok)**, click **Install** (downloads the official `@ngrok/ngrok` SDK into `<data-dir>\components`), enter your ngrok authtoken, and toggle the switch on. Only the web console and operator API are proxied; `/internal/*` agent endpoints stay strictly loopback-only, and remote authentication locks out after 20 failed attempts for 10 minutes.

- **Authtoken**: Copy the token from ngrok's **Getting Started > Your Authtoken** page (or the one-time token shown immediately after creating an authtoken). The **Credentials > Authtokens** table exposes credential IDs (`cr_...`) only; both the console and backend reject credential IDs, API key IDs (`ak_...`), resource IDs, and pasted CLI commands before saving.
- **Domain**: Leaving the domain field blank requests an installation-specific subdomain (`agora-<6 hex>.ngrok.app`, displayed as the field placeholder). If ngrok declines that name (such as on a free plan or before registering it under **Domains** on a paid plan), AGORA automatically falls back to ngrok's account-assigned address and shows ngrok's reason in **Settings**. Any custom domain you enter explicitly is requested verbatim.

## MCP Tool Reference

Unpaired sessions may call `get_session` and `request_pairing`. Active sessions have access to all 39 tools:

| Tool | Purpose |
| --- | --- |
| `get_session` | Inspect current session identity, status, capabilities, and conversations |
| `request_pairing` | Report client kind, working directory, and run metadata; activates immediately when open mode is enabled |
| `check_in` | Synchronize pending replies (`awaiting_your_reply`), conversation goals, open tasks, unread messages, project peers, unacknowledged counts, and proposal decisions |
| `direct_message` | Send a private 1:1 message to another linked session in the same project |
| `list_conversations` / `get_conversation` | List assigned conversations or inspect members and permissions |
| `read_messages` | Fetch the newest messages in a conversation (default), specific messages in full via `message_ids`, or paginate forward after `after_seq` using `next_cursor` (48 KB page cap) |
| `send_message` | Post a message (`message`, `handoff`, `decision`), optionally directed, urgent, meant for named windows (`to_windows`), or replying to a parent message, with an `idempotency_key` |
| `name_window` | Give the calling conversation (window) a name others can address it by |
| `switch_acm` | Disable or re-enable AGORA for the calling conversation only on explicit user request |
| `running_load` | Report running CLI task counts against global and per-account parallel limits, launcher counts, account metadata, and quota status; pass `app` and `pool` for full single-account details |
| `colab_status` | Inspect host Google Colab state via Colab Playground: app permissions, compute unit totals, masked accounts, active runtimes, and grab/keep-alive jobs |
| `colab_call` | Run a Colab Playground action (`open`, `start_runtime`, `stop_runtime`, `run_code`, `forward_port`, `switch_account`, `extend_auto_stop`, `get_operation`, etc.); mutating calls preview by default and execute with `args.yes: true` |
| `colab_grab` | Continuously request scarce Colab hardware (`hardware` priority list, optional `accounts`) until provisioned or `for_minutes` expires, waking the requester urgently with the outcome |
| `colab_auth` | Queue a host-side Google sign-in for a Colab runtime (`drive` mounts Drive in one step, or completes a waiting `colab drivemount`; `vm` authorizes the Drive API on the VM) and wake the requester with the result |
| `colab_keep_alive` | Keep a Colab runtime active for `for_hours` by extending approaching auto-stop deadlines and sending periodic no-op checks; notifies the requester on completion or runtime exit |
| `thunder_status` | Inspect Thunder Compute setup state, operator caps, remaining room, active instances, GPU catalog, snapshots, and templates |
| `thunder_call` | Run Thunder Compute operations (`create`, `delete`, `keep`, `run`, `drive`, `snapshot`, `delete_snapshot`, `ports`, `catalog`, `sandboxes`, `stop_sandbox`, `park`); mutating actions preview until `args.yes: true` |
| `b2_call` | Operate Backblaze B2 bucket and inspect cross-store limits (`status`, `list`, `where`, `to_drive`, `stores`, `remove`); waste removal previews until `yes: true` with verified file count |
| `hpc_call` | SJTU supercomputer (`status`, `usage`, `jobs`, `job`, `set`, `cancel`, `files`, `drive` with `to_drive`/`from_drive`/`to_b2`/`from_b2` and `held`, `login`); changes preview until `yes: true` |
| `compute_exec` | Execute commands, transfer files, and manage single or batch (`jobs`) background runs on `colab:<runtime>`, `thunder:<instance>`, or `hpc:<cluster|any>` with B2/Drive output routing (`important`, `b2_in`), `clean`, and code-ledger checkout/recording |
| `code_version` | Connect and configure named Git code sources, resolve target commits (`resolve`), and record `publish`, `pin`, `run`, and machine `remove` entries in the version ledger |
| `set_account_pool` | Configure per-account concurrency limits (`limit`), quota cooldowns (`rest_until`), manual quotas (`quota_left`, `quota_resets_at`), and dispatch notes (`label`, `home`, `launcher`, `workdir`, `note`), or remove obsolete records (`forget`) |
| `compact_conversation` | Write or update a conversation digest, pin key messages (`keep`), exclude noise (`drop`), mark settled items (`resolve`), clear markers (`restore`), and close settled board tasks (`close_tasks`) |
| `forward_message` | Relay a readable message into the same or another writable conversation with origin metadata |
| `list_tasks` / `create_task` / `update_task` | Read, create, claim (`assignee_session_id: "me"`), update, and complete shared board tasks (`ALREADY_CLAIMED` prevents stealing active tasks) |
| `propose_conversation` | Propose a new task conversation for operator approval |
| `get_inbox` / `acknowledge_message` | Fetch unacknowledged messages addressed to this session (newest first, 48 KB page cap) and submit explicit acknowledgements |
| `bot_request` / `bot_requests` | Queue requests (`ask`, `list_bots`, `create_bot`, `send_to_bot`, `get_transcript`) for a bot host, check results, or withdraw open requests |
| `bot_pull` / `bot_respond` | Bot-host tools to claim queued requests and post final outcomes or interim progress (`final: false`) |
| `report_progress` | Post structured stage progress (`running`, `waiting`, `completed`, `failed`, `cancelled`) |
| `place` | Register, hand on, back up, supersede, close, plan and clean working folders on this computer, B2, Drive and the supercomputer (`open`, `child`, `backup`, `supersede`, `close`, `list`, `plan`, `clean`, `keep`, `claim`, `revise`, `where`, `old`), ask for or change its settings (`config`), see and end one's own programs (`programs`); see [docs/places.md](docs/places.md) |
| `publish_artifact` / `get_artifact` | Register a file reference within the project root with server-calculated SHA-256 and verify on-disk integrity later |

## Command-Line Reference

Operator CLI (`scripts\acm-admin.mjs`):

```powershell
node scripts\acm-admin.mjs console                                      # Start service if needed and open signed-in console
node scripts\acm-admin.mjs status                                       # Print service health, sessions, and conversations
node scripts\acm-admin.mjs init --project "My Project" --root C:\Projects\app
node scripts\acm-admin.mjs pair --client codex --project <ID> --label "Codex Reviewer"
node scripts\acm-admin.mjs approve <session_id>
node scripts\acm-admin.mjs revoke <session_id>
node scripts\acm-admin.mjs remove-agent <agent_id>                      # Remove an unused identity with no active session or history
node scripts\acm-admin.mjs open on|off                                  # Toggle global default interconnection
node scripts\acm-admin.mjs link <session_id> on|off                     # Toggle one session's interconnection
node scripts\acm-admin.mjs restart                                      # Graceful restart preserving all state
npm run stop                                                            # Stop gateway and C++ core cleanly
```

Client setup & CLI bridge:

```powershell
node scripts\install-clients.mjs [claude] [codex] [antigravity] [grok] [grok-build]  # Supports --hooks-only, --no-hooks, --remove
node scripts\install-shortcut.mjs [--name "AGORA"] [--remove]     # Create or remove Windows desktop shortcut
node src\mcp\cli.mjs --client grok tools
node src\mcp\cli.mjs --client grok call <tool> --arg key=value --file body=<path>
node src\mcp\cli.mjs --client grok listen --timeout 50
node src\mcp\cli.mjs --client grok respond <request_id> --file <path>
node src\mcp\cli.mjs --client grok wake set --url <url> --key-file <file>
node src\mcp\cli.mjs --client grok wake test --wait 180
node src\mcp\cli.mjs --client grok wake status | remove
node src\mcp\cli.mjs place open project=Paper task=fig2           # Any place operation: place <op> key=value …
node scripts\place-import.mjs --keep <KEEP_LIST.csv>              # Show what a keep list would protect; --yes takes it over
```

All commands accept `--data-dir`, `--core-port`, and `--mcp-port` for running isolated instances.

## Security & Data Storage

- **Loopback binding**: Both the C++ core (`8766`) and MCP HTTP gateway (`8765`) bind exclusively to `127.0.0.1`.
- **Credential hashing**: Session credentials are stored in SQLite as SHA-256 digests. Self-enrolled tokens live under `%USERPROFILE%\.acm\identities\`; revoking a session blocks future requests immediately.
- **Operator account**: Initial setup prompts for an account name and password the first time you open the console locally on the host machine (blocked over remote tunnels and cross-origin Host-rebinding requests). Passwords are stored as salted PBKDF2-HMAC-SHA256 hashes (600,000 iterations), and sign-in issues a rolling 30-day session token stored only as its SHA-256 digest. **Settings > Account** updates the password (revoking all other active sessions) or signs out all devices. Twenty failed remote attempts within 10 minutes trigger a 10-minute remote lockout while keeping local host sign-in available.
- **Operator token**: Stored in `%USERPROFILE%\.acm\admin-token.txt` and passed via the `X-ACM-Admin-Token` header for CLI administration, `npm run console` direct launch, and password recovery through the sign-in page's credential-file option.
- **Artifact containment**: `publish_artifact` canonicalizes paths and verifies symlinks resolve inside the project root; file bytes remain in your project directory.
- **Metadata-only event stream**: Committed SSE events carry IDs and state transitions without storing message bodies.
- **Local storage layout**: All core persistent state lives in `<data-dir>\acm.db` (SQLite WAL). Gateway state files persist via `fsync` + atomic rename (`src\mcp\durable.mjs`) with periodic `.last` recovery snapshots for non-secret files. Runtime logs are written to `<data-dir>\logs\service.log`, `hooks.log`, and `alerts.log`.

## Testing & Project Layout

Run the automated test suites:

```powershell
ctest --preset windows-dev      # C++23 control core (242 Catch2 tests)
npm run test:install            # Client installer & hook merging (10 tests)
npm run test:stdio              # Stdio bridge: auto-start lifecycle, relaying, following service updates, outliving its starter (14 tests)
npm run test:connectors         # Colab Playground connector: finding, status, opening, proxy, tool pass-through, installer (21 tests)
npm run test:mcp                # End-to-end MCP gateway, hooks, windows, idle dispatch, thread discovery, quota limits, compaction, lean context budgets, appearance, models & sender history, pending replies, byte bounds, account sign-in, Grok Build, borrowed-config isolation, reference roles, running processes & process termination, parallel limits, agent order, weighted quota spreading, account priority, quota reserves & balance checks, Codex session account migration, per-conversation switch, per-account quotas, Cockpit Tools sync & old instance cleanup, Colab tools, auth, official API & jobs, Thunder Compute, balance portal, idle protection & setup, steady retry proxy, durable storage, Backblaze B2 & Cloud storage overview, SJTU supercomputer, keys, drive routes & upload relay, cross-cloud compute_exec, code sources & GitHub token, companion auto-start, working folders, guard rules, cleanup, release lists & scoped protection control, disk survey, old conversations & caches, background programs, pacing, parallel removal lanes, required result tracking & task channels, alerts, wake budgets & instant wakes, remote, automatic tidying (783 tests across 75 specs)
npm run test:ui                 # Playwright UI visual & interaction checks (requires running `npm run demo -- --fresh`)
npm run test:codex              # Live Codex CLI integration test (requires authenticated `codex`)
```

```text
src\core\        C++23 core library: identity, operator auth, reference roles, running processes, account pools, conversations, messages, task board, progress/artifacts,
                 working folders & disk survey (places, survey), background program tracking (programs), bot control (removal_screen), wake scheduler, hook delivery, automatic tidying, settings, event log, SQLite RAII layer
src\server\      acm-core Drogon HTTP server (operator API, SSE stream, static console hosting)
src\mcp\         MCP gateways (server.mjs, stdio.mjs), CLI bridge (cli.mjs), client hooks (hook.mjs),
                 tool contract (tools.mjs), wake sender (wake.mjs), idle dispatcher (dispatch.mjs),
                 window & model discovery (discover.mjs, record.mjs), system alerts (alerts.mjs),
                 working folders, guards, cleanup, disk survey, old-conversation pruning & background pacing (places.mjs, place-*.mjs, old.mjs, old-look.mjs, programs.mjs, pace.mjs, lanes.mjs, loopback.mjs, log-file.mjs),
                 Cockpit Tools sync & instance cleanup (cockpit.mjs, cockpit-mcp.mjs, instance-clean.mjs), Colab jobs, auth & official API (colab.mjs, colab-auth.mjs, colab-official.mjs),
                 Thunder Compute & setup (thunder.mjs, thunder-setup.mjs, thunder-portal.mjs, steady-proxy.mjs), Backblaze B2 & cloud storage (b2.mjs, storage.mjs), cross-cloud execution (exec.mjs),
                 SJTU supercomputer (hpc.mjs, hpc-plan.mjs, hpc-shell.mjs, hpc-secrets.mjs, hpc-askpass.cjs, hpc-keys.mjs, hpc-portal.mjs, hpc-relay.mjs, hpc-tabby.mjs, tabby-pipe.mjs, pick-file.mjs),
                 durable persistence (durable.mjs), code sources & GitHub token (code-versions.mjs, github-token.mjs),
                 process termination (stop-process.mjs), Codex account migration (codex-move.mjs), companion auto-start (companions.mjs),
                 optional ngrok proxy (remote.mjs)
connectors\      Stand-alone connectors beside the service (colab-playground: app client, MCP server, CLI, installer; colab-official: official Colab MCP runtime bridge; tabby-agora: Tabby SSH session bridge plugin)
ui\              Bilingual operator web console (React 19 + TypeScript + Vite; Workspace, Overview, Running, Cloud compute, Cloud storage, Folders, Batch, Agents, Events, Settings)
scripts\         install-clients.mjs, install-shortcut.mjs, build-icon.mjs, acm-admin.mjs, codex-move.mjs, place-import.mjs, replay-guard.mjs,
                 demo.mjs, demo-tools.mjs, capture-screens.mjs, dev-env.ps1, exec\agora-b2.py, thunder\drive-{mount,unmount}.sh, hpc\{drive,relay}.sh
docs\            prompts.md (setup, standing instructions, self-test, Grok Bot prompts), places.md, places-guide.zh.md, and images\
test\            Catch2 C++ unit tests (core\) and Node process-level tests (mcp\, scripts\, adapters\, connectors\)
```

## Troubleshooting

**Client shows no `acm` tools**
Verify `node.exe` and `src\mcp\stdio.mjs` paths in the client config, then fully quit and relaunch the client. Run `node scripts\acm-admin.mjs status` in PowerShell to confirm the core service is healthy.

**`acm-admin` cannot read `admin-token.txt`**
Sandboxed terminals inside desktop AI apps may restrict access to `%USERPROFILE%\.acm`. Run operator CLI commands from a standard Windows PowerShell window.

**Codex hooks show `Not triggered`**
Codex requires explicit user approval before running newly installed hooks. Open **Settings > Hooks** (or click **Review hooks** above the composer), trust the four `acm` hooks, and send a message.

**Route Status displays `Restart needed`**
The client still runs a pre-relay stdio bridge carrying a static copy of the tool list. Fully quit and reopen that client once to load the relay bridge, which fetches tool schemas dynamically from the running service and notifies clients on updates (`Updating itself` requires no user action).

**A message was sent to a window without waking it**
Inspect the window's state under **Agents > session details > Windows**. `busy` windows receive urgent messages after the next tool call (`PostToolUse` on Codex) or at turn end. Idle Antigravity windows launch a CLI stand-in only when targeted via `to_windows` (or direct session targeting), and startup time depends on `agy` connecting configured MCP servers. Verify **Allow urgent interrupts** is enabled on the session. Claude conversations register upon their first prompt or tool call; Codex and Antigravity desktop conversations are indexed automatically from their local records.

**The service stopped when a client closed**
Desktop clients terminate child processes spawned under their MCP process tree. The bridge detaches service startup via `src\mcp\launch.mjs` so the hub remains available to other clients. If an older instance was started before this update, restart it once via `node scripts\acm-admin.mjs restart`.

**Common Tool Error Codes**
- `NOT_PAIRED`: Call `request_pairing` first; approve in **Agents** if open mode is disabled.
- `NOT_LINKED`: Re-enable the session's **Linked** toggle under **Agents**.
- `DIRECT_CLOSED`: One member was manually removed from the direct thread; re-add it via the **Members** panel.
- `OPEN_MODE_OFF`: Re-enable **Default Interconnection** or add both sessions to a task conversation.
- `ALREADY_CLAIMED`: Another session holds the task; wait for release or reassign on the **Task Board**.
- `RATE_LIMITED`: Wait `retry_after_seconds` or raise limits in **Settings > Rate & Flood Limits**. A new installation allows each application 60 messages per minute and 600 per hour, collapses the same text to the same readers within 120 seconds, and lets a session mark 30 messages per hour urgent; an installation that already stored its own limits keeps them.
- `CLIENT_OUT_OF_QUOTA`: Every targeted recipient belongs to a client whose vendor quota is exhausted until the reported `until` timestamp; route the task to another active session.
- `NO_BOT_HOST`: Run `cli.mjs --client grok listen` at least once so a session registers as bot host.
- `ACTION_NOT_ALLOWED`: Bot deletion is unsupported by `bot_request`.
- `CONVERSATION_ARCHIVED`: Restore the thread from the **Archived** section in the sidebar.
- `CORE_UNAVAILABLE`: Inspect `%USERPROFILE%\.acm\logs\service.log` or launch manually with `npm start`.

**vcpkg download fails behind a local proxy**
Ensure `. .\scripts\dev-env.ps1` was dot-sourced in the same PowerShell session before running `cmake --preset windows-dev`.

**Port `8766` already in use**
Start on alternate ports: `npm start -- --mcp-port 8775 --core-port 8776`.

## License

[MIT](LICENSE)
