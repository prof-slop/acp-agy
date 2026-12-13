---
name: acp-delegate
description: Use when delegating a prompt, review, or edit task to a local ACP side-pane agent (Claude Code, Codex, OpenCode, Antigravity, or custom), routing to a named tab, queueing or staging a prompt, waiting at zero tokens, or running parallel isolated worktrees with acp_delegate, acp_wait, acp_run_set, or acp-wait.mjs instead of editing directly.
---

# ACP Delegation (`acp_delegate`)

Delegate to subscription-backed ACP agents through the side pane when the user
wants the work watched or approved live there. For pane-less runs use the
`acp-headless` skill (`scripts/acp-run.mjs`) instead.

## Discover before delegating

- Call `open_acp` to open or focus the pane (pass `{ cwd }` only to initialize
  a specific directory; omit it to follow the active conversation).
- Call `acp_list_agents` before delegating. It reports installed agents and
  statuses, current defaults (agent, model, mode, `modelsByAgent`), advertised
  models, `effort=[...]` levels, and the `Open tabs:` list. Text output is the
  same in lean and verbose modes.
- Structured output is lean by default (`verbose: false`): agents carry only
  `id`, `name`, `status`, `defaultModel`, `modelIds`, and effort-option ids
  (plus an id-only `capabilities` shim), and sessions are compact. Pass
  `verbose: true` only when full capabilities/modes/config options are needed.

## Tab routing

- Tabs appear as `[active] sessionId (agent/model, idle|running, "Title")`,
  plus queued markers, under `Open tabs:`. When the user names a tab, agent,
  or model ("tell DeepSeek...", "send to the Sonnet tab..."), find the
  matching tab and pass its `sessionId` to `acp_delegate` so the turn
  continues that exact tab instead of forking a new one.
- To reuse the active idle tab, pass its `sessionId`. Omit the ID to start a
  fresh turn in a new session. A passive `stageOnly` draft can use the focused
  tab when its settings match.

## Delegating, compactly

- `acp_delegate` inherits the pane's active agent, model, and mode. Pass
  `agent`, `model`, `effort`, `mode`, `cwd`, or `sessionId` only as scoped
  overrides — they never mutate saved pane defaults.
- `effort` (reasoning/thought level) must be one of the agent's
  `effort=[...]` levels from `acp_list_agents`; levels can differ per model
  and effort is applied after the model. Check the returned `effort` /
  `effortWarning` (and `model` / `modelWarning`) to confirm what ran.
- Prefer `responseMode: "summary"` for delegated/waited turns: returns one
  concise line (status, sessionId, turnId, touched-file count, tool-failure
  count, verification when present, and `summary.lastAssistantExcerpt`) and
  omits raw `responseText` from `structuredContent`. The default
  `responseMode: "full"` keeps the historical full-text result.
- Pass only a trusted local shell command as `verifyCmd`,
  with optional `maxRetries` (0–3) and `requireCleanGit`. Check `verification.passed`
  even for completed turns. Results carry compact
  `verification` (and `summary.verification`) when the turn recorded any.
- `isolateProcess: true` runs a session in its own agent CLI process.

## Zero-token waiting

- For long turns call `acp_delegate` with `waitSec: 0`. It returns
  immediately with `status: "running"`, the exact `stateFile`, and a
  shell-ready `waitCmd`. Launch that `waitCmd` via `run_command` in the
  background, keep the pane visible for live progress/approvals, and idle —
  Antigravity wakes you when the waiter exits, at 0 tokens.
- `scripts/acp-wait.mjs` exit codes: `0` completed (batch: also
  `partial_error`), `2` needs_permission, `1` error/cancelled/server-exit
  or batch timeout, `124` single-turn timeout.
- `--compact` prints JSON without raw `responseText`, keeping `summary`,
  status, ids, `verification`, `branch`, `worktreePath`, and warnings/errors.
- `--wait-through-permissions` keeps the waiter running silently through a
  non-terminal `needs_permission` instead of exiting `2`, until the user
  approves in the pane, the turn finishes, the waiter times out, or the
  server exits. Without the flag, exit `2` is unchanged.
- `acp_wait` remains the synchronous fallback (waits up to 300s) when no
  background waiter is suitable; pass its `sessionId` (and `turnId`) from a
  `running` delegation, or `waitSec: 0` to check status immediately.
  `acp_wait` accepts the same `responseMode`.

## Permissions

- `needs_permission` means the turn paused for an approval only the pane can
  give. Tell the user to open the ACP pane to approve, or switch the Mode
  pill to `Auto`. A waiter that exited `2` prints the next `waitCmd` (with
  the new `--after-seq`); run it to resume waiting after that approval.
- A terminal headless-blocked `needs_permission` returns actionable guidance
  instead of a dead waiter command — surface it and switch mode/re-run.

## No-wait drop-offs, queueing, and drafts

- Information drop-off (no waiting): for "tell X...", "let X know...",
  "fyi to X", or "drop this off to X", call `acp_delegate` with
  `waitSec: 0` and do NOT call `acp_wait` — confirm the drop-off immediately.
- Busy tab: if the target tab is `running` and the message must go to that
  same tab, call `acp_delegate` with `queueIfBusy: true` and that
  `sessionId`. It returns `status: "queued"` with a queue position and
  starts automatically when the active turn finishes. Without
  `queueIfBusy`, a busy tab returns a busy error. A queued prompt has no
  `turnId`, `stateFile`, or `waitCmd` until it drains and starts.
- Queued prompts persist to disk. After a plugin restart a surviving queue
  returns **paused** (it never auto-runs): `acp_list_agents` shows
  `N queued paused`, and the user resumes/clears it from the `N queued`
  chip in the pane.
- Draft into a tab: for "draft this in X", "stage this for X", or "put this
  in X's input", call `acp_delegate` with `stageOnly: true`. The text lands
  in the composer (`status: "staged"`), works even while the tab is busy,
  spends no turn, and appends below anything already typed there.

## Reading results

- Prefer the compact `summary` already returned by `acp_delegate`,
  `acp_wait`, and `scripts/acp-wait.mjs`: `filesTouched` with added/removed
  counts, `gitChangeset` when available, `lastAssistantExcerpt` (≤1500
  chars), `toolFailures`, `verification` when recorded, `transcriptFile`
  when present, and `pendingPermission` while paused.
- Use `acp_read_session` only when recent turns/touched files beyond that
  summary are genuinely needed.

## Isolated worktrees and parallel Run-Sets

- Single isolated task: pass `isolate: "worktree"` (with optional `baseRef`,
  default `HEAD`) to `acp_delegate` to run on its own `acp/<sessionId>`
  branch/worktree with a dedicated agent process, leaving the main tree clean.
- Parallel work: call `acp_run_set` with an explicit `tasks` list for 2-3
  genuinely non-overlapping tasks. Each task runs in its own worktree and
  dedicated process and may set `agent`, `model`, `effort`, `mode`, `title`,
  or `label`. `maxParallel` is capped at 3; extra tasks queue and drain
  automatically as slots finish. Use single-task `acp_delegate` for one
  task or overlapping edits (no automatic task splitting).
- `acp_run_set` accepts `verifyCmd`, `maxRetries`, and `requireCleanGit` at
  both batch level (defaults for every task) and per-task level.
- Wait at zero tokens with the returned batch `waitCmd`
  (`scripts/acp-wait.mjs`); inspect progress with `acp_run_set_status`;
  review and merge each resulting `acp/<sessionId>` branch with standard
  git workflows.
