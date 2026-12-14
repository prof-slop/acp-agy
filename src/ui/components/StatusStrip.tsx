import React, { memo } from 'react';

interface StatusStripProps {
  deferredWorkspaceCwd: string | null;
  /** #92: workspace folder the side pane is currently showing. */
  workspaceCwd?: string | null;
  /** #123: manual pin state and latest Antigravity hook directory. */
  pinned?: boolean;
  hookCwd?: string | null;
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
 * Workspace banners only. #179: Gemini-delegated runs no longer raise a banner here; they
 * show up live in the Gemini space (top-bar switch, agent rail and list).
 */
export const StatusStrip = memo(function StatusStrip({
  deferredWorkspaceCwd,
  workspaceCwd,
  pinned = false,
  hookCwd = null,
  onSwitchWorkspaceNow,
  onFollowActiveWorkspace,
}: StatusStripProps) {
  const pinnedDriftCwd =
    pinned &&
    !deferredWorkspaceCwd &&
    hookCwd &&
    workspaceCwd &&
    normalizeCwd(hookCwd) !== normalizeCwd(workspaceCwd)
      ? hookCwd
      : null;

  if (!deferredWorkspaceCwd && !pinnedDriftCwd) return null;

  return (
    <>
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
});
