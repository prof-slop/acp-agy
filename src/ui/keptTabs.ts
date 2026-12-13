import { isDraftSessionId } from './draftTab';
import type { SessionRecord, WorkspaceState } from './types';

/**
 * #124/#125: sessions the user had open in the current workspace + conversation
 * scope. They keep their tab even when they belong to another (or no)
 * conversation, so opening a new tab never hides them. Owned by App so both
 * TopBar and the delete/close fallback see the same list.
 */
export interface KeptTabs {
  scope: string;
  ids: string[];
}

type ScopeLike = Pick<WorkspaceState, 'cwd'> & { canonicalCwd?: string | null; conversationId?: string | null };

export function keptTabScope(workspace: ScopeLike): string {
  return `${workspace.cwd}\n${workspace.conversationId ?? ''}`;
}

/** Resets on a scope change and remembers the active real (non-draft) session. */
export function trackKeptTabs(prev: KeptTabs, scope: string, activeSessionId: string | null | undefined): KeptTabs {
  const base = prev.scope === scope ? prev : { scope, ids: [] };
  if (!activeSessionId || isDraftSessionId(activeSessionId) || base.ids.includes(activeSessionId)) return base;
  return { scope, ids: [...base.ids, activeSessionId] };
}

export function forgetKeptTab(prev: KeptTabs, sessionId: string): KeptTabs {
  return prev.ids.includes(sessionId) ? { scope: prev.scope, ids: prev.ids.filter((id) => id !== sessionId) } : prev;
}

/**
 * #125: whether a session belongs to a workspace scope (same cwd and, when the
 * workspace has a conversation, the same conversation). Used to drop a stale
 * active session the moment the workspace/conversation changes.
 */
export function sessionInScope(session: SessionRecord | null | undefined, workspace: ScopeLike): boolean {
  if (!session) return false;
  const root = (value?: string | null) => value?.replace(/[\\/]+$/, '');
  const cwd = root(workspace.cwd);
  const canonicalCwd = root(workspace.canonicalCwd);
  const matchesCwd = (value?: string | null) => {
    const r = root(value);
    return Boolean(r && (r === cwd || (canonicalCwd && r === canonicalCwd)));
  };
  if (!matchesCwd(session.cwd) && !matchesCwd(session.worktreeRepoRoot)) return false;
  return !workspace.conversationId || session.conversationId === workspace.conversationId;
}
