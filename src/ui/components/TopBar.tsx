import React, { useEffect, useRef, useState } from 'react';
import { useMenuKeyboard } from '../hooks/useMenuKeyboard';
import { sessionMetaLabel } from '../toolFormat';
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

const AGENT_SHORT_NAMES: Record<string, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
};

function baseTabLabel(session: Pick<SessionRecord, 'agentId' | 'modelId'>): string {
  const rawModel = (session.modelId || '').trim();
  if (!rawModel) {
    return AGENT_SHORT_NAMES[session.agentId] || session.agentId.charAt(0).toUpperCase() + session.agentId.slice(1);
  }
  const stripped = rawModel.split('/').pop()!.replace(/\[[^\]]*\]$/, '').replace(/:free$/i, '').trim();
  const lower = stripped.toLowerCase();
  if (lower.includes('opus')) return 'Opus';
  if (lower.includes('sonnet')) return 'Sonnet';
  if (lower.includes('haiku')) return 'Haiku';
  if (lower.includes('deepseek')) return 'DeepSeek';
  if (lower.includes('gemini')) return 'Gemini';
  if (lower.includes('qwen')) return 'Qwen';
  if (lower.includes('kimi')) return 'Kimi';
  if (lower.includes('grok')) return 'Grok';
  if (lower.includes('minimax')) return 'MiniMax';
  if (lower.includes('glm')) return 'GLM';
  if (stripped.length > 16) return `${stripped.slice(0, 15)}…`;
  return stripped;
}

/** Titles the app assigns to brand-new sessions; they carry no information (#71). */
const DEFAULT_SESSION_TITLES = new Set(['new session', 'new chat']);
/** Tabs stay compact at 360px, so a session title is clipped to this many characters (#71). */
const MAX_TAB_TITLE_LENGTH = 18;

/** Matches `.tab-delete-popover` max-width; used to keep the dropdown inside the top bar. */
const TAB_POPOVER_WIDTH = 220;
const TAB_POPOVER_MARGIN = 6;

interface PendingTabDelete {
  sessionId: string;
  title: string;
  label: string;
  left: number;
}

function tabPopoverLeft(trigger: Element | undefined, bar: HTMLElement | null): number {
  const wrap = trigger?.closest?.('.tab-pill-wrap')?.getBoundingClientRect?.();
  const bounds = bar?.getBoundingClientRect?.();
  if (!wrap || !bounds) return 10;
  const maxLeft = bounds.width - TAB_POPOVER_WIDTH - TAB_POPOVER_MARGIN;
  return Math.max(TAB_POPOVER_MARGIN, Math.min(wrap.left - bounds.left, maxLeft));
}

export function selectVisibleTabs(
  sessions: SessionRecord[],
  activeSession: SessionRecord | null,
  conversationId: string | null | undefined,
): SessionRecord[] {
  const list = Array.isArray(sessions) ? sessions : [];
  const filtered = conversationId
    ? list.filter((s) => s.conversationId === conversationId)
    : list.slice();
  filtered.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.sessionId.localeCompare(b.sessionId));
  if (activeSession && !filtered.some((s) => s.sessionId === activeSession.sessionId)) {
    filtered.push(activeSession);
  }
  return filtered;
}

/** Minimal session shape a tab label needs; `title` is optional so untitled tabs work too. */
export type TabLabelSource = Pick<SessionRecord, 'sessionId' | 'agentId' | 'modelId'> & {
  title?: string | null;
};

/** The session's own title when it carries information, otherwise an empty string (#71). */
export function meaningfulTabTitle(session: TabLabelSource): string {
  const raw = typeof session.title === 'string' ? session.title : '';
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return '';
  if (DEFAULT_SESSION_TITLES.has(cleaned.toLowerCase())) return '';
  return cleaned;
}

function truncateTabTitle(title: string): string {
  return title.length > MAX_TAB_TITLE_LENGTH ? `${title.slice(0, MAX_TAB_TITLE_LENGTH - 1)}…` : title;
}

export function formatTabLabel(
  session: TabLabelSource,
  visibleTabs: TabLabelSource[] = [],
): string {
  // A titled session shows its own title so tabs on the same model stay distinguishable (#71).
  const title = meaningfulTabTitle(session);
  if (title) return truncateTabTitle(title);
  const base = baseTabLabel(session);
  let occurrence = 0;
  for (const tab of visibleTabs) {
    // Titled tabs never share the compact model-label counter.
    if (meaningfulTabTitle(tab)) continue;
    if (baseTabLabel(tab) === base) {
      occurrence += 1;
      if (tab.sessionId === session.sessionId) break;
    }
  }
  return occurrence > 1 ? `${base} · ${occurrence}` : base;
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
  const [tabDelete, setTabDelete] = useState<PendingTabDelete | null>(null);
  const [manualPath, setManualPath] = useState(workspace.cwd);
  const barRef = useRef<HTMLElement | null>(null);
  const tabPopoverRef = useRef<HTMLDivElement | null>(null);
  const tabCloseTriggerRef = useRef<HTMLButtonElement | null>(null);
  const activeTabRef = useRef<HTMLDivElement | null>(null);
  const activeTabButtonRef = useRef<HTMLButtonElement | null>(null);

  const sessionsMenu = useMenuKeyboard({ open: openMenu === 'sessions', onClose: () => setOpenMenu(null) });
  const workspaceMenu = useMenuKeyboard({
    open: openMenu === 'workspace',
    onClose: () => setOpenMenu(null),
    closeOnTab: false,
    // Contains a path input and Pin button, so it is a dialog rather than a menu (#22).
    kind: 'dialog',
  });

  // Closing unmounts the focused control; return focus to the trigger instead of <body> (#26).
  const closeWorkspaceAfterSelect = () => {
    workspaceMenu.triggerRef.current?.focus();
    setOpenMenu(null);
  };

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
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [openMenu]);

  const cancelTabDelete = () => {
    tabCloseTriggerRef.current?.focus?.();
    setTabDelete(null);
  };

  // The tab delete dropdown cancels on Escape or any click outside it (#56, #59).
  useEffect(() => {
    if (!tabDelete) return;
    const onDocClick = (e: MouseEvent) => {
      if (tabPopoverRef.current && !tabPopoverRef.current.contains(e.target as Node)) {
        setTabDelete(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') cancelTabDelete();
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [tabDelete]);

  const runningIds = new Set(backgroundRuns.map((r) => r.sessionId));
  const wsName = basename(workspace.cwd);
  const visibleTabs = selectVisibleTabs(sessions, activeSession, workspace.conversationId);
  // Drop the confirmation if its tab disappears (deleted elsewhere, workspace switch).
  const pendingTabDelete = visibleTabs.some((s) => s.sessionId === tabDelete?.sessionId) ? tabDelete : null;
  const wsState = workspace.pinned ? 'pinned' : workspace.autoSynced ? 'synced' : 'manual';
  const wsStateLabel =
    wsState === 'pinned' ? 'Pinned manually' : wsState === 'synced' ? 'Following Antigravity workspace' : 'Manual workspace';

  // #71: the strip scrolls horizontally and hides its scrollbar, so the selected tab can
  // end up off-screen at narrow widths (e.g. 360px). Keep it in view on every switch.
  useEffect(() => {
    const el =
      activeTabRef.current ||
      activeTabButtonRef.current ||
      (typeof document !== 'undefined'
        ? document.querySelector?.('.tab-strip [role="tab"][aria-selected="true"]')
        : null);
    el?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
  }, [activeSession?.sessionId, visibleTabs.length]);

  return (
    <header className="topbar" ref={barRef}>
      <div className="topbar-left">
        <div className="tab-strip" role="tablist" aria-label="Conversation tabs">
          {visibleTabs.map((s) => {
            const isActive = activeSession?.sessionId === s.sessionId;
            const isBusy = runningIds.has(s.sessionId);
            const label = formatTabLabel(s, visibleTabs);
            const tooltip = [s.title, s.agentId, s.modelId].filter(Boolean).join(' · ');
            return (
              <div
                key={s.sessionId}
                ref={isActive ? activeTabRef : undefined}
                className={`tab-pill-wrap${isActive ? ' active' : ''}`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  ref={isActive ? activeTabButtonRef : undefined}
                  className={`tab-pill${isActive ? ' active' : ''}`}
                  title={tooltip}
                  onClick={() => {
                    setTabDelete(null);
                    onSelectSession(s.sessionId);
                  }}
                >
                  <span className={`dot ${isBusy ? 'busy' : s.agentId}`} />
                  <span className="tab-pill-label">{label}</span>
                </button>
                <button
                  type="button"
                  className="tab-close-btn"
                  title="Delete session"
                  aria-label={`Delete session ${s.title}`}
                  aria-haspopup="dialog"
                  aria-expanded={pendingTabDelete?.sessionId === s.sessionId}
                  onClick={(e) => {
                    tabCloseTriggerRef.current = e?.currentTarget ?? null;
                    setTabDelete({
                      sessionId: s.sessionId,
                      title: s.title,
                      label,
                      left: tabPopoverLeft(e?.currentTarget, barRef.current),
                    });
                  }}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
        <button
          type="button"
          className="icon-btn tab-add-btn"
          title="New session"
          aria-label="New session"
          onClick={onNewSession}
        >
          +
        </button>
      </div>

      <div className="topbar-right">
        <div className="popover-anchor">
          <button
            type="button"
            className="icon-btn history-trigger"
            {...sessionsMenu.triggerProps}
            onClick={() => setOpenMenu(openMenu === 'sessions' ? null : 'sessions')}
            title="All workspace sessions"
            aria-label="All workspace sessions"
          >
            <span className="history-glyph" aria-hidden="true">◷</span>
            <span className="history-label">History</span>
            <span className="chevron" aria-hidden="true">▾</span>
          </button>

          {openMenu === 'sessions' && (
            <div className="popover right" {...sessionsMenu.menuProps} aria-label="Sessions">
              <div className="popover-heading">Sessions in {wsName}</div>
              {sessions.length === 0 ? (
                <div className="popover-heading">No saved sessions yet</div>
              ) : (
                sessions.map((s) => (
                  <div
                    key={s.sessionId}
                    className={`popover-item popover-row ${activeSession?.sessionId === s.sessionId ? 'active' : ''}`}
                    role="none"
                  >
                    {confirmDeleteId === s.sessionId ? (
                      <div className="popover-confirm-bar">
                        <span className="popover-confirm-title">{s.title}</span>
                        <span className="popover-confirm-group">
                          <button
                            type="button"
                            className="popover-delete-confirm"
                            role="menuitem"
                            tabIndex={-1}
                            title="Confirm permanent delete"
                            onClick={() => {
                              setConfirmDeleteId(null);
                              sessionsMenu.menuRef.current?.focus();
                              onDeleteSession(s.sessionId);
                            }}
                          >
                            Delete?
                          </button>
                          <button
                            type="button"
                            className="popover-delete-cancel"
                            role="menuitem"
                            tabIndex={-1}
                            autoFocus
                            title="Cancel delete"
                            onClick={() => {
                              setConfirmDeleteId(null);
                              sessionsMenu.menuRef.current?.focus();
                            }}
                          >
                            Cancel
                          </button>
                        </span>
                      </div>
                    ) : (
                      <>
                        {/* Activation button; the delete controls below are siblings, not descendants,
                            so key presses on them can never bubble into row selection (#22). */}
                        <button
                          type="button"
                          className="popover-item-hit"
                          role="menuitem"
                          tabIndex={-1}
                          data-active={activeSession?.sessionId === s.sessionId ? 'true' : undefined}
                          onClick={() => {
                            onSelectSession(s.sessionId);
                            setOpenMenu(null);
                          }}
                        >
                          <span className="popover-item-main">
                            <span className={`dot ${runningIds.has(s.sessionId) ? 'busy' : s.agentId}`} />
                            <span className="popover-item-text">
                              <span className="popover-item-title">{s.title}</span>
                              <span className="popover-item-detail">{sessionMetaLabel(s)}</span>
                            </span>
                          </span>
                          <span className="popover-item-sub">{relativeTime(s.updatedAt)}</span>
                        </button>
                        <button
                          type="button"
                          className="popover-delete"
                          role="menuitem"
                          tabIndex={-1}
                          title="Delete session"
                          aria-label={`Delete session ${s.title}`}
                          onClick={() => setConfirmDeleteId(s.sessionId)}
                        >
                          ×
                        </button>
                      </>
                    )}
                  </div>
                ))
              )}
            </div>
          )}
        </div>

        <div className="popover-anchor">
          <button
            type="button"
            className="ws-chip"
            {...workspaceMenu.triggerProps}
            onClick={() => setOpenMenu(openMenu === 'workspace' ? null : 'workspace')}
            title={`${wsStateLabel}: ${workspace.cwd}`}
          >
            <span className={`dot ${wsState}`} />
            <span className="ws-chip-name">{wsName}</span>
          </button>

          {openMenu === 'workspace' && (
            <div className="popover right" style={{ minWidth: 270 }} {...workspaceMenu.menuProps} aria-label="Workspace">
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
                    aria-label="Workspace path"
                    value={manualPath}
                    onChange={(e) => setManualPath(e.target.value)}
                    placeholder="/path/to/repo"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && manualPath.trim()) {
                        e.preventDefault();
                        onPinWorkspace(manualPath.trim());
                        closeWorkspaceAfterSelect();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="btn-subtle"
                    onClick={() => {
                      if (manualPath.trim()) {
                        onPinWorkspace(manualPath.trim());
                        closeWorkspaceAfterSelect();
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
                      closeWorkspaceAfterSelect();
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
                      data-nav-item
                      data-active={p === workspace.cwd ? 'true' : undefined}
                      className={`popover-item ${p === workspace.cwd ? 'active' : ''}`}
                      onClick={() => {
                        onPinWorkspace(p);
                        closeWorkspaceAfterSelect();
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
      </div>

      {/* Outside .tab-strip so its horizontal overflow can never clip the dropdown (#59). */}
      {pendingTabDelete && (
        <div
          key={pendingTabDelete.sessionId}
          ref={tabPopoverRef}
          className="popover tab-delete-popover"
          style={{ left: pendingTabDelete.left }}
          role="dialog"
          aria-label={`Delete session ${pendingTabDelete.title}`}
        >
          <div className="tab-delete-prompt">{`Delete "${pendingTabDelete.label}"?`}</div>
          <button
            type="button"
            className="tab-delete-confirm"
            onClick={() => {
              setTabDelete(null);
              onDeleteSession(pendingTabDelete.sessionId);
            }}
          >
            Delete session
          </button>
          <button type="button" className="tab-delete-cancel" autoFocus onClick={cancelTabDelete}>
            Cancel
          </button>
        </div>
      )}
    </header>
  );
}
