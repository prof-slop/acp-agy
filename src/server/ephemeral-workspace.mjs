const EPHEMERAL_PATTERNS = [
  /\/\.gemini\/antigravity[^/]*\/worktrees\/[^/]/,
  /\/\.(?:claude|codex|opencode)\/worktrees\/[^/]/,
  /\/worktrees\/(?:[^/]+\/)*subagent-/,
];

const SUBAGENT_KEYS = ['parentConversationId', 'subagentRole', 'subagentType'];

export function isEphemeralWorktreePath(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().replace(/\\/g, '/');
  return EPHEMERAL_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function isSubagentPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  return Boolean(payload.isSubagent) || SUBAGENT_KEYS.some((key) => Boolean(payload[key]));
}
