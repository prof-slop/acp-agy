import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';

const EPHEMERAL_PATTERNS = [
  /\/\.gemini\/antigravity[^/]*\/worktrees\/[^/]/,
  /\/\.(?:claude|codex|opencode)\/worktrees\/[^/]/,
  /\/worktrees\/(?:[^/]+\/)*subagent-/,
  /-wt-\d+(?:\/|$)/,
  /\/\.acp-worktrees\/[^/]/,
  /\/\.worktrees\/[^/]/,
];

const SUBAGENT_KEYS = [
  'isSubagent',
  'parentConversationId',
  'subagentRole',
  'subagentType',
  'nonInteractive',
  'is_subagent',
  'parent_conversation_id',
  'subagent_role',
  'subagent_type',
  'parent_session_id',
  'agent_role',
  'subagent',
  'non_interactive',
  'headless',
];

const HEADLESS_ENV_KEYS = [
  'AGY_SUBAGENT',
  'ANTIGRAVITY_SUBAGENT',
  'AGY_HEADLESS',
  'AGY_NON_INTERACTIVE',
  'CLAUDE_CODE_SUBAGENT',
  'CODEX_SUBAGENT',
];

export function isEphemeralWorktreePath(value) {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().replace(/\\/g, '/');
  return EPHEMERAL_PATTERNS.some((pattern) => pattern.test(normalized));
}

export function isLinkedGitWorktree(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  let cur = path.resolve(dirPath.trim());
  while (true) {
    const gitPath = path.join(cur, '.git');
    try {
      const stat = lstatSync(gitPath);
      if (stat.isDirectory()) return false;
      if (stat.isFile()) {
        const content = readFileSync(gitPath, 'utf8').replace(/\\/g, '/');
        return /^gitdir:\s*.*\/worktrees\//m.test(content);
      }
    } catch {
      // .git does not exist at this level; walk up
    }
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

export function isSubagentPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  return SUBAGENT_KEYS.some((key) => Boolean(payload[key]));
}

export function isHeadlessHookEnv(env = process.env) {
  if (!env || typeof env !== 'object') return false;
  return HEADLESS_ENV_KEYS.some((key) => {
    const val = String(env[key] ?? '').trim().toLowerCase();
    return val === '1' || val === 'true' || val === 'yes';
  });
}
