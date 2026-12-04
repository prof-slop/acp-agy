import React from 'react';
import type { AgentDescriptor, BackgroundRun } from '../types';

interface StatusStripProps {
  backgroundRuns: BackgroundRun[];
  activeSessionId: string | null;
  agents: AgentDescriptor[];
  deferredWorkspaceCwd: string | null;
  onJumpToSession: (sessionId: string) => void;
  onSwitchWorkspaceNow: () => void;
}

function basename(p: string): string {
  const cleaned = p.replace(/\/+$/, '');
  const parts = cleaned.split('/');
  return parts[parts.length - 1] || cleaned || '/';
}

export function StatusStrip({
  backgroundRuns,
  activeSessionId,
  agents,
  deferredWorkspaceCwd,
  onJumpToSession,
  onSwitchWorkspaceNow,
}: StatusStripProps) {
  const otherRuns = backgroundRuns.filter((r) => r.sessionId !== activeSessionId);

  if (otherRuns.length === 0 && !deferredWorkspaceCwd) return null;

  const agentName = (id: string) => agents.find((a) => a.id === id)?.name || id;

  return (
    <>
      {otherRuns.map((run) => (
        <div key={run.turnId} className="status-strip">
          <span>
            ✦ {run.source === 'gemini' ? 'Gemini running in ' : 'Running in '}
            {agentName(run.agentId)}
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
    </>
  );
}
