# `acp-agy` Design Specification

**Date:** 2026-12-04  
**Status:** Ready for Approval  
**Scope:** Project — full rebuild of the `codex-panel` baseline into an Antigravity-native, multi-agent ACP side-pane and sidebar plugin.

---

## 1. Intent & Why

The community `antigravity-add-model` patch (`../antigravity-add-model`) lets you wire external API keys and local endpoints into Antigravity's model picker, but it cannot use OAuth/subscription-backed coding agents like Claude Code (Claude Pro/Max) or ChatGPT/Codex CLI logins. The existing `codex-panel` plugin (currently copied into this repository as the starting baseline) proved that an unpatched Antigravity MCP App side pane can bridge a local authenticated CLI, but it falls short in four ways:

1. **Crude, non-native UX:** Stacked HTML `<select>` rows, a raw `cwd:` text input, clunky bordered action buttons, and a monolithic 1,212-line vanilla DOM script (`client.ts`) make it feel bolted on rather than part of Antigravity.
2. **Locked to one protocol & provider:** Hardwired to `codex app-server --stdio`, unable to run Claude Code, OpenCode, or other ACP-compliant agents.
3. **Manual working directory:** Opening the side pane from Antigravity's `+` menu passes `{}` to the entrypoint tool, leaving the user to manually type or paste the repo path.
4. **One-way collaboration:** The user can push text to Gemini, but Gemini cannot delegate tasks to or inspect the ACP agent pane.

`acp-agy` solves all four by replacing `codex-panel` with a polished, Antigravity-native MCP App plugin speaking the standard **Agent Client Protocol (ACP)**, automatically anchored to the active Antigravity conversation's working directory and working bidirectionally alongside Gemini.

---

## 2. Goals, Non-Goals, and Anti-Goals

### Goals
- **Native Antigravity look and feel (Option A — Native Antigravity Mirror):** Minimal single-line header, Antigravity-style collapsible thought/step/tool cards, hover-only handoff actions, floating bottom composer with inline Agent / Model / Mode pills, `@file` mentions, `/` slash commands, inline diffs, and strict inheritance of Antigravity's host theme tokens (light and dark).
- **Automatic working-directory sync:** Stay anchored to the active Antigravity conversation's `cwd` automatically—even when launched from the side-pane `+` menu with `{}`—via a lightweight plugin `hooks.json`, while allowing manual override when needed.
- **Unified multi-agent ACP hub:** Support Claude Code (`@agentclientprotocol/claude-agent-acp`), Codex (`@agentclientprotocol/codex-acp`), OpenCode (`opencode acp`), and user-configured custom ACP agents through one `@agentclientprotocol/sdk` client implementation, reusing the user's existing local CLI OAuth logins.
- **Unified session experience:** One clean pane where the user picks the agent/model/mode in the composer and switches past sessions for the current workspace from a compact top-bar popover.
- **Bidirectional Gemini collaboration:**
  - User → Gemini: one-click `Send to Gemini`, `Attach` to next message, and clickable file chips opening Antigravity's side-pane file viewer.
  - Gemini → ACP: model-visible MCP tools allowing Gemini to open the pane, list available ACP agents/models, delegate tasks (including edits) to an ACP agent while execution streams live in the side pane, and read session transcripts.
- **Persistent, frictionless mode & permissions:** Fresh installs start in `Ask` mode; whichever mode the user selects (`Ask`, `Auto`, `Plan`, etc.) persists globally across sessions, conversations, and restarts, and both direct user prompts and Gemini delegations inherit that active mode. Inline approval cards appear whenever the active mode requests permission.

### Non-Goals
- Replacing the `antigravity-add-model` patch/gateway or proxying raw provider API keys.
- Automatic, continuous mirroring of full Gemini transcripts into ACP sessions (creates noise and excessive token consumption; cross-agent sharing is explicit via user actions or Gemini delegation tools).
- Multi-tab split-agent layouts inside the side pane (unified single-pane session list was explicitly chosen).
- Maintaining backward compatibility with `codex-panel`'s legacy `codex app-server` protocol alongside ACP.

### Anti-Goals (Failure Conditions)
- **Bolted-on utility look:** Stacked form dropdowns, raw exposed `cwd:` inputs, un-themed colors, or noisy per-message button rows.
- **Silent state loss on iframe reload:** Antigravity destroys/reloads MCP App iframes without sending `ui/resource-teardown`, and iframe browser storage (`localStorage`/`IndexedDB`) is ephemeral. Losing active sessions, prefs, or streaming state on reload is a failure.
- **Hung turns or deadlocked delegations:** Any unhandled ACP permission/FS/terminal callback, headless permission request, long-running RPC timeout, or crashed child process that leaves a turn or Gemini tool call hanging indefinitely.
- **All-or-nothing CLI dependency:** Failing to boot or breaking the UI when one of the built-in CLIs/adapters (e.g., OpenCode or Codex) is not installed or not signed in.

---

## 3. Platform & Environment Constraints

### Antigravity MCP App Platform (SEP-1865 + `com.google.antigravity/ui`)
- **Process topology *(architect's call based on platform)*:** Antigravity's Language Server spawns a **single shared stdio MCP server process** (`acp-agy_acp_panel`) per plugin across conversations and UI surfaces (`aux_pane` and `global` sidebar). All durable state (`prefs.json`, `sessions.json`, `active-workspace.json`) and in-memory event streams live in this single process; open UI views keep their own local `displayedSessionId` while the server tracks `focusedSessionId` (updated when a view opens or sends to a session).
- **Single-file HTML bundle:** Served as MCP resource `ui://acp-agy/app.html` with MIME `text/html;profile=mcp-app` (hard limit 10 MiB; target < 1 MiB). Default CSP (`default-src 'none'`) blocks external scripts, styles, and `fetch`/WebSocket; all JS/CSS must be inlined and all backend communication must go through `app.callServerTool`.
- **Entrypoints receive `{}`:** Tools declaring `com.google.antigravity/ui.entrypoints` (`aux_pane` and `global`) are invoked with `{}` from the UI. Every argument must be optional.
- **Result size & concurrency limits:** `CallToolResult` saved to trajectory steps is capped at 1 MiB (fetch large transcripts/history via `visibility: ["app"]` tools). Maximum 24 in-flight `app.callServerTool` requests per view.
- **Surface-dependent capabilities:** Global sidebar views do not expose `message`, `updateModelContext`, or `com.google.antigravity/toggle-aux-pane`. The UI must check `app.getHostCapabilities()` and hide/disable unsupported actions gracefully.
- **Transport quirk:** Retain the `CoercingStdioServerTransport` wrapper (from `server.mjs`) that normalizes stringified `tools/call` arguments into objects.
- **Plugin hooks constraint:** Hooks in `hooks.json` run synchronously and block the agent loop; they receive `{ conversationId, cwd, workspacePaths, ... }` on stdin and inherit `PLUGIN_ROOT` and `PLUGIN_DATA` env vars. The workspace sync hook must finish in < 50 ms, never block or error (always exit 0 with `{}` on stdout), and write atomically.

### ACP Ecosystem & Local CLI Auth
- Verified official npm packages:
  - `@agentclientprotocol/sdk` (v2.12.1) — `ClientSideConnection` for JSON-RPC 2.0 ACP over stdio.
  - `@agentclientprotocol/claude-agent-acp` (v0.114.0) — official ACP adapter for Claude Code / Claude Agent SDK.
  - `@agentclientprotocol/codex-acp` (v2.13.0) — official ACP adapter for Codex CLI.
- Local CLI present: `opencode` (v2.4.4) with native `opencode acp`.
- Spawned ACP agent processes must inherit the user's `HOME`, `PATH` (augmented with common macOS Homebrew/user bin paths like `/opt/homebrew/bin`, `~/.local/bin`), and auth environment so existing Claude Code, Codex, and OpenCode OAuth sessions work out of the box without API keys.

---

## 4. Approaches Considered

### Approach 1 — Pure ACP Hub (`@agentclientprotocol/sdk`) + React Single-File UI *(Selected)*
- **Design:** Replace `codex-bridge.mjs` with a single ACP process/session manager built on `@agentclientprotocol/sdk` (`ClientSideConnection`). Claude Code, Codex, OpenCode, and custom ACP agents all speak standard ACP over stdio. Rebuild the UI in React with `@modelcontextprotocol/ext-apps/react` (`useApp`, `useHostStyles`), bundled into a single HTML file.
- **Tradeoffs:** One protocol engine to build and test, trivial addition of future ACP agents via config, and clean React components for Antigravity-native polish (`@file` / `/` popovers, collapsible step trees, inline diffs, smooth streaming). Slightly larger single-file HTML bundle (~200–350 KB, well under the 10 MiB limit), and non-ACP vendor-only telemetry (like Codex's private rate-limit RPC) is only displayed when surfaced via ACP.

### Approach 2 — Pure ACP Hub + Modular Vanilla TypeScript UI
- **Design:** Same `@agentclientprotocol/sdk` backend, keeping `codex-panel`'s zero-framework `esbuild` + manual DOM manipulation pipeline split across modules.
- **Tradeoffs:** Tiny bundle (~60 KB) and fast builds, but fragile and verbose to maintain for rich interactive menus, diff viewers, and high-frequency streaming updates without DOM thrashing.

### Approach 3 — Hybrid Protocol Bridge (ACP + Legacy `codex app-server`) + React UI
- **Design:** Use ACP for Claude/OpenCode/custom agents while retaining `codex-bridge.mjs` specifically for Codex.
- **Tradeoffs:** Preserves Codex-specific non-ACP RPCs immediately, but permanently doubles protocol, streaming, approval, and session maintenance across two incompatible engines.

**Why Approach 1 was chosen:** It aligns the backend on a single open protocol (ACP) with zero duplicated bridge logic and gives the frontend the component architecture needed to genuinely match Antigravity's native feel.

---

## 5. System Architecture & Behavior

### 5.1 Plugin Packaging & Directory Layout
Developed in `/workspace/acp-agy` and installable into `~/.gemini/config/plugins/acp-agy/`:

```text
acp-agy/
├── plugin.json                 # name: "acp-agy", displayName: "ACP", suggestedPrompts
├── mcp_config.json             # stdio MCP server: node ${PLUGIN_ROOT}/src/server/index.mjs
├── hooks.json                  # SessionStart + PreInvocation -> workspace sync script
├── rules/
│   └── AGENTS.md               # Brief guidance for Gemini on when/how to open & delegate to ACP
├── scripts/
│   └── sync-workspace-hook.mjs # fast (<50ms) atomic writer to ${PLUGIN_DATA}/active-workspace.json
├── src/
│   ├── server/                 # MCP server, ACP manager, agent registry, stores, delegation coordinator
│   └── ui/                     # React + @modelcontextprotocol/ext-apps/react single-file app
├── dist/
│   └── app.html                # Built self-contained MCP App HTML
└── test/                       # Unit & mock-ACP integration tests
```

`mcp_config.json` exposes server name `acp_panel` (namespaced by Antigravity as `acp-agy_acp_panel`) with `ACP_AGY_DATA_DIR=${PLUGIN_DATA}` and optional `ACP_AGY_APP_HTML` override for fast UI iteration.

### 5.2 Automatic Workspace Sync
1. `hooks.json` registers `scripts/sync-workspace-hook.mjs` on `SessionStart` and `PreInvocation`.
2. On each hook invocation, the script parses stdin JSON (`cwd`, `workspacePaths`, `conversationId`) and atomically writes `${PLUGIN_DATA}/active-workspace.json` (`{ cwd, workspacePaths, conversationId, updatedAt }`), also keeping a deduplicated list of the last 10 workspaces. Payloads with subagent metadata (`isSubagent`, `parentConversationId`, `subagentRole`, `subagentType`) or pointing into ephemeral agent worktrees are skipped, and the server filters such paths out when reading the file (manual pins are exempt).
3. The MCP server resolves the pane's active workspace in this priority order:
   - User-pinned manual workspace override (set explicitly via the pane's workspace popover).
   - Latest `cwd` from `${PLUGIN_DATA}/active-workspace.json` (falling back to `workspacePaths[0]`).
   - Last saved `cwd` in `${PLUGIN_DATA}/prefs.json`.
   - `os.homedir()`.
4. **Override isolation *(architect's call)*:**
   - Explicit `cwd` passed to `acp_delegate({ cwd })` is strictly scoped to that delegated call/session and never mutates the pane's workspace pin or `prefs.json`.
   - Explicit `cwd` passed to `open_acp({ cwd })` initializes the view in that folder without toggling manual-pin mode (subsequent hook updates still auto-follow).
5. **Behavior on `workspace/changed` *(user decision)*:** When `active-workspace.json` changes because the user switched Antigravity conversations to another repo (and no manual pin is active), `acp_poll` emits `workspace/changed`:
   - If the pane is **idle**, the UI automatically switches to the new workspace's most recent session (or a clean empty composer if none exists for that repo) so prompts never accidentally land in the old repo.
   - If a turn is **actively streaming**, the UI stays on the streaming session without interruption and displays a subtle indicator/button to switch once ready (while updating the workspace popover list in the background).

### 5.3 Agent Registry, Mode Mapping & ACP Connection Lifecycle
Built-in agents (bundled adapter dependencies resolved via `node_modules/.bin`, or system `PATH` for `opencode`):
- **`claude` (Claude Code):** spawns bundled `claude-agent-acp` (`@agentclientprotocol/claude-agent-acp`).
- **`codex` (Codex):** spawns bundled `codex-acp` (`@agentclientprotocol/codex-acp`).
- **`opencode` (OpenCode):** spawns `opencode acp` (resolved from `PATH` / `/opt/homebrew/bin/opencode`).

Custom ACP agents can be configured in `${PLUGIN_DATA}/agents.json`:
```json
{
  "agents": [
    { "id": "custom-agent", "name": "My Agent", "command": "/path/to/bin", "args": ["--acp"], "env": {} }
  ]
}
```

#### Mode & Permission Model *(user decision + architect's call)*
- **Global persisted mode *(user decision)*:** Fresh installs start on **`Ask`**. Whenever the user switches modes in the composer pill (`Ask`, `Auto`, `Plan`, or an agent-specific mode), the choice persists in `${PLUGIN_DATA}/prefs.json` across sessions, conversations, and server restarts.
- **Canonical + native mapping *(architect's call)*:** The Mode pill presents normalized canonical modes (`Ask`, `Auto`, `Plan`) plus any extra modes advertised by the active ACP agent:
  - When an agent advertises native ACP session modes/config options, `acp-agy` maps the chosen canonical mode to the closest native ACP mode via `session/set_mode` / `session/set_config_option` (e.g., `Auto` → bypass/auto-edit mode, `Plan` → plan/read-only mode, `Ask` → default approval mode).
  - For agents that advertise no modes—or still send `requestPermission` while in `Auto`—the server's client-side `requestPermission` handler enforces the persisted `Auto` / `Ask` policy directly (auto-selecting the highest matching `allow_always` / `allow_once` option in `Auto`, and logging an inline "Auto-approved" step).
  - `acp_delegate({ mode })` accepts either canonical values (`"auto" | "ask" | "plan"`) or raw agent mode IDs.

#### ACP Client Callbacks & Scoping *(architect's call)*
`AcpConnection` implements the ACP client side via `@agentclientprotocol/sdk` (`ClientSideConnection`):
- **Availability probe & lazy spawn:** On bootstrap, verify each agent binary exists (`available` / `missing` / `error`). Spawn child processes lazily on first use, keep warm across turns, auto-recover cleanly on crash, and SIGTERM on server shutdown.
- **`sessionUpdate`:** Normalizes chunks (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan`, `available_commands_update`, `current_mode_update`, `config_option_update`) into the server's ordered event stream (`seq`, ring buffer, long-poll waiters) and updates the persisted session cache.
- **`requestPermission`:**
  - In `Auto` mode (except out-of-workspace writes below): auto-approves immediately and emits an activity event.
  - In `Ask` mode (or out-of-workspace write): checks UI poller liveness (active if any view called `acp_poll` within the last 15s). If a UI is connected, enqueues the pending permission (keyed by `sessionId`), emits `permission/requested`, and awaits `acp_permission_respond` (auto-cancelling cleanly on turn interrupt or child exit). If **no UI is polling** during a headless `acp_delegate`, fails fast and returns an actionable message to Gemini instead of hanging.
- **`readTextFile` / `writeTextFile` *(architect's call)*:**
  - `readTextFile`: Allowed broadly (with normalized path resolution) so agents can inspect dotfiles, `/tmp`, or sibling packages during normal coding.
  - `writeTextFile`: Checks resolved real path (following symlinks) against the session `cwd` and active `workspacePaths`. In-workspace writes proceed normally (recording before/after diff metadata for inline diffs and clickable `fileView` chips). Any write outside the workspace escalates to an interactive permission prompt even in `Auto` mode.
- **`createTerminal` / `terminalOutput` / `waitForTerminalExit` / `killTerminal` / `releaseTerminal` *(architect's call)*:** Launches bounded child processes in the session `cwd` with ring-buffered output and guaranteed cleanup on turn cancel/server exit (no redundant custom OS sandbox layer, since ACP agents retain their own native execution sandboxes).

### 5.4 Unified Session Model & Concurrency
- Stored in `${PLUGIN_DATA}/sessions.json` (metadata index) and `${PLUGIN_DATA}/transcripts/<sessionId>.json` (normalized items), so closing/reloading the Antigravity pane never loses history.
- Each session binds `{ sessionId, acpSessionId, agentId, cwd, title, modelId, modeId, createdAt, updatedAt, lastSource }`.
- **Resuming:** When opening an existing session, if the ACP agent advertises `loadSession` capability and `acpSessionId` is valid, call ACP `session/load`; otherwise start a fresh ACP session in the same `cwd` while displaying the saved transcript with a subtle divider indicating a fresh process context.
- **Switching agent/model/mode in the composer:**
  - Changing **Model** or **Mode** updates the active session immediately via ACP and persists the choice in `prefs.json` (model per agent; mode globally).
  - Changing **Agent** on an empty session switches in place; on a non-empty session, starts a fresh session for the newly selected agent in the same workspace (preserving the prior session in the history popover).
- **Session routing & concurrency for `acp_delegate` *(user decision + architect's call)*:**
  - When Gemini calls `acp_delegate` without `sessionId` and without `newSession: true`: reuse the currently focused pane session **if** it is idle and matches the target `agent` and `cwd`. Otherwise (busy, different agent/cwd, no active session, or `newSession: true`), start a new session in that workspace so in-flight user work is never clobbered.
  - If `sessionId` is explicitly pinned and currently busy, return a clear busy error rather than corrupting the turn.
  - If `acp_delegate` runs in Session B while the pane is currently viewing Session A, the pane stays non-disruptive on Session A while showing a compact live pill/banner (`✦ Gemini running in <agent> · View ↗`) and surfaces any pending permission globally in the permission banner (tagged with the session name) so an approval is never hidden.

### 5.5 MCP Tool Surface

#### Model-Visible Tools (Gemini Collaboration)
1. **`open_acp`** (`_meta.ui.resourceUri = "ui://acp-agy/app.html"`, entrypoints `aux_pane` titled `"ACP"` and `global` titled `"ACP"`):
   - Optional args: `{ cwd?, agent?, sessionId? }`.
   - Opens/focuses the side pane, initializes workspace/session view without setting a manual pin, and returns lightweight bootstrap metadata (< 1 MiB).
2. **`acp_list_agents`**:
   - No required args.
   - Returns available agents (id, name, status, known models/modes if probed), active workspace `cwd`, current persisted defaults (`agent`, `model`, `mode`), and recent sessions for that workspace.
3. **`acp_delegate`** *(async-resilient bounded wait — architect's call)*:
   - Args: `{ prompt: string, agent?: string, model?: string, mode?: string, cwd?: string, sessionId?: string, newSession?: boolean, waitSec?: number }`.
   - Inherits persisted pane defaults (`agent`, `model`, `mode`) unless explicitly overridden; overrides are scoped strictly to that call/session and never overwrite `prefs.json`.
   - Tags the prompt with `source: "gemini"` so the side pane renders `✦ Delegated by Gemini` and streams thoughts, tool calls, diffs, and output live.
   - Sends MCP `notifications/progress` updates while waiting up to `waitSec` (default `45`s, max `120`s per call) so Antigravity's MCP client never hits a hard RPC timeout on long refactors.
   - Returns `{ status: "completed" | "running" | "needs_permission" | "error", sessionId, turnId, agent, model, mode, responseText, partialOutput?, touchedFiles, error? }`.
4. **`acp_wait`** *(architect's call)*:
   - Args: `{ sessionId: string, turnId?: string, waitSec?: number }` (default `45`s).
   - Continues waiting (with MCP `notifications/progress` keepalives) on an in-flight `acp_delegate` turn that returned `status: "running"`, returning the final result once finished.
5. **`acp_read_session`**:
   - Optional args: `{ sessionId?, maxTurns? }` (defaults to the focused pane session).
   - Returns concise structured summary of recent turns, assistant replies, active status, and touched files so Gemini can inspect work done directly in the side pane.

#### App-Only Tools (`_meta.ui.visibility = ["app"]`)
- `acp_bootstrap`: Full initial payload (workspace, agents, prefs, workspace sessions, active session transcript, pending permissions across sessions, active background runs, current `seq`).
- `acp_agent_probe`: Ensures an agent is started and returns its advertised models, modes, config options, and slash commands.
- `acp_session_create`, `acp_session_open`, `acp_session_delete`
- `acp_prompt_send`, `acp_prompt_cancel`
- `acp_session_configure`: Updates model, mode, or ACP config options on the active session + persists to `prefs.json`.
- `acp_workspace_set`: Sets manual `cwd` override or resets back to auto-sync with the active Antigravity conversation.
- `acp_workspace_files`: Fast workspace file search (ignoring `.git`, `node_modules`, `.superpowers`, etc.) for `@file` autocomplete.
- `acp_permission_respond`: Answers a pending ACP `requestPermission` with the chosen `optionId` (or `cancelled`).
- `acp_poll`: Long-poll (`afterSeq`, `timeoutMs` up to 12s, `viewId`) returning normalized streaming events, pending permissions (global across sessions), active background delegations, active workspace state, and agent health. Also refreshes the server's UI-poller liveness timestamp.

### 5.6 UI Specification (Option A — Native Antigravity Mirror)

Built with React and `@modelcontextprotocol/ext-apps/react` (`useApp`, `useHostStyles`).

- **Theming:** All colors, surfaces, borders, rings, and typography bind strictly to Antigravity's injected CSS variables (`--color-background-{primary,secondary,tertiary,info,danger,success,warning}`, `--color-text-*`, `--color-border-*`, `--color-ring-primary`, `--font-sans`) with clean dark and light fallbacks.
- **Layout Structure (100% viewport height, flex column):**
  1. **Single-Line Top Bar (~38px):**
     - Left: Session title trigger (`<current title> ▾`) opening a compact floating popover listing sessions in the active workspace (showing agent dot/label, title, active-running dot if streaming, relative timestamp, delete icon).
     - Right: Workspace chip (`● <repo-basename>`) — green dot when auto-synced, accent dot when manually pinned; clicking opens a popover showing the full path, recent workspaces, manual path input, and "Follow active conversation" toggle — plus a `+` new session icon button.
  2. **Contextual Status Strip (conditional, zero height when idle):**
     - Appears only when: (a) a Gemini delegation is streaming in a different session of the active workspace/conversation (`✦ Gemini running in Claude Code · View ↗`), or (b) Antigravity switched repos while the current turn was streaming (`Workspace changed to <repo> · Switch when ready`).
     - User-initiated side-pane turns never raise the banner (the pulsing `.dot.busy` tab dot already marks them), and the `✦` sparkle is reserved for Gemini delegations. Background runs from other folders or Antigravity conversations are out of scope for the current pane.
  3. **Transcript Stream (scrollable center):**
     - **User messages:** Right-aligned subtle rounded bubble (`--color-background-secondary` + subtle border). If `source === "gemini"`, displays a subtle `✦ Delegated by Gemini` pill above the prompt text.
     - **Thoughts:** Collapsible minimal row (`▸ Thought for 4s`), streaming smoothly while active (`Thinking…`) and collapsing neatly once done.
     - **Tool / Step Groups:** Consecutive tool calls within a turn group into a single clean bordered card (Antigravity-style) showing compact rows (`Read server.mjs ✓`, `Edited bridge.mjs +28 -9`, `Ran npm test ✓`). Expanding a row shows command output or a clean unified diff; clicking a file name calls `com.google.antigravity/toggle-aux-pane` (`{ tabType: "fileView", uri }`) when supported.
     - **Assistant messages:** Clean full-width prose rendered with GFM Markdown, syntax-highlighted code blocks with copy button, and a subtle hover-only action strip (`↗ Send to Gemini`, `+ Attach`, `Copy`) gated on `app.getHostCapabilities()`.
     - **Empty state:** Clean centered view showing the active agent + workspace and a hint (`@ for files · / for commands`).
  4. **Inline Permission Banner (conditional, directly above composer):**
     - Visible whenever *any* session has a pending permission request (tagged with session/agent name if from a background delegated session). Shows tool/command/file summary and crisp buttons mapped directly from the ACP agent's `options` array.
  5. **Floating Bottom Composer:**
     - Rounded card container with subtle elevation and focus ring.
     - Auto-expanding textarea (`Enter` to send, `Shift+Enter` newline, `ArrowUp`/`ArrowDown`/`Enter`/`Esc` when a popover is open).
     - Attached `@file` chips shown cleanly above the textarea when selected.
     - `@` popup: debounced `acp_workspace_files` fuzzy list with keyboard navigation.
     - `/` popup: active agent's advertised ACP slash commands (`available_commands_update`).
     - Bottom bar inside the card:
       - Left pill triggers (each opening a clean upward popover): **Agent** (`● Claude Code ▾`), **Model** (`Sonnet 4.6 ▾`), **Mode** (`Ask ▾` / `Auto ▾` / `Plan ▾`).
       - Right: Circular Send (`↑`) button, morphing into Stop (`■`) while a turn is running.
- **Error & Auth States:** Non-intrusive dismissible banner above the composer when an agent fails to start or reports an auth error, with an actionable hint (e.g., "Run `claude login` or `codex login` in terminal, then retry").

---

## 6. What's Left to the Builder

The builder is free to decide the following implementation details without coming back for user sign-off:
- Exact bundler setup (Vite + `vite-plugin-singlefile` vs `esbuild` with React JSX transform + CSS injection) so long as `npm run build` produces a single self-contained `dist/app.html` under 1 MiB.
- Specific lightweight Markdown, syntax highlighting, and diff rendering libraries compatible with the single-file CSP.
- Exact internal mapping between `@agentclientprotocol/sdk` v2.12.1 TypeScript types and the normalized server event schema, including graceful handling of optional ACP capabilities (`loadSession`, `models`, `modes`, `configOptions`, `availableCommands`) across `claude-agent-acp`, `codex-acp`, and `opencode acp`.
- Exact install/sync helper script to deploy/link the built plugin into `~/.gemini/config/plugins/acp-agy/` and adding `.superpowers/` to `.gitignore`.
- Unit and integration test suite structure (`node:test` with a mock ACP stdio agent covering streaming, permissions, headless fail-fast, workspace hook sync, delegation routing/bounded wait, and crash recovery).
