import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { parseDiffLines, renderSafeMarkdownCached } from '../markdown';
import { capLines, capText, MAX_DIFF_LINES, MAX_OUTPUT_CHARS, moreLines } from '../truncate';
import type { TranscriptItem } from '../types';

interface TranscriptProps {
  items: TranscriptItem[];
  activeAgentName: string;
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

function isRunning(status?: string): boolean {
  return status === 'in_progress' || status === 'pending';
}

function toolGroupSummary(items: TranscriptItem[]): string {
  const running = items.filter((t) => isRunning(t.status)).length;
  const failed = items.filter((t) => t.status === 'failed').length;
  const parts = [`${items.length} tools`];
  if (running > 0) parts.push(`${running} running`);
  if (failed > 0) parts.push(`${failed} failed`);
  return parts.join(' · ');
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
  const running = isRunning(tool.status);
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
        <span className="tool-title">{tool.title || 'Tool call'}</span>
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

const ThoughtRow = memo(function ThoughtRow({ item }: { item: TranscriptItem }) {
  return (
    <details className="thought-block" open={Boolean(item.streaming)}>
      <summary>
        <span>▸ {item.streaming ? 'Thinking…' : `Thought for ${formatDuration(item.durationMs)}`}</span>
      </summary>
      <div className="thought-body">{item.text}</div>
    </details>
  );
});

const ErrorRow = memo(function ErrorRow({ item }: { item: TranscriptItem }) {
  return <div className="error-inline">{item.text}</div>;
});

const AssistantRow = memo(function AssistantRow({
  item,
  canSendToHost,
  canAttachToHost,
  onSendToGemini,
  onAttachToGemini,
  onCopyText,
  onOpenLink,
}: {
  item: TranscriptItem;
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

export function Transcript({
  items,
  activeAgentName,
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
}: TranscriptProps) {
  const scrollRef = useRef<HTMLElement | null>(null);
  const stickyRef = useRef(true);
  const programmaticScrollRef = useRef(false);
  const rafRef = useRef<number | null>(null);
  const [showJumpPill, setShowJumpPill] = useState(false);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el || programmaticScrollRef.current) return;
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
          </div>
        </main>
      </div>
    );
  }

  const blocks = groupItems(items);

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
            return (
              <div key={block.id} className="tool-group">
                {block.items.length > 1 && <div className="tool-group-summary">{toolGroupSummary(block.items)}</div>}
                {block.items.map((tool) => (
                  <ToolRow key={tool.id} tool={tool} canOpenFiles={canOpenFiles} onOpenFile={onOpenFile} />
                ))}
              </div>
            );
          }

          const item = block.item;
          if (item.kind === 'user') return <UserRow key={item.id} item={item} />;
          if (item.kind === 'thought') return <ThoughtRow key={item.id} item={item} />;
          if (item.kind === 'error') return <ErrorRow key={item.id} item={item} />;
          return (
            <AssistantRow
              key={item.id}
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
      </main>
      {showJumpPill && (
        <button type="button" className="jump-latest-pill" onClick={jumpToLatest}>
          Jump to latest ↓
        </button>
      )}
    </div>
  );
}
