import React, { useEffect, useRef, useState } from 'react';
import { rankFiles } from '../fileRank';
import { useMenuKeyboard } from '../hooks/useMenuKeyboard';
import type {
  AgentDescriptor,
  AgentMode,
  AgentModel,
  ComposerDraft,
  EffortConfig,
  GitChangeset,
  QueueState,
  QueuedPrompt,
  ReviewSourceLink,
  SessionRecord,
  SessionUsage,
  SlashCommand,
} from '../types';
import { ChangesDrawer } from './ChangesDrawer';
import { AgentIcon, hasAgentIcon, ModelLabel } from './ProviderIcon';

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
  isStopping?: boolean;
  onSend: (text: string, files: string[]) => void;
  onStop: () => void;
  onSelectAgent: (agentId: string) => void;
  onSelectModel: (modelId: string) => void;
  /** #108: capabilities not loaded yet; reserve the model slot so the row does not shift. */
  modelsLoading?: boolean;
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
  /** #99: active tab id; drafts (text + @file attachments) are kept per tab. */
  sessionId?: string | null;
  /** #99: persisted drafts from bootstrap, keyed by sessionId. */
  drafts?: Record<string, ComposerDraft>;
  /** #99: persist a tab's draft (debounced while typing, flushed on tab switch). */
  onDraftChange?: (sessionId: string, text: string, files: string[]) => void;
  /** #99: queued follow-ups for the active tab. */
  queue?: QueueState | null;
  onClearQueue?: () => void;
  onResumeQueue?: () => void;
  /** #151: full waiting items for the active tab; null until the editor loads them. */
  queueItems?: QueuedPrompt[] | null;
  /** #151: refresh the item list (opening the editor, or after a queue event). */
  onLoadQueue?: () => void;
  /** #151: edit by stable queueId; resolves true when the server accepted the change. */
  onQueueUpdate?: (queueId: string, text: string) => Promise<boolean>;
  onQueueMove?: (queueId: string, direction: 'earlier' | 'later') => Promise<boolean>;
  onQueueRemove?: (queueId: string) => Promise<boolean>;
  /** #106: workspace changes drawer props. */
  sessionKey?: string | null;
  canSendToHost?: boolean;
  canOpenFiles?: boolean;
  siblingSessions?: SessionRecord[];
  onFetchChangeset?: () => Promise<GitChangeset>;
  onSendToGemini?: (text: string) => void;
  onStageReviewToTab?: (sessionId: string, prompt: string) => void;
  onStageReviewInNewTab?: (agentId: string, prompt: string, source: ReviewSourceLink) => void;
  onCopyText?: (text: string) => void;
  onOpenFile?: (filePath: string) => void;
  /** #157: replaceable per-tab widget context; renders one chip in .composer-chips only (never in .composer-pills). */
  widgetContext?: string | null;
  /** #157: dismiss the widget context chip (clears the tab's context slot in App). */
  onClearWidgetContext?: () => void;
}

const DRAFT_SAVE_DELAY_MS = 400;
const AUTOCOMPLETE_ID = 'composer-autocomplete';
const sameFiles = (a: string[], b: string[]) => a.length === b.length && a.every((f, i) => f === b[i]);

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

const RING_RADIUS = 6.5;
const RING_CIRCUMFERENCE = Number((2 * Math.PI * RING_RADIUS).toFixed(2));

function ringStrokeOffset(percent: number): number {
  const clamped = Math.min(100, Math.max(0, percent));
  return Number((RING_CIRCUMFERENCE * (1 - clamped / 100)).toFixed(2));
}

function formatResetTime(resetsAt?: number | null): string {
  if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0) return '';
  const date = new Date(resetsAt * 1000);
  if (Number.isNaN(date.getTime())) return '';
  const diffMs = date.getTime() - Date.now();
  const sameDay = diffMs > -3_600_000 && diffMs < 20 * 3_600_000;
  try {
    const formatted = new Intl.DateTimeFormat(
      undefined,
      sameDay
        ? { hour: 'numeric', minute: '2-digit' }
        : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' },
    ).format(date);
    return `Resets ${formatted}`;
  } catch {
    return '';
  }
}

function formatUsageCost(amount: number, currency?: string | null): string {
  const formatted =
    amount === 0
      ? '0.00'
      : amount > 0 && amount < 0.01
        ? amount.toFixed(4)
        : amount.toFixed(2);
  const code = typeof currency === 'string' && currency.trim() ? currency.trim().toUpperCase() : null;
  if (code === 'USD') return `$${formatted}`;
  return code ? `${formatted} ${code}` : formatted;
}

/**
 * #76/#87: derive the compact circular ring meter.
 * - Claude Code & Codex show subscription rate-limit utilization when reported.
 * - OpenCode (and Claude/Codex before any rate limit arrives) falls back to context %.
 */
function buildUsageMeter(usage?: SessionUsage | null, agentId?: string | null) {
  const used = typeof usage?.used === 'number' && Number.isFinite(usage.used) && usage.used >= 0 ? usage.used : null;
  const size = typeof usage?.size === 'number' && Number.isFinite(usage.size) && usage.size > 0 ? usage.size : null;
  const costText =
    typeof usage?.costAmount === 'number' && Number.isFinite(usage.costAmount)
      ? formatUsageCost(usage.costAmount, usage.costCurrency)
      : null;

  const context =
    used !== null && size !== null
      ? (() => {
          const percent = Math.min(100, Math.max(0, Math.round((used / size) * 100)));
          const shortText = `${formatTokenCount(used)}/${formatTokenCount(size)}`;
          const detail = `${used.toLocaleString('en-US')} / ${size.toLocaleString('en-US')} tokens (${percent}%)`;
          return { used, size, percent, shortText, detail, costText };
        })()
      : null;

  const isSubscriptionAgent = agentId === 'claude' || agentId === 'codex';
  const rawWindows = Array.isArray(usage?.rateLimits?.windows)
    ? usage!.rateLimits!.windows.filter((w) => w && typeof w.percent === 'number' && Number.isFinite(w.percent) && w.percent >= 0)
    : [];

  if (isSubscriptionAgent && rawWindows.length > 0 && usage?.rateLimits) {
    const windows = rawWindows.map((w) => ({
      ...w,
      percent: Math.min(100, Math.max(0, Math.round(w.percent))),
    }));
    let primary = windows.find((w) => w.id === usage.rateLimits?.primaryId) || windows[0];
    for (const w of windows) {
      if (w.percent > primary.percent) primary = w;
    }
    const percent = primary.percent;
    const rlStatus = usage.rateLimits.status || primary.status || null;
    const severity: 'normal' | 'warn' | 'danger' =
      rlStatus === 'rejected' || percent >= 100
        ? 'danger'
        : rlStatus === 'allowed_warning' || percent >= 80
          ? 'warn'
          : 'normal';
    const sourceLabel = agentId === 'codex' || usage.rateLimits.source === 'codex' ? 'Codex usage' : 'Claude usage';
    const summaryWindows = windows.map((w) => `${w.label} ${w.percent}%`).join(' · ');
    const parts = [`${sourceLabel}: ${summaryWindows}`];
    if (context) parts.push(`Context: ${context.shortText} (${context.percent}%)`);
    if (costText) parts.push(`Cost: ${costText}`);
    return {
      kind: 'rate-limit' as const,
      percent,
      severity,
      warn: severity !== 'normal',
      sourceLabel,
      planType: usage.rateLimits.planType || null,
      windows,
      context,
      title: parts.join(' · '),
    };
  }

  if (!context) return null;
  const parts = [`Context: ${context.detail}`];
  if (costText) parts.push(`Cost: ${costText}`);
  return {
    kind: 'context' as const,
    percent: context.percent,
    severity: context.percent >= 80 ? ('warn' as const) : ('normal' as const),
    warn: context.percent >= 80,
    sourceLabel: 'Context',
    planType: null,
    windows: [] as NonNullable<SessionUsage['rateLimits']>['windows'],
    context,
    title: parts.join(' · '),
  };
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
  isStopping,
  onSend,
  onStop,
  onSelectAgent,
  onSelectModel,
  modelsLoading = false,
  onSelectEffort,
  onSelectMode,
  onSearchFiles,
  focusSeq = 0,
  insert,
  hasMessages = false,
  usage = null,
  sessionId = null,
  drafts,
  onDraftChange,
  queue = null,
  onClearQueue,
  onResumeQueue,
  queueItems = null,
  onLoadQueue,
  onQueueUpdate,
  onQueueMove,
  onQueueRemove,
  sessionKey = null,
  canSendToHost = false,
  canOpenFiles = false,
  siblingSessions,
  onFetchChangeset,
  onSendToGemini,
  onStageReviewToTab,
  onStageReviewInNewTab,
  onCopyText,
  onOpenFile,
  widgetContext = null,
  onClearWidgetContext,
}: ComposerProps) {
  // #99: drafts live per tab so switching tabs never carries half-written text into another agent.
  const draftsRef = useRef<Record<string, ComposerDraft> | null>(null);
  if (draftsRef.current === null) draftsRef.current = { ...(drafts || {}) };
  const [text, setText] = useState(() => (sessionId && draftsRef.current?.[sessionId]?.text) || '');
  const [attachedFiles, setAttachedFiles] = useState<string[]>(() => (sessionId && draftsRef.current?.[sessionId]?.files) || []);
  const loadedSessionRef = useRef<string | null>(sessionId);
  const pendingSaveRef = useRef<{ sessionId: string; text: string; files: string[] } | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;

  const flushDraftSave = () => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const pending = pendingSaveRef.current;
    pendingSaveRef.current = null;
    if (pending) onDraftChangeRef.current?.(pending.sessionId, pending.text, pending.files);
  };
  const scheduleDraftSave = (sid: string, nextText: string, nextFiles: string[]) => {
    pendingSaveRef.current = { sessionId: sid, text: nextText, files: nextFiles };
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(flushDraftSave, DRAFT_SAVE_DELAY_MS);
  };

  // Pick up drafts for tabs this composer has not seen yet (bootstrap/reload); never clobber local edits.
  // Runs before the sessionId effect so an initial bootstrap setting both `drafts` and `sessionId`
  // in the same render loads the active tab's persisted draft immediately.
  useEffect(() => {
    const store = draftsRef.current!;
    for (const [sid, d] of Object.entries(drafts || {})) {
      if (sid in store) continue;
      store[sid] = d;
      if (sid === loadedSessionRef.current && !text && attachedFiles.length === 0 && (d.text || d.files.length > 0)) {
        setText(d.text);
        setAttachedFiles(d.files);
      }
    }
  }, [drafts]);

  // Tab switch: flush the outgoing draft, then load the incoming tab's own draft.
  useEffect(() => {
    const prev = loadedSessionRef.current;
    if (prev === sessionId) return;
    flushDraftSave();
    loadedSessionRef.current = sessionId;
    const store = draftsRef.current!;
    const next = sessionId ? store[sessionId] : undefined;
    if (!prev && sessionId && !next && (text || attachedFiles.length > 0)) {
      // Text typed before any tab existed moves into the tab that just appeared.
      store[sessionId] = { text, files: attachedFiles };
      scheduleDraftSave(sessionId, text, attachedFiles);
      return;
    }
    setText(next?.text || '');
    setAttachedFiles(next?.files || []);
  }, [sessionId]);

  useEffect(() => {
    const sid = loadedSessionRef.current;
    if (!sid || sid !== sessionId) return;
    const store = draftsRef.current!;
    const prev = store[sid];
    if (prev ? prev.text === text && sameFiles(prev.files, attachedFiles) : !text && attachedFiles.length === 0) return;
    store[sid] = { text, files: attachedFiles };
    scheduleDraftSave(sid, text, attachedFiles);
  }, [text, attachedFiles]);

  useEffect(() => () => flushDraftSave(), []);

  // #151: inline queued-prompt editor. Edits are local until Save so a
  // background queue event cannot clobber half-typed text; every mutation
  // targets the item's stable queueId, never its position.
  const [queueOpen, setQueueOpen] = useState(false);
  const [queueEdits, setQueueEdits] = useState<Record<string, string>>({});
  const [queuePendingId, setQueuePendingId] = useState<string | null>(null);
  const onLoadQueueRef = useRef(onLoadQueue);
  onLoadQueueRef.current = onLoadQueue;

  useEffect(() => {
    setQueueOpen(false);
    setQueueEdits({});
    setQueuePendingId(null);
  }, [sessionId]);

  // Refresh whenever the queue count/paused flag moves while the editor is open
  // (e.g. the head prompt started); stale ids then resolve to a server no-op.
  useEffect(() => {
    if (!queue || queue.count === 0) {
      setQueueOpen(false);
      return;
    }
    if (queueOpen) onLoadQueueRef.current?.();
  }, [queueOpen, queue?.count, queue?.paused]);

  // Drop edit buffers for items that left the queue without echoing a reload.
  useEffect(() => {
    if (!queueItems) return;
    setQueueEdits((prev) => {
      const ids = new Set(queueItems.map((item) => item.queueId));
      let changed = false;
      const next: Record<string, string> = {};
      for (const [id, value] of Object.entries(prev)) {
        if (ids.has(id)) next[id] = value;
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [queueItems]);

  const queueValue = (item: QueuedPrompt) => queueEdits[item.queueId] ?? item.text;
  const toggleQueueEditor = () => {
    setQueueOpen((open) => !open);
  };
  const saveQueueItem = async (item: QueuedPrompt) => {
    if (!onQueueUpdate) return;
    const value = queueValue(item);
    if (!value.trim() || value === item.text) return;
    setQueuePendingId(item.queueId);
    try {
      const ok = await onQueueUpdate(item.queueId, value);
      if (ok) {
        setQueueEdits((prev) => {
          if (!(item.queueId in prev)) return prev;
          const next = { ...prev };
          delete next[item.queueId];
          return next;
        });
      }
    } finally {
      setQueuePendingId(null);
    }
  };
  const moveQueueItem = async (item: QueuedPrompt, direction: 'earlier' | 'later') => {
    if (!onQueueMove) return;
    setQueuePendingId(item.queueId);
    try {
      await onQueueMove(item.queueId, direction);
    } finally {
      setQueuePendingId(null);
    }
  };
  const removeQueueItem = async (item: QueuedPrompt) => {
    if (!onQueueRemove) return;
    setQueuePendingId(item.queueId);
    try {
      await onQueueRemove(item.queueId);
    } finally {
      setQueuePendingId(null);
    }
  };

  const [openMenu, setOpenMenu] = useState<'agent' | 'model' | 'effort' | 'mode' | 'usage' | null>(null);
  const [acKind, setAcKind] = useState<'file' | 'command' | null>(null);
  const [acQuery, setAcQuery] = useState('');
  const [acItems, setAcItems] = useState<Array<{ value: string; label: string; sub?: string; dir?: boolean }>>([]);
  const [acIndex, setAcIndex] = useState(0);
  const autocompleteOpen = Boolean(acKind && acItems.length);
  const activeOptionId = autocompleteOpen ? `${AUTOCOMPLETE_ID}-${acIndex}` : undefined;
  const [modelQuery, setModelQuery] = useState('');

  useEffect(() => {
    if (activeOptionId) {
      document.getElementById?.(activeOptionId)?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [activeOptionId]);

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
  const usageMenu = useMenuKeyboard({ open: openMenu === 'usage', onClose: closeMenu });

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
    // #133: while a turn runs, the server queues this prompt and runs it next.
    if (!trimmed) return;
    onSend(trimmed, attachedFiles);
    setText('');
    setAttachedFiles([]);
    closeAutocomplete();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Some input methods report keyCode 229 on the final confirmation key.
    if (e.nativeEvent?.isComposing || e.nativeEvent?.keyCode === 229) return;
    if (acKind && e.key === 'Escape') {
      e.preventDefault();
      closeAutocomplete();
      return;
    }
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
      if (!e.shiftKey && (e.key === 'Enter' || e.key === 'Tab')) {
        e.preventDefault();
        const item = acItems[acIndex];
        if (item) applyAutocomplete(item);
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
  const usageMeter = buildUsageMeter(usage, selectedAgentId);
  // #157: one-line preview for the widget context chip; the full text lives in the title.
  const widgetContextPreview =
    widgetContext && widgetContext.length > 60 ? `${widgetContext.slice(0, 60)}…` : widgetContext;

  return (
    <div className="composer-wrap" ref={wrapRef}>
      {queue && queue.count > 0 && (
        <div className="composer-strip">
          <div className="queue-chip" role="status" title={queue.previews.join('\n')}>
            <span className="queue-chip-label">
              {queue.count} queued{queue.paused ? ' · paused' : ''}
            </span>
            {queue.previews.length > 0 && (
              <span className="queue-chip-preview" title={queue.previews[0]}>
                {queue.previews[0]}
              </span>
            )}
            <button
              type="button"
              className="queue-chip-btn queue-chip-toggle"
              aria-expanded={queueOpen}
              aria-controls="queued-prompt-editor"
              onClick={toggleQueueEditor}
            >
              {queueOpen ? 'Close' : 'Edit'}
            </button>
            {queue.paused && onResumeQueue && (
              <button type="button" className="queue-chip-btn" onClick={onResumeQueue}>
                Resume
              </button>
            )}
            {onClearQueue && (
              <button type="button" className="queue-chip-btn" onClick={onClearQueue}>
                Clear
              </button>
            )}
          </div>
        </div>
      )}
      {queue && queue.count > 0 && queueOpen && (
        <div id="queued-prompt-editor" className="queue-editor" role="region" aria-label="Queued prompts">
          <div className="queue-editor-head">
            <span className="queue-editor-heading">Queued prompts</span>
            <span className="queue-editor-hint">
              {queue.paused ? 'Paused — Resume to run these' : 'FIFO — runs after the current turn'}
            </span>
          </div>
          {queueItems === null ? (
            <div className="queue-editor-empty" role="status">
              Loading queued prompts…
            </div>
          ) : queueItems.length === 0 ? (
            <div className="queue-editor-empty" role="status">
              Queue is starting; waiting for the list to refresh…
            </div>
          ) : (
            <ul className="queue-editor-list">
              {queueItems.map((item, index) => {
                const value = queueValue(item);
                const pending = queuePendingId === item.queueId;
                const attachmentCount = item.files?.length || 0;
                return (
                  <li key={item.queueId} className="queue-editor-item">
                    <div className="queue-editor-meta">
                      <span className="queue-editor-index">#{index + 1}</span>
                      {item.mode && <span className="queue-editor-badge">{item.mode}</span>}
                      {item.modelId && <span className="queue-editor-badge">{item.modelId}</span>}
                      {item.effort && <span className="queue-editor-badge">{item.effort}</span>}
                      {attachmentCount > 0 && (
                        <span>
                          {attachmentCount} attachment{attachmentCount === 1 ? '' : 's'}
                        </span>
                      )}
                      {item.source === 'gemini' && <span className="queue-editor-badge">delegated</span>}
                    </div>
                    <textarea
                      className="queue-editor-input"
                      rows={2}
                      aria-label={`Queued prompt ${index + 1} text`}
                      value={value}
                      onChange={(e) =>
                        setQueueEdits((prev) => ({ ...prev, [item.queueId]: e.target.value }))
                      }
                    />
                    <div className="queue-editor-actions">
                      <button
                        type="button"
                        className="queue-chip-btn queue-editor-btn"
                        aria-label={`Save queued prompt ${index + 1}`}
                        disabled={pending || !value.trim() || value === item.text}
                        onClick={() => void saveQueueItem(item)}
                      >
                        Save
                      </button>
                      <button
                        type="button"
                        className="queue-chip-btn queue-editor-btn"
                        aria-label={`Move queued prompt ${index + 1} earlier`}
                        disabled={pending || index === 0}
                        onClick={() => void moveQueueItem(item, 'earlier')}
                      >
                        Earlier
                      </button>
                      <button
                        type="button"
                        className="queue-chip-btn queue-editor-btn"
                        aria-label={`Move queued prompt ${index + 1} later`}
                        disabled={pending || index === queueItems.length - 1}
                        onClick={() => void moveQueueItem(item, 'later')}
                      >
                        Later
                      </button>
                      <button
                        type="button"
                        className="queue-chip-btn queue-editor-btn"
                        aria-label={`Remove queued prompt ${index + 1}`}
                        disabled={pending}
                        onClick={() => void removeQueueItem(item)}
                      >
                        Remove
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      {autocompleteOpen && (
        <div
          id={AUTOCOMPLETE_ID}
          className="ac-popover"
          role="listbox"
          aria-label={acKind === 'file' ? 'Workspace files' : 'Slash commands'}
        >
          {acItems.map((item, idx) => (
            <div
              key={item.value}
              id={`${AUTOCOMPLETE_ID}-${idx}`}
              role="option"
              aria-label={item.dir ? `${item.label}, directory` : item.sub ? `${item.label}, ${item.sub}` : item.label}
              aria-selected={idx === acIndex}
              className={`popover-item ${idx === acIndex ? 'active' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => applyAutocomplete(item)}
            >
              {acKind === 'file' && (
                <span className="ac-file-icon" aria-hidden="true">{item.dir ? '▸' : '▤'}</span>
              )}
              <span className="popover-item-title">{item.label}</span>
              {acKind === 'file' && item.dir && <span className="ac-file-badge">dir</span>}
              {item.sub && <span className="popover-item-sub">{item.sub}</span>}
            </div>
          ))}
        </div>
      )}

      <div className="composer-card">
        {(attachedFiles.length > 0 || Boolean(widgetContext?.trim())) && (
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
            {Boolean(widgetContext?.trim()) && widgetContext && (
              <span className="widget-context-chip" title={widgetContext}>
                <span className="widget-context-chip-label">Widget context</span>
                <span className="widget-context-chip-text">{widgetContextPreview}</span>
                <button
                  type="button"
                  aria-label="Remove widget context"
                  onClick={() => onClearWidgetContext?.()}
                >
                  ×
                </button>
              </span>
            )}
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="composer-input"
          aria-label={`Message ${activeAgent?.name || 'ACP'}`}
          aria-autocomplete="list"
          aria-controls={autocompleteOpen ? AUTOCOMPLETE_ID : undefined}
          aria-activedescendant={activeOptionId}
          rows={1}
          value={text}
          placeholder={
            isStreaming
              ? 'Queue a follow-up…'
              : hasMessages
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
                    {hasAgentIcon(a.id) ? (
                      <AgentIcon agentId={a.id} label={a.name} />
                    ) : (
                      <span className={`dot ${a.status === 'available' ? a.id : ''}`} />
                    )}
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
                  } else if (e.key === 'Enter' && filteredModels.length > 0) {
                    e.preventDefault();
                    onSelectModel(filteredModels[0].id);
                    modelMenu.triggerRef.current?.focus();
                    setOpenMenu(null);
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
                    <span className="popover-item-title">
                      <ModelLabel name={m.name} />
                    </span>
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
                  role="menuitem"
                  aria-label={m.description ? `${m.name} — ${m.description}` : m.name}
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

        {openMenu === 'usage' && usageMeter && (
          <div
            className="popover up composer-popover usage-popover"
            role="dialog"
            aria-label={usageMeter.sourceLabel}
            ref={usageMenu.menuRef as React.RefObject<HTMLDivElement>}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault();
                setOpenMenu(null);
                usageMenu.triggerRef.current?.focus();
              }
            }}
          >
            {usageMeter.windows.length > 0 && (
              <div className="usage-popover-section">
                <div className="usage-popover-header">
                  <span className="popover-heading">{usageMeter.sourceLabel}</span>
                  {usageMeter.planType && <span className="usage-popover-badge">{usageMeter.planType}</span>}
                </div>
                {usageMeter.windows.map((w) => {
                  const sev =
                    w.status === 'rejected' || w.percent >= 100
                      ? 'danger'
                      : w.status === 'allowed_warning' || w.percent >= 80
                        ? 'warn'
                        : '';
                  const resetText = formatResetTime(w.resetsAt);
                  return (
                    <div key={w.id} className="usage-popover-row">
                      <div className="usage-popover-row-head">
                        <span className="usage-popover-label">{w.label}</span>
                        <span className={`usage-popover-value${sev ? ` usage-popover-value--${sev}` : ''}`}>
                          {w.percent}%
                        </span>
                      </div>
                      <span className="usage-popover-bar" aria-hidden="true">
                        <span
                          className={`usage-popover-bar-fill${sev ? ` usage-popover-bar-fill--${sev}` : ''}`}
                          style={{ width: `${w.percent}%` }}
                        />
                      </span>
                      {resetText && <span className="usage-popover-sub">{resetText}</span>}
                    </div>
                  );
                })}
              </div>
            )}
            {usageMeter.context && (
              <div className={`usage-popover-section${usageMeter.windows.length > 0 ? ' usage-popover-section--divided' : ''}`}>
                <div className="usage-popover-row">
                  <div className="usage-popover-row-head">
                    <span className="usage-popover-label">Context</span>
                    <span
                      className={`usage-popover-value${usageMeter.context.percent >= 80 ? ' usage-popover-value--warn' : ''}`}
                    >
                      {usageMeter.context.shortText} ({usageMeter.context.percent}%)
                    </span>
                  </div>
                  <span className="usage-popover-bar" aria-hidden="true">
                    <span
                      className={`usage-popover-bar-fill${usageMeter.context.percent >= 80 ? ' usage-popover-bar-fill--warn' : ''}`}
                      style={{ width: `${usageMeter.context.percent}%` }}
                    />
                  </span>
                  {usageMeter.context.costText && (
                    <span className="usage-popover-sub">Cost: {usageMeter.context.costText}</span>
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        <div className="composer-bar">
          <div className="composer-pills">
            <div className="composer-agent-model">
              {/* Agent Picker */}
              <button
                type="button"
                className={`ctrl-pill ctrl-pill--shrink${activeAgent && hasAgentIcon(activeAgent.id) ? ' ctrl-pill--has-icon' : ''}`}
                title={activeAgent?.name || 'Agent'}
                aria-label={`Agent: ${activeAgent?.name || 'Agent'}`}
                {...agentMenu.triggerProps}
                onClick={() => setOpenMenu(openMenu === 'agent' ? null : 'agent')}
              >
                {activeAgent && hasAgentIcon(activeAgent.id) ? (
                  <AgentIcon agentId={activeAgent.id} label={activeAgent.name} />
                ) : (
                  <span className={`dot ${activeAgent?.id || ''}`} />
                )}
                <span className="ctrl-pill-label">{activeAgent?.name || 'Agent'}</span>
                <span className="chevron">▾</span>
              </button>

              {/* Model Picker */}
              {models.length > 0 && (
                <button
                  type="button"
                  className="ctrl-pill ctrl-pill--quiet ctrl-pill--shrink-first"
                  title={activeModel?.name || 'Default model'}
                  aria-label={`Model: ${activeModel?.name || 'Default model'}`}
                  {...modelMenu.triggerProps}
                  onClick={() => setOpenMenu(openMenu === 'model' ? null : 'model')}
                >
                  <span className="ctrl-pill-label">{activeModel ? <ModelLabel name={activeModel.name} /> : 'Default model'}</span>
                  <span className="chevron">▾</span>
                </button>
              )}

              {models.length === 0 && modelsLoading && (
                <span className="ctrl-pill ctrl-pill--quiet ctrl-pill--skeleton" aria-hidden={true} />
              )}
            </div>

            {/* #76/#87: compact circular usage ring (Claude/Codex quota; OpenCode context). */}
            {usageMeter && (
              <button
                type="button"
                className={`usage-meter usage-meter--${usageMeter.kind}${usageMeter.severity === 'warn' ? ' usage-meter--warn' : ''}${usageMeter.severity === 'danger' ? ' usage-meter--danger' : ''}${openMenu === 'usage' ? ' active' : ''}`}
                title={usageMeter.title}
                aria-label={usageMeter.title}
                aria-expanded={openMenu === 'usage'}
                aria-haspopup="dialog"
                data-kind={usageMeter.kind}
                data-percent={String(usageMeter.percent)}
                ref={usageMenu.triggerRef}
                onClick={() => setOpenMenu(openMenu === 'usage' ? null : 'usage')}
              >
                <svg className="usage-ring" viewBox="0 0 18 18" width="16" height="16" aria-hidden="true">
                  <circle className="usage-ring-track" cx="9" cy="9" r={RING_RADIUS} />
                  <circle
                    className="usage-ring-fill"
                    cx="9"
                    cy="9"
                    r={RING_RADIUS}
                    strokeDasharray={RING_CIRCUMFERENCE}
                    strokeDashoffset={ringStrokeOffset(usageMeter.percent)}
                  />
                </svg>
              </button>
            )}

            {/* Effort Picker */}
            {hasEffort && effort && (
              <button
                type="button"
                className="ctrl-pill ctrl-pill--quiet effort"
                title={`${effort.name || 'Effort'}: ${activeEffortLabel}`}
                aria-label={`Effort: ${activeEffortLabel}`}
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
              aria-label={`Mode: ${activeModeLabel}`}
              {...modeMenu.triggerProps}
              onClick={() => setOpenMenu(openMenu === 'mode' ? null : 'mode')}
            >
              <span>{activeModeLabel}</span>
              <span className="chevron">▾</span>
            </button>
          </div>

          {onFetchChangeset && (
            <ChangesDrawer
              sessionKey={sessionKey}
              canSendToHost={canSendToHost}
              canOpenFiles={canOpenFiles}
              siblingSessions={siblingSessions}
              reviewAgents={agents}
              onFetchChangeset={onFetchChangeset}
              onSendToGemini={onSendToGemini}
              onStageReviewToTab={onStageReviewToTab}
              onStageReviewInNewTab={onStageReviewInNewTab}
              onCopyText={onCopyText}
              onOpenFile={onOpenFile}
            />
          )}

          {isStreaming ? (
            <button
              type="button"
              className="send-btn stop"
              title={isStopping ? 'Stopping…' : 'Stop generation'}
              aria-label={isStopping ? 'Stopping…' : 'Stop'}
              disabled={isStopping}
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
