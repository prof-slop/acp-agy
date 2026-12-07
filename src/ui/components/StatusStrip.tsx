import React from 'react';
import type { AgentDescriptor, BackgroundRun } from '../types';

interface StatusStripProps {
  backgroundRuns: BackgroundRun[];
  activeSessionId: string | null;
  agents: AgentDescriptor[];
  deferredWorkspaceCwd: string | null;
  /** #92: workspace folder the side pane is currently showing. */
  workspaceCwd?: string | null;
  /** #92: Antigravity conversation the side pane is currently showing. */
  conversationId?: string | null;
  /** #123: manual pin state and latest Antigravity hook directory. */
  pinned?: boolean;
  hookCwd?: string | null;
  onJumpToSession: (sessionId: string) => void;
  onSwitchWorkspaceNow: () => void;
  onFollowActiveWorkspace?: () => void;
}

function basename(p: string): string {
  const cleaned = p.replace(/\/+$/, '');
  const parts = cleaned.split('/');
  return parts[parts.length - 1] || cleaned || '/';
}

/**
 * #92: minimal POSIX path normalization (the browser bundle has no `path`).
 * Mirrors `path.resolve` closely enough to compare absolute workspace paths.
 */
export function normalizeCwd(p: string | null | undefined): string {
  if (!p) return '';
  const cleaned = String(p).replace(/\/+$/, '');
  if (!cleaned) return '/';
  const absolute = cleaned.startsWith('/');
  const out: string[] = [];
  for (const seg of cleaned.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      out.pop();
      continue;
    }
    out.push(seg);
  }
  const joined = out.join('/');
  return absolute ? `/${joined}` : joined;
}

/**
 * #92: only genuine Gemini-delegated background runs may raise the banner.
 *
 * - `source === 'gemini'` — user-initiated side-pane turns are already shown
 *   by the pulsing `.dot.busy` tab dot, so they must never produce a banner
 *   (and must never wear the Gemini `✦` sparkle).
 * - a different session — the run you are looking at is not a background run.
 * - same workspace / conversation — runs from unrelated folders or Antigravity
 *   conversations must not leak into the current side pane.
 */
export function selectStatusStripRuns(
  runs: BackgroundRun[] | null | undefined,
  {
    activeSessionId = null,
    workspaceCwd = null,
    conversationId = null,
  }: {
    activeSessionId?: string | null;
    workspaceCwd?: string | null;
    conversationId?: string | null;
  } = {},
): BackgroundRun[] {
  const scopeCwd = normalizeCwd(workspaceCwd);
  const scopeConversationId = conversationId || null;
  return (Array.isArray(runs) ? runs : []).filter((run) => {
    if (!run) return false;
    if (run.source !== 'gemini') return false;
    if (run.sessionId === activeSessionId) return false;
    if (scopeCwd && run.cwd && normalizeCwd(run.cwd) !== scopeCwd) return false;
    if (scopeConversationId && (run.conversationId || null) !== scopeConversationId) return false;
    return true;
  });
}

export function StatusStrip({
  backgroundRuns,
  activeSessionId,
  agents,
  deferredWorkspaceCwd,
  workspaceCwd,
  conversationId,
  pinned = false,
  hookCwd = null,
  onJumpToSession,
  onSwitchWorkspaceNow,
  onFollowActiveWorkspace,
}: StatusStripProps) {
  const otherRuns = selectStatusStripRuns(backgroundRuns, {
    activeSessionId,
    workspaceCwd,
    conversationId,
  });
  const pinnedDriftCwd =
    pinned &&
    !deferredWorkspaceCwd &&
    hookCwd &&
    workspaceCwd &&
    normalizeCwd(hookCwd) !== normalizeCwd(workspaceCwd)
      ? hookCwd
      : null;

  if (otherRuns.length === 0 && !deferredWorkspaceCwd && !pinnedDriftCwd) return null;

  const agentName = (id: string) => agents.find((a) => a.id === id)?.name || id;

  return (
    <>
      {otherRuns.map((run) => (
        <div key={run.turnId} className="status-strip">
          <span>
            ✦ Gemini running in {agentName(run.agentId)}
          </span>
          <button
            type="button"
            className="status-strip-btn"
            onClick={() => onJumpToSession(run.sessionId)}
          >
            View ↗
          </button>
        </div>
      ))}
      {deferredWorkspaceCwd && (
        <div className="status-strip">
          <span>Workspace changed to {basename(deferredWorkspaceCwd)}</span>
          <button type="button" className="status-strip-btn" onClick={onSwitchWorkspaceNow}>
            Switch
          </button>
        </div>
      )}
      {pinnedDriftCwd && onFollowActiveWorkspace && (
        <div className="status-strip">
          <span>Pinned · Active project is {basename(pinnedDriftCwd)}</span>
          <button type="button" className="status-strip-btn" onClick={onFollowActiveWorkspace}>
            Follow
          </button>
        </div>
      )}
    </>
  );
}
