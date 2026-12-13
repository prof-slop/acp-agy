<div align="center">

<img src="assets/logo.svg" width="88" height="88" alt="acp-agy logo" />

# `acp-agy`

**Bring Claude Code, Codex, OpenCode, Antigravity (`agy`), and custom ACP agents natively into Antigravity — side by side with Gemini, on your own subscriptions.**

No API-key workarounds. No binary patches. One Antigravity MCP App plugin with a native side pane, sidebar, parallel Git worktree Run-Sets, inline Generative UI widgets, and zero-token delegation.

[Quick Start](#installation) · [Supported Agents](#supported-agents) · [Working with Gemini](#working-with-gemini) · [Generative UI & Math](#math--generative-ui-widgets) · [Delegation CLIs](#delegation-clis) · [Architecture](#architecture)

<br />

<img src="assets/showcase1.png" alt="Antigravity and acp-agy side by side running a 3-agent parallel Run-Set across Claude Code, Codex, and OpenCode" width="100%" />

<sub><strong>Parallel multi-agent delegation in action.</strong> Gemini dispatches a 3-agent Run-Set across <strong>Claude Code</strong>, <strong>Codex</strong>, and <strong>OpenCode</strong> — each in its own isolated Git worktree with automatic verification — streaming live into the wide <strong>Agents</strong> rail with grouped tools, elapsed timers, and live steering.</sub>

</div>

---

## Why `acp-agy`?

`acp-agy` is an Antigravity MCP App plugin built on the [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) (`@agentclientprotocol/sdk`). It runs your local OAuth and subscription-backed coding agents in the same working directory as Antigravity's Gemini models — either interactively in **Chats**, or orchestrated in parallel by Gemini inside the dedicated **Agents** space.

| Capability | What you get |
| :--- | :--- |
| **Multi-agent side pane & sidebar** | Switch between Claude Code, Codex, OpenCode, Antigravity (`agy`), and custom ACP agents with native Antigravity light/dark theming |
| **Gemini ↔ ACP orchestration** | Delegate single tasks or up to 3 parallel isolated Git worktree runs (`acp_run_set`) while watching live progress and waiting at 0 tokens |
| **Interactive Chats + isolated Agents** | Direct chats stay calm in **Chats** while delegated workers stream in **Agents** — never cluttering your chat tabs |
| **Inline Generative UI & KaTeX math** | Automatic LaTeX rendering plus sandboxed interactive widgets (`acp-genui`) for JSXGraph, Plotly, Three.js, Chart.js, D3, Mermaid, and more |
| **Diffs, History & second opinions** | Colorized unified diffs, `±` change tracking, one-click linked second-opinion reviews, searchable Run-Set dashboards, and per-conversation workspace sync |
| **Headless & pipeline CLIs** | Drive any ACP agent from the terminal (`acp-run`, `acp-pane`, `acp-pipeline`, `acp-integrate`) with verification retries and branch integration |

---

## Supported agents

| Agent | Transport | Authentication |
| :--- | :--- | :--- |
| **Claude Code** | `@agentclientprotocol/claude-agent-acp` | Reuses local `claude login` |
| **Codex** | `@agentclientprotocol/codex-acp` | Reuses local `codex login` |
| **OpenCode** | `opencode acp` | Local OpenCode providers & subscriptions |
| **Antigravity (`agy`)** | `agy acp --stdio` | Reuses local `agy` CLI session |
| **Custom ACP agents** | Any stdio ACP binary | Configured in `${PLUGIN_DATA}/agents.json` |

---

## Features

### Interface & direct chats

<p align="center">
  <img src="assets/showcase2.png" alt="Interactive OpenCode chat tab in Chats alongside 3 delegated agents in the Agents counter" width="100%" />
  <br />
  <sub><strong>Chats stay focused while Agents work in the background.</strong> A direct OpenCode (<code>GLM-5.3</code>) tab with collapsible inline thoughts, workspace sync indicator, and compact single-row composer — while <code>Agents 3</code> tracks delegated sessions separately in the top bar.</sub>
</p>

- **Clean chrome & floating composer:** Single-line top bar and floating bottom composer with inline Agent, Model, Effort, and Mode pills, `@file` mentions, and `/` slash commands. Light and dark palettes inherit directly from Antigravity's host CSS tokens.
- **Readable transcripts:** Collapsible `Thought for Xs` rows, grouped tool and step cards with expandable output and colorized unified diffs, and clickable file chips that open in Antigravity's file viewer. Pending reads share a count until file targets arrive, search summaries include the query or location and match count, and open tool groups and thought previews hold their height when answers begin streaming.
- **Built for any pane width:**
  - On the **Global** surface, messages, tool calls, widgets, and the composer share a centered column up to `1,120 px` wide and contract smoothly in narrow panes.
  - Above `400 px`, the composer stays on a single row; at `520 px` and below, built-in agents collapse to their icon (full name in tooltip) and picker carets appear on hover.
  - At `400 px` and below, Agent and Model share the top composer row while Effort and Mode wrap cleanly below before model names clip.
  - Below `640 px`, **Chats** tabs move to their own row; at `440 px` and below, the workspace chip trims to leave room for the active tab; down to `360 px`, the selected tab and close button still fit. Hover or focus the clock icon to reveal **History** in the narrowest panes.
- **Navigation & scrolling:** **Jump to latest** appears whenever you scroll back. Wide Markdown tables add left/right column controls and keep headers visible while scrolling horizontally. Press `Tab` to enter the tab strip, `Left`/`Right` to switch tabs, `Home`/`End` to jump to either end, and `Delete` to close the focused tab and move focus to its neighbor.
- **Keyboard-first composer:** In the `@` file picker, browse files and directories with arrow keys, press `Enter` to attach, and press `Escape` to dismiss even while files load. With suggestions open, `Shift+Enter` inserts a newline and `Shift+Tab` moves focus backward. IME composition `Enter` confirms composed text without accidentally sending.
- **Graceful recovery:** **Stop** shows **Stopping…** while cancellation settles, preserving partial replies marked **Stopped**. If a connection drops, **Restart agent** verifies readiness and preserves the failed turn; **Retry** resends the last prompt with its attachments.

### History, Run-Sets & Changes

- **Context-aware History:** Opens directly on **Chats** (open tabs, local drafts, saved chats) or **Agents** (delegated sessions, headless runs marked **bg**, and Run-Set dashboards) to match your current space. Live search shows match counts on both tabs and offers a one-click switch hint when matches live in the other tab. The **Agents** tab badge turns amber when an agent needs input and blue while agents are active.
- **Run-Sets dashboard:** **Runs** tracks workspace activity with a dedicated **Run-Sets** section and amber **Needs approval** indicators. Expand any Run-Set to inspect each non-empty task group's state, `acp/<sessionId>` branch, changed files, and verification result without duplicating active standalone runs below.
- **Safe cleanup:** Click **× → Delete?** on a Run-Set or standalone run to remove it from History — deleting a Run-Set cancels queued/active work and removes child sessions while preserving their Git worktrees and branches. **Clear finished** in **History → Agents** shows the count of eligible finished Run-Sets and standalone agents (hiding when a search has no matches), rechecks eligibility on confirmation, dismisses cleanly on `Escape`, and never touches Chats or running, queued, or waiting work.
- **Changes (`±`) & linked second opinions:** After each finished turn, the `±` button beside History displays `+/−` line counts. Open **Changes** to inspect the diff and stage it as a **linked second opinion** — pick another agent (or another user chat via **Send for review**) to open a new review tab carrying a link strip back to the source session and exact snapshot (branch, files, `+/−` counts, capture time). Nothing sends until you press **Send**.
- **Workspace presets:** Named presets capture an agent, model, effort, and mode for the current workspace (saved via the app-only `acp_workspace_presets` tool) and apply only to fresh draft tabs, leaving saved pane defaults untouched.

### Math & Generative UI widgets

<p align="center">
  <img src="assets/showcase4.png" alt="Inline sandboxed Generative UI widget rendering the color-coded Standard Model Lagrangian in KaTeX with Jump to latest and Widget context chip" width="100%" />
  <br />
  <sub><strong>Interactive Generative UI + KaTeX right inside the side pane.</strong> OpenCode renders a color-coded Standard Model Lagrangian widget via <code>acp-genui</code> with <code>Reload</code>, full-pane <code>Expand</code>, an interactive <code>explain each term →</code> button (<code>window.askAgent</code>), floating <strong>Jump to latest ↓</strong>, the <code>± 3</code> changes counter, and a live <code>Widget context</code> chip synced into the composer.</sub>
</p>

- **Automatic KaTeX math:** Inline (`$...$`, `\(...\)`) and display (`$$...$$`, `\[...\]`) LaTeX render automatically while leaving code blocks, inline code, and currency amounts untouched. Wide display equations scroll horizontally inside narrow panes.
- **Built-in `acp-genui` MCP server:** Toggle **Generative UI widgets** per workspace via `/widgets` (or `/genui`, with optional `on`, `off`, or `status`) in the composer, or from the **Workspace** menu — no extra toolbar clutter. When enabled, `acp-agy` injects a built-in stdio MCP server exposing:
  - `render_widget` — inline interactive cards inside sandboxed loopback iframes (`sandbox="allow-scripts"`, strict CSP) with live light/dark `themechange` sync and full-pane **Expand**
  - `open_dashboard` — wider layouts that need more room
  - `widget_guide` — read-only CSP-safe recipes on demand with presets for `jsxgraph`, `plotly`, `three`, `chartjs`, `jstat`, `mermaid`, `d3`, `katex`, and `tailwind`
- **Two-way widget bridge:** Widgets can trigger follow-up turns via `window.askAgent(...)` (routed back into the active ACP tab) and publish live state via `window.updateModelContext(...)`, surfaced as a replaceable, dismissible chip inside the composer's attachments row.
- **Responsive sizing & lifecycle:** Inline frames grow and shrink smoothly on reflow and use the initial height hint to recover percentage-height plots that start at zero height. OpenCode uses a dedicated process for each widget-enabled session. Turning widgets off stops new widget calls while keeping saved cards visible in transcripts. Built-in guidance steers agents toward the right library preset (JSXGraph for 2D math, Plotly for 3D, Chart.js + jStat for statistics), intrinsic sizing, in-place chart updates, KaTeX equations, and calling `render_widget` as the final tool call before the explanatory reply.

### Working with Gemini

<p align="center">
  <img src="assets/showcase3.png" alt="Narrow-pane Agents space with the All drawer expanded over completed Codex, Claude Code, and OpenCode sessions" width="100%" />
  <br />
  <sub><strong>Responsive Agents space in narrow panes (<code>&lt; 540 px</code>).</strong> When the pane narrows, the left agent rail collapses into a compact chip strip with an expandable <strong>All</strong> drawer showing every delegated agent's status, elapsed time, and <code>Hide done</code> control right over the live transcript.</sub>
</p>

- **Pane → Gemini:** Hover any assistant reply to **Send to Gemini**, **Attach** it to your next Gemini prompt, or **Copy** it. Hover any of your own prompts to see relative time (full timestamp in tooltip) and **Copy** it. Action bars stay visible as your pointer moves onto them.
- **Gemini → ACP (`open_acp`, `acp_list_agents`, `acp_delegate`, `acp_wait`, `acp_read_session`, `acp_run_set`, `acp_run_set_status`):** Gemini can consult or delegate edits to any ACP agent while output streams live under `✦ Delegated by Gemini` / `✦ From Gemini`. Omitting `sessionId` starts a fresh delegated session; passing `sessionId` continues it.
- **Dedicated Agents space:** Delegated agents live under **Agents** (toggled via **Chats | Agents** in the top bar) so they never pollute **Chats** or steal tab focus. Switching spaces closes top-bar menus, and your chosen space is remembered per Antigravity conversation.
  - The **Agents** pill shows a pulsing dot (prioritizing waiting → running → failed), active agent count, and an amber count of agents waiting on you.
  - Panes `540 px` or wider show a left agent list rail; narrower panes show job-title chips plus an **All** drawer (dismissed with `Escape`, widening the pane, or leaving **Agents**).
  - **Following live** (on by default) tracks whichever agent starts or needs attention; picking an agent or navigating with `Left`/`Right`/`Home`/`End` pauses it until you click **Follow live**.
  - Use the composer inside **Agents** to steer the selected agent directly (prompts queue automatically if it is busy).
  - Hide finished or idle agents with **×**, `Delete`, or **Hide done** — they stay in **History** and reappear automatically when reopened or when a new turn starts. Running and waiting agents stay visible. Permanent **Delete** from **History** cancels running turns and discards queues.
- **Scoped model & effort overrides:** `acp_delegate` and each `acp_run_set` task accept optional `model` and `effort` overrides (applied in model → effort order, matching `effort=[...]` from `acp_list_agents`) without mutating saved pane defaults. Responses report resolved `model`/`effort` plus `modelWarning`/`effortWarning` when unsupported. Legacy Codex `<model>[<effort>]` syntax (e.g. `model-a[low]`) is parsed automatically, and duplicate multi-provider model names (such as in OpenCode) are deduplicated cleanly while still accepting provider-qualified IDs.
- **Zero-token waiting (`waitSec: 0`):** Long delegations return a `stateFile` and shell-ready `waitCmd` (`scripts/acp-wait.mjs`) so Antigravity can wait in the background at 0 tokens while you watch or approve live in the pane:

  | Exit code | Meaning |
  | :---: | :--- |
  | `0` | Turn (or batch) completed |
  | `2` | Live pane permission needs attention (approve in pane, then re-run waiter) |
  | `1` | Error, cancellation, server exit, or terminal headless-blocked permission (`terminal: true`) |
  | `64` | CLI usage error |

  `acp_wait` is also available as a synchronous fallback (up to 300 s).
- **Persistent drafts & prompt queues:** Composer drafts save per tab, and prompts queued while busy (either from `queueIfBusy` or pressing `Enter` in the pane) persist to disk with their file attachments and run in order. Queued prompts can be edited, reordered, or removed individually by stable queue ID without racing an active turn. **Stop** clears the queue; after a restart, surviving queues return paused (`N queued · Resume · Clear`) and never auto-run.

### Compact delegation & verification

- **Lean payloads:** Pass `responseMode: "summary"` to `acp_delegate` or `acp_wait` for a bounded excerpt, touched-file and tool-failure counts, and verification results (default `"full"`). `acp_list_agents` is lean by default; pass `verbose: true` for full capabilities. See [skills/acp-delegate/SKILL.md](skills/acp-delegate/SKILL.md) for routing, queueing, and parallel Run-Set patterns.
- **Waiter flags:** Append `--compact` to `scripts/acp-wait.mjs` to omit raw replies, and `--wait-through-permissions` to keep waiting silently while you approve live requests in the pane (this never grants approval; terminal permission blocks still exit `1`).
- **Automated verification & retries:** Set `verifyCmd` on a delegation or Run-Set (with optional per-task overrides) plus `maxRetries` (`0–3`, default `0`) and `requireCleanGit: true`. Failed checks automatically prompt the same session to fix and retry. Always inspect `verification.passed` even when status is `completed`, and **only supply trusted commands** (verification executes in a local shell in the session directory outside agent permission prompts).

### Workspace sync

- **Per-conversation tracking:** `hooks.json` (`SessionStart` and `PreInvocation`) atomically records the active Antigravity workspace in `${PLUGIN_DATA}/active-workspace.json`, ignoring subagent invocations and ephemeral worktrees. Antigravity tags pane calls with `_meta["antigravity.google/conversation_id"]`, and the hook retains a map of the last 200 conversations so each conversation's pane stays pinned to its own project.
- **Global sidebar & pinning:** The global sidebar follows the most recent conversation automatically when idle (or shows a switch banner while streaming). Pin any directory manually from the workspace pill; inside a conversation pane, pins apply only to that conversation.

### Modes & workspace safety

- **Persistent approval modes:** Starts in `Ask` mode; switching to `Ask`, `Auto`, `Plan`, or an agent-specific mode persists globally across sessions, chats, and restarts.
- **Workspace write boundaries:** Client-side writes outside the active workspace — including writes through symlinks — always require confirmation. Headless/delegated runs without an open pane cancel immediately instead of hanging.
- **Structured form elicitation:** When an agent asks a structured question (such as OpenCode's `question` tool), a form appears above the composer with selectable options and an optional custom-answer field; cancelling lets the model continue cleanly.
- **Clickable links:** Web links open in your browser, and file links (`src/a.ts`, `src/a.ts:42`, `./out.png`, `file:///...`) open in a side-pane file tab (or copy their path in the global view).

### Session lifecycle

Closing a tab (**×**) hides it while keeping the session in **History**. Deleting a session from **History** prompts for confirmation and propagates cleanup upstream (`session/delete` where supported, such as Claude Code and OpenCode; `session/close` fallback; or local-only removal with a warning). Pass `localOnly: true` to `acp_session_delete` to keep the agent-side session. Bulk cleanup passes `finishedAgentOnly: true` to skip sessions that became active. On server shutdown, bound ACP sessions close cleanly via `session/close` before agent processes exit.

---

## Delegation CLIs

Run these from the repository root (every script supports `--help`):

- **Visible pane turn (`acp-pane.mjs`):** Sends a turn into the live side pane via authenticated loopback `POST /delegate` (bearer token stored in `loopback.json`, mode `0600`):
  ```sh
  node scripts/acp-pane.mjs --compact --wait-through-permissions "Review the latest commit"
  ```
- **Headless runner (`acp-run.mjs`):** Runs any configured ACP agent directly from the shell or via Antigravity `run_command` with live progress on `stderr`, structured JSON on `stdout` (including `effort`, `effortWarning`, and a vendor `resumeCommand` such as `claude --resume <id>`, `codex resume <id>`, `opencode -s <id>`, or `agy --conversation <id>`), workspace write boundaries, and native background wakeup. See [skills/acp-headless/SKILL.md](skills/acp-headless/SKILL.md).
  ```sh
  node scripts/acp-run.mjs --agent claude --model sonnet --effort high --mode auto --json "Summarize recent changes"
  node scripts/acp-run.mjs --worktree --compact --verify "npm test" --max-retries 1 --telemetry "Fix the failing test"
  ```
  Both `acp-run` and `acp-pane` accept `--require-clean-git` and exit `3` when verification retries are exhausted.
- **Scout → Worker → Review → Integrate (`acp-pipeline.mjs` & `acp-integrate.mjs`):** Orchestrate multi-stage isolated worktree pipelines and cherry-pick verified branches cleanly into an integration branch (conflicts abort the current pick while retaining earlier picks; `--cleanup` removes finished clean worktrees):
  ```sh
  node scripts/acp-pipeline.mjs --worktree --scout --verify "npm test" --review "Fix the parser and commit the change" > report.json
  node scripts/acp-integrate.mjs --batch-file report.json --target-branch integration --verify "npm test"
  ```

Fresh worktrees link the source checkout's `node_modules` when possible (avoid modifying dependencies inside isolated tasks). CLI worktrees live under `<dataDir>/cli/worktrees` and survive pane restarts.

---

## Prerequisites

- **Node.js 22+**
- **Antigravity** (with MCP Apps and plugin hooks)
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

`npm run install:plugin` builds the self-contained `dist/app.html` bundle and symlinks this repository into `~/.gemini/config/plugins/acp-agy`.

Open ACP from Antigravity's side pane `+` menu or left sidebar, or ask Gemini to open the ACP pane.

## Custom ACP agents

Register any additional ACP-compatible agent in `${PLUGIN_DATA}/agents.json` (typically `~/.gemini/antigravity/plugin_data/acp-agy/agents.json`):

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

---

## Development

```bash
npm run build             # Compile React UI (via preact/compat) into single-file dist/app.html + size budget report
node build.mjs --analyze  # Build + per-package and top-module byte breakdown
npx tsc --noEmit          # Type-check UI TypeScript
npm test                  # Run unit, mock-ACP, hook, MCP server, and bundle tests
npm run dogfood:ui        # Launch local Antigravity-emulating MCP-App host on http://127.0.0.1:4317
```

By default, `dogfood:ui` runs agents in an isolated temp workspace seeded with sample files (`README.md`, `package.json`, `src/server/hello.mjs`). Pass `--cwd <dir>` to test against a real project without seeding.

The dogfood mock agent responds to inline prompt triggers: `[tools:N]` (N tool-call bursts across read, edit, execute, and search), `[think:long]` (~3.6 s multi-paragraph thought stream), `[fail]` (ends one tool as `failed`, combinable with `[tools:N]`), `[ask]`, `[write:path]`, `[slow:ms]`, and `[crash]`, and advertises an `effort` (`thought_level`) select option.

## Architecture

- **Plugin manifest & rules:** `plugin.json`, `mcp_config.json`, `hooks.json`, `rules/AGENTS.md` — bundle metadata, stdio MCP server config, workspace sync hooks, and Gemini delegation rules.
- **Workspace hook:** `scripts/sync-workspace-hook.mjs` — atomic writer maintaining `${PLUGIN_DATA}/active-workspace.json` and the bounded per-conversation workspace map.
- **Server (`src/server/`):** Shared stdio MCP server (`mcp-server.mjs`, `index.mjs`), multi-agent hub (`acp-hub.mjs`), ACP stdio connection wrapper (`acp-connection.mjs`), symlink-safe FS and terminal handlers (`fs-terminal.mjs`), agent registry (`agent-registry.mjs`), event bus (`event-bus.mjs`), loopback SSE/widget server (`sse-server.mjs`), widget store & sandboxed viewer (`widget-store.mjs`), built-in `acp-genui` stdio MCP server (`genui-mcp.mjs`), and persistent JSON stores (`stores.mjs`).
- **UI (`src/ui/`):** Single-file React MCP App (`@modelcontextprotocol/ext-apps/react`, aliased to `preact/compat`) compiled into `dist/app.html` via `esbuild` (`build.mjs`) under a strict 1 MiB UI bundle budget.
