# `acp-agy`

An Antigravity-native MCP App side-pane and sidebar plugin powered by the **Agent Client Protocol (ACP)**.

Run your local OAuth/subscription-backed coding agents — **Claude Code**, **Codex**, **OpenCode**, **Antigravity (`agy`)**, and custom ACP agents — alongside Antigravity's Gemini models in the same working directory, without API-key workarounds or binary patches.

## Features

- **Antigravity-native UI:** Minimal single-line top bar, collapsible `Thought for Xs` rows, grouped tool/step cards with expandable output and colorized unified diffs, clickable file chips that open in Antigravity's file viewer, floating bottom composer with inline **Agent / Model / Mode** pills, `@file` mentions, `/` slash commands, and full light/dark theme inheritance via Antigravity host CSS tokens.
- **Automatic workspace sync:** Ships a lightweight `hooks.json` (`SessionStart` + `PreInvocation`) that tracks the active Antigravity conversation's working directory in `${PLUGIN_DATA}/active-workspace.json`. Subagent invocations and ephemeral agent worktrees are ignored. Each conversation's pane follows its own project: Antigravity tags pane calls with `_meta["antigravity.google/conversation_id"]`, and the hook keeps a per-conversation map (last 200 conversations), so a turn in one conversation never moves another conversation's pane. The global sidebar view follows the most recent conversation, auto-switching when idle (and showing a non-intrusive switch banner if streaming). You can also pin any folder from the workspace pill; in a conversation pane the pin applies to that conversation only.
- **Unified multi-agent ACP hub:** Built on `@agentclientprotocol/sdk`, supporting:
  - **Claude Code** via `@agentclientprotocol/claude-agent-acp` (reuses local `claude login`)
  - **Codex** via `@agentclientprotocol/codex-acp` (reuses local `codex login`)
  - **OpenCode** via `opencode acp`
  - **Antigravity (`agy`)** via `agy acp --stdio` (reuses local `agy` CLI session)
  - **Custom ACP agents** configured in `${PLUGIN_DATA}/agents.json`
- **Bidirectional Gemini collaboration:**
  - **Pane → Gemini:** Hover any assistant reply to **Send to Gemini**, **Attach** to your next Gemini prompt, or **Copy**.
  - **Gemini → Pane:** Exposes `open_acp`, `acp_list_agents`, `acp_delegate`, `acp_wait`, and `acp_read_session` so Gemini can consult or delegate edits to an ACP agent while execution streams live in the side pane (`✦ Delegated by Gemini`). For long turns, pass `waitSec: 0` to `acp_delegate` and launch its returned `waitCmd` with Antigravity `run_command` in the background. The `scripts/acp-wait.mjs` waiter uses the exact server-resolved state file and exits `0` when completed, `2` when a live pane permission needs attention (approve it in the ACP pane, then run the waiter again), `1` for error, cancellation, server exit, or an already-terminated headless-blocked `needs_permission` turn (`terminal: true` — re-run `acp_delegate` after opening the ACP pane or switching mode to Auto), and `64` for CLI usage errors. This keeps the live side pane visible while Antigravity idles at 0 tokens. `acp_wait` remains a synchronous fallback for up to 300 seconds. Composer drafts are kept per tab, and prompts queued with `queueIfBusy` are saved to disk: after a restart they return paused (shown as an `N queued · Resume · Clear` chip) instead of firing on their own.
- **Persistent modes & workspace safety:** Starts in `Ask` mode; whichever mode you pick (`Ask`, `Auto`, `Plan`, or agent-specific modes) persists globally across sessions, chats, and restarts. Client-side writes outside the active workspace (including via symlinks) always escalate for confirmation.
- **Headless CLI (`acp-run`):** Run any configured ACP agent directly from the shell or via Antigravity `run_command` (`node scripts/acp-run.mjs --agent claude --model sonnet --mode auto --json "<prompt>"`) with live progress on `stderr`, clean structured JSON on `stdout`, workspace write-boundary enforcement, native background wakeup (zero MCP stdio blocking), and a `resumeCommand` (`claude --resume <id>`, `codex resume <id>`, `opencode -s <id>`, `agy --conversation <id>`) to jump into the vendor's native TUI. Shipped with the `acp-headless` plugin skill (`skills/acp-headless/SKILL.md`).
- **Session lifecycle (`delete` vs `close`):** Deleting a session in the top bar prompts for confirmation and propagates removal to the ACP agent — calling `session/delete` when advertised (permanently removing it from the agent's store, e.g., OpenCode / Claude Code), falling back to `session/close` when only close is advertised, or removing local history with an explicit warning if neither capability is advertised (`acp_session_delete` also accepts `localOnly: true` to preserve the agent-side session). On server shutdown, bound ACP sessions are closed cleanly via `session/close` before terminating agent processes.

## Prerequisites

- **Node.js 22+**
- **Antigravity** (MCP Apps + plugin hooks)
- At least one authenticated local CLI:
  - Claude Code (`claude login`)
  - Codex CLI (`codex login`)
  - OpenCode (`opencode`)
  - Antigravity CLI (`agy`)

## Installation

```bash
git clone https://github.com/prof-slop/acp-agy.git
cd acp-agy
npm install
npm run install:plugin
```

`npm run install:plugin` builds `dist/app.html` and symlinks this repository into `~/.gemini/config/plugins/acp-agy`.

Then open **ACP** from Antigravity's side pane **`+`** menu or left sidebar (or ask Gemini to open the ACP pane).

## Custom ACP Agents

Add additional ACP-compatible agents in `${PLUGIN_DATA}/agents.json` (typically `~/.gemini/antigravity/plugin_data/acp-agy/agents.json`):

```json
{
  "agents": [
    {
      "id": "my-agent",
      "name": "My ACP Agent",
      "command": "/path/to/agent",
      "args": ["--acp"],
      "env": {}
    }
  ]
}
```

## Development

```bash
npm run build        # Compile React UI (via preact/compat) into single-file dist/app.html; prints size + budget headroom
node build.mjs --analyze  # Same build plus per-package / top-module byte breakdown (track PR byte deltas)
npx tsc --noEmit     # Type-check UI TypeScript
npm test             # Run unit, mock-ACP, hook, MCP server, and bundle tests
npm run dogfood:ui   # Launch local Antigravity-emulating MCP-App host on http://127.0.0.1:4317
```

By default the dogfood host runs agents in an isolated temp workspace seeded with a few sample files (`README.md`, `package.json`, `src/server/hello.mjs`) so read-only prompts have something to read; pass `--cwd <dir>` to dogfood against a real project (nothing is seeded into an explicit `--cwd`).

The mock agent used by dogfood mode reacts to prompt triggers: `[tools:N]` (N tool-call bursts across read/edit/execute/search), `[think:long]` (~3.6 s multi-paragraph thought stream), `[fail]` (one tool ends `failed`; combines with `[tools:N]`), plus `[ask]`, `[write:path]`, `[slow:ms]`, `[crash]`. It also advertises an `effort` (`thought_level`) select option.

## Architecture

- `plugin.json`, `mcp_config.json`, `hooks.json`, `rules/AGENTS.md` — Antigravity plugin bundle metadata, stdio MCP server config, workspace sync hooks, and Gemini delegation rules.
- `scripts/sync-workspace-hook.mjs` — Fast atomic hook writing active workspace context (plus a bounded per-conversation map) to `${PLUGIN_DATA}/active-workspace.json`.
- `src/server/` — Shared stdio MCP server (`mcp-server.mjs`, `index.mjs`), multi-agent hub (`acp-hub.mjs`), ACP stdio connection wrapper (`acp-connection.mjs`), symlink-safe FS/terminal handlers (`fs-terminal.mjs`), agent registry (`agent-registry.mjs`), event bus (`event-bus.mjs`), and persistent JSON stores (`stores.mjs`).
- `src/ui/` — React + `@modelcontextprotocol/ext-apps/react` single-file MCP App compiled via `esbuild` (`build.mjs`).
