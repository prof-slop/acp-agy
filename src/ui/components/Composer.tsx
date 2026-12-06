import React, { useEffect, useRef, useState } from 'react';
import { rankFiles } from '../fileRank';
import { useMenuKeyboard } from '../hooks/useMenuKeyboard';
import type { AgentDescriptor, AgentMode, AgentModel, EffortConfig, SessionUsage, SlashCommand } from '../types';

interface ComposerProps {
  agents: AgentDescriptor[];
  selectedAgentId: string;
  models: AgentModel[];
  selectedModelId: string | null;
  effort?: EffortConfig | null;
  modes: AgentMode[];
  selectedMode: string;
  commands: SlashCommand[];
  isStreaming: boolean;
  onSend: (text: string, files: string[]) => void;
  onStop: () => void;
  onSelectAgent: (agentId: string) => void;
  onSelectModel: (modelId: string) => void;
  onSelectEffort?: (configId: string, value: string) => void;
  onSelectMode: (modeId: string) => void;
  onSearchFiles: (query: string) => Promise<string[]>;
  /** Increment to focus the textarea; 0 (initial) never focuses. */
  focusSeq?: number;
  /** #46: starter-chip insertion; bump seq to replace the draft with text and focus (never sends). */
  insert?: { seq: number; text: string };
  /** #46: true once the transcript has any turn; shortens the placeholder. */
  hasMessages?: boolean;
  /** #76: normalized usage_update metadata; the context meter renders only with valid token counts. */
  usage?: SessionUsage | null;
}

const CANONICAL_MODES: AgentMode[] = [
  { id: 'ask', name: 'Ask', description: 'Confirm tool actions in the pane' },
  { id: 'auto', name: 'Auto', description: 'Auto-approve workspace edits and commands' },
  { id: 'plan', name: 'Plan', description: 'Read-only planning and review' },
];

/** #76: compact token label for the context meter, e.g. 12345 -> "12k". */
function formatTokenCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}k`;
  return String(Math.round(value));
}

/**
 * #76: derive the compact context meter. Rendered only when the agent reported valid
 * token counts (`used >= 0` finite and `size > 0` finite); otherwise returns null.
 */
function buildUsageMeter(usage?: SessionUsage | null) {
  const used = typeof usage?.used === 'number' && Number.isFinite(usage.used) && usage.used >= 0 ? usage.used : null;
  const size = typeof usage?.size === 'number' && Number.isFinite(usage.size) && usage.size > 0 ? usage.size : null;
  if (used === null || size === null) return null;
  const percent = Math.min(100, Math.max(0, Math.round((used / size) * 100)));
  const parts = [`Context: ${used.toLocaleString('en-US')} / ${size.toLocaleString('en-US')} tokens (${percent}%)`];
  if (typeof usage?.costAmount === 'number' && Number.isFinite(usage.costAmount)) {
    const currency = typeof usage.costCurrency === 'string' && usage.costCurrency ? ` ${usage.costCurrency}` : '';
    parts.push(`Cost: ${usage.costAmount}${currency}`);
  }
  return { text: `${formatTokenCount(used)}/${formatTokenCount(size)}`, percent, warn: percent >= 80, title: parts.join(' · ') };
}

export function Composer({
  agents,
  selectedAgentId,
  models,
  selectedModelId,
  effort = null,
  modes,
  selectedMode,
  commands,
  isStreaming,
  onSend,
  onStop,
  onSelectAgent,
  onSelectModel,
  onSelectEffort,
  onSelectMode,
  onSearchFiles,
  focusSeq = 0,
  insert,
  hasMessages = false,
  usage = null,
}: ComposerProps) {
  const [text, setText] = useState('');
  const [attachedFiles, setAttachedFiles] = useState<string[]>([]);
  const [openMenu, setOpenMenu] = useState<'agent' | 'model' | 'effort' | 'mode' | null>(null);
  const [acKind, setAcKind] = useState<'file' | 'command' | null>(null);
  const [acQuery, setAcQuery] = useState('');
  const [acItems, setAcItems] = useState<Array<{ value: string; label: string; sub?: string; dir?: boolean }>>([]);
  const [acIndex, setAcIndex] = useState(0);
  const [modelQuery, setModelQuery] = useState('');

  const closeMenu = () => setOpenMenu(null);
  const closeAutocomplete = () => {
    setAcKind(null);
    setAcItems([]);
    setAcIndex(0);
  };
  const agentMenu = useMenuKeyboard({ open: openMenu === 'agent', onClose: closeMenu });
  const modelMenu = useMenuKeyboard({ open: openMenu === 'model', onClose: closeMenu });
  const effortMenu = useMenuKeyboard({ open: openMenu === 'effort', onClose: closeMenu });
  const modeMenu = useMenuKeyboard({ open: openMenu === 'mode', onClose: closeMenu });

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const modelSearchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (openMenu !== 'model') {
      setModelQuery('');
      return;
    }
    if (models.length > 8) {
      modelSearchRef.current?.focus();
    }
  }, [openMenu, models.length]);

  // Focus only on explicit user-initiated session switches (focusSeq > 0), never on
  // mount or poll-driven changes, so the pane does not steal focus from Antigravity's chat.
  useEffect(() => {
    if (!focusSeq) return;
    textareaRef.current?.focus();
  }, [focusSeq]);

  // #46: user-clicked starter chip -> fill the draft and focus; insert.seq 0/undefined is a no-op.
  const insertSeq = insert?.seq || 0;
  useEffect(() => {
    if (!insertSeq) return;
    setText(insert?.text || '');
    textareaRef.current?.focus();
  }, [insertSeq]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(140, Math.max(24, el.scrollHeight))}px`;
  }, [text]);

  useEffect(() => {
    if (!openMenu && !acKind) return;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpenMenu(null);
        closeAutocomplete();
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [openMenu, acKind]);

  useEffect(() => {
    if (acKind === 'file') {
      setAcItems([]);
      setAcIndex(0);
      let cancelled = false;
      const timer = setTimeout(async () => {
        try {
          const files = await onSearchFiles(acQuery);
          if (!cancelled) {
            // #79: re-rank server candidates (prefix/segment/subsequence), mark directories by trailing slash.
            setAcItems(rankFiles(files, acQuery).map((f) => ({ value: f, label: f, dir: f.endsWith('/') })));
            setAcIndex(0);
          }
        } catch {
          if (!cancelled) {
            setAcItems([]);
            setAcIndex(0);
          }
        }
      }, 120);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }
    if (acKind === 'command') {
      const q = acQuery.toLowerCase();
      const filtered = commands
        .filter((c) => !q || c.name.toLowerCase().includes(q) || (c.description || '').toLowerCase().includes(q))
        .map((c) => ({ value: `/${c.name} `, label: `/${c.name}`, sub: c.description }));
      setAcItems(filtered);
      setAcIndex(0);
      return;
    }
    setAcItems([]);
    setAcIndex(0);
  }, [acKind, acQuery, commands, onSearchFiles]);

  const detectAutocomplete = (value: string) => {
    const slashMatch = value.match(/^\/([^\s]*)$/);
    if (slashMatch && commands.length > 0) {
      if (acKind !== 'command') {
        setAcItems([]);
        setAcIndex(0);
      }
      setAcKind('command');
      setAcQuery(slashMatch[1]);
      return;
    }
    const atMatch = value.match(/(?:^|\s)@([^\s]*)$/);
    if (atMatch) {
      if (acKind !== 'file') {
        setAcItems([]);
        setAcIndex(0);
      }
      setAcKind('file');
      setAcQuery(atMatch[1]);
      return;
    }
    closeAutocomplete();
  };

  const applyAutocomplete = (item: { value: string; label: string }) => {
    if (acKind === 'file') {
      setAttachedFiles((prev) => (prev.includes(item.value) ? prev : [...prev, item.value]));
      setText((prev) => prev.replace(/(^|\s)@[^\s]*$/, '$1'));
    } else if (acKind === 'command') {
      setText(item.value);
    }
    closeAutocomplete();
    textareaRef.current?.focus();
  };

  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed || isStreaming) return;
    onSend(trimmed, attachedFiles);
    setText('');
    setAttachedFiles([]);
    closeAutocomplete();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (acKind && acItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setAcIndex((i) => (i + 1) % acItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setAcIndex((i) => (i - 1 + acItems.length) % acItems.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const item = acItems[acIndex];
        if (item) applyAutocomplete(item);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        closeAutocomplete();
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  };

  const activeAgent = agents.find((a) => a.id === selectedAgentId) || agents[0];
  const activeModel = models.find((m) => m.id === selectedModelId) || models[0] || null;
  const effortOptions = effort?.options || [];
  const hasEffort = Boolean(effort && effortOptions.length > 0);
  const activeEffortOption = hasEffort
    ? effortOptions.find((o) => o.id === effort?.currentValue) || effortOptions[0]
    : null;
  const activeEffortLabel = activeEffortOption?.name || effort?.currentValue || effort?.name || 'Effort';
  const showModelFilter = models.length > 8;
  const normalizedModelQuery = modelQuery.trim().toLowerCase();
  const activeModelId = selectedModelId || activeModel?.id || null;
  const baseFilteredModels =
    showModelFilter && normalizedModelQuery
      ? models.filter(
          (m) =>
            m.name.toLowerCase().includes(normalizedModelQuery) ||
            m.id.toLowerCase().includes(normalizedModelQuery),
        )
      : models;
  const filteredModels = (() => {
    if (normalizedModelQuery || !activeModelId) return baseFilteredModels;
    const activeEntry = baseFilteredModels.find((m) => m.id === activeModelId);
    if (!activeEntry) return baseFilteredModels;
    return [activeEntry, ...baseFilteredModels.filter((m) => m.id !== activeModelId)];
  })();
  const mergedModes: AgentMode[] = [
    ...CANONICAL_MODES,
    ...modes.filter(
      (m) => !CANONICAL_MODES.some((c) => c.id === m.id.toLowerCase() || c.name.toLowerCase() === m.name.toLowerCase()),
    ),
  ];
  const activeModeLabel =
    mergedModes.find((m) => m.id.toLowerCase() === selectedMode.toLowerCase())?.name ||
    selectedMode.charAt(0).toUpperCase() + selectedMode.slice(1);
  const modeClass =
    selectedMode.toLowerCase().includes('auto') || selectedMode.toLowerCase().includes('bypass')
      ? 'mode-auto'
      : selectedMode.toLowerCase().includes('plan')
        ? 'mode-plan'
        : '';
  const usageMeter = buildUsageMeter(usage);

  return (
    <div className="composer-wrap" ref={wrapRef}>
      {acKind && acItems.length > 0 && (
        <div
          className="ac-popover"
          role="listbox"
          aria-label={acKind === 'file' ? 'Workspace files' : 'Slash commands'}
        >
          {acItems.map((item, idx) => (
            <button
              key={item.value}
              type="button"
              role="option"
              aria-selected={idx === acIndex}
              className={`popover-item ${idx === acIndex ? 'active' : ''}`}
              onMouseDown={(e) => {
                e.preventDefault();
                applyAutocomplete(item);
              }}
            >
              {acKind === 'file' && (
                <span className="ac-file-icon" aria-hidden="true">{item.dir ? '▸' : '▤'}</span>
              )}
              <span className="popover-item-title">{item.label}</span>
              {acKind === 'file' && item.dir && <span className="ac-file-badge">dir</span>}
              {item.sub && <span className="popover-item-sub">{item.sub}</span>}
            </button>
          ))}
        </div>
      )}

      <div className="composer-card">
        {attachedFiles.length > 0 && (
          <div className="composer-chips">
            {attachedFiles.map((fp) => (
              <span key={fp} className="attached-chip">
                @{fp}
                <button
                  type="button"
                  aria-label={`Remove ${fp}`}
                  onClick={() => setAttachedFiles((prev) => prev.filter((x) => x !== fp))}
                >
                  ×
                </button>
              </span>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="composer-input"
          aria-label={`Message ${activeAgent?.name || 'ACP'}`}
          rows={1}
          value={text}
          placeholder={
            hasMessages
              ? `Reply to ${activeAgent?.name || 'ACP'}…`
              : `Ask ${activeAgent?.name || 'ACP'}… @ for files, / for commands`
          }
          onChange={(e) => {
            setText(e.target.value);
            detectAutocomplete(e.target.value);
          }}
          onKeyDown={handleKeyDown}
        />

        {openMenu === 'agent' && (
          <div className="popover up composer-popover" {...agentMenu.menuProps} aria-label="Agent">
            <div className="popover-heading">Agent</div>
            {agents.map((a) => {
              const checked = a.id === selectedAgentId;
              return (
                <button
                  key={a.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  tabIndex={-1}
                  disabled={a.status !== 'available'}
                  className={`popover-item ${checked ? 'active' : ''}`}
                  title={a.status === 'available' ? a.name : a.hint || 'Not installed'}
                  onClick={() => {
                    onSelectAgent(a.id);
                    agentMenu.triggerRef.current?.focus();
                    setOpenMenu(null);
                  }}
                >
                  <span className="popover-item-main">
                    <span className={`dot ${a.status === 'available' ? a.id : ''}`} />
                    <span className="popover-item-title">{a.name}</span>
                  </span>
                  <span className="popover-item-meta">
                    {a.status !== 'available' && <span className="popover-item-sub">missing</span>}
                    {checked && (
                      <span className="popover-item-check" aria-hidden="true">
                        ✓
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {openMenu === 'model' && models.length > 0 && (
          <div className="popover up composer-popover" {...modelMenu.menuProps} aria-label="Model">
            <div className="popover-heading">Model</div>
            {showModelFilter && (
              <input
                ref={modelSearchRef}
                type="text"
                className="popover-search"
                placeholder="Filter models..."
                aria-label="Filter models"
                value={modelQuery}
                onChange={(e) => setModelQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    const first = modelMenu.menuRef.current?.querySelector<HTMLElement>(
                      '[role="menuitemradio"]:not([disabled])',
                    );
                    first?.focus();
                  }
                }}
              />
            )}
            {filteredModels.length === 0 ? (
              <div className="popover-empty">No matching models</div>
            ) : (
              filteredModels.map((m) => {
                const checked = m.id === activeModelId;
                return (
                  <button
                    key={m.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={checked}
                    tabIndex={-1}
                    className={`popover-item ${checked ? 'active' : ''}`}
                    title={m.name}
                    onClick={() => {
                      onSelectModel(m.id);
                      modelMenu.triggerRef.current?.focus();
                      setOpenMenu(null);
                    }}
                  >
                    <span className="popover-item-title">{m.name}</span>
                    {checked && (
                      <span className="popover-item-check" aria-hidden="true">
                        ✓
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>
        )}

        {openMenu === 'effort' && hasEffort && effort && (
          <div className="popover up composer-popover" {...effortMenu.menuProps} aria-label={effort.name || 'Effort'}>
            <div className="popover-heading">{effort.name || 'Effort'}</div>
            {effortOptions.map((opt) => {
              const checked = opt.id === (effort.currentValue || activeEffortOption?.id);
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  tabIndex={-1}
                  className={`popover-item ${checked ? 'active' : ''}`}
                  title={opt.description || opt.name}
                  onClick={() => {
                    onSelectEffort?.(effort.configId, opt.id);
                    effortMenu.triggerRef.current?.focus();
                    setOpenMenu(null);
                  }}
                >
                  <span className="popover-item-title">{opt.name}</span>
                  <span className="popover-item-meta">
                    {opt.description && <span className="popover-item-sub">{opt.description}</span>}
                    {checked && (
                      <span className="popover-item-check" aria-hidden="true">
                        ✓
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {openMenu === 'mode' && (
          <div className="popover up composer-popover" {...modeMenu.menuProps} aria-label="Mode">
            <div className="popover-heading">Mode (persists globally)</div>
            {mergedModes.map((m) => {
              const checked = m.id.toLowerCase() === selectedMode.toLowerCase();
              return (
                <button
                  key={m.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  tabIndex={-1}
                  className={`popover-item ${checked ? 'active' : ''}`}
                  title={m.description}
                  onClick={() => {
                    onSelectMode(m.id);
                    modeMenu.triggerRef.current?.focus();
                    setOpenMenu(null);
                  }}
                >
                  <span className="popover-item-title">{m.name}</span>
                  <span className="popover-item-meta">
                    {m.description && <span className="popover-item-sub">{m.description}</span>}
                    {checked && (
                      <span className="popover-item-check" aria-hidden="true">
                        ✓
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        <div className="composer-bar">
          <div className="composer-pills">
            {/* Agent Picker */}
            <button
              type="button"
              className="ctrl-pill ctrl-pill--shrink"
              title={activeAgent?.name || 'Agent'}
              {...agentMenu.triggerProps}
              onClick={() => setOpenMenu(openMenu === 'agent' ? null : 'agent')}
            >
              <span className={`dot ${activeAgent?.id || ''}`} />
              <span className="ctrl-pill-label">{activeAgent?.name || 'Agent'}</span>
              <span className="chevron">▾</span>
            </button>

            {/* Model Picker */}
            {models.length > 0 && (
              <button
                type="button"
                className="ctrl-pill ctrl-pill--quiet ctrl-pill--shrink-first"
                title={activeModel?.name || 'Default model'}
                {...modelMenu.triggerProps}
                onClick={() => setOpenMenu(openMenu === 'model' ? null : 'model')}
              >
                <span className="ctrl-pill-label">{activeModel?.name || 'Default model'}</span>
                <span className="chevron">▾</span>
              </button>
            )}

            {/* #76: compact context meter, rendered only once usage_update reports token counts. */}
            {usageMeter && (
              <span
                className={`usage-meter${usageMeter.warn ? ' usage-meter--warn' : ''}`}
                title={usageMeter.title}
                aria-label={usageMeter.title}
              >
                <span className="usage-meter-bar" aria-hidden="true">
                  <span className="usage-meter-fill" style={{ width: `${usageMeter.percent}%` }} />
                </span>
                <span className="usage-meter-label">{usageMeter.text}</span>
              </span>
            )}

            {/* Effort Picker */}
            {hasEffort && effort && (
              <button
                type="button"
                className="ctrl-pill ctrl-pill--quiet effort"
                title={`${effort.name || 'Effort'}: ${activeEffortLabel}`}
                {...effortMenu.triggerProps}
                onClick={() => setOpenMenu(openMenu === 'effort' ? null : 'effort')}
              >
                <span>{activeEffortLabel}</span>
                <span className="chevron">▾</span>
              </button>
            )}

            {/* Mode Picker */}
            <button
              type="button"
              className={`ctrl-pill ctrl-pill--quiet ${modeClass}`}
              {...modeMenu.triggerProps}
              onClick={() => setOpenMenu(openMenu === 'mode' ? null : 'mode')}
            >
              <span>{activeModeLabel}</span>
              <span className="chevron">▾</span>
            </button>
          </div>

          {isStreaming ? (
            <button
              type="button"
              className="send-btn stop"
              title="Stop generation"
              aria-label="Stop"
              onClick={onStop}
            >
              ■
            </button>
          ) : (
            <button
              type="button"
              className={`send-btn ${text.trim() ? 'ready' : 'empty'}`}
              title="Send message"
              aria-label="Send"
              disabled={!text.trim()}
              onClick={submit}
            >
              ↑
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
