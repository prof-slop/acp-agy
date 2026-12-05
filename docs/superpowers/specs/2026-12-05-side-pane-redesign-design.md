# ACP Side-Pane Redesign — Conversation Tabs, Model Effort Selector, Collapsible Tool Groups & Auto-Scrolling Thought Streamer

**Date:** 2026-12-05
**Status:** Draft (pending user approval)
**Scope:** Server (`stores.mjs`, `acp-connection.mjs`, `acp-hub.mjs`, `mcp-server.mjs`) and UI (`App.tsx`, `TopBar.tsx`, `Composer.tsx`, `Transcript.tsx`, `types.ts`, `styles.css`)

---

## 1. Intent & Why

Users run multiple ACP agents/models (e.g., Claude Opus, Codex, OpenCode DeepSeek) in the Antigravity side pane (~360–400 px wide) to analyze a problem from different angles and send or attach the best findings back into the active Antigravity (Gemini) conversation — or have Gemini delegate work to ACP.

Today four friction points get in the way of that workflow:

1. **No quick switching between models tied to the current conversation:** `TopBar` only has a flat workspace session dropdown (`sessions.json` is keyed by `cwd` only, not `conversationId`), so juggling 2–3 models in one Antigravity conversation is slow and mixes unrelated conversations from the same repo.
2. **No effort / reasoning-level selector:** ACP agents already advertise effort options via `configOptions` (`category: "thought_level"`), and the server already has `acp_session_configure({ configId, value })`, but the UI drops `configOptions` and exposes no Effort control.
3. **Uncollapsed tool bursts flood the transcript:** Individual `ToolRow` items collapse, but the wrapping `.tool-group` is a plain `<div>`, so a burst of 10–15 tool calls stays stacked open and pushes answers off screen.
4. **Thought streaming stalls visually and has heavy OS scrollbars:** `.thought-body` is capped at `200px` with `overflow-y: auto` and never auto-scrolls itself, so streaming freezes on the opening lines; React also forces `<details open={Boolean(item.streaming)}>` on every delta (fighting manual collapse), and unstyled OS scrollbars clash inside the narrow pane.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Conversation-scoped tabs:** Every tab in the top bar belongs to the active Antigravity `conversationId`, letting the user flip between parallel agent/model sessions in one click and send/attach findings back to that same Gemini conversation.
- **Dynamic model Effort selector:** Surface ACP `thought_level` / reasoning-effort options as a first-class pill next to the Model pill whenever supported by the active agent/model, updating live when the model changes.
- **Collapsible multi-tool groups:** Collapse bursts of 2+ consecutive tool calls behind a single compact header (showing count, running spinner, or failure status), auto-expanding on failure.
- **A1 Auto-scrolling thought streamer & scrollbar polish:** Stream live reasoning inside a ~5-line auto-scrolling viewport with a top fade mask and no visible scrollbar while live, pausing on scroll-up with a tiny `↓ Follow` pill, expanding with a thin 4 px translucent rail on click, and auto-collapsing cleanly once finished; apply subtle hover-reveal scrollbars to the main transcript.

### Non-Goals
- Multi-pane split view inside the ~380 px side pane.
- Hardcoding static per-model effort tables in `acp-agy` (effort options must come from ACP `configOptions`).
- Changing how `acp_delegate` / `acp_wait` MCP tool contracts work for external callers (existing parameters and responses remain backward-compatible).
- Deleting or migrating away old `sessions.json` entries that lack a `conversationId`.

### Anti-Goals
- **Breaking legacy sessions or standalone/dogfood mode:** When `workspace.conversationId` is `null` (e.g., manual workspace pin without hook or `npm run dogfood:ui`), the pane must still show workspace sessions as tabs rather than an empty bar.
- **Tabs jumping order mid-conversation:** Tab order must stay stable (creation order), never reshuffling every time a turn finishes.
- **Fighting user interaction:** React must never re-open a thought block the user manually collapsed, never re-collapse a tool group or thought the user manually expanded, and never yank the thought viewport back to the bottom after the user scrolls up to read.
- **Bundle bloat:** `dist/app.html` must stay self-contained, CSP-clean, and within the existing 620 KB build test budget (well under 1 MiB).

---

## 3. Constraints

- **Narrow surface:** Must stay comfortable at 360–400 px width (Composer stays 1 row when space permits and wraps cleanly to at most 2 rows with 4 pills at 360 px — never 3 rows — keeping `#39`'s `.ctrl-pill-label` `max-width: 150px` truncation and existing test assertions intact).
- **Theme parity:** Must look clean in both Light and Dark Antigravity host themes using CSS `light-dark(...)` / `color-mix(...)` tokens.
- **Accessibility:** All new interactive controls (tabs, effort popover, collapsible tool group toggle, thought expand/collapse) must maintain keyboard navigation and ARIA semantics (`role="tablist"` / `role="tab"`, `role="menu"` / `menuitemradio`, `aria-expanded`).
- **Existing tests & invariants:** All 103 existing tests must remain green; `#23` focus rules (never steal focus from Antigravity chat on bootstrap/poll) and `#42` post-turn background updates must remain intact.

---

## 4. Approaches Considered

| Approach | Summary | Trade-offs |
|---|---|---|
| **1. Server-Backed Convo Tabs + Native ACP `thought_level` (Picked)** | Tag `SessionRecord` with optional `conversationId` in `sessions.json`; detect `conversationId` changes in `acp-hub.mjs`; extract & propagate `thought_level` `configOptions` per-session; implement collapsible `.tool-group` and A1 `ThoughtRow` in `Transcript.tsx`. | Small, cohesive server + UI footprint; backward-compatible; tabs survive pane reloads and stay in sync with `acp_delegate`; Effort stays accurate across Claude, Codex, and OpenCode models without hardcoded tables. |
| **2. UI-Only Tabs + Generic Settings Popover** | Keep `sessions.json` unchanged and track tabs in webview `localStorage`; hide non-mode/model `configOptions` inside a generic gear menu. | Sandboxed webview `localStorage` is fragile across reloads; server-side `acp_delegate` wouldn't stay synced with tabs; adds extra click friction for Effort. |
| **3. First-Class Tab Groups + Split-Pane View** | New tab-group storage model and side-by-side multi-model columns inside the pane. | Unreadable at ~190 px per column in a 380 px side pane; unnecessary MCP/server complexity. |

**Decision:** User approved **Approach 1** and selected visual variant **A1 (Compact Stream — No Scrollbar While Live + Thin on Expand)** in the Visual Companion.

---

## 5. Detailed Design

*(Items explicitly chosen by the user are marked **User decision**; details filled in to keep the design complete are marked **Builder/designer call**.)*

### 5.1 Conversation-Scoped Tabs

- **Scope & purpose (User decision):** Tabs belong to the active Antigravity `conversationId` so all tabs connect to the same main conversation and support multi-model analysis + `↗ Send to Gemini` / `+ Attach` workflows without cross-conversation clutter.
- **Storage (`src/server/stores.mjs`):**
  - Add optional `conversationId: string | null` to `SessionRecord` in `createSessionStore` (`create` and `update`), normalized via `normalizeNonEmpty`, defaulting to `null` for legacy records.
  - `sessionStore.list(cwd)` keeps returning all sessions in `cwd` sorted by `updatedAt` desc (backward-compatible for `readSession` and history).
- **Conversation change detection & pinned/overridden workspaces (`src/server/stores.mjs`, `src/server/acp-hub.mjs`):**
  - **Pinned / `cwd`-overridden scoping (*designer call*):** Because pinning a workspace explicitly means *"stop following the active Antigravity conversation and browse this repo manually"*, `workspaceStore.getActiveState()` returns `conversationId: null` whenever `pinned === true`, and `hub.bootstrap({ cwd })` clears `conversationId: null` when `effectiveCwd !== workspace.cwd`. Both cases then cleanly fall back to workspace-scoped tabs (showing all sessions in that repo rather than filtering by another repo's `hook.conversationId`).
  - Track `lastObservedConversationId` alongside `lastObservedHookCwd` in `checkWorkspaceChanged()`.
  - When `!state.pinned` and either `state.hookCwd` OR `state.conversationId` changes, clear `focusedSessionId` if it does not match the new `(cwd, conversationId)` and emit `workspace/changed` with the updated `workspace` (which already carries `conversationId`).
  - Stamp `conversationId: workspaceStore.getActiveState().conversationId` automatically in `createSession()` (covering both UI `+` / agent-switch and `acp_delegate` new sessions).
  - In `bootstrap()`, prefer selecting `activeSession` from sessions matching the active `conversationId` (when non-null) before falling back to `null` (so switching to a fresh Antigravity conversation starts clean instead of pulling in an unrelated conversation's transcript).
  - In `delegatePrompt()`, when reusing an idle `focusedSessionId` (`!sessionId && !newSession`), also require `focused.conversationId === activeConversationId` (when `activeConversationId` is non-null) so Gemini delegations attach to tabs of the current conversation.
- **TopBar tab strip (`src/ui/components/TopBar.tsx`, `src/ui/styles.css` — User decision: Compact Stream single-row layout):**
  - Replace the single left session-title dropdown with:
    1. **Horizontally scrollable tab strip** (`role="tablist"`, hidden scrollbar) showing tabs for the active `conversationId` (or all workspace sessions when `workspace.conversationId` is `null` — *designer call* so standalone/pinned/dogfood mode works smoothly).
    2. **Tab ordering (*designer call*):** Sort tabs by `createdAt` ascending (left-to-right creation order) so tabs never jump around when turns finish.
    3. **Tab label & status (*designer call*):** Status dot (pulsing `.dot.busy` when in `backgroundRuns`, otherwise agent color dot `.dot.claude` / `.dot.codex` / `.dot.opencode`) + concise label derived from model short name (e.g., `Opus`, `DeepSeek`, `gpt-6-luna`) or agent name when no model is set, with full title + agent + model in `title` tooltip. If multiple tabs share the same short label, append a subtle suffix (`Opus · 2` or short title snippet) so they stay distinguishable.
    4. **`+` button** right after the tabs to create a new tab in the current `conversationId`.
    5. **Compact history trigger (`▾`)** on the right (next to the `.ws-chip` workspace pill) opening the existing workspace sessions popover (sorted by `updatedAt` desc, showing all sessions in the workspace with two-step delete confirmation). If the user opens an older session from another/legacy conversation, render it temporarily at the end of the tab strip while active without mutating its stored `conversationId` (*designer call*).
  - **Closing/deleting a tab (*designer call*):** Keep permanent deletion behind the history popover's existing two-step confirm (and optionally a subtle `×` on hover of the active/hovered tab that triggers inline confirm or delegates to delete — left to builder whether to include hover `×` with confirm or keep delete in `▾` to avoid accidental deletes in a narrow strip).
    - **Resolved (`#56`, `#59`):** each tab is one rounded pill containing the tab button and a sibling `×`. Clicking `×` opens a vertical `.tab-delete-popover` anchored under that tab (a child of `.topbar`, outside the scrolling `.tab-strip`, clamped to the bar width) with `Delete session` and `Cancel`; Escape, an outside click, or switching tabs cancels.
  - **Switching agents (`App.tsx`):** Preserves current behavior — if the active tab has turns (`transcript.length > 0`), switching Agent creates a new tab in the same `conversationId` so the previous model's tab stays open for comparison; if empty (0 turns), it replaces the empty tab in place.

### 5.2 Model Effort Selector (Native ACP `thought_level`)

- **ACP extraction (`src/server/acp-connection.mjs`):**
  - Extend `extractSessionMeta(res)` to extract an `effort` object from `configOptions`:
    - Locate the config option where `c?.category === 'thought_level'`, falling back to `['thought_level', 'reasoning_effort', 'effort'].includes(String(c?.id || '').toLowerCase())`.
    - Return `effort: { configId: String(opt.id), name: opt.name || 'Effort', currentValue: opt.currentValue != null ? String(opt.currentValue) : null, options: flattenConfigSelectOptions(opt.options) }` (or `null` if none is advertised).
  - Keep `configOptions` raw array alongside extracted `effort` in `sessionMeta`.
  - When `setModel()` or `setConfigOption()` receives updated `configOptions` in the response, `mergeConfigOptions()` refreshes `effort` as well as `models`/`modes`.
- **Hub state, persistence & events (`src/server/acp-hub.mjs`, `src/server/stores.mjs`):**
  - **Per-session runtime & persistence (*designer call*):**
    - Store `effortByKey` (map of `${agentId}:${modelId}` → value, plus `${agentId}` fallback) in `prefs.json` (`createPrefsStore`), and optional `effortConfigId` / `effortValue` on `SessionRecord` in `sessions.json`.
    - Cache `effort` in `agentMetaCache` (from `probeAgent` / `ensureAcpSessionBound`) AND per-session in `sessionRuntime` (`rt.effort`, `rt.configOptions`).
    - Return `capabilities` including `configOptions` and `effort` from `probeAgent`, `createSession`, `openSession`, and `bootstrap` (resolving `activeSession`'s runtime `effort` if bound).
    - Emit `effort` and `configOptions` on `session/meta` events (including `sessionId` and `agentId`) whenever `config_option_update` arrives OR after `setModel` / `setConfigOption` in `configureSession`.
    - In `configureSession({ sessionId, agentId, modelId, mode, configId, value })`:
      - When `configId` matches the session's effort `configId` (or `category === 'thought_level'`), apply `conn.setConfigOption(rt.acpSessionId, configId, value)`, update `rt.effort`, update `SessionRecord` (`effortConfigId`, `effortValue`), persist to `prefsStore` (`effortByKey`), emit `session/meta` + `session/updated`, and return the refreshed `{ prefs, session, capabilities }`.
      - **Model switch effort sync (*designer call*):** When `modelId` changes on an already-bound session, first call `conn.setModel(rt.acpSessionId, modelId)` and inspect the refreshed `effort` metadata from `mergeConfigOptions()`. If `prefs.effortByKey["${agentId}:${newModelId}"]` exists and is valid in the new model's `effort.options` (and differs from `effort.currentValue`), chain `conn.setConfigOption(rt.acpSessionId, effort.configId, savedEffort)` (non-fatal if rejected). Otherwise adopt the new model's advertised `effort.currentValue` (or `null` if the new model exposes no effort option) and sync `SessionRecord.effortConfigId` / `SessionRecord.effortValue` so reloads never carry over a stale effort from the previous model. Emit the refreshed `session/meta` + `session/updated`.
    - In `ensureAcpSessionBound`: after model binding, if a desired effort value exists (from `session.effortValue` or `prefs.effortByKey`) and is present in the bound session's advertised `effort.options` and differs from `effort.currentValue`, apply it via `conn.setConfigOption` (non-fatal if rejected).
- **UI (`src/ui/App.tsx`, `src/ui/components/Composer.tsx`, `src/ui/types.ts`):**
  - Add `EffortOption` / `EffortConfig` (`{ configId, name, currentValue, options }`) to `AgentCapabilities` and `SessionRecord` (`effortConfigId?: string | null`, `effortValue?: string | null`) in `types.ts`.
  - Store `configOptions` and `effort` in `App.tsx` (`agentCaps` and per-session `sessionEffortMap` keyed by `sessionId`, falling back to `agentCaps[selectedAgentId]?.effort` so switching tabs or models immediately reflects that session's exact effort options!).
  - In `Composer.tsx`, render the Effort pill (`.ctrl-pill.effort`, subtle purple accent matching mockup A1) directly after the Model pill **only when** `effort && effort.options.length > 0`.
  - Clicking opens an upward popover (`openMenu === 'effort'`, wired with `useMenuKeyboard` + `menuitemradio`) showing the effort options and descriptions; selecting calls `onSelectEffort(effort.configId, option.id)` → `acp_session_configure`.

### 5.3 Collapsible Tool Calls List

- **Grouping (`src/ui/components/Transcript.tsx`, `src/ui/styles.css`):**
  - Single tool call (`block.items.length === 1`): render `<ToolRow />` directly inside `.tool-group` with no extra group toggle header (avoids redundant double-collapse for 1 tool).
  - Multi-tool burst (`block.items.length > 1`): render a dedicated `ToolGroupBlock` component with a clickable `.tool-group-toggle` button (`aria-expanded={isOpen}`):
    - Left: rotating chevron (`▸` / `▾`) + summary (`6 tools · 1 running`, `6 tools · 1 failed`, or `6 tools`).
    - Right: live `.tool-spinner` while any tool in the group is `in_progress`/`pending`, `✗` if any failed, or `✓` when all completed.
  - **Open/closed lifecycle (*designer call*):**
    - Defaults to **collapsed** (`isOpen = false`) so multi-tool runs stay compact in the narrow pane.
    - **Auto-expands once** if any item in the group transitions to `status === 'failed'` (tracked via `autoOpenedRef`, so the user can still collapse it afterward).
    - Children (`ToolRow` list) only mount when `isOpen` is `true` (preserving `#26` lazy rendering performance).

### 5.4 A1 Auto-Scrolling Thought Streamer & Scrollbar Polish

- **Visual direction (User decision — Mockup A1):**
  - Compact rounded thought card (`.thought-card`, tinted subtle blue border/background `.streaming` while active).
  - **Header (`.thought-head`):**
    - Left: pulsing blue dot while streaming (muted chevron when finished) + live label (`Thinking · 4s` while streaming, `Thought for 8s` when finished). While streaming, a lightweight 1 s interval updates the live elapsed seconds so the timer visibly ticks even between sparse thought chunks (*designer call*).
    - Right: tiny `↓ Follow` button (shown only when streaming AND the user scrolled up to unpin) + `Expand` / `Collapse` toggle (or chevron when collapsed).
  - **Viewport (`.thought-viewport` / `.thought-scroll`):**
    - **Live compact mode** (`streaming && viewMode === 'live'`): `max-height: 82px` (~5 lines), left accent bar, CSS top fade mask (`mask-image: linear-gradient(to bottom, transparent 0%, black 24%, black 100%)`), and **hidden scrollbar** (`scrollbar-width: none`; `::-webkit-scrollbar { display: none }`). Still scrollable via trackpad/wheel!
    - **Auto-follow logic:** Whenever `item.text` updates in live mode and `pinnedRef.current === true`, smoothly anchor `el.scrollTop = el.scrollHeight` via `requestAnimationFrame` (guarded by `programmaticScrollRef` just like `Transcript.tsx` so programmatic scrolls never trip the user-scroll handler). User wheel-up / touch / scroll away from bottom (`distance > 12px`) sets `pinnedRef.current = false` and shows `↓ Follow`; scrolling back to bottom or clicking `↓ Follow` re-pins and scrolls to bottom.
    - **Expanded mode** (`viewMode === 'expanded'`): removes the top fade mask, raises `max-height: 220px`, and shows a thin **4 px translucent scrollbar rail** (`rgba(...)` / `color-mix(...)` matching Light and Dark themes).
    - **Collapsed mode** (`viewMode === 'collapsed'`): hides the viewport, rendering only the compact header row.
    - **Transition when streaming finishes (`streaming: true -> false`):**
      - If the user left it in `live` mode, automatically transition to `collapsed` (`Thought for Ns`).
      - If the user explicitly clicked `Expand` while streaming, keep it `expanded` so we don't yank text away while they're reading (*designer call*).
      - If the user explicitly collapsed it while streaming, keep it `collapsed` (never re-open on subsequent deltas).
- **Main transcript scrollbar polish (`src/ui/styles.css` — *designer call*):**
  - Style `.transcript` with a 5 px rounded translucent scrollbar thumb that is transparent at rest and fades in softly on `.transcript:hover` (using `color-mix(in srgb, var(--fg) 18%, transparent)` so it adapts cleanly to Light and Dark themes).

---

## 6. What's Left to the Builder

- Exact file/helper decomposition (e.g., extracting `formatTabLabel`, `extractEffortOption`, `ToolGroupBlock`, `ThoughtRow` sub-helpers).
- Exact CSS spacing, transitions, and `color-mix` percentages matching existing `styles.css` conventions.
- Whether tab close/delete lives exclusively in the `▾` history popover or also adds a hover `×` with inline confirm on tabs (must never delete permanently on a single accidental click).
- Exact test helper fixtures in `test/acp-hub.test.mjs`, `test/stores.test.mjs`, `test/composer-ui.test.mjs`, and `test/transcript-scroll.test.mjs` (or a new focused UI test file).

---

## 7. Verification Criteria

1. `npm run build && npx tsc --noEmit && npm test` passes with 0 errors and `dist/app.html` within the 620 KB build test budget.
2. **Server tests:**
   - `SessionRecord.conversationId` persistence, `checkWorkspaceChanged()` firing on `conversationId` switch in the same `cwd`, `bootstrap()` active-session scoping, and `delegatePrompt()` conversation scoping.
   - `extractSessionMeta()` extracting `thought_level` / `reasoning_effort` / `effort` `configOptions`; `configureSession()` applying and persisting effort and emitting updated `session/meta` when `setModel()` changes available effort options.
3. **UI tests:**
   - `TopBar`: renders conversation-scoped tabs in `createdAt` order, switches tabs on click, preserves workspace history in `▾` popover, falls back cleanly when `conversationId` is `null`.
   - `Composer`: renders Effort pill only when options exist, opens keyboard-navigable menu, calls `onSelectEffort(configId, value)`.
   - `Transcript`: collapses multi-tool groups by default, keeps single tool ungrouped, auto-expands failed tool group once; `ThoughtRow` auto-scrolls while live, unpins on scroll-up with `↓ Follow`, never fights manual collapse/expand, and auto-collapses from live mode when streaming ends.
4. Optional visual smoke check via `npm run dogfood:ui` in both Light and Dark themes at 380 px width.

---

## 8. Additional UI Polish Findings (Review — 2026-12-05)

> **Scope note:** These findings come from a visual review of the current pane (`npm run dogfood:ui`, 360 px, Light + Dark) and are **follow-up recommendations, not part of the scope in §5**. They are written to be compatible with §5 so they can land after it without rework. Items are ordered by impact-to-effort.

### 8.1 Observations from the current build

- **Flat hierarchy:** The thought summary (`Thought for 1s`), the tool row, and the agent reply all read at a similar visual weight, so the answer — the thing the user came for — does not stand out.
- **Thought summary affordance:** The `▸` marker before `Thought for Ns` renders as a tiny dot at 12 px `--fg-3` and reads like a stray character rather than a disclosure control (superseded in part by §5.4's `.thought-card`, but the header contrast still matters).
- **Session title truncation:** Prompt-derived titles (e.g. `Summarize the repo architectu…`) truncate early and carry no agent/model identity (addressed by §5.1 tabs).
- **Empty state:** Centered in a large void with no actionable next step; the agent's advertised commands (`/review`, `/test`) are invisible until the user types `/`.
- **Pill uniformity:** Agent, Model, and Mode pills share identical styling, so the primary choice (Agent) does not lead; adding the Effort pill (§5.2) makes the row denser still.
- **Radius drift:** Corner radii vary between 7 / 9 / 12 / 13 px across `.session-trigger`, `.tool-group`, `.user-bubble`, `.composer-card`.
- **Reduced motion is partial:** `@media (prefers-reduced-motion: reduce)` only covers `.tool-spinner`; pulsing `.dot.busy` and the new streaming dots in §5.4 are not covered.
- **Light-theme contrast:** `--fg-3` (`#6b7280`) on `--color-background-secondary` (`#f6f7f9`) is borderline for WCAG AA at the 11–12 px sizes used for thought summaries, timestamps, and pill labels.
- **Mock agent coverage:** `test/mock-acp-agent.mjs` emits one short thought and one tool call, so tool bursts, long thought streams, failed tools, and effort options cannot be checked visually in dogfood mode.

### 8.2 Recommendations

**P1 — Reading hierarchy (highest impact)**
- Give the agent reply the strongest contrast (`--fg`, 13–13.5 px, `line-height ≈ 1.55`); keep thoughts and tools a step down (`--fg-3`, 12 px).
- Add a faint per-turn attribution line above each agent reply (e.g. `Opus · 4s`), so model provenance stays visible in the transcript once multiple model tabs exist (§5.1). Host hover actions (copy, `↗ Send to Gemini`, `+ Attach`) on that line instead of floating buttons.
- Spacing rhythm: tighten spacing *within* a turn (user → thought → tools → reply, ~6–8 px) and widen it *between* turns (~18–20 px) so each exchange reads as one unit.

**P1 — Empty state that leads somewhere**
- Render 2–3 starter chips under the empty-state copy, sourced from the agent's advertised `commands` (already in `agentCaps[...].commands`), falling back to generic prompts (`Explain this repo`, `Review current diff`). Clicking inserts into the composer, never auto-sends.
- Anchor the empty state toward the lower third (near the composer) rather than dead center.

**P2 — Tool rows**
- Prefix each tool title with a small kind glyph (`read`, `edit`, `execute`, `search`, `fetch`) for shape-based scanning in the narrow pane.
- Path rendering: emphasize the basename in `--fg`, dim the directory, and middle-ellipsize long paths so the filename never truncates away.
- Show elapsed duration (`0.3s`) beside the `✓` on completed tools; give failed rows a subtle danger-tinted background in addition to the existing red title.

**P2 — Composer**
- Visual priority inside `.composer-pills`: Agent pill at full contrast; Model / Mode / Effort quieter (`--fg-3` text, no border until hover) so the row stays light with four pills.
- Make the idle send button visibly distinct between *empty* (muted) and *ready* (`--accent` fill) states, rather than relying on `disabled` opacity alone. (The existing `.send-btn.stop` swap while running should be kept.)
- Shorten the placeholder after the first turn (`Reply to <Agent>…`); the `@` / `/` hint is only needed until the user has seen it.

**P3 — Top bar**
- Reduce height to ~36 px with a single hairline bottom border to reclaim vertical space in the pane.
- Make the `.ws-chip` dot meaningful: distinct colors for `synced` / `pinned` / manual, explained in the chip's `title` tooltip.

**P3 — System polish**
- Normalize radii to a 3-step scale (6 / 10 / 14 px) via CSS custom properties.
- Reserve `--accent` for focus rings and the primary action only.
- Extend the reduced-motion media query to `.dot.busy` pulses and the §5.4 streaming indicators.
- Nudge light-theme `--fg-3` usage at ≤ 12 px toward `--fg-2`, or darken the token, to clear AA.

**Test fixture (enables visual review of §5 and §8)**
- Extend `test/mock-acp-agent.mjs` with prompt triggers such as `[tools:N]` (N consecutive tool calls), `[think:long]` (multi-second chunked thought stream), `[fail]` (a failed tool call), and advertise a `thought_level` `configOption` so tool groups, the thought streamer, and the Effort pill can be exercised in `npm run dogfood:ui`.

### 8.3 Suggested order

1. Mock agent triggers (unblocks visual verification of everything else).
2. P1 reading hierarchy + per-turn attribution.
3. P1 empty-state starter chips.
4. P2 tool row and composer refinements.
5. P3 top bar and system polish.
