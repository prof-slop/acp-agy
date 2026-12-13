# ACP Side Pane (`acp-agy`)

Local agents (Claude Code, Codex, OpenCode, Antigravity, custom) run via `acp-agy_acp_panel`.
Prefer `acp_delegate` (one pane task), `acp_run_set` (2-3 parallel), or `scripts/acp-run.mjs` (`acp-run`) headless.
Detail lives in the `acp-delegate` skill; headless detail in `acp-headless`.

- Call `open_acp` to open/focus the pane (omit `{ cwd }` to follow the active conversation); do so first for live watch/approvals.
- Call `acp_list_agents` first: agents, models, `effort=[...]`, defaults, and `Open tabs:` (`[active] sessionId (agent/model, idle|running, "Title")`).
- Routing: match the named agent/model/title in `Open tabs:` and pass its
  `sessionId` to `acp_delegate`. To reuse the active idle tab, pass its ID too.
  Omit `sessionId` for a fresh delegation. `newSession: true` is optional.
- "run it in background" (not in the pane): use `scripts/acp-run.mjs` via `run_command`; see the `acp-headless` skill.
- `acp_delegate` inherits pane agent/model/mode; override `agent`/`model`/`effort`/`mode`/`cwd`/`sessionId`/`waitSec` only when needed.
  `effort` must be in `effort=[...]` (per-model, after model); check `effortWarning`/`modelWarning`. Overrides never change saved defaults.
- Prefer `responseMode: "summary"` on `acp_delegate`/`acp_wait`: one concise line (status, ids, files, failures, verification, excerpt),
  no raw `responseText` in structured output. Default `full` keeps compatibility.
- Pass `verifyCmd` (plus `maxRetries`, `requireCleanGit`) when a task must self-verify; read `verification`/`summary.verification` in the result.
- Zero-token waiting: `acp_delegate` with `waitSec: 0` returns `stateFile`/`waitCmd`; run it in the background and idle while the pane stays visible.
  Waiter exits `0` completed, `2` needs_permission, `1` error/cancelled/server-exit, `124` timeout.
  `--compact` drops raw `responseText`; `--wait-through-permissions` waits silently through non-terminal permission instead of exit 2.
- `acp_wait` is the synchronous fallback (max 300s) if no background waiter fits; `waitSec: 0` only checks status.
- If `needs_permission`: user approves in the pane or switches Mode to `Auto`, then rerun the returned `waitCmd` (unless already waiting through).
- Drop-off (no wait): for "tell X...", "let X know...", "drop this off to X", use `waitSec: 0` and do NOT call `acp_wait`; confirm immediately.
- Busy tab: `queueIfBusy: true` + that `sessionId` queues and auto-starts (`status: "queued"`).
  Saved queues return paused after restart (resume/clear via the `N queued` chip); no `turnId`/`stateFile`/`waitCmd` until it drains.
- Draft (no turn): `stageOnly: true` stages into the composer (`staged`), works while busy, and appends to any existing draft.
- Prefer compact `summary` (`filesTouched`, `lastAssistantExcerpt` ≤1500, `toolFailures`, `pendingPermission`, `verification`)
  over a full `acp_read_session` round trip; read the session only for recent-turn detail.
- `isolate: "worktree"` (+`baseRef`) isolates one task on `acp/<sessionId>`; `acp_run_set` takes explicit `tasks`
  (per-task overrides, `maxParallel` ≤3, extras queue). Wait via `waitCmd`, check `acp_run_set_status`, merge via git.
- `acp_list_agents` structured data is lean by default (text unchanged); pass `verbose: true` only for full capabilities/config.
