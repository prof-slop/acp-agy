# Changelog

All notable fixes, improvements, and behavior changes in `acp-agy` are documented here after every fix commit.

## [Unreleased]

### Added
- Loopback HTTP SSE server (`src/server/sse-server.mjs`, bound strictly to `127.0.0.1` with per-process secret token, 8 s `: ping` heartbeat keeping UI poller liveness active, `connectDomains` resource CSP metadata, and `acp_bootstrap` `sse` config) with `EventSource` streaming and automatic `acp_poll` fallback in `src/ui/App.tsx` so live ACP updates stream during blocking `acp_delegate`/`acp_wait` calls (`#30`, `f3e0152`).
- GitHub Issues workflow CLI (`scripts/gh-issues.mjs`) and mandatory post-fix documentation commit rules in `AGENTS.md`.

### Performance
- Coalesced streaming transcript writes with an in-memory cache (250 ms debounce, flushed on turn boundaries and shutdown), moved session `updatedAt` bumps to turn boundaries, and switched thought/assistant chunk events to lightweight `session/delta` payloads (`#1`, `669e37d`).

- Coalesced long-poll wakeups in `EventBus`: `session/delta` and `session/item` pushes wake pollers after a short unref'd `wakeDelayMs` (default 40 ms) so streamed tokens batch into one `acp_poll` response; permission, agent status, turn, and other events still wake immediately (`#13`).
- Memoized transcript rows (`ToolRow`, `UserRow`, `ThoughtRow`, `ErrorRow`, `AssistantRow` via `React.memo`), cached markdown rendering and diff parsing, and gave `Transcript` ref-backed stable callbacks so streaming deltas re-render only the changed row (`#12`).
- Streaming assistant messages no longer populate the shared markdown cache, so in-flight partials cannot evict finished messages or pin large near-duplicate strings in memory (`#12`).
- Stripped ~40 unused zod v4 locales from `dist/app.html` via an esbuild stub plugin in `build.mjs` (English only) and replaced the direct `zod` import in `src/ui/App.tsx` with the SDK `ResultSchema`; bundle shrank from 834,457 to 571,648 bytes and the build test budget tightened to 620 KB (`#14`).
- Pruned `lastTurnResults` in `deleteSession` (`src/server/acp-hub.mjs`) and stale `pollerLastSeen` entries older than `pollerTtlMs` (default 5 minutes) in `EventBus` (`src/server/event-bus.mjs`) (`#10`, `eba2de9`).
- Cached `prefs.json` and `sessions.json` in memory with mtime/size-validated reload on external modification and write-through on mutations, eliminated duplicate `prefsStore.load()`/`getHookWorkspace()` calls in `workspaceStore.getActiveState()`, and avoided redundant `checkWorkspaceChanged()` calls in `hub.poll()` when returning events (`#15`, `0655e50`).
- Mutated cached transcripts in place via per-session `id -> index` maps in `sessionStore.appendItem`, returned the stored item instead of copying the full transcript array, and skipped per-tool-call `sessions.json` index rewrites in `acp-hub.mjs` (`#16`, `e3bad33`).
- Converted `workspaceStore.searchFiles` to async (`fs/promises`), added a 5 s per-`cwd` file-list cache with in-flight deduplication, and added root `.gitignore` parsing (directory patterns, globs, anchored paths, and negation rules) (`#7`, `8d31909`).

### Fixed
- Stopped subagents from switching the ACP pane to their ephemeral worktrees: `scripts/sync-workspace-hook.mjs` skips subagent payloads and agent worktree paths, and `WorkspaceStore` (`src/server/stores.mjs`) ignores stale ephemeral `cwd` / recent-workspace entries while keeping manual pins, via the shared helper `src/server/ephemeral-workspace.mjs` (`#31`, `4652357`).
- Interleaved assistant transcript bubbles around tool calls in `acp-hub` (`src/server/acp-hub.mjs`): tracked per-bubble `currentAssistantText` separately from cumulative `responseText`, finalized and closed the active assistant bubble before appending new `tool_call` / `tool_call_update` / file-write tool rows, separated segments in `responseText` with `\n\n`, and finalized open assistant bubbles with `currentAssistantText` on turn completion/error (`#29`, `c30078b`).
- Isolated `acp_delegate` explicit `model` overrides when they differ from the focused session (auto-forking a background delegated session without mutating `prefs.json` or the focused session), tracked the actual applied `currentModelId` and surfaced `modelWarning` on unsupported/rejected models in `AcpConnection` and `acp-hub`, and exposed `prefs.modelsByAgent` defaults plus cached model IDs in `acp_list_agents` (`#28`, `9e9afbe`).
- Prevented `.tool-group` and transcript rows from collapsing in `src/ui/styles.css` (`min-height: 0` on `.transcript`, `flex-shrink: 0` on `.transcript > *` and `.code-block`) and added immediate wheel-up (`deltaY < 0`) and `onTouchStart` unpinning in `src/ui/components/Transcript.tsx` so mid-stream scroll-up cancels pending auto-scroll frames instead of snapping back (`#27`, `e813ce4`).
- Session switches re-pin the transcript to the bottom (sticky flag restored via `sessionKey` on `Transcript`). The composer takes focus only on user-initiated switches (picking a session, new session, switching agent) through a `focusSeq` counter that never fires on mount, so Gemini delegation, workspace sync, and opening the pane do not pull focus out of Antigravity's chat (`#23`, `fb6bfc2`, `fa7f2b4`).
- Capped tool rendering in `Transcript.tsx`: detail content mounts only while the `<details>` is open, diffs show the first 200 lines and output the first 20,000 chars with "Show N more lines" / "Show full output" buttons (helpers in `src/ui/truncate.ts`) (`#19`, `fe47e4f`).
- Added live tool status in `Transcript.tsx`: a `prefers-reduced-motion`-aware spinner for `in_progress`/`pending` tools, colored `✓`/`✗` glyphs, failed tools auto-opened once via ref (still user-collapsible), and a "N tools · M running" group summary (`#18`, `8a727ef`).
- Wrapped `onSwitchWorkspaceNow` in `src/ui/App.tsx` (`() => refreshBootstrap(null)`) so clicking "Switch" no longer passes a React `MouseEvent` as `overrideCwd` (`#6`, `19c4bf7`).
- Stripped inherited `ANTIGRAVITY_*` host env vars in `createTerminal` (while allowing explicit `params.env` overrides), required explicit `shell: true` instead of guessing from whitespace, and capped `readTextFile` output at `maxReadBytes` (default 256 KB) with a truncation notice (`#8`, `831ae71`).
- Returned `agentError` from `hub.createSession` and `hub.openSession` when `ensureAcpSessionBound` fails, and surfaced it in `src/ui/App.tsx` via `setErrorBanner` (`#9`, `b1e7624`).
- Propagated session deletion and closing to ACP agents: exposed `sessionCapabilities` in `AcpConnection.getCapabilities()`, added capability-gated `deleteSession` (`session/delete`) and `closeSession` (`session/close`), made `hub.deleteSession` async with active-turn cancellation, `delete` -> `close` -> local-only warning fallback, and `localOnly` option, added best-effort `session/close` on `hub.close()`, added inline confirmation in `TopBar.tsx`, and documented delete-vs-close semantics in `README.md` (`#11`, `2dbab2a`).
- Tracked sticky-bottom scroll state in `Transcript.tsx` from `onScroll` instead of a post-render `< 140` px heuristic, scheduled sticky scrolling with `requestAnimationFrame`, and added a `"Jump to latest ↓"` pill when unpinned new content arrives (`#17`, `af4ed14`).
- Permission banner now marks exactly one primary button (`allow_once`, else the first `allow*` option, else none; `pickPrimaryOptionId`), styles `reject*` options as danger, and shows a "From <session>" label with a "View session" button (`onJumpToSession`) for requests from non-active sessions, replacing inline styles with `.perm-*` classes (`#21`, `a0e67fb`).
- Added `oldestSeq` and `truncated` indicators to `EventBus.poll()` / `acp_poll` and forced UI re-bootstrap in `src/ui/App.tsx` whenever the event ring drops events behind the client cursor (`#2`, `5363ba5`).
- Invalidated `agentMetaCache` on ACP child process exit and hub shutdown so models, modes, and commands re-probe cleanly after restarts (`#3`, `3a2b95c`).
- Closed temporary ACP probe sessions (`AcpConnection.closeSession`) immediately after reading capabilities in `probeAgent` (`#4`, `e20e683`).
- Declared `zod` (`^4.0.0`) explicitly in `package.json` dependencies instead of relying on transitive hoisting (`#5`, `ef39c12`).
- Fixed `scripts/gh-issues.mjs view` printing nothing when stdout is not a TTY: non-TTY now uses `gh issue view --json` and a new `formatIssueView` helper to print title, state, labels, body, and comments; `buildGhArgs` takes an `{ isTTY }` option and stays pure (`#24`, `df15dc6`).
- Added keyboard navigation and ARIA roles to the sessions, workspace, agent, model and mode popovers via a shared `useMenuKeyboard` hook (`aria-haspopup`/`aria-expanded` triggers, focus on open, Arrow/Home/End skipping disabled items, Escape returns focus to the trigger, Tab closes). Sessions, agent, model and mode are `role="menu"` with `menuitem`/`menuitemradio`; the workspace popover holds the path input and Pin/Follow buttons, so it is `role="dialog"` (`kind: 'dialog'`) with recent workspaces kept in the Tab order and arrow-navigable via `data-nav-item`, and typing in its input is not hijacked. Session rows are a `menuitem` button with the delete controls as siblings, so pressing Enter on "Delete?" no longer also selects the session (`#22`, `f500bca`, `731fcd9`).
- Collapsed tool rows in `Transcript.tsx` no longer parse diffs or cap output (`parseDiffLines`/`capLines`/`capText` are gated on `isOpen`), auto-opened failed tools set `isOpen` immediately instead of flashing an empty frame, and truncation buttons say "1 more line" vs "N more lines". Popovers return focus to their trigger after a Model/Mode/Agent or Workspace action instead of dropping it to `<body>`, the workspace dialog focuses its path input when there are no recent workspaces, and the path input (`Workspace path`) and composer textarea (`Message <agent>`) have accessible names (`#26`, `79910f0`).

## [0.1.0] - 2026-12-05

### Added
- Initial `acp-agy` Antigravity-native MCP App side-pane and sidebar plugin (`aux_pane` + `global`) powered by `@agentclientprotocol/sdk` v2.12.1.
- Built-in ACP adapters for Claude Code (`@agentclientprotocol/claude-agent-acp`), Codex (`@agentclientprotocol/codex-acp`), OpenCode (`opencode acp`), and custom `${PLUGIN_DATA}/agents.json` agents.
- Automatic active-workspace sync via `hooks.json` (`SessionStart` / `PreInvocation`) and `scripts/sync-workspace-hook.mjs`.
- Bidirectional Gemini collaboration tools (`open_acp`, `acp_list_agents`, `acp_delegate`, `acp_wait`, `acp_read_session`) and 12 app-only MCP tools.
- Antigravity-native React single-file UI (`dist/app.html`, < 1 MiB) with floating bottom composer, `@file` mentions, `/` slash commands, collapsible thought/tool cards, unified diffs, and light/dark host token inheritance.

### Fixed
- Resolved symlinked plugin entrypoint detection in `src/server/index.mjs` and `scripts/sync-workspace-hook.mjs` using `realpathSync` (`c8d43e6`).
- Hardened dangling-symlink containment in `writeTextFile`, guarded `session/load` history replay against tool duplication, fixed `codex-acp` mode mapping and grouped `configOptions` parsing, and closed UI/hub state-sync races (`b6992fb`).
