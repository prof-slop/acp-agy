# ACP Side Pane (`acp-agy`)

You have access to the `acp-agy` MCP server (`acp-agy_acp_panel`), which connects Antigravity to local subscription-backed coding agents (Claude Code, Codex, OpenCode, and custom ACP agents) in the active workspace.

- Call `open_acp` to open or focus the ACP side pane (pass `{ cwd }` if you want to initialize a specific working directory; omit it to follow the active conversation). Call `open_acp` before `acp_delegate` when the user wants to watch execution live or approve prompts in the pane.
- Call `acp_list_agents` to discover installed agents, available models/modes, and current pane defaults before delegating.
- Call `acp_delegate` to send a prompt, review, or edit task to an ACP agent. It inherits the pane's active agent, model, and mode by default; pass explicit overrides (`agent`, `model`, `mode`, `cwd`, `sessionId`, `newSession`, `waitSec`) only when needed. Pass `waitSec: 0` for immediate fire-and-return (`status: "running"`) without holding the MCP tool call open.
- If `acp_delegate` returns `status: "running"`, call `acp_wait` with the returned `sessionId` (and `turnId`) to continue waiting until completion (or pass `waitSec: 0` to check status immediately). When the user does not want the main chat holding an open MCP tool call, launch with `waitSec: 0` and delegate `acp_wait` to a lightweight background subagent.
- If `acp_delegate` returns `status: "needs_permission"`, tell the user to open the ACP pane to approve the pending request or switch the Mode pill to `Auto`.
- Call `acp_read_session` to inspect recent turns and touched files from the active ACP side-pane session.
