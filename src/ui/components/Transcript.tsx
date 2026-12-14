import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { StarterChip } from '../starterChips';
import { friendlyTurnError } from '../agentErrors';
import { isKatexLoaded, parseDiffLines, renderSafeMarkdownCached, subscribeKatex } from '../markdown';
import { useThrottledWhile } from '../streamThrottle';
import { capLines, capText, MAX_DIFF_LINES, MAX_OUTPUT_CHARS, moreLines } from '../truncate';
import { clampToolTitle, toolDisplayTitle, formatTimeAgo, formatToolDuration, isToolRunning, liveTailLines, liveTurnAttribution, normalizeToolKind, sessionMetaLabel, splitToolTitle, toolGroupSummary, thoughtPreview, briefThoughtText, toolKindGlyph, turnAttribution } from '../toolFormat';
import type { AgentModel, GitChangeset, PlanEntry, SessionRecord, TranscriptItem } from '../types';
import { WidgetRow, type WidgetSseConfig } from './WidgetRow';
import { sameElements } from '../stableState';

interface TranscriptProps {
  items: TranscriptItem[];
  activeAgentName: string;
  models?: AgentModel[];
  activeModelId?: string | null;
  workspaceName: string;
  workspaceCwd?: string | null;
  canSendToHost: boolean;
  canAttachToHost: boolean;
  canOpenFiles: boolean;
  onSendToGemini: (text: string) => void;
  onAttachToGemini: (text: string) => void;
  onCopyText: (text: string) => void;
  onOpenFile: (filePath: string) => void;
  onOpenLink: (url: string) => void;
  /** #177: open a file linked from agent prose (side pane, or copy the path on the global view). */
  onOpenFileLink: (filePath: string) => void;
  sessionKey?: string | null;
  /** #46: chips shown in the empty state; clicking inserts text into the composer. */
  starterChips?: StarterChip[];
  onPickStarter?: (text: string) => void;
  /** #73: crash-recovery controls rendered on the latest inline error row. */
  onRetry?: () => void;
  onRestart?: () => void;
  restartPending?: boolean;
  /** #79: start time of the active turn, used for the live elapsed timer. */
  activeTurnStartedAt?: number | null;
  /** #108: a turn is running; drives the working indicator before the first output arrives. */
  isStreaming?: boolean;
  /** #79: most recently updated sessions, shown on the empty tab. */
  recentSessions?: SessionRecord[];
  onSelectSession?: (sessionId: string) => void;
  /** #103: lazy Git-derived change-set fetcher and sibling tabs for review handoff. */
  /** #157: loopback widget host config (from bootstrap `sse`) + bridge wiring owned by App. */
  sse?: WidgetSseConfig | null;
  widgetTheme?: string;
  widgetHeights?: Record<string, number>;
  onExpandWidget?: (widgetId: string, title: string) => void;
  onRegisterWidgetWindow?: (win: Window) => void;
  onUnregisterWidgetWindow?: (win: Window) => void;
}

type WorkStep =
  | { type: 'thought'; item: TranscriptItem }
  | { type: 'widget'; item: TranscriptItem }
  | { type: 'permission'; item: TranscriptItem }
  | { type: 'tool-group'; id: string; items: TranscriptItem[] };

type RenderBlock =
  | { type: 'single'; item: TranscriptItem }
  | { type: 'work'; id: string; steps: WorkStep[] };

/**
 * #165: everything the agent does between two pieces of prose (thoughts, tool
 * calls, permission decisions) renders as one step timeline instead of a
 * stack of separate cards. Consecutive tools still share one collapsible group.
 */
function groupItems(items: TranscriptItem[]): RenderBlock[] {
  const blocks: RenderBlock[] = [];
  for (const [index, item] of items.entries()) {
    let run = blocks[blocks.length - 1];
    if (item.kind === 'widget' && run?.type === 'work' && items[index - 1].turnId === item.turnId) {
      run.steps.push({ type: 'widget', item });
      continue;
    }
    const isWork = item.kind === 'tool' || item.kind === 'thought' || item.kind === 'permission';
    if (!isWork) {
      blocks.push({ type: 'single', item });
      continue;
    }
    if (!run || run.type !== 'work') {
      run = { type: 'work', id: `work_${item.id}`, steps: [] };
      blocks.push(run);
    }
    if (item.kind === 'tool') {
      const prev = run.steps[run.steps.length - 1];
      if (prev && prev.type === 'tool-group') prev.items.push(item);
      else run.steps.push({ type: 'tool-group', id: item.id, items: [item] });
    } else {
      run.steps.push({ type: item.kind === 'thought' ? 'thought' : 'permission', item });
    }
  }
  return blocks;
}

/** #165: the timeline dot for a step: running, failed, done, or a thought. */
function workStepClass(step: WorkStep): string {
  if (step.type === 'widget') return 'work-step is-widget is-done';
  if (step.type === 'thought') {
    const shape = briefThoughtText(step.item.text) ? 'is-brief' : 'is-card';
    return `work-step is-thought ${shape}${step.item.streaming ? ' is-running' : ''}`;
  }
  if (step.type === 'permission') {
    const state = step.item.decision === 'allowed' ? ' is-done' : step.item.decision === 'denied' ? ' is-failed' : '';
    return `work-step is-permission${state}`;
  }
  const state = step.items.some((t) => isToolRunning(t.status))
    ? 'is-running'
    : step.items.some((t) => t.status === 'failed')
      ? 'is-failed'
      : 'is-done';
  return `work-step is-tools ${state}`;
}

/**
 * #116: true when a nested scroller between the wheel target and the transcript
 * can consume an upward wheel, so the transcript must stay pinned. Reading a
 * long tool output (or a diff, thought box, markdown table) while a turn streams
 * must not silently kill auto-follow.
 */
function nestedScrollerConsumesWheelUp(target: EventTarget | null, root: HTMLElement | null): boolean {
  if (!root || !target) return false;
  let node = target as HTMLElement | null;
  while (node && node !== root) {
    const scrollHeight = typeof node.scrollHeight === 'number' ? node.scrollHeight : 0;
    const clientHeight = typeof node.clientHeight === 'number' ? node.clientHeight : 0;
    if (scrollHeight > clientHeight + 1) {
      const style = readScrollStyle(node);
      const scrollable = style.overflowY === 'auto' || style.overflowY === 'scroll' || style.overflowY === 'overlay';
      if (scrollable) {
        const scrollTop = typeof node.scrollTop === 'number' ? node.scrollTop : 0;
        if (scrollTop > 0) return true;
        // A contained scroller swallows the gesture even at its top edge.
        if (style.overscrollBehaviorY === 'contain' || style.overscrollBehaviorY === 'none') return true;
      }
    }
    node = node.parentElement ?? null;
  }
  return false;
}

function readScrollStyle(node: HTMLElement): { overflowY: string; overscrollBehaviorY: string } {
  try {
    const style = typeof getComputedStyle === 'function' ? getComputedStyle(node) : null;
    return {
      overflowY: style?.overflowY || '',
      overscrollBehaviorY: style?.overscrollBehaviorY || '',
    };
  } catch {
    return { overflowY: '', overscrollBehaviorY: '' };
  }
}

function formatDuration(ms?: number): string {
  if (!ms || ms < 1000) return '1s';
  return `${Math.round(ms / 1000)}s`;
}

function fileBase(filePath: string): string {
  const parts = filePath.split('/');
  return parts[parts.length - 1] || filePath;
}

function ToolTitle({ tool, workspaceCwd }: { tool: TranscriptItem; workspaceCwd?: string | null }) {
  const title = toolDisplayTitle(tool, workspaceCwd) || 'Tool call';
  const parts = splitToolTitle(title, tool.files, workspaceCwd);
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
  workspaceCwd,
  canOpenFiles,
  onOpenFile,
}: {
  tool: TranscriptItem;
  workspaceCwd?: string | null;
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
  return <>
    <details
      className={`tool-item${failed ? ' failed' : ''}`}
      ref={detailsRef}
      onToggle={(e) => setIsOpen(e.currentTarget.open)}
    >
      <summary className="tool-summary">
        <ToolTitle tool={tool} workspaceCwd={workspaceCwd} />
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
    {running && !isOpen && tool.output && (
      <pre className="tool-live-tail">{liveTailLines(tool.output).join('\n')}</pre>
    )}
  </>;
});

type ToolGroupBlockProps = {
  items: TranscriptItem[];
  workspaceCwd?: string | null;
  canOpenFiles: boolean;
  onOpenFile: (filePath: string) => void;
};

/** #199: groupItems() rebuilds each group's array every render; compare the tool items themselves. */
function toolGroupPropsEqual(prev: ToolGroupBlockProps, next: ToolGroupBlockProps): boolean {
  return (
    sameElements(prev.items, next.items) &&
    prev.workspaceCwd === next.workspaceCwd &&
    prev.canOpenFiles === next.canOpenFiles &&
    prev.onOpenFile === next.onOpenFile
  );
}

export const ToolGroupBlock = memo(function ToolGroupBlock({
  items,
  workspaceCwd,
  canOpenFiles,
  onOpenFile,
}: ToolGroupBlockProps) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [openedWhileRunning, setOpenedWhileRunning] = useState(false);
  const hasFailed = items.some((t) => t.status === 'failed');
  const hasRunning = items.some((t) => isToolRunning(t.status));
  const pendingReads = new Set(items.filter((tool) =>
    isToolRunning(tool.status) && /^read$/i.test(toolDisplayTitle(tool, workspaceCwd)) && !tool.output && !tool.diff
  ));
  const firstPending = pendingReads.values().next().value;
  const showActivity = hasRunning && pendingReads.size < items.length;
  useEffect(() => {
    if (showActivity || hasFailed) setOpenedWhileRunning(true);
  }, [showActivity, hasFailed]);
  const isOpen = userOpen ?? (openedWhileRunning || showActivity || hasFailed);
  const summary = pendingReads.size === items.length
    ? `${pendingReads.size} pending reads`
    : toolGroupSummary(items);

  return (
    <div className={`tool-group${hasFailed ? ' has-failed' : ''}`}>
      <button
        type="button"
        className="tool-group-toggle"
        aria-expanded={isOpen}
        onClick={() => setUserOpen(!isOpen)}
      >
        <span className="tool-group-toggle-left">
          <span className="tool-group-chev">{isOpen ? '▾' : '▸'}</span>
          <span className="tool-group-label" title={items.map((tool) => toolDisplayTitle(tool, workspaceCwd)).join('\n')}>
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
          {items.map((tool) => {
            if (pendingReads.size > 1 && pendingReads.has(tool)) {
              return tool === firstPending
                ? <div className="tool-summary" key={tool.id}>{pendingReads.size} pending reads</div>
                : null;
            }
            return <ToolRow key={tool.id} tool={tool} workspaceCwd={workspaceCwd} canOpenFiles={canOpenFiles} onOpenFile={onOpenFile} />;
          })}
        </div>
      )}
    </div>
  );
}, toolGroupPropsEqual);

const UserRow = memo(function UserRow({ item, onCopyText }: { item: TranscriptItem; onCopyText: (text: string) => void }) {
  // #147: "time since prompt" is only seen on hover, so refresh it then instead of ticking a timer per row.
  const [now, setNow] = useState(() => Date.now());
  const refresh = () => setNow(Date.now());
  const sentAt = typeof item.ts === 'number' ? new Date(item.ts) : null;
  return (
    <div className="user-row" onMouseEnter={refresh} onFocus={refresh}>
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
      {item.text && (
        <div className="hover-actions hover-actions--user">
          {sentAt && (
            <time className="action-time" dateTime={sentAt.toISOString()} title={sentAt.toLocaleString()}>
              {formatTimeAgo(sentAt.getTime(), now)}
            </time>
          )}
          <button type="button" className="action-chip" onClick={() => onCopyText(item.text || '')}>
            <ActionIcon d={COPY_ICON} />
            Copy
          </button>
        </div>
      )}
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

export const ThoughtRow = memo(function ThoughtRow({ item, settled }: { item: TranscriptItem; settled?: boolean }) {
  const [viewMode, setViewMode] = useState<ThoughtViewMode>(() => (item.streaming ? 'live' : 'collapsed'));
  const [showFollow, setShowFollow] = useState(false);
  const [liveSec, setLiveSec] = useState(() => Math.max(1, Math.round((item.durationMs || 0) / 1000)));
  // #141: only offer Expand when the capped viewport actually hides text.
  const [overflows, setOverflows] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const programmaticRef = useRef(false);
  const rafRef = useRef<number | null>(null);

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
    if (!item.streaming) setShowFollow(false);
  }, [item.streaming]);

  // #164: fold a finished thought away once its turn is over. #131 keeps it open
  // for the rest of a running turn, because collapsing each one as it finished
  // jolted the reading position dozens of times. An explicit Expand/collapse wins.
  useEffect(() => {
    if (settled && !item.streaming) setViewMode((cur) => (cur === 'live' ? 'collapsed' : cur));
  }, [settled, item.streaming]);

  useEffect(() => {
    const el = scrollRef.current;
    if (viewMode === 'live' && el) setOverflows(el.scrollHeight - el.clientHeight > 4);
  }, [item.text, viewMode]);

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

  // #164: a one-line thought stays one quiet line from its first chunk to its
  // last, so finishing it never changes the transcript height.
  const brief = briefThoughtText(item.text);
  if (brief) {
    return (
      <div className={`thought-brief${item.streaming ? ' streaming' : ''}`} title={brief}>
        <span className={item.streaming ? 'dot busy' : 'thought-brief-mark'} aria-hidden="true" />
        <span className="thought-brief-text">{brief}</span>
      </div>
    );
  }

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
          {(viewMode === 'expanded' || (viewMode === 'live' && overflows)) && (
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
  restartPending,
  agentName = '',
}: {
  item: TranscriptItem;
  onRetry?: () => void;
  onRestart?: () => void;
  restartPending?: boolean;
  agentName?: string;
}) {
  const friendly = friendlyTurnError(item.text || '', agentName);
  return (
    <div className="error-inline">
      <div title={friendly.detail || undefined}>{friendly.text}</div>
      {(onRetry || onRestart) && (
        <div className="error-recovery">
          {onRetry && (
            <button type="button" className="error-recovery-btn" title="Resend last prompt" onClick={onRetry} disabled={restartPending}>
              Retry
            </button>
          )}
          {onRestart && (
            <button type="button" className="error-recovery-btn" onClick={() => onRestart()} disabled={restartPending}>
              {restartPending ? 'Restarting…' : 'Restart agent'}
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
  showHoverActions,
  canSendToHost,
  canAttachToHost,
  onSendToGemini,
  onAttachToGemini,
  onCopyText,
  onOpenLink,
  onOpenFileLink,
}: {
  item: TranscriptItem;
  attribution?: string;
  showHoverActions: boolean;
  canSendToHost: boolean;
  canAttachToHost: boolean;
  onSendToGemini: (text: string) => void;
  onAttachToGemini: (text: string) => void;
  onCopyText: (text: string) => void;
  onOpenLink: (url: string) => void;
  onOpenFileLink: (filePath: string) => void;
}) {
  // #200: while streaming, re-parse the markdown at most once per throttle window;
  // the final text renders immediately (and cached) once streaming ends.
  const streaming = Boolean(item.streaming);
  const renderText = useThrottledWhile(item.text || '', streaming);
  // #202: KaTeX loads lazily; re-render once it is ready so math placeholders get typeset.
  const [katexReady, setKatexReady] = useState(isKatexLoaded);
  useEffect(() => {
    if (katexReady) return undefined;
    const unsubscribe = subscribeKatex(() => setKatexReady(true));
    if (isKatexLoaded()) setKatexReady(true);
    return unsubscribe;
  }, [katexReady]);
  const html = useMemo(
    () => renderSafeMarkdownCached(renderText, { cache: !streaming }),
    [renderText, streaming, katexReady],
  );

  const proseRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const tables = proseRef.current?.querySelectorAll<HTMLElement>('.table-wrap');
    if (!tables?.length) return;
    const measure = () => {
      for (const table of tables) {
        const navigation = table.previousElementSibling as HTMLElement;
        navigation.hidden = table.scrollWidth <= table.clientWidth + 1;
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    tables.forEach((table) => observer.observe(table));
    return () => observer.disconnect();
  }, [html]);

  const handleProseClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const columns = target.closest<HTMLButtonElement>('[data-columns]');
    if (columns) {
      const table = columns.parentElement?.nextElementSibling;
      if (table) table.scrollBy({ left: Number(columns.dataset.columns) * table.clientWidth * 0.8 });
      return;
    }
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
      return;
    }
    const fileLink = target.closest<HTMLAnchorElement>('[data-file-link]');
    if (fileLink) {
      e.preventDefault();
      const filePath = fileLink.getAttribute('data-file-link');
      if (filePath) onOpenFileLink(filePath);
      return;
    }
    // Any other anchor (unsupported scheme, site-relative path) must not navigate the panel away.
    if (target.closest('a')) e.preventDefault();
  };

  return (
    <div className="assistant-block">
      {attribution && <div className="turn-attribution">{attribution}</div>}
      <div className="assistant-prose" ref={proseRef} onClick={handleProseClick} dangerouslySetInnerHTML={{ __html: html }} />
      {showHoverActions && !item.streaming && item.text && (
        <div className="hover-actions">
          {canSendToHost && (
            <button type="button" className="action-chip accent" onClick={() => onSendToGemini(item.text || '')}>
              <ActionIcon d="M5 11 11 5M6 5h5v5" />
              Send to Gemini
            </button>
          )}
          {canAttachToHost && (
            <button type="button" className="action-chip" onClick={() => onAttachToGemini(item.text || '')}>
              <ActionIcon d="M8 3.5v9M3.5 8h9" />
              Attach
            </button>
          )}
          <button type="button" className="action-chip" onClick={() => onCopyText(item.text || '')}>
            <ActionIcon d={COPY_ICON} />
            Copy
          </button>
        </div>
      )}
    </div>
  );
});

const COPY_ICON = 'M6 6h6.5v6.5H6zM10 6V3.5H3.5V10H6';

/** #146: one stroke weight for every reply action so the icons read as a set. */
function ActionIcon({ d }: { d: string }) {
  return (
    <svg className="action-chip-icon" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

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

/**
 * #117: returns the ids of assistant items that represent each turn's final
 * output (the only rows that should render `.hover-actions`).
 */
function computeFinalTurnOutputIds(items: TranscriptItem[], isStreaming?: boolean): Set<string> {
  const turns = new Map<string, { lastAssistant: TranscriptItem | null; hasTrailingWork: boolean }>();
  let legacyTurn = 0;
  let trailingTurnKey: string | null = null;

  for (const it of items) {
    if (it.kind === 'user') {
      legacyTurn += 1;
      trailingTurnKey = it.turnId ? `turn:${it.turnId}` : `legacy:${legacyTurn}`;
      continue;
    }
    const turnKey = it.turnId ? `turn:${it.turnId}` : `legacy:${legacyTurn}`;
    trailingTurnKey = turnKey;
    let entry = turns.get(turnKey);
    if (!entry) {
      entry = { lastAssistant: null, hasTrailingWork: false };
      turns.set(turnKey, entry);
    }
    if (it.kind === 'assistant') {
      entry.lastAssistant = it;
      entry.hasTrailingWork = false;
    } else if (it.kind === 'tool' || it.kind === 'thought') {
      entry.hasTrailingWork = true;
    }
    // #157: a trailing 'widget' card is presentation of the same turn output,
    // not trailing work — it must not suppress `.hover-actions` on the final
    // assistant reply above it.
  }

  const out = new Set<string>();
  for (const [turnKey, entry] of turns) {
    if (isStreaming && turnKey === trailingTurnKey) continue;
    const last = entry.lastAssistant;
    if (!last || entry.hasTrailingWork) continue;
    if (!last.streaming && Boolean(last.text)) {
      out.add(last.id);
    }
  }
  return out;
}

export function Transcript({
  items,
  activeAgentName,
  models,
  activeModelId,
  workspaceName,
  workspaceCwd,
  canSendToHost,
  canAttachToHost,
  canOpenFiles,
  onSendToGemini,
  onAttachToGemini,
  onCopyText,
  onOpenFile,
  onOpenLink,
  onOpenFileLink,
  sessionKey,
  starterChips,
  onPickStarter,
  onRetry,
  onRestart,
  restartPending,
  activeTurnStartedAt,
  isStreaming,
  recentSessions,
  onSelectSession,
  sse,
  widgetTheme,
  widgetHeights,
  onExpandWidget,
  onRegisterWidgetWindow,
  onUnregisterWidgetWindow,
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
  const lastScrollTopRef = useRef(0);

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
    if (!el) return;
    const prevTop = lastScrollTopRef.current;
    lastScrollTopRef.current = el.scrollTop;
    if (programmaticScrollRef.current) return;
    // #70: dragging the pane resizes the transcript viewport, and the browser
    // may emit a scroll event while it re-clamps scrollTop. That is not a user
    // scroll, so it must not unpin the transcript: keep the current
    // stickiness and let the ResizeObserver restore the bottom offset.
    const size = { width: el.clientWidth, height: el.clientHeight };
    const prevSize = sizeRef.current;
    sizeRef.current = size;
    if (prevSize && (prevSize.width !== size.width || prevSize.height !== size.height)) return;
    // #108: streamed content that grows the transcript can emit a scroll event
    // while scrollTop has not moved up. That is not the user leaving the bottom,
    // so a pinned transcript stays pinned (the auto-scroll effect catches up).
    const movedUp = el.scrollTop < prevTop - 1;
    if (stickyRef.current && !movedUp) return;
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
      if (e.deltaY >= 0) return;
      // #116: an upward wheel inside a nested scroller (tool output, diff, thought
      // box, markdown table) belongs to that box — it must not unpin the transcript.
      if (nestedScrollerConsumesWheelUp(e.target, scrollRef.current)) return;
      unpinAutoScroll();
    },
    [unpinAutoScroll],
  );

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
        </main>
      </div>
    );
  }

  const renderWidget = (item: TranscriptItem) => (
    <WidgetRow
      key={item.id}
      item={item}
      sse={sse}
      theme={widgetTheme}
      height={item.widgetId ? widgetHeights?.[item.widgetId] : undefined}
      onExpand={onExpandWidget}
      onRegisterWindow={onRegisterWidgetWindow}
      onUnregisterWindow={onUnregisterWidgetWindow}
    />
  );

  const blocks = groupItems(items);
  // Recovery actions belong to the latest turn so Retry cannot resend a later prompt.
  let lastErrorId: string | null = null;
  for (const it of items) {
    if (it.kind === 'user') lastErrorId = null;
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
  const finalOutputIds = computeFinalTurnOutputIds(items, isStreaming);
  // #164: thoughts after the latest prompt belong to the running turn; they stay
  // as they are until it ends, then fold away together.
  const liveTurnThoughtIds = new Set<string>();
  if (isStreaming) {
    for (let i = items.length - 1; i >= 0 && items[i].kind !== 'user'; i -= 1) {
      if (items[i].kind === 'thought') liveTurnThoughtIds.add(items[i].id);
    }
  }

  return (
    <div className="transcript-wrap">
      <main
        className="transcript"
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
      >
        {blocks.map((block) => {
          if (block.type === 'work') {
            return (
              <div key={block.id} className="work-run">
                {block.steps.map((step) => {
                  if (step.type === 'thought') {
                    return (
                      <div key={step.item.id} className={workStepClass(step)}>
                        <ThoughtRow item={step.item} settled={!liveTurnThoughtIds.has(step.item.id)} />
                      </div>
                    );
                  }
                  if (step.type === 'widget') {
                    return <div key={step.item.id} className={workStepClass(step)}>{renderWidget(step.item)}</div>;
                  }
                  if (step.type === 'permission') {
                    return (
                      <div key={step.item.id} className={workStepClass(step)}>
                        <PermissionRecordRow item={step.item} />
                      </div>
                    );
                  }
                  return (
                    <div key={step.id} className={workStepClass(step)}>
                      {step.items.length === 1 ? (
                        <div className="tool-group">
                          <ToolRow tool={step.items[0]} workspaceCwd={workspaceCwd} canOpenFiles={canOpenFiles} onOpenFile={onOpenFile} />
                        </div>
                      ) : (
                        <ToolGroupBlock
                          items={step.items}
                          workspaceCwd={workspaceCwd}
                          canOpenFiles={canOpenFiles}
                          onOpenFile={onOpenFile}
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            );
          }

          const item = block.item;
          if (item.kind === 'user') return <UserRow key={item.id} item={item} onCopyText={onCopyText} />;
          if (item.kind === 'plan') return <PlanRow key={item.id} item={item} />;
          if (item.kind === 'widget') return renderWidget(item);
          if (item.kind === 'stopped') return <div key={item.id} className="turn-stopped">{item.text}</div>;
          if (item.kind === 'error') {
            const latest = item.id === lastErrorId;
            return (
              <ErrorRow
                key={item.id}
                item={item}
                onRetry={latest ? onRetry : undefined}
                onRestart={latest ? onRestart : undefined}
                restartPending={latest && restartPending}
                agentName={activeAgentName}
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
              showHoverActions={finalOutputIds.has(item.id)}
              item={item}
              canSendToHost={canSendToHost}
              canAttachToHost={canAttachToHost}
              onSendToGemini={onSendToGemini}
              onAttachToGemini={onAttachToGemini}
              onCopyText={onCopyText}
              onOpenLink={onOpenLink}
              onOpenFileLink={onOpenFileLink}
            />
          );
        })}
        {isStreaming && items.length > 0 && items[items.length - 1].kind === 'user' && (
          <div className="working-row" role="status" aria-live="polite">
            <span className="dot busy" aria-hidden="true" />
            <span>Working…</span>
          </div>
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
