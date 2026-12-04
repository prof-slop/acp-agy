import React, { useEffect, useRef } from 'react';
import { parseDiffLines, renderSafeMarkdown } from '../markdown';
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
}: TranscriptProps) {
  const scrollRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
    if (nearBottom) {
      el.scrollTop = el.scrollHeight;
    }
  }, [items]);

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

  if (items.length === 0) {
    return (
      <main className="transcript" ref={scrollRef}>
        <div className="empty-state">
          <h2 className="empty-title">{activeAgentName} in {workspaceName}</h2>
          <p className="empty-sub">Type a prompt below — @ to attach files, / for agent commands.</p>
        </div>
      </main>
    );
  }

  const blocks = groupItems(items);

  return (
    <main className="transcript" ref={scrollRef}>
      {blocks.map((block) => {
        if (block.type === 'tool-group') {
          return (
            <div key={block.id} className="tool-group">
              {block.items.map((tool) => {
                const diffLines = tool.diff ? parseDiffLines(tool.diff) : [];
                const statusGlyph =
                  tool.status === 'completed' ? '✓' : tool.status === 'failed' ? '✗' : '…';
                return (
                  <details key={tool.id} className="tool-item">
                    <summary className="tool-summary">
                      <span className="tool-title">{tool.title || 'Tool call'}</span>
                      <span className="tool-meta">
                        {(tool.additions || 0) > 0 && <span className="stat-add">+{tool.additions}</span>}
                        {(tool.deletions || 0) > 0 && <span className="stat-del">-{tool.deletions}</span>}
                        <span>{statusGlyph}</span>
                      </span>
                    </summary>
                    {(tool.output || diffLines.length > 0 || (tool.files && tool.files.length > 0)) && (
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
                            {diffLines.map((line, idx) => (
                              <div key={idx} className={`diff-line ${line.kind}`}>
                                {line.text}
                              </div>
                            ))}
                          </div>
                        )}
                        {tool.output && <pre className="tool-output">{tool.output}</pre>}
                      </div>
                    )}
                  </details>
                );
              })}
            </div>
          );
        }

        const item = block.item;

        if (item.kind === 'user') {
          return (
            <div key={item.id} className="user-row">
              <div className="user-bubble">
                {item.source === 'gemini' && (
                  <div className="delegated-pill">✦ Delegated by Gemini</div>
                )}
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
        }

        if (item.kind === 'thought') {
          return (
            <details key={item.id} className="thought-block" open={Boolean(item.streaming)}>
              <summary>
                <span>▸ {item.streaming ? 'Thinking…' : `Thought for ${formatDuration(item.durationMs)}`}</span>
              </summary>
              <div className="thought-body">{item.text}</div>
            </details>
          );
        }

        if (item.kind === 'error') {
          return (
            <div key={item.id} className="error-inline">
              {item.text}
            </div>
          );
        }

        const html = renderSafeMarkdown(item.text || '');
        return (
          <div key={item.id} className="assistant-block">
            <div
              className="assistant-prose"
              onClick={handleProseClick}
              dangerouslySetInnerHTML={{ __html: html }}
            />
            {!item.streaming && item.text && (
              <div className="hover-actions">
                {canSendToHost && (
                  <button
                    type="button"
                    className="action-chip accent"
                    onClick={() => onSendToGemini(item.text || '')}
                  >
                    ↗ Send to Gemini
                  </button>
                )}
                {canAttachToHost && (
                  <button
                    type="button"
                    className="action-chip"
                    onClick={() => onAttachToGemini(item.text || '')}
                  >
                    + Attach
                  </button>
                )}
                <button
                  type="button"
                  className="action-chip"
                  onClick={() => onCopyText(item.text || '')}
                >
                  Copy
                </button>
              </div>
            )}
          </div>
        );
      })}
    </main>
  );
}
