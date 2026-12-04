import React, { useEffect, useRef, useState } from 'react';
import type { BackgroundRun, SessionRecord, WorkspaceState } from '../types';

interface TopBarProps {
  sessions: SessionRecord[];
  activeSession: SessionRecord | null;
  workspace: WorkspaceState;
  backgroundRuns: BackgroundRun[];
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  onDeleteSession: (sessionId: string) => void;
  onPinWorkspace: (cwd: string) => void;
  onFollowActiveWorkspace: () => void;
}

function basename(p: string): string {
  const cleaned = p.replace(/\/+$/, '');
  const parts = cleaned.split('/');
  return parts[parts.length - 1] || cleaned || '/';
}

function relativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

export function TopBar({
  sessions,
  activeSession,
  workspace,
  backgroundRuns,
  onSelectSession,
  onNewSession,
  onDeleteSession,
  onPinWorkspace,
  onFollowActiveWorkspace,
}: TopBarProps) {
  const [openMenu, setOpenMenu] = useState<'sessions' | 'workspace' | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [manualPath, setManualPath] = useState(workspace.cwd);
  const barRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (openMenu !== 'sessions') setConfirmDeleteId(null);
  }, [openMenu]);

  useEffect(() => {
    setManualPath(workspace.cwd);
  }, [workspace.cwd]);

  useEffect(() => {
    if (!openMenu) return;
    const onDocClick = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpenMenu(null);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [openMenu]);

  const runningIds = new Set(backgroundRuns.map((r) => r.sessionId));
  const title = activeSession?.title || 'New session';
  const wsName = basename(workspace.cwd);

  return (
    <header className="topbar" ref={barRef}>
      <div className="topbar-left">
        <div className="popover-anchor">
          <button
            type="button"
            className="session-trigger"
            onClick={() => setOpenMenu(openMenu === 'sessions' ? null : 'sessions')}
            title="Switch session"
          >
            {activeSession && runningIds.has(activeSession.sessionId) && <span className="dot busy" />}
            <span className="session-trigger-title">{title}</span>
            <span className="chevron">▾</span>
          </button>

          {openMenu === 'sessions' && (
            <div className="popover left">
              <div className="popover-heading">Sessions in {wsName}</div>
              {sessions.length === 0 ? (
                <div className="popover-heading">No saved sessions yet</div>
              ) : (
                sessions.map((s) => (
                  <div
                    key={s.sessionId}
                    className={`popover-item ${activeSession?.sessionId === s.sessionId ? 'active' : ''}`}
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      onSelectSession(s.sessionId);
                      setOpenMenu(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        onSelectSession(s.sessionId);
                        setOpenMenu(null);
                      }
                    }}
                  >
                    <div className="popover-item-main">
                      <span className={`dot ${runningIds.has(s.sessionId) ? 'busy' : s.agentId}`} />
                      <span className="popover-item-title">{s.title}</span>
                    </div>
                    <span className="popover-item-sub">{relativeTime(s.updatedAt)}</span>
                    {confirmDeleteId === s.sessionId ? (
                      <span className="popover-confirm-group" onClick={(e) => e.stopPropagation()}>
                        <button
                          type="button"
                          className="popover-delete-confirm"
                          title="Confirm permanent delete"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDeleteId(null);
                            onDeleteSession(s.sessionId);
                          }}
                        >
                          Delete?
                        </button>
                        <button
                          type="button"
                          className="popover-delete-cancel"
                          title="Cancel delete"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDeleteId(null);
                          }}
                        >
                          Cancel
                        </button>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="popover-delete"
                        title="Delete session"
                        onClick={(e) => {
                          e.stopPropagation();
                          setConfirmDeleteId(s.sessionId);
                        }}
                      >
                        ×
                      </button>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>

      <div className="topbar-right">
        <div className="popover-anchor">
          <button
            type="button"
            className="ws-chip"
            onClick={() => setOpenMenu(openMenu === 'workspace' ? null : 'workspace')}
            title={workspace.cwd}
          >
            <span className={`dot ${workspace.pinned ? 'pinned' : workspace.autoSynced ? 'synced' : ''}`} />
            <span className="ws-chip-name">{wsName}</span>
          </button>

          {openMenu === 'workspace' && (
            <div className="popover right" style={{ minWidth: 270 }}>
              <div className="popover-heading">
                {workspace.pinned
                  ? 'Pinned workspace'
                  : workspace.autoSynced
                    ? 'Synced with active conversation'
                    : 'Working directory'}
              </div>
              <div className="ws-popover-body">
                <div className="ws-path-full">{workspace.cwd}</div>
                <div className="ws-input-row">
                  <input
                    className="ws-input"
                    value={manualPath}
                    onChange={(e) => setManualPath(e.target.value)}
                    placeholder="/path/to/repo"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && manualPath.trim()) {
                        onPinWorkspace(manualPath.trim());
                        setOpenMenu(null);
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn-subtle"
                    onClick={() => {
                      if (manualPath.trim()) {
                        onPinWorkspace(manualPath.trim());
                        setOpenMenu(null);
                      }
                    }}
                  >
                    Pin
                  </button>
                </div>
                {workspace.pinned && (
                  <button
                    type="button"
                    className="btn-subtle"
                    onClick={() => {
                      onFollowActiveWorkspace();
                      setOpenMenu(null);
                    }}
                  >
                    Follow active conversation
                  </button>
                )}
              </div>

              {workspace.recentWorkspaces.length > 1 && (
                <>
                  <div className="popover-heading">Recent workspaces</div>
                  {workspace.recentWorkspaces.slice(0, 6).map((p) => (
                    <button
                      key={p}
                      type="button"
                      className={`popover-item ${p === workspace.cwd ? 'active' : ''}`}
                      onClick={() => {
                        onPinWorkspace(p);
                        setOpenMenu(null);
                      }}
                    >
                      <span className="popover-item-title">{basename(p)}</span>
                      <span className="popover-item-sub">{p.slice(-22)}</span>
                    </button>
                  ))}
                </>
              )}
            </div>
          )}
        </div>

        <button
          type="button"
          className="icon-btn"
          title="New session"
          aria-label="New session"
          onClick={onNewSession}
        >
          +
        </button>
      </div>
    </header>
  );
}
