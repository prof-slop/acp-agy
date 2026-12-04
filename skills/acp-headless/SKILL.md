---
name: acp-headless
description: Use when delegating coding, review, or multi-worktree tasks headlessly to local subscription-backed Claude Code, Codex, OpenCode, or custom ACP agents via shell commands with native background wakeup instead of the MCP side pane.
---

# Headless ACP Runner (`acp-run`)

Run local subscription-backed coding agents (`claude`, `codex`, `opencode`, or custom ACP agents from `agents.json`) directly through `run_command` using Antigravity's native background task wakeup and isolated `Workspace: "share"` worktrees — zero MCP stdio blocking, zero polling loops.

## Quick Reference

```bash
# Discover installed agents and probe models/modes
node ~/.gemini/config/plugins/acp-agy/scripts/acp-run.mjs agents --json
node ~/.gemini/config/plugins/acp-agy/scripts/acp-run.mjs agents --probe claude --json

# Read-only review / second opinion
node ~/.gemini/config/plugins/acp-agy/scripts/acp-run.mjs \
  --agent claude --model sonnet --mode plan --cwd "$PWD" --json \
  "Review git diff HEAD~1 for correctness and edge cases"

# Scoped edit task inside the active workspace (writes outside --cwd are blocked)
node ~/.gemini/config/plugins/acp-agy/scripts/acp-run.mjs \
  --agent codex --mode auto --cwd "$PWD" --file src/app.ts --json \
  "Add unit tests for token expiry and fix any failures"

# Resume a previous session (or hand off to the user's native TUI via resumeCommand)
node ~/.gemini/config/plugins/acp-agy/scripts/acp-run.mjs \
  --agent claude --session <sessionId> --cwd "$PWD" --json \
  "Now update CHANGELOG.md"
```

## Execution Patterns

1. **Background execution with native wakeup:** Launch `acp-run` with `run_command` (`WaitMsBeforeAsync: 500` and a reasonable `NotificationTimeoutSeconds`), then stop calling tools or do other work — Antigravity wakes you automatically when the process exits.
2. **Output contract:**
   - `stderr` streams live one-line progress (`[acp-run]`, `[tool]`, `[edit]`, `[done]`) for human visibility in task logs.
   - `stdout` emits a single clean JSON object (`status`, `agent`, `model`, `mode`, `cwd`, `sessionId`, `resumeCommand`, `responseText`, `touchedFiles`, `durationMs`, optional `modelWarning`/`error`).
   - Exit codes: `0` = completed, `2` = `needs_permission` (fail-fast in `plan`/`ask` or out-of-workspace write attempt), `124` = timeout, `1` = error.
3. **Parallel worktrees:** Combine with `invoke_subagent(..., Workspace: "share")` (2–3 balanced file-disjoint batches) so each worker runs `acp-run` against its own isolated working copy, then cherry-pick commits before killing subagents.
4. **Human handoff:** Share `resumeCommand` from the JSON result (`claude --resume <id>`, `codex resume <id>`, `opencode -s <id>`) whenever the user wants to continue interactively in the agent's native TUI.
