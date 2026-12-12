import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentDescriptor, GitChangeset, ReviewSourceLink, SessionRecord } from '../types';
import { parseDiffLines } from '../markdown';
import { capLines, MAX_DIFF_LINES, moreLines } from '../truncate';
import { captureReviewSource } from '../reviewLink';
import { buildReviewPrompt } from './Transcript';

const CHANGES_STATUS_TAG: Record<string, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  untracked: '?',
};

export interface ChangesDrawerProps {
  sessionKey?: string | null;
  canSendToHost?: boolean;
  canOpenFiles?: boolean;
  siblingSessions?: SessionRecord[];
  /** #151: installed agents that can take a staged second-opinion review in a new tab. */
  reviewAgents?: AgentDescriptor[];
  onFetchChangeset: () => Promise<GitChangeset>;
  onSendToGemini?: (text: string) => void;
  onStageReviewToTab?: (sessionId: string, prompt: string) => void;
  onStageReviewInNewTab?: (agentId: string, prompt: string, source: ReviewSourceLink) => void;
  onCopyText?: (text: string) => void;
  onOpenFile?: (filePath: string) => void;
  /** #178: bumped by App each time a turn finishes; each bump re-fetches once (0 = never fetched). */
  refreshSeq?: number;
}

type ReviewTarget = { id: string; label: string; kind: 'gemini' | 'session' | 'agent' };

export const ChangesDrawer = memo(function ChangesDrawer({
  sessionKey,
  canSendToHost = false,
  canOpenFiles = false,
  siblingSessions,
  reviewAgents,
  onFetchChangeset,
  onSendToGemini,
  onStageReviewToTab,
  onStageReviewInNewTab,
  onCopyText,
  onOpenFile,
  refreshSeq = 0,
}: ChangesDrawerProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<GitChangeset | null>(null);
  const [showAllDiff, setShowAllDiff] = useState(false);
  const [targetId, setTargetId] = useState<string>(canSendToHost ? 'gemini' : '');
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  // Reset closed on tab/session switch; zero git calls until opened.
  useEffect(() => {
    setIsOpen(false);
    setData(null);
    setError(null);
    setShowAllDiff(false);
  }, [sessionKey]);

  // Close on Escape or outside click while open; move focus into drawer on open.
  useEffect(() => {
    if (!isOpen) return;
    closeBtnRef.current?.focus();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setIsOpen(false);
        triggerRef.current?.focus();
      }
    };
    const onMouseDown = (e: MouseEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [isOpen]);

  const targets = useMemo(() => {
    const out: ReviewTarget[] = [];
    if (canSendToHost && onSendToGemini) out.push({ id: 'gemini', label: 'Gemini', kind: 'gemini' });
    if (onStageReviewToTab && siblingSessions) {
      for (const s of siblingSessions) {
        out.push({ id: s.sessionId, label: s.title || s.agentId, kind: 'session' });
      }
    }
    if (onStageReviewInNewTab && reviewAgents) {
      for (const a of reviewAgents) {
        if (a.status !== 'available') continue;
        out.push({ id: `new:${a.id}`, label: `New tab · ${a.name}`, kind: 'agent' });
      }
    }
    return out;
  }, [canSendToHost, onSendToGemini, onStageReviewToTab, siblingSessions, onStageReviewInNewTab, reviewAgents]);

  const effectiveTargetId = targets.some((t) => t.id === targetId) ? targetId : targets[0]?.id || '';
  const effectiveTarget = targets.find((t) => t.id === effectiveTargetId) || null;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await onFetchChangeset();
      setData(res);
    } catch (err: any) {
      const msg = String(err?.message || 'Failed to load changes');
      if (/not found/i.test(msg)) {
        setError('Restart acp-agy_acp_panel in Customizations to enable Changes.');
      } else {
        setError(msg);
      }
    } finally {
      setLoading(false);
    }
  }, [onFetchChangeset]);

  // #178: one quiet re-fetch per finished turn keeps the top-bar counts current
  // without polling; mount (refreshSeq 0) still makes zero git calls.
  useEffect(() => {
    if (!refreshSeq) return;
    void load();
  }, [refreshSeq]);

  const handleToggle = useCallback(() => {
    const next = !isOpen;
    setIsOpen(next);
    if (next && !data && !loading) {
      void load();
    }
  }, [isOpen, data, loading, load]);

  const dirty = !!data?.isGitRepo && data.files.length > 0;

  const diffLines = useMemo(() => (isOpen && data?.patch ? parseDiffLines(data.patch) : []), [isOpen, data?.patch]);
  const diffCap = useMemo(
    () => (!isOpen || showAllDiff ? { shown: diffLines, hidden: 0 } : capLines(diffLines, MAX_DIFF_LINES)),
    [diffLines, showAllDiff, isOpen],
  );

  const handleReview = useCallback(() => {
    if (!data || data.files.length === 0) return;
    // #151: the prompt is built from this captured change set, so staging in a new
    // tab never depends on a later re-fetch of the workspace.
    const prompt = buildReviewPrompt(data);
    if (effectiveTarget?.kind === 'agent' && onStageReviewInNewTab) {
      const agentId = effectiveTarget.id.slice('new:'.length);
      const source = captureReviewSource(data, sessionKey || 'draft');
      onStageReviewInNewTab(agentId, prompt, source);
    } else if (effectiveTarget?.kind === 'gemini' && onSendToGemini) {
      onSendToGemini(prompt);
    } else if (effectiveTarget?.kind === 'session' && onStageReviewToTab) {
      onStageReviewToTab(effectiveTarget.id, prompt);
    } else if (onCopyText) {
      onCopyText(prompt);
    }
  }, [data, effectiveTarget, sessionKey, onSendToGemini, onStageReviewToTab, onStageReviewInNewTab, onCopyText]);

  return (
    <div className="changes-drawer-anchor" ref={anchorRef}>
      <button
        ref={triggerRef}
        type="button"
        className={`changes-pill${isOpen ? ' is-open' : ''}${dirty ? ' is-dirty' : ''}`}
        aria-label="Workspace changes"
        title={dirty ? `Workspace changes: ${data!.totalAdded} added, ${data!.totalRemoved} removed` : 'Workspace changes'}
        aria-expanded={isOpen}
        aria-haspopup="dialog"
        onClick={handleToggle}
      >
        {dirty && (data!.totalAdded > 0 || data!.totalRemoved > 0) ? (
          <span className="changes-pill-stat">
            {data!.totalAdded > 0 && <span className="stat-add">+{data!.totalAdded}</span>}
            {data!.totalRemoved > 0 && <span className="stat-del">−{data!.totalRemoved}</span>}
          </span>
        ) : (
          <>
            <span className="changes-pill-glyph" aria-hidden="true">±</span>
            {dirty && <span className="changes-pill-count">{data!.files.length}</span>}
          </>
        )}
      </button>

      {isOpen && (
        <div className="changes-drawer" role="dialog" aria-label="Workspace changes">
          <div className="changes-drawer-header">
            <div className="changes-drawer-title-group">
              <span className="changes-title">Changes</span>
              {data?.branch && <span className="changes-branch">{data.branch}</span>}
              {data?.isGitRepo && (
                <span className="changes-meta">
                  <span className="changes-count">
                    {data.files.length} file{data.files.length === 1 ? '' : 's'}
                  </span>
                  {data.totalAdded > 0 && <span className="stat-add">+{data.totalAdded}</span>}
                  {data.totalRemoved > 0 && <span className="stat-del">-{data.totalRemoved}</span>}
                </span>
              )}
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              className="changes-drawer-close"
              aria-label="Close changes"
              onClick={() => {
                setIsOpen(false);
                triggerRef.current?.focus();
              }}
            >
              ×
            </button>
          </div>

          <div className="changes-toolbar">
            <button
              type="button"
              className="changes-action-btn"
              disabled={loading}
              onClick={() => void load()}
            >
              {loading ? 'Loading…' : 'Refresh'}
            </button>
            {data?.isGitRepo && data.files.length > 0 && (
              <span className="changes-review-group">
                {targets.length > 1 && (
                  <select
                    className="changes-target-select"
                    aria-label="Review target"
                    value={effectiveTargetId}
                    onChange={(e) => setTargetId(e.currentTarget.value)}
                  >
                    {targets.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.label}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  className="changes-action-btn primary"
                  onClick={handleReview}
                >
                  {effectiveTarget?.kind === 'agent'
                    ? 'Stage in new tab'
                    : targets.length > 0
                      ? 'Send for review'
                      : 'Copy review prompt'}
                </button>
                {onCopyText && targets.length > 0 && (
                  <button
                    type="button"
                    className="changes-action-btn"
                    title="Copy the captured review prompt"
                    onClick={() => data && data.files.length > 0 && onCopyText(buildReviewPrompt(data))}
                  >
                    Copy
                  </button>
                )}
              </span>
            )}
          </div>

          <div className="changes-drawer-scroll">
            {error && <div className="changes-empty">{error}</div>}
            {!error && !loading && data && !data.isGitRepo && (
              <div className="changes-empty">Not a Git repository.</div>
            )}
            {!error && !loading && data?.isGitRepo && data.files.length === 0 && (
              <div className="changes-empty">Working tree clean.</div>
            )}
            {!error && data?.isGitRepo && data.files.length > 0 && (
              <>
                <div className="changes-files">
                  {data.files.map((f) => (
                    <div key={f.path} className="changes-file-row">
                      <span className={`changes-status status-${f.status}`} title={f.status}>
                        {CHANGES_STATUS_TAG[f.status] || 'M'}
                      </span>
                      <button
                        type="button"
                        className="changes-file-path"
                        disabled={!canOpenFiles || f.status === 'deleted' || !onOpenFile}
                        title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                        onClick={() => onOpenFile?.(f.path)}
                      >
                        {f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                      </button>
                      <span className="changes-file-stat">
                        {f.binary ? (
                          <span className="changes-binary">bin</span>
                        ) : (
                          <>
                            {f.added > 0 && <span className="stat-add">+{f.added}</span>}
                            {f.removed > 0 && <span className="stat-del">-{f.removed}</span>}
                          </>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
                {diffLines.length > 0 && (
                  <div className="diff-view">
                    {diffCap.shown.map((line, idx) => (
                      <div key={idx} className={`diff-line ${line.kind}`}>
                        {line.text}
                      </div>
                    ))}
                    {diffCap.hidden > 0 && (
                      <button type="button" className="show-more-btn" onClick={() => setShowAllDiff(true)}>
                        {`Show ${moreLines(diffCap.hidden)}`}
                      </button>
                    )}
                    {data.truncated && (
                      <div className="changes-truncated">Diff truncated to keep the pane responsive.</div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
});
