# `acp-agy`

`acp-agy` is an Antigravity MCP App plugin that adds a side pane and sidebar for the Agent Client Protocol (ACP).

It runs local OAuth and subscription-backed coding agents alongside Antigravity's Gemini models in the same working directory, without API-key workarounds or binary patches. Built-in support covers Claude Code, Codex, OpenCode, and Antigravity (`agy`), plus custom ACP agents.

## Features

### Interface

The pane uses a single-line top bar and a floating bottom composer with inline Agent, Model, and Mode pills, `@file` mentions, and `/` slash commands. Assistant turns show collapsible `Thought for Xs` rows, grouped tool and step cards with expandable output and colorized unified diffs, and clickable file chips that open in Antigravity's file viewer. Light and dark themes come from Antigravity's host CSS tokens.

On the Global surface, messages, tool calls, widgets, and the composer share a centered column up to 1,120 px wide. The column contracts to fit the available space in narrow panes.

The composer bar stays on one row at pane widths above 400 px: at 520 px and below, Claude Code, Codex, OpenCode, and Antigravity collapse to their icon (the name stays in the tooltip), and the model, effort, and mode pills show their ▾ only on hover. At 400 px and below, effort and mode move to a second row before the model name is cut. At pane widths up to 440 px, the workspace chip leaves more room for the active tab. Pending reads share a count until file targets arrive. Expand a tool group to inspect paths, line ranges, durations, and output. Search summaries include the query or location and a match count when reported.

Open tool groups and thought previews keep their height when an answer starts streaming. **Jump to latest** appears below the transcript when you scroll back. Wide tables have left and right column controls and keep their headers visible while you scroll within the table.

In panes 400 px wide or narrower, Agent and Model share a dedicated composer row. Hover over or focus the clock icon to reveal **History** in the narrowest panes. In the `@` file picker, use the arrow keys to browse named file and directory options and press Enter to attach the active file. Escape dismisses the picker even while files are loading. With suggestions open, Shift+Enter inserts a newline and Shift+Tab moves focus backward. When using an input method, Enter confirms the text being composed without sending the draft.

The selected tab and its close button fit down to 360 px. Open **History** to see full titles and switch to tabs outside the visible strip. History opens on **Chats** or **Agents** to match the current space. **Chats** lists your open tabs, local drafts, and saved chats. **Agents** lists delegated sessions, headless runs marked **bg**, and Run-Set dashboards. Both tabs show matching session counts as you search. If the other tab has the only matches, select the hint to switch tabs with the same query. The Agents tab shows amber when an agent needs your input and blue while agents are active.

**Runs** shows workspace activity and links to its sessions, with a dedicated **Run-Sets** section and amber **Needs approval** indicators. Expand a Run-Set to see each non-empty task group’s state, branch, changed files, and reported verification. Active standalone runs shown in **Runs** are not duplicated in the list below. Use **×** on a Run-Set or standalone run and choose **Delete?** to remove it from History. Deleting a Run-Set cancels its queued and active work and removes its child sessions while preserving their Git worktrees and branches.

In **History → Agents**, **Clear finished** hides when a search has no matches and otherwise shows a count of eligible Run-Sets and standalone agents in the workspace. On confirmation, it rechecks which items are still eligible; pressing **Escape** dismisses the confirmation bar without closing History. Chats and work that is running, queued, or waiting for input stay in History.

From **Changes** (the ± button in the top bar, beside History, which shows +/− line counts after each finished turn), stage the captured diff as a linked second opinion: pick an agent, and the review opens in a new tab with a link strip back to the source session and the reviewed snapshot (branch, files, +/− counts, capture time). Nothing sends until you press Send in the new tab. Named **workspace presets** capture an agent, model, effort, and mode for the current workspace (saved via the app-only `acp_workspace_presets` tool) and apply only to a fresh draft tab, leaving your saved pane defaults untouched.

Press Tab to enter the strip, then use Left or Right to switch tabs or Home and End to jump to either end. Press Delete on a focused tab to close it and move selection and focus to the next tab in the displayed order, or to the previous tab if you close the last one.

**Stop** shows **Stopping…** while cancellation settles. The transcript keeps any partial reply and marks the turn **Stopped**. If the connection drops, **Restart agent** checks that the agent is ready and keeps the failed turn in history. **Retry** resends the last prompt with its attachments.

### Math & Generative UI widgets

Assistant replies automatically render inline (`$...$`, `\(...\)`) and display (`$$...$$`, `\[...\]`) LaTeX math with KaTeX while leaving code blocks, inline code, and currency amounts untouched. Wide display equations scroll horizontally inside narrow side panes.

For interactive diagrams, plots, and simulations, enable **Generative UI widgets** per workspace via `/widgets` (or `/genui`, with optional `on`, `off`, or `status`) in the composer or the **Generative UI widgets** toggle inside the **Workspace** menu—with zero extra toolbar buttons. When enabled, `acp-agy` injects a built-in stdio MCP server (`acp-genui`) into ACP sessions exposing `render_widget`, `open_dashboard`, and a read-only `widget_guide` that hands agents short CSP-safe recipes per library on request (with presets for `jsxgraph`, `plotly`, `three`, `chartjs`, `jstat`, `mermaid`, `d3`, `katex`, and `tailwind`). Widgets render inline inside sandboxed loopback iframes (`sandbox="allow-scripts"`, strict CSP) with live light/dark `themechange` sync, a full-pane **Expand** overlay, `window.askAgent(...)` routed back into the active ACP tab, and `window.updateModelContext(...)` surfaced as a replaceable dismissible chip inside the composer's attachments row.

OpenCode uses a dedicated agent process for each session with widgets enabled. Turning widgets off stops new widget calls in that workspace, and saved cards remain visible in their transcripts.

Inline widget frames grow and shrink as their content reflows. The viewer can use the widget’s initial height hint to recover a percentage-height plot that starts at zero height.

For inline widgets, use intrinsic sizing, update charts in place, and render equations with KaTeX. The built-in instructions steer agents to the matching preset (JSXGraph for 2D math, Plotly for 3D, Chart.js with jStat for statistics, and so on) instead of hand-drawn SVG, and ask them to share widget state with `window.updateModelContext(...)`. Make `render_widget` the final tool call before the explanatory reply. Use `open_dashboard` when the layout needs more room.

### Workspace sync

A `hooks.json` configuration (`SessionStart` and `PreInvocation`) tracks the active Antigravity conversation's working directory in `${PLUGIN_DATA}/active-workspace.json` and ignores subagent invocations and ephemeral agent worktrees. Antigravity tags pane calls with `_meta["antigravity.google/conversation_id"]`, and the hook keeps a per-conversation map for the last 200 conversations so each conversation's pane follows its own project and a turn in one conversation never moves another.

The global sidebar follows the most recent conversation. It switches automatically when idle and shows a switch banner if a response is streaming. You can also pin any folder from the workspace pill; in a conversation pane, the pin applies only to that conversation.

### Supported agents

Built on `@agentclientprotocol/sdk`, the plugin connects to:

- Claude Code via `@agentclientprotocol/claude-agent-acp` (reuses local `claude login`)
- Codex via `@agentclientprotocol/codex-acp` (reuses local `codex login`)
- OpenCode via `opencode acp`
- Antigravity (`agy`) via `agy acp --stdio` (reuses local `agy` CLI session)
- Custom ACP agents configured in `${PLUGIN_DATA}/agents.json`

### Working with Gemini

Below 640px, Chats tabs get a separate row. Switching spaces closes the top-bar menus. The Agents dot prioritizes waiting, running, then failed agents. Press Escape to dismiss **All**; the list also closes when you widen the pane or leave Agents. **Send for review** offers only other user chats as existing targets.

Hover over any assistant reply in the pane to send it to Gemini ("Send to Gemini"), attach it to your next Gemini prompt ("Attach"), or copy it ("Copy"). Hover over one of your own prompts to see how long ago you sent it (full date and time in the tooltip) and copy it ("Copy"). The actions stay visible as you move the pointer from the message to the buttons below it.

Going the other way, the server exposes `open_acp`, `acp_list_agents`, `acp_delegate`, `acp_wait`, and `acp_read_session` so Gemini can consult or delegate edits to an ACP agent while output streams live in the side pane (`✦ Delegated by Gemini`). Each `acp_delegate` call without a `sessionId` starts its own session; pass a `sessionId` to continue one.

Delegated agents live in the **Agents** space, switched with the **Chats | Agents** control at the left of the top bar, so they never add tabs to Chats or take focus. The control shows a pulsing dot while any agent runs, the agent count and an amber count of agents waiting on you (a permission or a question). A row of chips labelled by job title (and an **All** list with each agent's live step and elapsed time) picks the agent to watch, and its transcript streams live under a "✦ From Gemini" header. **Following live** (on by default) jumps to the agent that starts or needs you; picking an agent yourself turns it off. The composer steers the selected agent (it queues while the agent is busy). Panes 540px or wider show the agents as a list on the left. The space you choose is remembered per Antigravity conversation.

With an agent chip or sidebar row focused, use **Left** or **Right** to switch agents, or **Home** and **End** to jump to the first or last agent. This pauses **Following live**. Choose **Follow live** to resume.

Click **×** on a finished or idle agent’s chip or row, or focus it and press **Delete**, to hide it from Agents. **Hide done** in the sidebar or **All** list hides all finished and idle agents without deleting them from History. Running agents and those waiting for you stay visible. Hidden sessions stay in **History** and return to Agents when you reopen them or a new turn starts, even if it finishes while the pane is closed. To permanently remove a session from local history, use **Delete** on its row in **History**. Deleting a running agent requests cancellation and discards its queue.

`acp_delegate` (and each `acp_run_set` task) accepts optional `model` and `effort` (reasoning effort / thought level) overrides. The model is switched first, then the effort is applied against that model's options, since some agents (OpenCode) offer different levels per model and reset effort when the model changes. `acp_list_agents` lists each agent's models and `effort=[...]` levels. Results report the resolved `model` / `effort`, plus `modelWarning` / `effortWarning` when a value is unsupported or rejected. The chosen model and effort are saved on that tab, and its Model and Effort pills update live. Your saved pane defaults are never changed. Older Codex `<model>[<effort>]` values (for example `model-a[low]`) still work and are split into model `model-a` with effort `low`. When an agent advertises the same visible model name under multiple providers (as OpenCode does for some models), only the first advertised entry is listed in the Model picker and `acp_list_agents`; naming a deduped-away provider/model ID still resolves to that kept entry.

For long turns, pass `waitSec: 0` to `acp_delegate` and run the returned `waitCmd` in the background with Antigravity `run_command`. This keeps the side pane visible while Antigravity idles at 0 tokens. The `scripts/acp-wait.mjs` waiter reads the exact server-resolved state file and exits with:

- `0` when the turn completes
- `2` when a live pane permission needs attention (approve it in the ACP pane, then run the waiter again)
- `1` on error, cancellation, server exit, or an already-terminated headless-blocked `needs_permission` turn (`terminal: true`; re-run `acp_delegate` after opening the ACP pane or switching mode to Auto)
- `64` on CLI usage errors

`acp_wait` is also available as a synchronous fallback for up to 300 seconds. The plugin saves composer drafts per tab and writes queued prompts to disk. Prompts queue when an agent delegates with `queueIfBusy`, or when you press Enter in the pane while a turn is still running. Queued prompts keep their attached files and run in order after the current turn. **Stop** clears the queue. After a restart, queued prompts come back paused (shown as an `N queued · Resume · Clear` chip) and do not run on their own. Queued prompts can also be edited, reordered, or removed one by one from the composer (by stable queue id, so a prompt that starts while you are editing is never mutated by mistake); attachments are preserved, and paused queues still stay paused after a restart.

### Compact delegation and verification

Use `responseMode: "summary"` with `acp_delegate` or `acp_wait` for a bounded excerpt, file and tool counts, and verification results. The default is `"full"`. Agent discovery is lean by default. Pass `verbose: true` to `acp_list_agents` for full capabilities. See the [acp-delegate skill](skills/acp-delegate/SKILL.md) for routing, queues and parallel runs.

Append `--compact` to the returned waiter command to omit raw replies. Add `--wait-through-permissions` to keep waiting while you approve live requests in the pane. This flag never grants approval. A terminal permission block still exits with code 1.

Set `verifyCmd` on a delegation or Run-Set, with optional per-task overrides. A failed check can prompt the same session to fix and retry (`maxRetries` defaults to 0, capped at 3). Add `requireCleanGit: true` to check for uncommitted changes. Inspect `verification.passed` even when the turn says `completed`. **Only supply trusted commands.** Verification runs in a local shell in the session directory, outside agent approvals.

### Delegation CLIs

Run these from the repository root. Each script accepts `--help`.

- `node scripts/acp-pane.mjs --compact --wait-through-permissions "Review the latest commit"` runs one visible turn via authenticated loopback `POST /delegate`. Start the pane server first. Its private `loopback.json` holds the bearer token (mode `0600`).
- `node scripts/acp-run.mjs --worktree --compact --verify "npm test" --max-retries 1 "Fix the failing test"` runs headlessly. Add `--telemetry` for a local JSONL log. Both `acp-run` and `acp-pane` support `--require-clean-git` and exit 3 on exhausted verification.
- `acp-pipeline` can scout, run a worker, verify, and request an external review with fix rounds. Save its JSON report for `acp-integrate`, which cherry-picks committed changes from a successful report, a Run-Set batch file, or ordered `--branches`. A conflict aborts the current pick and retains earlier picks. Optional `--cleanup` runs after success and preserves dirty worktrees.

```sh
node scripts/acp-pipeline.mjs --worktree --scout --verify "npm test" --review "Fix the parser and commit the change" > report.json
node scripts/acp-integrate.mjs --batch-file report.json --target-branch integration --verify "npm test"
```

Fresh worktrees link the source checkout’s existing `node_modules` when possible. Dependencies are shared, so avoid modifying them from an isolated task. CLI worktrees live under `<dataDir>/cli/worktrees` and survive pane restarts.

### Modes and workspace safety

The pane starts in `Ask` mode. Whichever mode you pick (`Ask`, `Auto`, `Plan`, or an agent-specific mode) persists globally across sessions, chats, and restarts. Client-side writes outside the active workspace, including writes through symlinks, always ask for confirmation. When an agent asks a structured question (ACP form elicitation — for example OpenCode's `question` tool), it appears as a form above the composer with its options and an optional custom-answer field; answering sends the choice back to the model, and cancelling lets it continue without one. Headless/delegated runs with no pane open are cancelled immediately rather than left waiting.

Links in agent replies open on click: web links open in your browser, and file links (`src/a.ts`, `src/a.ts:42`, `./out.png`, `file:///...`) open in a side-pane file tab. The global view has no side pane, so there a file link copies its path instead.

### Headless CLI (`acp-run`)

You can run any configured ACP agent from the shell or via Antigravity `run_command` (`node scripts/acp-run.mjs --agent claude --model sonnet --effort high --mode auto --json "<prompt>"`). `--effort <level>` is applied after `--model`; the JSON output reports the resolved `effort` and an optional `effortWarning`. It prints live progress to `stderr` and structured JSON to `stdout`, enforces workspace write boundaries, and supports native background wakeup without blocking MCP stdio. The output includes a `resumeCommand` (`claude --resume <id>`, `codex resume <id>`, `opencode -s <id>`, `agy --conversation <id>`) to continue in the vendor's native TUI. The plugin also includes the `acp-headless` skill (`skills/acp-headless/SKILL.md`).

### Session lifecycle

The **×** on a tab only closes the tab; the session stays in **History** and reopens from there. Deleting a session from **History** asks for confirmation and propagates the removal to the ACP agent. When the agent advertises `session/delete` (such as OpenCode or Claude Code), the plugin deletes the session from the agent's store permanently. Otherwise, it falls back to `session/close` if advertised, or removes local history with a warning if neither capability is supported. You can also pass `localOnly: true` to `acp_session_delete` to keep the agent-side session. History bulk cleanup passes `finishedAgentOnly: true` so the server can skip sessions that have become ineligible. On server shutdown, the server closes bound ACP sessions via `session/close` before terminating agent processes.

## Prerequisites

- Node.js 22+
- Antigravity (with MCP Apps and plugin hooks)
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

Open ACP from Antigravity's side pane `+` menu or left sidebar, or ask Gemini to open the ACP pane.

## Custom ACP agents

Add other ACP-compatible agents in `${PLUGIN_DATA}/agents.json` (typically `~/.gemini/antigravity/plugin_data/acp-agy/agents.json`):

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

By default, the dogfood host runs agents in an isolated temp workspace seeded with sample files (`README.md`, `package.json`, `src/server/hello.mjs`) so read-only prompts have something to read. Pass `--cwd <dir>` to test against a real project; nothing is seeded into an explicit `--cwd`.

The dogfood mock agent reacts to prompt triggers: `[tools:N]` runs N tool-call bursts across read, edit, execute, and search; `[think:long]` streams a multi-paragraph thought for about 3.6 s; `[fail]` ends one tool as `failed` and can be combined with `[tools:N]`. It also supports `[ask]`, `[write:path]`, `[slow:ms]`, and `[crash]`, and advertises an `effort` (`thought_level`) select option.

## Architecture

- `plugin.json`, `mcp_config.json`, `hooks.json`, `rules/AGENTS.md`: Antigravity plugin bundle metadata, stdio MCP server config, workspace sync hooks, and Gemini delegation rules.
- `scripts/sync-workspace-hook.mjs`: Atomic hook that writes the active workspace context and a bounded per-conversation map to `${PLUGIN_DATA}/active-workspace.json`.
- `src/server/`: Shared stdio MCP server (`mcp-server.mjs`, `index.mjs`), multi-agent hub (`acp-hub.mjs`), ACP stdio connection wrapper (`acp-connection.mjs`), symlink-safe FS and terminal handlers (`fs-terminal.mjs`), agent registry (`agent-registry.mjs`), event bus (`event-bus.mjs`), loopback SSE/widget server (`sse-server.mjs`), widget store & sandboxed viewer (`widget-store.mjs`), built-in `acp-genui` stdio MCP server (`genui-mcp.mjs`), and persistent JSON stores (`stores.mjs`).
- `src/ui/`: React and `@modelcontextprotocol/ext-apps/react` single-file MCP App compiled via `esbuild` (`build.mjs`).
