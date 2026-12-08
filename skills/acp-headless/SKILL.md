---
name: acp-headless
description: Use when delegating coding, review, or multi-worktree tasks headlessly to local subscription-backed Claude Code, Codex, OpenCode, or custom ACP agents via shell commands with native background wakeup instead of the MCP side pane.
---

# Headless ACP Runner (`acp-run`)

Run local subscription-backed coding agents (`claude`, `codex`, `opencode`, or custom ACP agents from `agents.json`) directly through `run_command` using Antigravity's native background task wakeup and lightweight `git worktree` directories — zero MCP stdio blocking, zero polling loops, and zero wrapper-subagent token overhead.

## Quick Reference

```bash
# Discover installed agents and probe models/modes
node ~/.gemini/config/plugins/acp-agy/scripts/acp-run.mjs agents --json
node ~/.gemini/config/plugins/acp-agy/scripts/acp-run.mjs agents --probe claude --json

# Read-only review / second opinion (--effort is applied after --model)
node ~/.gemini/config/plugins/acp-agy/scripts/acp-run.mjs \
  --agent claude --model sonnet --effort high --mode plan --cwd "$PWD" --json \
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

1. **Background execution with native wakeup:** Launch `acp-run` with `run_command` (`WaitMsBeforeAsync: 500` and a reasonable `NotificationTimeoutSeconds`), then stop calling tools or do other work — Antigravity wakes you automatically when the process exits (0 native tokens while waiting).
2. **Output contract:**
   - `stderr` streams live one-line progress (`[acp-run]`, `[tool]`, `[edit]`, `[done]`) for human visibility in task logs.
   - `stdout` emits a single clean JSON object (`status`, `agent`, `model`, `effort`, `mode`, `cwd`, `sessionId`, `resumeCommand`, `responseText`, `touchedFiles`, `durationMs`, optional `modelWarning`/`effortWarning`/`error`).
   - `--effort <level>` sets reasoning effort / thought level. Run `agents --probe <agent> --json` to see the levels (they can differ per model). Unsupported or rejected levels keep the agent's current effort and report `effortWarning`. A legacy Codex `--model <model>[<effort>]` is split automatically.
   - Exit codes: `0` = completed, `2` = `needs_permission` (fail-fast in `plan`/`ask` or out-of-workspace write attempt), `124` = timeout, `1` = error.
3. **Parallel worktrees (direct 2-hop — no wrapper subagents):**
   - Create 2–3 lightweight `git worktree` directories in one shell command (e.g. `git worktree add -b acp/w1 /tmp/acp-wt-w1 HEAD`), APFS-cloning (`cp -Rc "$PWD/node_modules" ...` on macOS) or symlinking gitignored dependencies when tests need them.
   - Launch all `acp-run.mjs --cwd /tmp/acp-wt-wN ...` commands **in parallel in a single turn** with `WaitMsBeforeAsync: 500`, then end your turn to wait at 0 tokens.
   - Do **not** wrap `acp-run` inside `invoke_subagent(..., Workspace: "share")` — middleman subagents burn extra native tokens and contaminate model scoring whenever they edit or rescue ACP diffs. Reserve `Workspace: "share"` subagents for when the native subagent itself is the coder.
   - On wakeup, inspect the raw worktree diffs directly, send a `--session <id>` follow-up if needed, cherry-pick verified commits onto the main branch, and remove the temp worktrees (`git worktree remove --force /tmp/acp-wt-wN && git branch -D acp/wN`).
4. **Human handoff:** Share `resumeCommand` from the JSON result (`claude --resume <id>`, `codex resume <id>`, `opencode -s <id>`) whenever the user wants to continue interactively in the agent's native TUI.
