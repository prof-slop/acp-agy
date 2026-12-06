import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StarterChip } from '../starterChips';
import { parseDiffLines, renderSafeMarkdownCached } from '../markdown';
import { capLines, capText, MAX_DIFF_LINES, MAX_OUTPUT_CHARS, moreLines } from '../truncate';
import { clampToolTitle, formatToolDuration, isToolRunning, liveTurnAttribution, normalizeToolKind, sessionMetaLabel, splitToolTitle, toolGroupSummary, thoughtPreview, toolKindGlyph, turnAttribution } from '../toolFormat';
import type { AgentModel, GitChangeset, PlanEntry, SessionRecord, TranscriptItem } from '../types';

interface TranscriptProps {
  items: TranscriptItem[];
  activeAgentName: string;
  models?: AgentModel[];
  activeModelId?: string | null;
  workspaceName: string;
  canSendToHost: boolean;
  canAttachToHost: boolean;
  canOpenFiles: boolean;
  onSendToGemini: (text: string) => void;
  onAttachToGemini: (text: string) => void;
  onCopyText: (text: string) => void;
  onOpenFile: (filePath: string) => void;
  onOpenLink: (url: string) => void;
  sessionKey?: string | null;
  /** #46: chips shown in the empty state; clicking inserts text into the composer. */
  starterChips?: StarterChip[];
  onPickStarter?: (text: string) => void;
  /** #73: crash-recovery controls rendered on the latest inline error row. */
  onRetry?: () => void;
  onRestart?: () => void;
  /** #79: start time of the active turn, used for the live elapsed timer. */
  activeTurnStartedAt?: number | null;
  /** #79: most recently updated sessions, shown on the empty tab. */
  recentSessions?: SessionRecord[];
  onSelectSession?: (sessionId: string) => void;
  /** #103: lazy Git-derived change-set fetcher and sibling tabs for review handoff. */
  onFetchChangeset?: () => Promise<GitChangeset>;
  siblingSessions?: SessionRecord[];
  onStageReviewToTab?: (sessionId: string, prompt: string) => void;
}

type RenderBlock =
  | { type: 'single'; item: TranscriptItem }
  | { type: 'tool-group'; id: string; items: TranscriptItem[] };

function groupItems(items: TranscriptItem[]): RenderBlock[] {
  const blocks: RenderBlock[] = [];
  for (const item of items) {
    if (item.kind === 'tool') {
      const prev = blocks[blocks.length - 1];
      if (prev && prev.type === 'tool-group') {
        prev.items.push(item);
      } else {
        blocks.push({ type: 'tool-group', id: item.id, items: [item] });
      }
    } else {
      blocks.push({ type: 'single', item });
    }
  }
  return blocks;
}

function formatDuration(ms?: number): string {
  if (!ms || ms < 1000) return '1s';
  return `${Math.round(ms / 1000)}s`;
}

function fileBase(filePath: string): string {
  const parts = filePath.split('/');
  return parts[parts.length - 1] || filePath;
}

function ToolTitle({ tool }: { tool: TranscriptItem }) {
  const title = tool.title || 'Tool call';
  const parts = splitToolTitle(title, tool.files);
  const kind = normalizeToolKind(tool.toolKind);
  // Title segments use `white-space: pre`, so line breaks must be flattened to keep one row (#57).
  const oneLine = (text: string) => text.replace(/[\r\n]+/g, ' ');
  // #62: short leading verbs (`Edit `, `Read `, ...) never ellipsize; the path segments shrink first.
  // #96: a long prefix (e.g. a search query) is middle-elided so the path after it stays visible.
  const pre = parts.pre.length > 24 ? `${clampToolTitle(parts.pre.trimEnd(), 24)} ` : oneLine(parts.pre);
  const preClassName = pre.length <= 12 ? 'tool-title-text tool-title-prefix' : 'tool-title-text';
  return (
    <span className="tool-title" title={title}>
      <span className={`tool-kind-glyph kind-${kind}`} aria-hidden="true">
        {toolKindGlyph(kind)}
      </span>
      <span className="tool-title-body">
        {parts.path ? (
          <>
            {pre && <span className={preClassName}>{pre}</span>}
            <span className="tool-path">
              {parts.path.dir && <span className="tool-path-dir">{parts.path.dir}</span>}
              <span className="tool-path-base">{parts.path.base}</span>
            </span>
            {parts.post.trim() && <span className="tool-title-text">{clampToolTitle(parts.post)}</span>}
          </>
        ) : (
          <span className="tool-title-text">{clampToolTitle(title)}</span>
        )}
      </span>
    </span>
  );
}

const ToolRow = memo(function ToolRow({
  tool,
  canOpenFiles,
  onOpenFile,
}: {
  tool: TranscriptItem;
  canOpenFiles: boolean;
  onOpenFile: (filePath: string) => void;
}) {
  const detailsRef = useRef<HTMLDetailsElement | null>(null);
  const autoOpenedRef = useRef(false);
  const failed = tool.status === 'failed';
  const running = isToolRunning(tool.status);
  const [isOpen, setIsOpen] = useState(false);
  const [showAllDiff, setShowAllDiff] = useState(false);
  const [showAllOutput, setShowAllOutput] = useState(false);
  // Open failed tools once when they fail; uncontrolled so the user can still collapse them.
  // setIsOpen in the same pass so the detail mounts without waiting for the async toggle event (#26).
  useEffect(() => {
    if (tool.status === 'failed' && !autoOpenedRef.current && detailsRef.current) {
      autoOpenedRef.current = true;
      detailsRef.current.open = true;
      setIsOpen(true);
    }
  }, [tool.status]);
  // Collapsed rows do no parsing or capping work (#26).
  const diffLines = useMemo(() => (isOpen && tool.diff ? parseDiffLines(tool.diff) : []), [tool.diff, isOpen]);
  const diffCap = useMemo(
    () => (!isOpen || showAllDiff ? { shown: diffLines, hidden: 0 } : capLines(diffLines, MAX_DIFF_LINES)),
    [diffLines, showAllDiff, isOpen],
  );
  const outputCap = useMemo(
    () =>
      !isOpen || showAllOutput || !tool.output
        ? { shown: tool.output || '', hiddenLines: 0, truncated: false }
        : capText(tool.output, MAX_OUTPUT_CHARS),
    [tool.output, showAllOutput, isOpen],
  );
  return (
    <details
      className={`tool-item${failed ? ' failed' : ''}`}
      ref={detailsRef}
      onToggle={(e) => setIsOpen(e.currentTarget.open)}
    >
      <summary className="tool-summary">
        <ToolTitle tool={tool} />
        <span className="tool-meta">
          {(tool.additions || 0) > 0 && <span className="stat-add">+{tool.additions}</span>}
          {(tool.deletions || 0) > 0 && <span className="stat-del">-{tool.deletions}</span>}
          {running ? (
            <span className="tool-spinner" role="status" aria-label="Running" />
          ) : (
            <span className={`status-glyph ${tool.status === 'completed' ? 'completed' : failed ? 'failed' : ''}`}>
              {tool.status === 'completed' ? '✓' : failed ? '✗' : '…'}
            </span>
          )}
          {!running && tool.status === 'completed' && formatToolDuration(tool.durationMs) && (
            <span className="tool-elapsed">{formatToolDuration(tool.durationMs)}</span>
          )}
        </span>
      </summary>
      {isOpen && (tool.output || Boolean(tool.diff) || (tool.files && tool.files.length > 0)) && (
        <div className="tool-detail">
          {tool.files && tool.files.length > 0 && (
            <div className="file-chip-row">
              {tool.files.map((fp) => (
                <button
                  key={fp}
                  type="button"
                  className="file-chip"
                  disabled={!canOpenFiles}
                  title={canOpenFiles ? `Open ${fp} in Antigravity` : fp}
                  onClick={() => onOpenFile(fp)}
                >
                  {fileBase(fp)}
                </button>
              ))}
            </div>
          )}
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
            </div>
          )}
          {tool.output && (
            <>
              <pre className="tool-output">{outputCap.shown}</pre>
              {outputCap.truncated && (
                <button type="button" className="show-more-btn" onClick={() => setShowAllOutput(true)}>
                  {`Show full output (${moreLines(outputCap.hiddenLines)})`}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </details>
  );
});

export const ToolGroupBlock = memo(function ToolGroupBlock({
  items,
  canOpenFiles,
  onOpenFile,
}: {
  items: TranscriptItem[];
  canOpenFiles: boolean;
  onOpenFile: (filePath: string) => void;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const autoOpenedRef = useRef(false);
  // #78: a manual click always wins over the auto-expand/auto-collapse cycle.
  const userToggledRef = useRef(false);
  // #78: tracks whether the group was running on the previous render.
  const wasRunningRef = useRef(false);
  const hasFailed = items.some((t) => t.status === 'failed');
  const hasRunning = items.some((t) => isToolRunning(t.status));

  useEffect(() => {
    if (hasFailed && !autoOpenedRef.current) {
      autoOpenedRef.current = true;
      setIsOpen(true);
    }
  }, [hasFailed]);

  // #78: auto-expand while a tool in the group runs, then collapse back once it
  // settles. Manual clicks and failures keep the group open.
  useEffect(() => {
    if (hasRunning) {
      wasRunningRef.current = true;
      if (!userToggledRef.current) setIsOpen(true);
      return;
    }
    if (!wasRunningRef.current) return;
    wasRunningRef.current = false;
    if (!userToggledRef.current && !hasFailed) setIsOpen(false);
  }, [hasRunning, hasFailed]);

  const summary = toolGroupSummary(items);

  return (
    <div className={`tool-group${hasFailed ? ' has-failed' : ''}`}>
      <button
        type="button"
        className="tool-group-toggle"
        aria-expanded={isOpen}
        onClick={() => {
          userToggledRef.current = true;
          setIsOpen((open) => !open);
        }}
      >
        <span className="tool-group-toggle-left">
          <span className="tool-group-chev">{isOpen ? '▾' : '▸'}</span>
          <span className="tool-group-label" title={summary}>
            {summary}
          </span>
        </span>
        <span className="tool-meta">
          {hasRunning ? (
            <span className="tool-spinner" role="status" aria-label="Running" />
          ) : (
            <span className={`status-glyph ${hasFailed ? 'failed' : 'completed'}`}>
              {hasFailed ? '✗' : '✓'}
            </span>
          )}
        </span>
      </button>
      {isOpen && (
        <div className="tool-group-list">
          {items.map((tool) => (
            <ToolRow key={tool.id} tool={tool} canOpenFiles={canOpenFiles} onOpenFile={onOpenFile} />
          ))}
        </div>
      )}
    </div>
  );
});

const UserRow = memo(function UserRow({ item }: { item: TranscriptItem }) {
  return (
    <div className="user-row">
      <div className="user-bubble">
        {item.source === 'gemini' && <div className="delegated-pill">✦ Delegated by Gemini</div>}
        <div>{item.text}</div>
        {item.files && item.files.length > 0 && (
          <div className="attached-files-inline">
            {item.files.map((f) => (
              <span key={f} className="file-tag">@{fileBase(f)}</span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
});

const PLAN_STATUS_LABEL: Record<string, string> = {
  pending: 'Pending',
  in_progress: 'In progress',
  completed: 'Completed',
};

function planStatusOf(entry: PlanEntry): 'pending' | 'in_progress' | 'completed' {
  if (entry?.status === 'in_progress' || entry?.status === 'completed') return entry.status;
  return 'pending';
}

/**
 * #75: compact live checklist for ACP `plan` updates.
 * The agent resends the whole checklist on every update and the server keeps a
 * single item per turn, so this card is replaced in place instead of stacking.
 */
export const PlanRow = memo(function PlanRow({ item }: { item: TranscriptItem }) {
  const entries: PlanEntry[] = Array.isArray(item.entries) ? item.entries : [];
  const total = entries.length;
  const completed = entries.filter((entry) => planStatusOf(entry) === 'completed').length;
  return (
    <div className="plan-card" data-plan-completed={completed} data-plan-total={total}>
      <div className="plan-head">
        <span className="plan-title">Plan</span>
        <span className="plan-count">{`${completed}/${total}`}</span>
      </div>
      {total > 0 && (
        <ol className="plan-list">
          {entries.map((entry, index) => {
            const status = planStatusOf(entry);
            return (
              <li
                key={`${index}-${entry.content}`}
                className={`plan-step plan-step--${status}`}
                data-status={status}
              >
                <span className={`plan-marker plan-marker--${status}`} aria-hidden="true" />
                <span className="plan-step-text">{entry.content}</span>
                <span className="plan-step-status">{PLAN_STATUS_LABEL[status]}</span>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
});

/** #77: compact one-line inline record of a resolved permission decision. */
const PermissionRecordRow = memo(function PermissionRecordRow({ item }: { item: TranscriptItem }) {
  const allowed = item.decision === 'allowed';
  const cancelled = item.decision === 'cancelled';
  const label =
    item.decision === 'denied'
      ? 'Denied'
      : cancelled
        ? 'Cancelled'
        : item.optionKind === 'allow_always'
          ? 'Allowed always'
          : 'Allowed once';
  return (
    <div className={`perm-record${allowed ? ' allowed' : ''}`}>
      <span className="perm-record-glyph" aria-hidden="true">
        {allowed ? '✓' : '✗'}
      </span>
      <span className="perm-record-text">
        {label}: {item.title}
      </span>
    </div>
  );
});

type ThoughtViewMode = 'live' | 'expanded' | 'collapsed';

export const ThoughtRow = memo(function ThoughtRow({ item }: { item: TranscriptItem }) {
  const [viewMode, setViewMode] = useState<ThoughtViewMode>(() => (item.streaming ? 'live' : 'collapsed'));
  const [showFollow, setShowFollow] = useState(false);
  const [liveSec, setLiveSec] = useState(() => Math.max(1, Math.round((item.durationMs || 0) / 1000)));
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const programmaticRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const prevStreamingRef = useRef(Boolean(item.streaming));

  useEffect(() => {
    if (!item.streaming) return;
    const baseSec = Math.max(1, Math.round((item.durationMs || 0) / 1000));
    setLiveSec((cur) => Math.max(cur, baseSec));
    const timer = setInterval(() => {
      setLiveSec((s) => s + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [item.streaming]);

  useEffect(() => {
    const wasStreaming = prevStreamingRef.current;
    const nowStreaming = Boolean(item.streaming);
    prevStreamingRef.current = nowStreaming;
    if (wasStreaming && !nowStreaming) {
      setShowFollow(false);
      setViewMode((cur) => (cur === 'live' ? 'collapsed' : cur));
    }
  }, [item.streaming]);

  useEffect(() => {
    if (viewMode !== 'live' || !pinnedRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const node = scrollRef.current;
      if (!node || !pinnedRef.current) return;
      programmaticRef.current = true;
      node.scrollTop = node.scrollHeight;
      requestAnimationFrame(() => {
        programmaticRef.current = false;
      });
    });
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [item.text, viewMode]);

  const unpinThought = () => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    programmaticRef.current = false;
    pinnedRef.current = false;
    if (item.streaming) setShowFollow(true);
  };

  const handleThoughtWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el || viewMode !== 'live') return;
    if (el.scrollHeight - el.clientHeight <= 4) return;
    if (e.deltaY < 0) {
      if (el.scrollTop > 0) e.stopPropagation?.();
      unpinThought();
    }
  };

  const handleThoughtScroll = () => {
    const el = scrollRef.current;
    if (!el || programmaticRef.current || viewMode !== 'live') return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance <= 12;
    pinnedRef.current = atBottom;
    setShowFollow(Boolean(item.streaming && !atBottom));
  };

  const handleFollow = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    pinnedRef.current = true;
    setShowFollow(false);
    const el = scrollRef.current;
    if (!el) return;
    programmaticRef.current = true;
    el.scrollTop = el.scrollHeight;
    requestAnimationFrame(() => {
      programmaticRef.current = false;
    });
  };

  const handleToggleHeader = () => {
    setShowFollow(false);
    setViewMode((cur) => {
      if (cur === 'collapsed') {
        pinnedRef.current = true;
        return item.streaming ? 'live' : 'expanded';
      }
      return 'collapsed';
    });
  };

  const handleToggleExpand = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    setShowFollow(false);
    setViewMode((cur) => {
      if (cur === 'expanded') {
        pinnedRef.current = true;
        return item.streaming ? 'live' : 'collapsed';
      }
      return 'expanded';
    });
  };

  const label = item.streaming ? `Thinking · ${liveSec}s` : `Thought for ${formatDuration(item.durationMs)}`;
  const isOpen = viewMode !== 'collapsed';
  const preview = !isOpen && !item.streaming ? thoughtPreview(item.text) : '';

  return (
    <div className={`thought-card${item.streaming ? ' streaming' : ''}`}>
      <div className="thought-head-row">
        <button
          type="button"
          className="thought-head"
          aria-expanded={isOpen}
          onClick={handleToggleHeader}
        >
          {item.streaming ? (
            <span className="dot busy" />
          ) : (
            <span className="thought-chev">{isOpen ? '▾' : '▸'}</span>
          )}
          <span className="thought-label">{label}</span>
          {preview && <span className="thought-preview">{preview}</span>}
        </button>
        <div className="thought-head-actions">
          {showFollow && item.streaming && viewMode === 'live' && (
            <button type="button" className="thought-follow-pill" onClick={handleFollow}>
              ↓ Follow
            </button>
          )}
          {isOpen && (
            <button type="button" className="thought-expand-btn" onClick={handleToggleExpand}>
              {viewMode === 'expanded' ? 'Collapse' : 'Expand'}
            </button>
          )}
        </div>
      </div>
      {isOpen && (
        <div className="thought-viewport">
          <div
            ref={scrollRef}
            className={`thought-scroll ${viewMode === 'live' ? 'live' : 'expanded'}`}
            onScroll={handleThoughtScroll}
            onWheel={handleThoughtWheel}
          >
            {item.text}
          </div>
        </div>
      )}
    </div>
  );
});

export const ErrorRow = memo(function ErrorRow({
  item,
  onRetry,
  onRestart,
}: {
  item: TranscriptItem;
  onRetry?: () => void;
  onRestart?: () => void;
}) {
  return (
    <div className="error-inline">
      <div>{item.text}</div>
      {(onRetry || onRestart) && (
        <div className="error-recovery">
          {onRetry && (
            <button type="button" className="error-recovery-btn" onClick={onRetry}>
              Retry
            </button>
          )}
          {onRestart && (
            <button type="button" className="error-recovery-btn" onClick={onRestart}>
              Restart agent
            </button>
          )}
        </div>
      )}
    </div>
  );
});

const AssistantRow = memo(function AssistantRow({
  item,
  attribution,
  canSendToHost,
  canAttachToHost,
  onSendToGemini,
  onAttachToGemini,
  onCopyText,
  onOpenLink,
}: {
  item: TranscriptItem;
  attribution?: string;
  canSendToHost: boolean;
  canAttachToHost: boolean;
  onSendToGemini: (text: string) => void;
  onAttachToGemini: (text: string) => void;
  onCopyText: (text: string) => void;
  onOpenLink: (url: string) => void;
}) {
  const html = useMemo(
    () => renderSafeMarkdownCached(item.text || '', { cache: !item.streaming }),
    [item.text, item.streaming],
  );

  const handleProseClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const copyBtn = target.closest<HTMLButtonElement>('[data-copy-code]');
    if (copyBtn) {
      const code = copyBtn.closest('.code-block')?.querySelector('pre code')?.textContent || '';
      if (code) onCopyText(code);
      return;
    }
    const link = target.closest<HTMLAnchorElement>('[data-external-link]');
    if (link) {
      e.preventDefault();
      const href = link.getAttribute('data-external-link');
      if (href && href !== '#') onOpenLink(href);
    }
  };

  return (
    <div className="assistant-block">
      {attribution && <div className="turn-attribution">{attribution}</div>}
      <div className="assistant-prose" onClick={handleProseClick} dangerouslySetInnerHTML={{ __html: html }} />
      {!item.streaming && item.text && (
        <div className="hover-actions">
          {canSendToHost && (
            <button type="button" className="action-chip accent" onClick={() => onSendToGemini(item.text || '')}>
              ↗ Send to Gemini
            </button>
          )}
          {canAttachToHost && (
            <button type="button" className="action-chip" onClick={() => onAttachToGemini(item.text || '')}>
              + Attach
            </button>
          )}
          <button type="button" className="action-chip" onClick={() => onCopyText(item.text || '')}>
            Copy
          </button>
        </div>
      )}
    </div>
  );
});

const CHANGES_STATUS_TAG: Record<string, string> = {
  modified: 'M',
  added: 'A',
  deleted: 'D',
  renamed: 'R',
  untracked: '?',
};

export function buildReviewPrompt(cs: GitChangeset): string {
  const header = `Please review the current workspace changes (${cs.branch ? `branch ${cs.branch}, ` : ''}${cs.files.length} file${cs.files.length === 1 ? '' : 's'}, +${cs.totalAdded} -${cs.totalRemoved}):`;
  const list = cs.files
    .map((f) => {
      const label = f.oldPath ? `${f.oldPath} -> ${f.path}` : f.path;
      const stat = f.binary ? 'binary' : `+${f.added} -${f.removed}`;
      return `- [${f.status}] ${label} (${stat})`;
    })
    .join('\n');
  const diffBlock = cs.patch
    ? `\n\n\`\`\`diff\n${cs.patch}\n\`\`\`${cs.truncated ? '\n(diff truncated)' : ''}`
    : '';
  return `${header}\n${list}${diffBlock}`;
}

export const ChangesCard = memo(function ChangesCard({
  sessionKey,
  canSendToHost,
  canOpenFiles,
  siblingSessions,
  onFetchChangeset,
  onSendToGemini,
  onStageReviewToTab,
  onCopyText,
  onOpenFile,
}: {
  sessionKey?: string | null;
  canSendToHost: boolean;
  canOpenFiles: boolean;
  siblingSessions?: SessionRecord[];
  onFetchChangeset: () => Promise<GitChangeset>;
  onSendToGemini: (text: string) => void;
  onStageReviewToTab?: (sessionId: string, prompt: string) => void;
  onCopyText: (text: string) => void;
  onOpenFile: (filePath: string) => void;
}) {
  const [isOpen, setIsOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<GitChangeset | null>(null);
  const [showAllDiff, setShowAllDiff] = useState(false);
  const [targetId, setTargetId] = useState<string>(canSendToHost ? 'gemini' : '');

  useEffect(() => {
    setIsOpen(false);
    setData(null);
    setError(null);
    setShowAllDiff(false);
  }, [sessionKey]);

  const targets = useMemo(() => {
    const out: Array<{ id: string; label: string }> = [];
    if (canSendToHost) out.push({ id: 'gemini', label: 'Gemini' });
    if (onStageReviewToTab && siblingSessions) {
      for (const s of siblingSessions) {
        out.push({ id: s.sessionId, label: s.title || s.agentId });
      }
    }
    return out;
  }, [canSendToHost, onStageReviewToTab, siblingSessions]);

  const effectiveTargetId = targets.some((t) => t.id === targetId) ? targetId : targets[0]?.id || '';

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await onFetchChangeset();
      setData(res);
    } catch (err: any) {
      setError(err?.message || 'Failed to load changes');
    } finally {
      setLoading(false);
    }
  }, [onFetchChangeset]);

  const handleToggle = useCallback(
    (e: React.SyntheticEvent<HTMLDetailsElement>) => {
      const nextOpen = e.currentTarget.open;
      setIsOpen(nextOpen);
      if (nextOpen && !data && !loading) {
        void load();
      }
    },
    [data, loading, load],
  );

  const diffLines = useMemo(() => (isOpen && data?.patch ? parseDiffLines(data.patch) : []), [isOpen, data?.patch]);
  const diffCap = useMemo(
    () => (!isOpen || showAllDiff ? { shown: diffLines, hidden: 0 } : capLines(diffLines, MAX_DIFF_LINES)),
    [diffLines, showAllDiff, isOpen],
  );

  const handleReview = useCallback(() => {
    if (!data || data.files.length === 0) return;
    const prompt = buildReviewPrompt(data);
    if (effectiveTargetId === 'gemini') {
      onSendToGemini(prompt);
    } else if (effectiveTargetId && onStageReviewToTab) {
      onStageReviewToTab(effectiveTargetId, prompt);
    } else {
      onCopyText(prompt);
    }
  }, [data, effectiveTargetId, onSendToGemini, onStageReviewToTab, onCopyText]);

  return (
    <details className="changes-card" open={isOpen} onToggle={handleToggle}>
      <summary className="changes-summary">
        <span className="changes-title">Changes</span>
        <span className="changes-meta">
          {data?.branch && <span className="changes-branch">{data.branch}</span>}
          {data?.isGitRepo && (
            <>
              <span className="changes-count">
                {data.files.length} file{data.files.length === 1 ? '' : 's'}
              </span>
              {data.totalAdded > 0 && <span className="stat-add">+{data.totalAdded}</span>}
              {data.totalRemoved > 0 && <span className="stat-del">-{data.totalRemoved}</span>}
            </>
          )}
        </span>
      </summary>
      {isOpen && (
        <div className="changes-body">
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
                  {targets.length > 0 ? 'Send for review' : 'Copy review prompt'}
                </button>
              </span>
            )}
          </div>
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
                      disabled={!canOpenFiles || f.status === 'deleted'}
                      title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
                      onClick={() => onOpenFile(f.path)}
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
      )}
    </details>
  );
});

export function Transcript({
  items,
  activeAgentName,
  models,
  activeModelId,
  workspaceName,
  canSendToHost,
  canAttachToHost,
  canOpenFiles,
  onSendToGemini,
  onAttachToGemini,
  onCopyText,
  onOpenFile,
  onOpenLink,
  sessionKey,
  starterChips,
  onPickStarter,
  onRetry,
  onRestart,
  activeTurnStartedAt,
  recentSessions,
  onSelectSession,
  onFetchChangeset,
  siblingSessions,
  onStageReviewToTab,
}: TranscriptProps) {
  const scrollRef = useRef<HTMLElement | null>(null);
  const stickyRef = useRef(true);
  const programmaticScrollRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  // #70: last known box size of the scroll container. A size change means the
  // pane was resized, not that the user scrolled.
  const sizeRef = useRef<{ width: number; height: number } | null>(null);
  // #70: ResizeObserver bookkeeping for the transcript viewport.
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const observedNodeRef = useRef<HTMLElement | null>(null);
  const resizeRafRef = useRef<number | null>(null);
  const itemsCountRef = useRef(items.length);
  itemsCountRef.current = items.length;
  const [showJumpPill, setShowJumpPill] = useState(false);

  // #79: tick once a second while a reply streams so its header keeps a live timer.
  const hasStreamingTurn = items.some((it) => it.kind === 'assistant' && it.streaming);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const fallbackStartRef = useRef<number | null>(null);
  useEffect(() => {
    if (!hasStreamingTurn) {
      fallbackStartRef.current = null;
      return;
    }
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    // Node test harnesses may not unmount; unref keeps the ticker from holding the process open.
    (timer as unknown as { unref?: () => void }).unref?.();
    return () => clearInterval(timer);
  }, [hasStreamingTurn]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || programmaticScrollRef.current) return;
    // #70: dragging the pane resizes the transcript viewport, and the browser
    // may emit a scroll event while it re-clamps scrollTop. That is not a user
    // scroll, so it must not unpin the transcript: keep the current
    // stickiness and let the ResizeObserver restore the bottom offset.
    const size = { width: el.clientWidth, height: el.clientHeight };
    const prevSize = sizeRef.current;
    sizeRef.current = size;
    if (prevSize && (prevSize.width !== size.width || prevSize.height !== size.height)) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const atBottom = distance <= 36;
    stickyRef.current = atBottom;
    setShowJumpPill(!atBottom);
  }, []);

  const unpinAutoScroll = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    programmaticScrollRef.current = false;
    stickyRef.current = false;
    const el = scrollRef.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight > 36) {
      setShowJumpPill(true);
    }
  }, []);

  const handleWheel = useCallback(
    (e: React.WheelEvent<HTMLElement>) => {
      if (e.deltaY < 0) unpinAutoScroll();
    },
    [unpinAutoScroll],
  );

  const handleTouchStart = useCallback(() => {
    unpinAutoScroll();
  }, [unpinAutoScroll]);

  const jumpToLatest = useCallback(() => {
    stickyRef.current = true;
    setShowJumpPill(false);
    const el = scrollRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    el.scrollTop = el.scrollHeight;
    requestAnimationFrame(() => {
      programmaticScrollRef.current = false;
    });
  }, []);

  // Session switch: re-pin to the bottom. Declared before the items effect so it runs first.
  useEffect(() => {
    stickyRef.current = true;
    setShowJumpPill(false);
    const node = scrollRef.current;
    if (node) {
      programmaticScrollRef.current = true;
      node.scrollTop = node.scrollHeight;
      requestAnimationFrame(() => {
        programmaticScrollRef.current = false;
      });
    }
  }, [sessionKey]);

  useEffect(() => {
    if (items.length === 0) {
      stickyRef.current = true;
      setShowJumpPill(false);
      return;
    }
    const el = scrollRef.current;
    if (!el) return;

    if (stickyRef.current) {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        const node = scrollRef.current;
        if (!node || !stickyRef.current) return;
        programmaticScrollRef.current = true;
        node.scrollTop = node.scrollHeight;
        requestAnimationFrame(() => {
          programmaticScrollRef.current = false;
        });
      });
    } else if (el.scrollHeight - el.scrollTop - el.clientHeight > 36) {
      setShowJumpPill(true);
    }
    return () => {
      if (rafRef.current !== null) {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    };
  }, [items]);

  // #70: dragging the side pane resizes the transcript viewport. While the
  // transcript is pinned to the bottom, the content re-wraps (scrollHeight
  // grows) and the browser re-clamps scrollTop, so the view would drift away
  // from the bottom and falsely unpin. Keep the pinned offset on every resize.
  const handleResize = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Remember the new box so a resize-induced scroll event is not mistaken
    // for a user scroll (see handleScroll).
    sizeRef.current = { width: el.clientWidth, height: el.clientHeight };
    if (!stickyRef.current) return; // unpinned: keep the user's position
    if (itemsCountRef.current === 0) return; // nothing to pin to yet
    if (resizeRafRef.current !== null) {
      cancelAnimationFrame(resizeRafRef.current);
      resizeRafRef.current = null;
    }
    programmaticScrollRef.current = true;
    el.scrollTop = el.scrollHeight;
    resizeRafRef.current = requestAnimationFrame(() => {
      resizeRafRef.current = null;
      programmaticScrollRef.current = false;
    });
  }, []);

  // #70: observe the transcript viewport. The observer is attached to the
  // current scrollRef node and re-attached if the empty-state <main> is
  // swapped for the populated one.
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined') return;
    const node = scrollRef.current;
    if (!node) return;
    if (observedNodeRef.current === node && resizeObserverRef.current) return;
    resizeObserverRef.current?.disconnect();
    const observer = new ResizeObserver(handleResize);
    observer.observe(node);
    resizeObserverRef.current = observer;
    observedNodeRef.current = node;
    sizeRef.current = { width: node.clientWidth, height: node.clientHeight };
  });

  // #70: detach the observer and cancel a pending scroll frame on unmount.
  useEffect(
    () => () => {
      resizeObserverRef.current?.disconnect();
      resizeObserverRef.current = null;
      observedNodeRef.current = null;
      if (resizeRafRef.current !== null) {
        cancelAnimationFrame(resizeRafRef.current);
        resizeRafRef.current = null;
      }
    },
    [],
  );

  if (items.length === 0) {
    return (
      <div className="transcript-wrap">
        <main
        className="transcript"
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
      >
          <div className="empty-state">
            <h2 className="empty-title">{activeAgentName} in {workspaceName}</h2>
            <p className="empty-sub">Type a prompt below — @ to attach files, / for agent commands.</p>
            {starterChips && starterChips.length > 0 && onPickStarter && (
              <div className="starter-chips" role="group" aria-label="Suggested prompts">
                {starterChips.map((chip) => (
                  <button
                    key={chip.label}
                    type="button"
                    className="starter-chip"
                    title={chip.hint || undefined}
                    aria-label={`Insert prompt: ${chip.label}`}
                    onClick={() => onPickStarter(chip.text)}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            )}
            {recentSessions && recentSessions.length > 0 && onSelectSession && (
              <div className="recent-sessions" role="group" aria-label="Recent sessions">
                <div className="recent-label">Recent sessions</div>
                {recentSessions.slice(0, 3).map((s) => (
                  <button
                    key={s.sessionId}
                    type="button"
                    className="recent-session"
                    title={`${s.title} · ${sessionMetaLabel(s)}`}
                    aria-label={`Open session ${s.title}`}
                    onClick={() => onSelectSession(s.sessionId)}
                  >
                    <span className={`dot ${s.agentId}`} />
                    <span className="recent-session-title">{s.title}</span>
                    <span className="recent-session-meta">{sessionMetaLabel(s)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          {onFetchChangeset && (
            <ChangesCard
              sessionKey={sessionKey}
              canSendToHost={canSendToHost}
              canOpenFiles={canOpenFiles}
              siblingSessions={siblingSessions}
              onFetchChangeset={onFetchChangeset}
              onSendToGemini={onSendToGemini}
              onStageReviewToTab={onStageReviewToTab}
              onCopyText={onCopyText}
              onOpenFile={onOpenFile}
            />
          )}
        </main>
      </div>
    );
  }

  const blocks = groupItems(items);
  // #73: recovery controls attach to the transcript's latest error row only.
  let lastErrorId: string | null = null;
  for (const it of items) {
    if (it.kind === 'error') lastErrorId = it.id;
  }
  // Attribution sits above the first reply of each turn; duration comes from the turn's last reply.
  const modelName = (id?: string | null) => (id ? models?.find((m) => m.id === id)?.name : undefined);
  const firstReplyByTurn = new Map<string, string>();
  const lastReplyByTurn = new Map<string, TranscriptItem>();
  for (const it of items) {
    if (it.kind !== 'assistant') continue;
    const key = it.turnId || it.id;
    if (!firstReplyByTurn.has(key)) firstReplyByTurn.set(key, it.id);
    lastReplyByTurn.set(key, it);
  }

  return (
    <div className="transcript-wrap">
      <main
        className="transcript"
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
      >
        {blocks.map((block) => {
          if (block.type === 'tool-group') {
            if (block.items.length === 1) {
              const only = block.items[0];
              return (
                <div key={block.id} className="tool-group">
                  <ToolRow key={only.id} tool={only} canOpenFiles={canOpenFiles} onOpenFile={onOpenFile} />
                </div>
              );
            }
            return (
              <ToolGroupBlock
                key={block.id}
                items={block.items}
                canOpenFiles={canOpenFiles}
                onOpenFile={onOpenFile}
              />
            );
          }

          const item = block.item;
          if (item.kind === 'user') return <UserRow key={item.id} item={item} />;
          if (item.kind === 'thought') return <ThoughtRow key={item.id} item={item} />;
          if (item.kind === 'plan') return <PlanRow key={item.id} item={item} />;
          if (item.kind === 'permission') return <PermissionRecordRow key={item.id} item={item} />;
          if (item.kind === 'error') {
            const latest = item.id === lastErrorId;
            return (
              <ErrorRow
                key={item.id}
                item={item}
                onRetry={latest ? onRetry : undefined}
                onRestart={latest ? onRestart : undefined}
              />
            );
          }
          const turnKey = item.turnId || item.id;
          let attribution: string | undefined;
          if (firstReplyByTurn.get(turnKey) === item.id) {
            const last = lastReplyByTurn.get(turnKey) || item;
            const label = modelName(item.modelId) || (item.modelId ? item.modelId : modelName(activeModelId) || activeAgentName);
            if (last.streaming) {
              // #79: keep the model name AND a live timer for the whole stream, not just on completion.
              const start = last.startedAt ?? activeTurnStartedAt ?? (() => {
                const fallback = fallbackStartRef.current ?? nowMs;
                fallbackStartRef.current = fallback;
                return fallback;
              })();
              attribution = liveTurnAttribution(label, nowMs - start);
            } else {
              attribution = turnAttribution(label, last.turnDurationMs, false);
            }
          }
          return (
            <AssistantRow
              key={item.id}
              attribution={attribution}
              item={item}
              canSendToHost={canSendToHost}
              canAttachToHost={canAttachToHost}
              onSendToGemini={onSendToGemini}
              onAttachToGemini={onAttachToGemini}
              onCopyText={onCopyText}
              onOpenLink={onOpenLink}
            />
          );
        })}
        {onFetchChangeset && (
          <ChangesCard
            sessionKey={sessionKey}
            canSendToHost={canSendToHost}
            canOpenFiles={canOpenFiles}
            siblingSessions={siblingSessions}
            onFetchChangeset={onFetchChangeset}
            onSendToGemini={onSendToGemini}
            onStageReviewToTab={onStageReviewToTab}
            onCopyText={onCopyText}
            onOpenFile={onOpenFile}
          />
        )}
      </main>
      {showJumpPill && (
        <button type="button" className="jump-latest-pill" onClick={jumpToLatest}>
          Jump to latest ↓
        </button>
      )}
    </div>
  );
}
