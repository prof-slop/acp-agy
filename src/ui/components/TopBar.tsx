import React, { memo, useEffect, useRef, useState } from 'react';
import { useMenuKeyboard } from '../hooks/useMenuKeyboard';
import { isDraftSessionId } from '../draftTab';
import { sessionMetaLabel } from '../toolFormat';
import { splitChipName } from '../truncate';
import { RunsInbox } from './RunsInbox';
import { ChangesDrawer, type ChangesDrawerProps } from './ChangesDrawer';
import { dedupeRunsForOpenTabs, runActivityMatchesQuery, runSetMatchesQuery } from '../runSets';
import { sessionInScope } from '../keptTabs';
import {
  crossTabHintTarget,
  defaultHistoryTab,
  finishedAgentSessionIds,
  finishedRunSetIds,
  isAgenticHistorySession,
  partitionHistorySessions,
  selectChatSessions,
  sessionOrigin,
  summaryStatus,
  type HistoryTab,
} from '../geminiSpace';
import type { Space } from '../geminiSpacePrefs';
import { StatusDot } from './GeminiSpace';
import type { AgentDescriptor, BackgroundRun, RunActivity, RunSetSummary, SessionRecord, TabAttention, WorkspacePreset, WorkspaceState } from '../types';

/** #100: quiet monochrome glyphs for unseen outcomes on inactive tabs. */
const ATTENTION_MARKERS: Record<TabAttention, { glyph: string; label: string }> = {
  done: { glyph: '✓', label: 'Finished' },
  failed: { glyph: '✕', label: 'Failed' },
  permission: { glyph: '!', label: 'Needs permission' },
};

export interface TabCloseOptions {
  nextId: string | null;
  focusComposer: boolean;
}

interface TopBarProps {
  sessions: SessionRecord[];
  activeSession: SessionRecord | null;
  /** #115: unprompted local draft tab, excluded from saved History. */
  draftSession?: SessionRecord | null;
  /** #124/#125: out-of-conversation sessions to keep as tabs (tracked by App per scope). */
  keepIds?: string[];
  /** #142: agent id -> display name for History rows. */
  agentNames?: Record<string, string>;
  /** #136: sessions whose tab was closed with ×; still listed in History. */
  closedIds?: string[];
  /** #136: hide a tab without deleting its session. */
  onCloseTab?: (sessionId: string, options: TabCloseOptions) => void;
  workspace: WorkspaceState;
  backgroundRuns: BackgroundRun[];
  /** #151: workspace- and conversation-scoped Run-Sets shown in the History inbox. */
  runSets?: RunSetSummary[];
  runs?: RunActivity[];
  /** #151: refresh the scoped Run-Set read path when History opens. */
  onRefreshRuns?: () => void;
  /** #100: unseen outcomes keyed by sessionId; only inactive, idle tabs render a marker. */
  attention?: Record<string, TabAttention>;
  onSelectSession: (sessionId: string, options?: { focusComposer?: boolean }) => void;
  onNewSession: () => void;
  onDeleteSession: (sessionId: string, options?: TabCloseOptions) => void;
  /** Guarded batch delete for History > Agents > Clear finished. */
  onDeleteSessions?: (sessionIds: string[]) => void | Promise<void>;
  /** #187: delete one Run-Set from its RunsInbox row. */
  onDeleteRunSet?: (batchId: string) => void | Promise<void>;
  /** #187: delete finished Run-Sets from History > Agents > Clear finished. */
  onDeleteRunSets?: (batchIds: string[]) => void | Promise<void>;
  /** #187: combined guarded clear (Run-Sets first, then standalone agents). */
  onClearFinished?: (targets: { sessionIds: string[]; runSetIds: string[] }) => void | Promise<void>;
  /** #186: sessions waiting on permission/elicitation (never Clear-finished eligible). */
  waitingSessionIds?: Iterable<string>;
  queues?: Record<string, { count: number }>;
  onPinWorkspace: (cwd: string) => void;
  /** #123: temporary switch from recent workspaces (unpins on next conversation/project change). */
  onSwitchWorkspace?: (cwd: string) => void;
  onFollowActiveWorkspace: () => void;
  /** #151: project-scoped agent/model/effort/mode presets; applied to a fresh local draft. */
  presets?: WorkspacePreset[];
  agents?: AgentDescriptor[];
  onApplyPreset?: (preset: WorkspacePreset) => void;
  onSavePreset?: (name: string) => Promise<boolean> | boolean | void;
  onDeletePreset?: (name: string) => void;
  /** #157: Generative UI widgets opt-in for the current workspace (shown only in the Workspace menu). */
  widgetsEnabled?: boolean;
  /** #157: toggle Generative UI widgets for the current workspace. */
  onToggleWidgets?: (enabled: boolean) => void;
  /** #178: workspace Changes (±) button props; rendered just left of History when present. */
  changes?: ChangesDrawerProps;
  /** #179: which space the pane shows; the tab strip belongs to Chats and hides in Gemini. */
  space?: Space;
  onSpaceChange?: (space: Space) => void;
  /** #179: Gemini-delegated agents in this conversation, for the switch's dot, count and badge. */
  geminiSummary?: Parameters<typeof summaryStatus>[0];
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
/** Group titles whose distinguishing text could land behind the narrow-strip ellipsis. */
const TAB_TITLE_PREFIX_LENGTH = 12;

/** Matches `.tab-delete-popover` max-width; used to keep the dropdown inside the top bar. */
/** #81: pointer travel before a tab-strip click turns into a drag-slide. */
const DRAG_THRESHOLD_PX = 6;
/** #81: each slide button moves the strip by this share of its visible width. */
const SLIDE_FRACTION = 0.7;

export interface StripMetrics {
  scrollLeft: number;
  scrollWidth: number;
  clientWidth: number;
}

/** Which edges of `.tab-strip` still hide tabs; sub-pixel slack never shows an arrow (#81). */
export function stripOverflowState(m: StripMetrics): { canScrollLeft: boolean; canScrollRight: boolean } {
  return {
    canScrollLeft: m.scrollLeft > 1,
    canScrollRight: m.scrollWidth - m.clientWidth - m.scrollLeft > 1,
  };
}

export function slideDistance(clientWidth: number): number {
  return Math.round(clientWidth * SLIDE_FRACTION);
}

export function stripScrollBehavior(reduceMotion: boolean): ScrollBehavior {
  return reduceMotion ? 'auto' : 'smooth';
}

/** Vertical wheel turns into horizontal strip scroll only when the strip actually overflows (#81). */
export function shouldSlideOnWheel(deltaX: number, deltaY: number, overflowing: boolean): boolean {
  return overflowing && Math.abs(deltaY) > Math.abs(deltaX);
}

export function applyWheelToStrip(
  strip: StripMetrics,
  e: { deltaX: number; deltaY: number; preventDefault(): void },
): boolean {
  if (!shouldSlideOnWheel(e.deltaX, e.deltaY, strip.scrollWidth > strip.clientWidth + 1)) return false;
  e.preventDefault();
  strip.scrollLeft += e.deltaY;
  return true;
}

/** A tab's horizontal extent in strip-content coordinates (scroll offset included). */
export interface TabSlot {
  left: number;
  right: number;
}

export interface StripDrag {
  mode?: 'reorder' | 'scroll';
  sessionId?: string;
  startX: number;
  startScrollLeft: number;
  /** #91: strip viewport left at drag start so any container shift never offsets the dragged tab. */
  startStripLeft?: number;
  dragging: boolean;
  /** #86: tab slots measured once at pointer-down, before any sibling slides. */
  slots?: TabSlot[];
  fromIndex?: number;
  /** Latest pointer clientX for smooth rAF edge auto-scroll (#91). */
  lastClientX?: number;
  autoScrollRaf?: number | null;
  autoScrollLastTs?: number;
  /** Latest rendered drag state; read on drop so stale closures never commit old data. */
  view?: TabDragView;
}

/** #86: what the strip renders while a tab is being dragged. */
export interface TabDragView {
  sessionId: string;
  fromIndex: number;
  targetIndex: number;
  /** Dragged tab offset from its own slot, in px. */
  offset: number;
  /** How far siblings slide to open the gap: dragged width + strip gap. */
  shift: number;
}

/** #86/#91: keep the dragged tab inside both the row of tabs and the visible strip viewport. */
export function clampDragOffset(
  offset: number,
  slots: TabSlot[],
  fromIndex: number,
  viewport?: { scrollLeft: number; clientWidth: number },
): number {
  const from = slots[fromIndex];
  if (!from || slots.length === 0) return 0;
  const contentMin = slots[0].left - from.left;
  const contentMax = slots[slots.length - 1].right - from.right;
  let min = contentMin;
  let max = contentMax;
  if (viewport && viewport.clientWidth > 0) {
    const visLeft = viewport.scrollLeft - from.left;
    const visRight = viewport.scrollLeft + viewport.clientWidth - from.right;
    // When the tab fits in the visible strip, keep the whole tab inside it; when wider than
    // a narrow strip, keep it spanning the visible strip instead of clipping to a sliver.
    const vMin = Math.min(visLeft, visRight);
    const vMax = Math.max(visLeft, visRight);
    min = Math.max(min, vMin);
    max = Math.min(max, vMax);
    if (min > max) {
      return Math.max(contentMin, Math.min(contentMax, vMin));
    }
  }
  return Math.max(min, Math.min(max, offset));
}

/** #91: time-scaled horizontal scroll delta (px) when dragging near the strip edges. */
export function autoScrollStep(clientX: number, stripLeft: number, stripRight: number, dtMs: number): number {
  const width = stripRight - stripLeft;
  if (width <= 0 || dtMs <= 0) return 0;
  const edge = Math.min(28, Math.max(12, width * 0.18));
  let dir = 0;
  let depth = 0;
  if (clientX < stripLeft + edge) {
    dir = -1;
    depth = stripLeft + edge - clientX;
  } else if (clientX > stripRight - edge) {
    dir = 1;
    depth = clientX - (stripRight - edge);
  } else {
    return 0;
  }
  const ratio = Math.min(1, Math.max(0, depth / edge));
  const speedPxPerSec = 90 + ratio * 190;
  return dir * speedPxPerSec * (Math.min(dtMs, 50) / 1000);
}

/** #86: px a sibling slides so the dragged tab has a gap at `targetIndex`. */
export function siblingShift(index: number, view: Pick<TabDragView, 'fromIndex' | 'targetIndex' | 'shift'>): number {
  const { fromIndex, targetIndex, shift } = view;
  if (index === fromIndex) return 0;
  if (targetIndex > fromIndex && index > fromIndex && index <= targetIndex) return -shift;
  if (targetIndex < fromIndex && index < fromIndex && index >= targetIndex) return shift;
  return 0;
}

/**
 * #86: where the dropped tab is drawn, relative to its new layout slot, so it can glide
 * into place instead of snapping there.
 */
export function dropSettleOffset(slots: TabSlot[], fromIndex: number, targetIndex: number, offset: number): number {
  const from = slots[fromIndex];
  const target = slots[targetIndex];
  if (!from || !target) return 0;
  const width = from.right - from.left;
  const newLeft = targetIndex > fromIndex ? target.right - width : targetIndex < fromIndex ? target.left : from.left;
  return from.left + offset - newLeft;
}

function nextFrame(fn: () => void): void {
  const raf = (globalThis as { requestAnimationFrame?: (cb: () => void) => number }).requestAnimationFrame;
  if (typeof raf === 'function') raf(fn);
  else setTimeout(fn, 16);
}

/** New scrollLeft for a pointer drag, or null while the pointer is still a plain click (#81). */
export function stripDragScroll(drag: StripDrag, clientX: number): number | null {
  const dx = clientX - drag.startX;
  if (!drag.dragging && Math.abs(dx) <= DRAG_THRESHOLD_PX) return null;
  return drag.startScrollLeft - dx;
}

/** #83: move a tab id to `toIndex` (clamped); returns the original array when unchanged. */
export function reorderTabIds(ids: string[], fromId: string, toIndex: number): string[] {
  const fromIndex = ids.indexOf(fromId);
  if (fromIndex < 0 || ids.length < 2) return ids;
  const clamped = Math.max(0, Math.min(ids.length - 1, toIndex));
  if (clamped === fromIndex) return ids;
  const next = ids.slice();
  const [moved] = next.splice(fromIndex, 1);
  next.splice(clamped, 0, moved);
  return next;
}

/** #83: target tab index when dragging a tab horizontally across sibling midpoints. */
export function tabDropIndex(
  rects: Array<{ left: number; right: number }>,
  pointerX: number,
  fromIndex: number,
): number {
  if (fromIndex < 0 || fromIndex >= rects.length) return fromIndex;
  let target = fromIndex;
  for (let i = fromIndex + 1; i < rects.length; i += 1) {
    const mid = (rects[i].left + rects[i].right) / 2;
    if (pointerX > mid) target = i;
  }
  if (target !== fromIndex) return target;
  for (let i = fromIndex - 1; i >= 0; i -= 1) {
    const mid = (rects[i].left + rects[i].right) / 2;
    if (pointerX < mid) target = i;
  }
  return target;
}

const TAB_ORDER_STORAGE_KEY = 'acp-agy:tabOrder';

function loadTabOrder(): string[] {
  try {
    const raw =
      typeof window !== 'undefined' && typeof window.localStorage !== 'undefined'
        ? window.localStorage.getItem(TAB_ORDER_STORAGE_KEY)
        : null;
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function saveTabOrder(order: string[]): void {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
      window.localStorage.setItem(TAB_ORDER_STORAGE_KEY, JSON.stringify(order));
    }
  } catch {
    // Sandboxed iframes without storage still keep order in component state.
  }
}

/**
 * Index the tab-strip arrow keys / Home / End move to. Arrows wrap so quick cycling never
 * dead-ends. Returns null for keys the tablist does not handle (#81).
 */
export function tabNavIndex(count: number, current: number, key: string): number | null {
  if (count <= 0) return null;
  switch (key) {
    case 'ArrowRight':
      return current < 0 ? 0 : (current + 1) % count;
    case 'ArrowLeft':
      return current < 0 ? count - 1 : (current - 1 + count) % count;
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    default:
      return null;
  }
}

/** Alt+Arrow must not steal the caret or word-jump keys from text entry (#81). */
export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as { tagName?: unknown; isContentEditable?: unknown; closest?: unknown };
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  return typeof el.closest === 'function' && Boolean(el.closest.call(target, '[contenteditable]:not([contenteditable="false"])'));
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
}

export function selectVisibleTabs(
  sessions: SessionRecord[],
  activeSession: SessionRecord | null,
  conversationId: string | null | undefined,
  tabOrder?: string[],
  keepIds?: string[],
  closedIds?: string[],
): SessionRecord[] {
  // #136: tabs closed with × stay hidden (the active session is re-added below).
  const closed = new Set(Array.isArray(closedIds) ? closedIds : []);
  const list = (Array.isArray(sessions) ? sessions : []).filter((s) => !closed.has(s.sessionId));
  // #124: tabs the user already had open stay in the strip even when they belong
  // to another (or no) conversation, so opening a new tab never hides them.
  const keep = new Set(Array.isArray(keepIds) ? keepIds : []);
  const filtered = conversationId
    ? list.filter((s) => s.conversationId === conversationId || keep.has(s.sessionId))
    : list.slice();
  const orderMap =
    Array.isArray(tabOrder) && tabOrder.length > 0
      ? new Map(tabOrder.map((id, idx) => [id, idx]))
      : null;
  filtered.sort((a, b) => {
    if (orderMap) {
      const aOrd = orderMap.get(a.sessionId);
      const bOrd = orderMap.get(b.sessionId);
      if (aOrd !== undefined && bOrd !== undefined) return aOrd - bOrd;
      if (aOrd !== undefined) return -1;
      if (bOrd !== undefined) return 1;
    }
    return (a.createdAt || 0) - (b.createdAt || 0) || a.sessionId.localeCompare(b.sessionId);
  });
  if (activeSession && !filtered.some((s) => s.sessionId === activeSession.sessionId)) {
    filtered.push(activeSession);
  }
  return filtered;
}

/** Minimal session shape a tab label needs; `title` is optional so untitled tabs work too. */
export type TabLabelSource = Pick<SessionRecord, 'sessionId' | 'agentId' | 'modelId'> & {
  title?: string | null;
  createdAt?: number;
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
  if (title) {
    const short = truncateTabTitle(title);
    const prefix = title.slice(0, TAB_TITLE_PREFIX_LENGTH).toLowerCase();
    const matches = visibleTabs.filter((tab) =>
      meaningfulTabTitle(tab).slice(0, TAB_TITLE_PREFIX_LENGTH).toLowerCase() === prefix,
    );
    if (matches.length < 2) return short;
    // Start at the word where the titles diverge so narrow pills keep the distinguishing part.
    const titles = matches.map(meaningfulTabTitle);
    let common = 0;
    while (common < title.length && titles.every((other) => other[common]?.toLowerCase() === title[common].toLowerCase())) common += 1;
    const word = (value: string) => {
      const start = Math.max(value.lastIndexOf(' ', common - 1) + 1, common - 2);
      return value.slice(start).split(' ')[0].slice(0, TAB_TITLE_PREFIX_LENGTH);
    };
    const token = word(title);
    if (token && titles.filter((other) => word(other) === token).length === 1) return `…${token}`;
    // Identical titles (or still-identical snippets) get creation-order numbers that survive drag.
    const ordered = matches.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.sessionId.localeCompare(b.sessionId));
    return `${ordered.findIndex((tab) => tab.sessionId === session.sessionId) + 1} · ${short}`;
  }
  const base = baseTabLabel(session);
  // #84: number duplicate same-model tabs by stable creation order rather than visual slot
  // order, so dragging [DeepSeek, DeepSeek · 2] visibly reorders to [DeepSeek · 2, DeepSeek].
  const ordered = visibleTabs.some((t) => typeof t.createdAt === 'number')
    ? visibleTabs
        .slice()
        .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.sessionId.localeCompare(b.sessionId))
    : visibleTabs;
  let occurrence = 0;
  for (const tab of ordered) {
    // Titled tabs never share the compact model-label counter.
    if (meaningfulTabTitle(tab)) continue;
    if (baseTabLabel(tab) === base) {
      occurrence += 1;
      if (tab.sessionId === session.sessionId) break;
    }
  }
  return occurrence > 1 ? `${base} · ${occurrence}` : base;
}

export const TopBar = memo(function TopBar({
  sessions,
  activeSession,
  workspace,
  backgroundRuns,
  runSets = [],
  runs = [],
  onRefreshRuns,
  attention,
  onSelectSession,
  onNewSession,
  onDeleteSession,
  onDeleteSessions,
  onDeleteRunSet,
  onDeleteRunSets,
  onClearFinished,
  waitingSessionIds,
  queues,
  draftSession = null,
  keepIds,
  agentNames,
  closedIds,
  onCloseTab,
  onPinWorkspace,
  onSwitchWorkspace,
  onFollowActiveWorkspace,
  presets = [],
  agents = [],
  onApplyPreset,
  onSavePreset,
  onDeletePreset,
  widgetsEnabled = false,
  onToggleWidgets,
  changes,
  space = 'chats',
  onSpaceChange,
  geminiSummary = { total: 0, running: 0, waiting: 0 },
}: TopBarProps) {
  const [openMenu, setOpenMenu] = useState<'sessions' | 'workspace' | null>(null);
  useEffect(() => setOpenMenu(null), [space]);
  const switchSpace = (next: Space) => {
    setOpenMenu(null);
    onSpaceChange?.(next);
  };
  const [historyQuery, setHistoryQuery] = useState('');
  // #186: History splits into Chats | Agents; defaults per space on every open.
  const [historyTab, setHistoryTab] = useState<HistoryTab>('chats');
  const [clearCandidates, setClearCandidates] = useState<{ sessionIds: string[]; runSetIds: string[] } | null>(null);
  const [clearingFinished, setClearingFinished] = useState(false);
  const historyTabsRef = useRef<HTMLDivElement | null>(null);
  const cancelClearRef = useRef<HTMLButtonElement | null>(null);
  // #151: which Run-Set dashboard is expanded inside History.
  const [expandedRunSetId, setExpandedRunSetId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [copiedResumeId, setCopiedResumeId] = useState<string | null>(null);
  const [manualPath, setManualPath] = useState(workspace.cwd);
  const [presetName, setPresetName] = useState('');
  const barRef = useRef<HTMLElement | null>(null);
  const activeTabRef = useRef<HTMLDivElement | null>(null);
  const activeTabButtonRef = useRef<HTMLButtonElement | null>(null);
  const addTabRef = useRef<HTMLButtonElement | null>(null);
  const stripRef = useRef<HTMLDivElement | null>(null);
  const [overflow, setOverflow] = useState({ canScrollLeft: false, canScrollRight: false });
  const [tabOrder, setTabOrder] = useState<string[]>(loadTabOrder);
  const [dragView, setDragView] = useState<TabDragView | null>(null);
  // #86: the dropped tab's leftover offset; drawn for one frame, then animated to 0.
  const [settle, setSettle] = useState<{ sessionId: string; offset: number } | null>(null);
  const dragRef = useRef<StripDrag | null>(null);
  const suppressClickRef = useRef(false);
  const visibleIdsRef = useRef<string[]>([]);
  // Set by manual slides (buttons, wheel, drag); cleared when the active tab changes (#81).
  const userSlidRef = useRef(false);
  // Read by the document-level Alt+Arrow listener, which is registered once (#81).
  const latestRef = useRef<{ overlayOpen: boolean; switchTab: (key: string) => void }>({
    overlayOpen: false,
    switchTab: () => {},
  });

  const sessionsMenu = useMenuKeyboard({
    open: openMenu === 'sessions',
    onClose: () => setOpenMenu(null),
    closeOnTab: false,
    kind: 'dialog',
  });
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
    if (openMenu !== 'sessions') {
      setHistoryQuery('');
      setExpandedRunSetId(null);
      setConfirmDeleteId(null);
      setClearCandidates(null);
      setCopiedResumeId(null);
    }
    if (openMenu !== 'workspace') setPresetName('');
  }, [openMenu]);

  useEffect(() => {
    setClearCandidates(null);
    setConfirmDeleteId(null);
  }, [workspace.cwd]);

  useEffect(() => {
    if (clearCandidates) cancelClearRef.current?.focus();
  }, [clearCandidates]);

  const focusHistoryTab = (tab: HistoryTab) => {
    historyTabsRef.current?.querySelector<HTMLElement>(`#history-tab-${tab}`)?.focus();
  };

  const switchHistoryTab = (next: HistoryTab) => {
    setClearCandidates(null);
    setConfirmDeleteId(null);
    setHistoryTab(next);
  };

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
  }, []);

  const copyResumeCommand = (sessionId: string, cmd: string) => {
    void navigator.clipboard?.writeText(cmd).then(
      () => {
        setCopiedResumeId(sessionId);
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
        copyTimerRef.current = setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedResumeId((cur) => (cur === sessionId ? null : cur));
        }, 1500);
      },
      () => {},
    );
  };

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

  const runningIds = new Set(backgroundRuns.map((r) => r.sessionId));
  const wsName = basename(workspace.cwd);
  const chipName = splitChipName(wsName);
  // #179: tabs are the user's own chats; Gemini-delegated sessions live in the Gemini space
  // (they stay in History below).
  const chatSessions = selectChatSessions(sessions);
  const chatActive = activeSession && sessionOrigin(activeSession) === 'gemini' ? null : activeSession;
  const visibleTabs = selectVisibleTabs(
    draftSession ? [...chatSessions, draftSession] : chatSessions,
    chatActive,
    workspace.conversationId,
    tabOrder,
    keepIds,
    closedIds,
  );
  visibleIdsRef.current = visibleTabs.map((s) => s.sessionId);
  const openTabTitle = (session: SessionRecord) => {
    const label = meaningfulTabTitle(session) || formatTabLabel(session, visibleTabs);
    return isDraftSessionId(session.sessionId) ? `Draft · ${label}` : label;
  };
  const historyMatches = (session: SessionRecord, label: string) => {
    return `${label} ${sessionMetaLabel(session, agentNames)}`.toLowerCase().includes(historyQuery.trim().toLowerCase());
  };
  const historyScope = { cwd: workspace.cwd, canonicalCwd: workspace.canonicalCwd };
  const openHistoryTabs = openMenu === 'sessions'
    ? visibleTabs.filter((s) => (isDraftSessionId(s.sessionId) || sessionInScope(s, historyScope)) &&
      historyMatches(s, openTabTitle(s)))
    : [];
  const historySessions = openMenu === 'sessions'
    ? sessions.filter((s) => sessionInScope(s, historyScope))
    : [];
  const sessionsById = new Map(historySessions.map((s) => [s.sessionId, s]));
  const openTabIds = new Set(visibleTabs.map((s) => s.sessionId));
  const dedupedRuns = dedupeRunsForOpenTabs(runs, openTabIds);
  const matchingRuns = dedupedRuns.filter((run) => runActivityMatchesQuery(run, historyQuery));
  const matchingRunIds = new Set(matchingRuns.map((run) => run.sessionId));
  const { chats: matchingChatSessions, agents: matchingAgentSessions } = partitionHistorySessions(
    historySessions,
    (s) => matchingRunIds.has(s.sessionId) || historyMatches(
      s,
      openTabIds.has(s.sessionId) ? openTabTitle(s) : meaningfulTabTitle(s) || formatTabLabel(s, sessions),
    ),
  );
  const agentRuns = matchingRuns.filter((run) => {
    const session = sessionsById.get(run.sessionId);
    return session ? isAgenticHistorySession(session) : true;
  });
  const agentRunIds = new Set(agentRuns.map((run) => run.sessionId));
  const chatRuns = matchingRuns.filter((run) => !agentRunIds.has(run.sessionId));
  const chatRunIds = new Set(chatRuns.map((run) => run.sessionId));
  const draftMatchesChat = openHistoryTabs.some((s) => draftSession?.sessionId === s.sessionId);
  const matchingRunSets = (runSets || []).filter((rs) => runSetMatchesQuery(rs, historyQuery));
  const runSetChildIds = new Set((runSets || []).flatMap((rs) => rs.tasks.map((task) => task.sessionId)));
  const standaloneMatchingAgents = matchingAgentSessions.filter((s) => !runSetChildIds.has(s.sessionId));
  const historyCounts = {
    chats: matchingChatSessions.length + (draftMatchesChat ? 1 : 0),
    agents:
      standaloneMatchingAgents.length +
      matchingRunSets.length +
      [...agentRunIds].filter((id) => !sessionsById.has(id) && !runSetChildIds.has(id)).length,
  };
  const crossHintTarget = crossTabHintTarget(historyTab, historyCounts, historyQuery);
  const allAgentSessions = historySessions.filter(isAgenticHistorySession);
  const waitingIds = new Set<string>(waitingSessionIds);
  const liveRunIds = new Set(runningIds);
  for (const run of [...runs, ...runSets.flatMap((batch) => batch.tasks || [])]) {
    if (!run.sessionId) continue;
    if (('pendingPermission' in run && run.pendingPermission) ||
        ['needs_permission', 'needs_approval'].includes(run.status)) waitingIds.add(run.sessionId);
    if (['running', 'queued', 'pending'].includes(run.status)) liveRunIds.add(run.sessionId);
  }
  const finishedClearIds = finishedAgentSessionIds(allAgentSessions, {
    runningIds: liveRunIds, waitingSessionIds: waitingIds, runs, queues,
  });
  const finishedClearRunSetIds = finishedRunSetIds(runSets, {
    runningIds: liveRunIds, waitingSessionIds: waitingIds, backgroundRuns, queues,
  });
  const standaloneFinishedClearIds = finishedClearIds.filter((id) => !runSetChildIds.has(id));
  const confirmedClearIds = clearCandidates?.sessionIds.filter(
    (id) => standaloneFinishedClearIds.includes(id),
  ) ?? [];
  const confirmedClearRunSetIds = clearCandidates?.runSetIds.filter(
    (id) => finishedClearRunSetIds.includes(id),
  ) ?? [];
  const confirmedClearCount = confirmedClearIds.length + confirmedClearRunSetIds.length;
  const clearFinishedCount = standaloneFinishedClearIds.length + finishedClearRunSetIds.length;
  const canClearFinished = Boolean(onDeleteSessions || onDeleteRunSets || onDeleteRunSet || onClearFinished);
  const agentWaitingCount = allAgentSessions.filter((s) => waitingIds.has(s.sessionId)).length;
  const agentRunningCount = allAgentSessions.filter(
    (s) => (liveRunIds.has(s.sessionId) || s.pendingTurn) && !waitingIds.has(s.sessionId),
  ).length;
  const agentDotStatus = agentWaitingCount > 0 ? 'waiting' : agentRunningCount > 0 ? 'running' : null;
  // A matching chat appears once. Agents keep their session row for deletion
  // even when Runs also displays their activity.
  const openChatTabs = openHistoryTabs.filter((s) => !isAgenticHistorySession(s));
  const dedupedOpenChatTabs = openChatTabs.filter((s) => !chatRunIds.has(s.sessionId));
  const dedupedChatSessions = matchingChatSessions.filter(
    (s) => !openTabIds.has(s.sessionId) && !chatRunIds.has(s.sessionId),
  );
  const dedupedAgentSessions = matchingAgentSessions.filter((s) => !agentRunIds.has(s.sessionId));
  const wsState = workspace.pinned ? 'pinned' : workspace.autoSynced ? 'synced' : 'manual';
  const wsStateLabel =
    wsState === 'pinned' ? 'Pinned manually' : wsState === 'synced' ? 'Following Antigravity workspace' : 'Manual workspace';

  // #71: the strip scrolls horizontally and hides its scrollbar, so the selected tab can
  // end up off-screen at narrow widths (e.g. 360px). Keep it in view on every switch.
  useEffect(() => {
    userSlidRef.current = false;
    const strip = stripRef.current;
    const el =
      activeTabRef.current ||
      activeTabButtonRef.current ||
      (typeof document !== 'undefined'
        ? document.querySelector?.('.tab-strip [role="tab"][aria-selected="true"]')
        : null);
    const behavior = stripScrollBehavior(prefersReducedMotion());
    if (strip && activeSession?.sessionId && visibleTabs[0]?.sessionId === activeSession.sessionId && strip.scrollTo) {
      strip.scrollTo({ left: 0, behavior });
      return;
    }
    el?.scrollIntoView?.({
      behavior,
      block: 'nearest',
      inline: 'nearest',
    });
  }, [activeSession?.sessionId, visibleTabs.length]);

  // #81: track which edges of the strip hide tabs. Re-measure on scroll, on strip resize,
  // and when the tab count changes.
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    // The active tab "covers" the visible strip when it fills it (or fits whole inside it).
    const activeCovers = (): boolean => {
      const box = el.querySelector?.('.tab-pill-wrap.active')?.getBoundingClientRect();
      if (!box) return true;
      const strip = el.getBoundingClientRect();
      return Math.min(box.right, strip.right) - Math.max(box.left, strip.left) >= Math.min(box.width, strip.width) - 1;
    };
    const measure = () => {
      // #91: never mount/unmount ‹ / › mid-drag; shifting .tab-strip by ±22px makes dragging jump.
      if (dragRef.current?.dragging) return;
      const next = stripOverflowState(el);
      setOverflow((prev) =>
        prev.canScrollLeft === next.canScrollLeft && prev.canScrollRight === next.canScrollRight ? prev : next,
      );
    };
    // Slide buttons appearing shrink the strip. Re-align the active tab if it got clipped, unless
    // the user slid the strip themselves (that must not snap back to the active tab).
    const onResize = () => {
      if (!userSlidRef.current && !activeCovers()) {
        const box = el.querySelector?.('.tab-pill-wrap.active')?.getBoundingClientRect();
        const strip = el.getBoundingClientRect();
        if (box) {
          const delta = box.right > strip.right ? box.right - strip.right : box.left - strip.left;
          // 'instant' bypasses the CSS smooth scroll so a pending animation cannot leave the edge clipped.
          el.scrollTo?.({ left: el.scrollLeft + delta, behavior: 'instant' });
        }
      }
      measure();
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const ResizeObserverCtor = (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    const observer = typeof ResizeObserverCtor === 'function' ? new ResizeObserverCtor(onResize) : null;
    observer?.observe(el);
    return () => {
      el.removeEventListener('scroll', measure);
      observer?.disconnect();
    };
  }, [visibleTabs.length]);

  // #81: vertical wheel slides the strip sideways. Native listener so preventDefault works
  // (React attaches wheel listeners as passive).
  useEffect(() => {
    const el = stripRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (applyWheelToStrip(el, e)) userSlidRef.current = true;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // #81: Alt+ArrowLeft/Right step through conversation tabs from anywhere in the side pane,
  // except while typing or while a menu/dialog is open.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
      if (isEditableTarget(e.target)) return;
      const latest = latestRef.current;
      if (latest.overlayOpen) return;
      if (typeof document.querySelector === 'function' && document.querySelector('[role="menu"], [role="dialog"]')) return;
      e.preventDefault();
      latest.switchTab(e.key);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  const activeIndex = visibleTabs.findIndex((s) => s.sessionId === activeSession?.sessionId);
  const tabEls = (): HTMLElement[] =>
    Array.from<HTMLElement>(stripRef.current?.querySelectorAll?.('[role="tab"]') ?? []);

  const selectTabAt = (index: number) => {
    const tab = visibleTabs[index];
    if (!tab) return;
    // Keyboard moves keep focus on the tab; the composer would otherwise take it after each switch (#81).
    onSelectSession(tab.sessionId, { focusComposer: false });
    // The #71 effect scrolls the newly active tab into view once the session changes.
    tabEls()[index]?.focus?.({ preventScroll: true });
  };

  const closeTabAt = (index: number, keyboard = false) => {
    const tab = visibleTabs[index];
    if (!tab) return;
    const isDraft = isDraftSessionId(tab.sessionId);
    if (!isDraft && !onCloseTab) return;
    const nextIndex = index < visibleTabs.length - 1 ? index + 1 : index - 1;
    const nextId = visibleTabs[nextIndex]?.sessionId ?? null;
    const options = { nextId, focusComposer: !keyboard };
    if (keyboard) {
      const focusTarget = nextId === null ? addTabRef.current : tabEls()[nextIndex];
      focusTarget?.focus({ preventScroll: true });
    }
    if (isDraft) onDeleteSession(tab.sessionId, keyboard ? options : undefined);
    else onCloseTab?.(tab.sessionId, options);
  };

  latestRef.current = {
    overlayOpen: openMenu !== null,
    switchTab: (key) => {
      if (space === 'gemini') return;
      const next = tabNavIndex(visibleTabs.length, activeIndex, key);
      if (next !== null) selectTabAt(next);
    },
  };

  const slideStrip = (direction: -1 | 1) => {
    const el = stripRef.current;
    if (!el) return;
    userSlidRef.current = true;
    el.scrollBy?.({
      left: direction * slideDistance(el.clientWidth),
      behavior: stripScrollBehavior(prefersReducedMotion()),
    });
  };

  const reorderVisibleTabs = (fromId: string, toIndex: number) => {
    const currentVisible = visibleIdsRef.current;
    const reordered = reorderTabIds(currentVisible, fromId, toIndex);
    if (reordered === currentVisible) return;
    visibleIdsRef.current = reordered;
    setTabOrder((prev) => {
      const visibleSet = new Set(reordered);
      const others = prev.filter((id) => !visibleSet.has(id));
      const merged = [...reordered, ...others];
      saveTabOrder(merged);
      return merged;
    });
  };

  const stopAutoScroll = (drag: StripDrag | null) => {
    if (!drag || drag.autoScrollRaf == null) return;
    const cancel = (globalThis as { cancelAnimationFrame?: (id: number) => void }).cancelAnimationFrame;
    if (typeof cancel === 'function') cancel(drag.autoScrollRaf);
    drag.autoScrollRaf = null;
    drag.autoScrollLastTs = undefined;
  };

  useEffect(() => () => stopAutoScroll(dragRef.current), []);

  const updateReorderView = (strip: HTMLDivElement, drag: StripDrag, clientX: number) => {
    const slots = drag.slots;
    const fromIndex = drag.fromIndex;
    if (!slots || fromIndex === undefined || !drag.sessionId) return;
    const from = slots[fromIndex];
    if (!from) return;
    const stripRect = strip.getBoundingClientRect?.();
    const stripLeft = stripRect?.left ?? 0;
    const stripRight = stripRect?.right ?? stripLeft + strip.clientWidth;
    const rawOffset =
      clientX - drag.startX + (strip.scrollLeft - drag.startScrollLeft) - (stripLeft - (drag.startStripLeft ?? stripLeft));
    const viewport = strip.clientWidth > 0 ? { scrollLeft: strip.scrollLeft, clientWidth: strip.clientWidth } : undefined;
    const offset = clampDragOffset(rawOffset, slots, fromIndex, viewport);
    const clampedClientX =
      stripRight > stripLeft ? Math.max(stripLeft, Math.min(stripRight, clientX)) : clientX;
    // The pointer picks the slot (crossing a neighbour's midpoint), so the gap that
    // opens is always under the cursor, whatever the tab widths.
    const pointerX = clampedClientX - stripLeft + strip.scrollLeft;
    const targetIndex = tabDropIndex(slots, pointerX, fromIndex);
    const gap = slots.length > 1 ? Math.max(0, slots[1].left - slots[0].right) : 0;
    const view: TabDragView = {
      sessionId: drag.sessionId,
      fromIndex,
      targetIndex,
      offset,
      shift: from.right - from.left + gap,
    };
    drag.view = view;
    setDragView(view);
  };

  const syncAutoScroll = (strip: HTMLDivElement, drag: StripDrag) => {
    const raf = (globalThis as { requestAnimationFrame?: (cb: (ts: number) => void) => number }).requestAnimationFrame;
    if (strip.scrollWidth <= strip.clientWidth + 1 || typeof raf !== 'function') {
      stopAutoScroll(drag);
      return;
    }
    const rect = strip.getBoundingClientRect?.();
    const stripLeft = rect?.left ?? 0;
    const stripRight = rect?.right ?? stripLeft + strip.clientWidth;
    if (autoScrollStep(drag.lastClientX ?? drag.startX, stripLeft, stripRight, 16) === 0) {
      stopAutoScroll(drag);
      return;
    }
    if (drag.autoScrollRaf != null) return;
    drag.autoScrollLastTs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const tick = (now: number) => {
      if (dragRef.current !== drag || !drag.dragging) {
        drag.autoScrollRaf = null;
        return;
      }
      const dt = Math.max(1, now - (drag.autoScrollLastTs ?? now));
      drag.autoScrollLastTs = now;
      const r = strip.getBoundingClientRect?.();
      const sLeft = r?.left ?? 0;
      const sRight = r?.right ?? sLeft + strip.clientWidth;
      const step = autoScrollStep(drag.lastClientX ?? drag.startX, sLeft, sRight, dt);
      if (step === 0) {
        drag.autoScrollRaf = null;
        return;
      }
      const prevScroll = strip.scrollLeft;
      strip.scrollTo?.({ left: prevScroll + step, behavior: 'instant' });
      if (strip.scrollLeft !== prevScroll) {
        updateReorderView(strip, drag, drag.lastClientX ?? drag.startX);
      }
      drag.autoScrollRaf = raf(tick);
    };
    drag.autoScrollRaf = raf(tick);
  };

  // #86: the order is committed once, on drop. `commit: false` (pointer cancel) snaps back.
  const endDrag = (commit = true) => {
    const drag = dragRef.current;
    stopAutoScroll(drag);
    const wasDragging = Boolean(drag?.dragging);
    dragRef.current = null;
    const view = drag?.view ?? null;
    setDragView(null);
    if (wasDragging && commit && view && drag?.slots && view.targetIndex !== view.fromIndex) {
      reorderVisibleTabs(view.sessionId, view.targetIndex);
      // The settle frame turns transitions off while the DOM reorders, so siblings whose
      // shift becomes real layout don't animate backwards. The dropped tab is drawn at its
      // drop position for that frame, then glides into its slot.
      const offset = dropSettleOffset(drag.slots, view.fromIndex, view.targetIndex, view.offset);
      setSettle({ sessionId: view.sessionId, offset: prefersReducedMotion() ? 0 : offset });
      nextFrame(() => nextFrame(() => setSettle(null)));
    }
    if (wasDragging) {
      // #91: overflow buttons stay frozen during drag; refresh them once the drag ends.
      const strip = stripRef.current;
      if (strip) {
        const next = stripOverflowState(strip);
        setOverflow((prev) =>
          prev.canScrollLeft === next.canScrollLeft && prev.canScrollRight === next.canScrollRight ? prev : next,
        );
      }
      // Clear click suppression after the trailing click tick so releasing outside
      // the strip can never swallow the next real click (#83).
      setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
  };

  // #153/#186: one rich row shape for every History section (dot, title +
  // bg/delegated badges, agent/model meta, relative time, resume copy,
  // two-step delete); activation and delete are siblings so key presses on
  // delete can never bubble into row selection (#22).
  const renderHistoryRow = (s: SessionRecord, label: string) => {
    if (confirmDeleteId === s.sessionId) {
      return (
        <div key={s.sessionId} className="popover-item popover-row">
          <div className="popover-confirm-bar">
            <span className="popover-confirm-title">{s.title}</span>
            <span className="popover-confirm-group">
              <button
                type="button"
                className="popover-delete-confirm"
                data-nav-item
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
                data-nav-item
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
        </div>
      );
    }
    return (
      <div key={s.sessionId} className={`popover-item popover-row ${activeSession?.sessionId === s.sessionId ? 'active' : ''}`}>
        <button
          type="button"
          className="popover-item-hit history-tab-result"
          data-nav-item
          data-active={activeSession?.sessionId === s.sessionId ? 'true' : undefined}
          aria-current={activeSession?.sessionId === s.sessionId ? 'true' : undefined}
          onClick={() => {
            onSelectSession(s.sessionId);
            setOpenMenu(null);
          }}
        >
          <span className="popover-item-main">
            <span className={`dot ${runningIds.has(s.sessionId) ? 'busy' : s.agentId}`} />
            <span className="popover-item-text">
              <span className="popover-item-title-row">
                <span className="popover-item-title">{label}</span>
                {s.source === 'headless' && (
                  <span className="popover-badge-bg" title="Background headless run">
                    bg
                  </span>
                )}
                {sessionOrigin(s) === 'gemini' && (
                  <span className="popover-badge-bg" title="Delegated agent session">
                    delegated
                  </span>
                )}
              </span>
              <span className="popover-item-detail">{sessionMetaLabel(s, agentNames)}</span>
            </span>
          </span>
          <span className="popover-item-sub">{relativeTime(s.updatedAt)}</span>
        </button>
        {s.resumeCommand && (
          <button
            type="button"
            className={`popover-copy-resume${copiedResumeId === s.sessionId ? ' copied' : ''}`}
            data-nav-item
            title={copiedResumeId === s.sessionId ? 'Copied!' : `Copy resume command: ${s.resumeCommand}`}
            aria-label={`Copy resume command for ${s.title}`}
            onClick={() => copyResumeCommand(s.sessionId, s.resumeCommand!)}
          >
            {copiedResumeId === s.sessionId ? '✓' : '⎘'}
          </button>
        )}
        <button
          type="button"
          className="popover-delete"
          data-nav-item
          title="Delete session"
          aria-label={`Delete session ${s.title}`}
          onClick={() => {
            setClearCandidates(null);
            setConfirmDeleteId(s.sessionId);
          }}
        >
          ×
        </button>
      </div>
    );
  };

  const clearFinishedAgents = async () => {
    const sessionIds = [...confirmedClearIds];
    const runSetIds = [...confirmedClearRunSetIds];
    setClearCandidates(null);
    focusHistoryTab('agents');
    if ((!sessionIds.length && !runSetIds.length) || !canClearFinished || clearingFinished) return;
    if (expandedRunSetId && runSetIds.includes(expandedRunSetId)) setExpandedRunSetId(null);
    setClearingFinished(true);
    try {
      if (onClearFinished) {
        await onClearFinished({ sessionIds, runSetIds });
      } else {
        // Run-Sets first: their child sessions go with them, and the standalone
        // list already excludes those children.
        if (runSetIds.length && onDeleteRunSets) await onDeleteRunSets(runSetIds);
        else if (runSetIds.length && onDeleteRunSet) {
          for (const batchId of runSetIds) await onDeleteRunSet(batchId);
        }
        if (sessionIds.length && onDeleteSessions) await onDeleteSessions(sessionIds);
      }
    } finally {
      setClearingFinished(false);
    }
  };

  return (
    <header className="topbar" ref={barRef}>
      <div className={`topbar-left${space === 'gemini' ? ' is-gemini' : ''}`}>
        {onSpaceChange && (
          <div className="space-switch" role="group" aria-label="Space">
            <button
              type="button"
              className={`space-switch-btn${space === 'chats' ? ' on' : ''}`}
              aria-pressed={space === 'chats'}
              onClick={() => switchSpace('chats')}
            >
              Chats
            </button>
            <button
              type="button"
              className={`space-switch-btn${space === 'gemini' ? ' on' : ''}`}
              aria-pressed={space === 'gemini'}
              aria-label={
                geminiSummary.waiting > 0
                  ? `Agents, ${geminiSummary.total} ${geminiSummary.total === 1 ? 'agent' : 'agents'}, ${geminiSummary.waiting} waiting for you`
                  : `Agents, ${geminiSummary.total} ${geminiSummary.total === 1 ? 'agent' : 'agents'}`
              }
              onClick={() => switchSpace('gemini')}
            >
              <StatusDot status={summaryStatus(geminiSummary)} />
              Agents
              {geminiSummary.total > 0 && <span className="space-switch-count">{geminiSummary.total}</span>}
              {geminiSummary.waiting > 0 && <span className="space-switch-badge">{geminiSummary.waiting}</span>}
            </button>
          </div>
        )}
        {overflow.canScrollLeft && (
          <button
            type="button"
            className="icon-btn tab-slide-btn"
            title="Scroll tabs left"
            aria-label="Scroll tabs left"
            onClick={() => slideStrip(-1)}
          >
            ‹
          </button>
        )}
        <div
          ref={stripRef}
          className={`tab-strip${dragView ? ' is-dragging' : ''}${settle ? ' is-settling' : ''}${overflow.canScrollLeft ? ' has-overflow-left' : ''}${overflow.canScrollRight ? ' has-overflow-right' : ''}`}
          role="tablist"
          aria-label="Conversation tabs"
          onKeyDown={(e) => {
            // Alt+Arrow is the global shortcut; let it bubble to the document listener.
            if (e.altKey || e.ctrlKey || e.metaKey) return;
            const focused = tabEls().indexOf(e.target as HTMLElement);
            if (e.key === 'Delete' && focused >= 0) {
              e.preventDefault();
              if (!e.repeat) closeTabAt(focused, true);
              return;
            }
            const next = tabNavIndex(visibleTabs.length, focused >= 0 ? focused : activeIndex, e.key);
            if (next === null) return;
            e.preventDefault();
            selectTabAt(next);
          }}
          onPointerDown={(e) => {
            if (e.button !== 0 || !e.isPrimary) return;
            const targetEl = e.target as Element | null;
            if (targetEl?.closest?.('.tab-close-btn')) return;
            suppressClickRef.current = false;
            const wrapEl = targetEl?.closest?.('.tab-pill-wrap') as HTMLElement | null;
            const sessionId = wrapEl?.getAttribute?.('data-session-id') || null;
            if (sessionId && visibleIdsRef.current.length >= 2) {
              dragRef.current = {
                mode: 'reorder',
                sessionId,
                startX: e.clientX,
                startScrollLeft: e.currentTarget.scrollLeft,
                startStripLeft: e.currentTarget.getBoundingClientRect?.().left ?? 0,
                dragging: false,
              };
            } else {
              dragRef.current = {
                mode: 'scroll',
                startX: e.clientX,
                startScrollLeft: e.currentTarget.scrollLeft,
                dragging: false,
              };
            }
          }}
          onPointerMove={(e) => {
            const drag = dragRef.current;
            if (!drag) return;
            // Primary button released outside the strip: stop tracking.
            if (!(e.buttons & 1)) {
              endDrag(true);
              return;
            }
            if (drag.mode === 'reorder' && drag.sessionId) {
              const strip = e.currentTarget;
              if (!drag.dragging && Math.abs(e.clientX - drag.startX) <= DRAG_THRESHOLD_PX) return;
              if (!drag.dragging) {
                // #86/#91: measure every tab once in layout coordinates (immune to any
                // mid-transition CSS transform or later auto-scroll).
                const wraps = Array.from(strip.querySelectorAll<HTMLElement>('.tab-pill-wrap[data-session-id]'));
                const fromIndex = wraps.findIndex((w) => w.getAttribute('data-session-id') === drag.sessionId);
                if (fromIndex < 0) return;
                const stripLeft = strip.getBoundingClientRect?.().left ?? 0;
                const base = stripLeft - strip.scrollLeft;
                drag.slots = wraps.map((w) => {
                  if (w.offsetParent === strip && typeof w.offsetWidth === 'number' && w.offsetWidth > 0) {
                    return { left: w.offsetLeft, right: w.offsetLeft + w.offsetWidth };
                  }
                  const r = w.getBoundingClientRect();
                  return { left: r.left - base, right: r.right - base };
                });
                drag.fromIndex = fromIndex;
                drag.dragging = true;
                suppressClickRef.current = true;
                userSlidRef.current = true;
                setSettle(null);
                strip.setPointerCapture?.(e.pointerId);
              }
              drag.lastClientX = e.clientX;
              updateReorderView(strip, drag, e.clientX);
              syncAutoScroll(strip, drag);
              return;
            }
            if (e.currentTarget.scrollWidth <= e.currentTarget.clientWidth + 1) return;
            const next = stripDragScroll(drag, e.clientX);
            if (next === null) return;
            if (!drag.dragging) {
              drag.dragging = true;
              suppressClickRef.current = true;
              userSlidRef.current = true;
              e.currentTarget.setPointerCapture?.(e.pointerId);
            }
            // Instant: a drag must follow the pointer 1:1, not chase a CSS smooth scroll.
            e.currentTarget.scrollTo?.({ left: next, behavior: 'instant' });
          }}
          onPointerUp={() => endDrag(true)}
          onPointerCancel={() => endDrag(false)}
          onLostPointerCapture={() => endDrag(true)}
          onClickCapture={(e) => {
            // A drag that crossed the threshold must never select a tab or open delete.
            if (!suppressClickRef.current) return;
            suppressClickRef.current = false;
            e.preventDefault();
            e.stopPropagation();
          }}
        >
          {visibleTabs.map((s, index) => {
            const isActive = activeSession?.sessionId === s.sessionId;
            const isBusy = runningIds.has(s.sessionId);
            const isDragging = dragView?.sessionId === s.sessionId;
            const isSettling = settle?.sessionId === s.sessionId;
            const label = formatTabLabel(s, visibleTabs);
            const marker = !isActive && !isBusy && attention?.[s.sessionId] ? ATTENTION_MARKERS[attention[s.sessionId]] : null;
            const tooltip = [s.title, s.agentId, s.modelId, marker?.label].filter(Boolean).join(' · ');
            // #86: dragged tab follows the pointer; siblings slide aside to show the drop gap.
            const tx = isDragging
              ? dragView!.offset
              : isSettling
                ? settle!.offset
                : dragView
                  ? siblingShift(index, dragView)
                  : 0;
            return (
              <div
                key={s.sessionId}
                data-session-id={s.sessionId}
                ref={isActive ? activeTabRef : undefined}
                className={`tab-pill-wrap${isActive ? ' active' : ''}${isDragging ? ' dragging' : ''}`}
                style={tx ? { transform: `translateX(${tx}px)` } : undefined}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  aria-label={meaningfulTabTitle(s) || label}
                  aria-description={marker?.label}
                  aria-keyshortcuts={onCloseTab || isDraftSessionId(s.sessionId) ? 'Delete' : undefined}
                  // Roving tabindex: Tab enters the tablist once; arrows move between tabs (#81).
                  tabIndex={isActive || (activeIndex < 0 && index === 0) ? 0 : -1}
                  ref={isActive ? activeTabButtonRef : undefined}
                  className={`tab-pill${isActive ? ' active' : ''}`}
                  title={tooltip}
                  onClick={() => onSelectSession(s.sessionId)}
                >
                  <span className={`dot ${isBusy ? 'busy' : s.agentId}`} />
                  <span className="tab-pill-label">{label}</span>
                  {marker && (
                    <span className={`tab-attention ${attention![s.sessionId]}`} role="img" aria-label={marker.label} title={marker.label}>
                      {marker.glyph}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="tab-close-btn"
                  tabIndex={-1}
                  title={isDraftSessionId(s.sessionId) ? 'Close draft' : 'Close tab'}
                  aria-label={isDraftSessionId(s.sessionId) ? 'Close draft tab' : `Close tab ${s.title}`}
                  onClick={() => closeTabAt(index)}
                >
                  ×
                </button>
              </div>
            );
          })}
        </div>
        {overflow.canScrollRight && (
          <button
            type="button"
            className="icon-btn tab-slide-btn"
            title="Scroll tabs right"
            aria-label="Scroll tabs right"
            onClick={() => slideStrip(1)}
          >
            ›
          </button>
        )}
        <button
          type="button"
          className="icon-btn tab-add-btn"
          ref={addTabRef}
          title="New session"
          aria-label="New session"
          onClick={onNewSession}
        >
          +
        </button>
      </div>

      <div className="topbar-right">
        {changes && <ChangesDrawer {...changes} />}
        <div className="popover-anchor">
          <button
            type="button"
            className="icon-btn history-trigger"
            {...sessionsMenu.triggerProps}
            onClick={() => {
              const next = openMenu === 'sessions' ? null : 'sessions';
              if (next === 'sessions') {
                onRefreshRuns?.();
                setHistoryTab(defaultHistoryTab(space));
                setClearCandidates(null);
              }
              setOpenMenu(next);
            }}
            title="History"
            aria-label="All workspace sessions"
          >
            <span className="history-glyph" aria-hidden="true">◷</span>
            <span className="history-label">History</span>
            <span className="chevron" aria-hidden="true">▾</span>
          </button>
          <span className="history-tooltip" aria-hidden="true">History</span>

          {openMenu === 'sessions' && (
            <div
              className="popover right history-popover"
              {...sessionsMenu.menuProps}
              onKeyDown={(e) => {
                if (e.key === 'Escape' && clearCandidates) {
                  e.preventDefault();
                  e.stopPropagation();
                  setClearCandidates(null);
                  focusHistoryTab('agents');
                  return;
                }
                sessionsMenu.menuProps.onKeyDown?.(e);
              }}
              aria-label="Sessions"
              onBlur={(e) => {
                if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget) &&
                    e.relatedTarget !== sessionsMenu.triggerRef.current) setOpenMenu(null);
              }}
            >
              <div className="history-popover-header">
              <input
                type="search"
                className="popover-search"
                aria-label="Search sessions"
                placeholder="Search sessions"
                value={historyQuery}
                onChange={(e) => {
                  setConfirmDeleteId(null);
                  setClearCandidates(null);
                  setHistoryQuery(e.currentTarget.value);
                }}
              />
              {/* #186: compact segmented Chats | Agents switch, matching the topbar space switch. */}
              <div
                className="space-switch history-tabs"
                ref={historyTabsRef}
                role="tablist"
                aria-label="History sections"
                onKeyDown={(e) => {
                  if (e.altKey || e.ctrlKey || e.metaKey) return;
                  const tabs = Array.from(e.currentTarget.querySelectorAll?.('[role="tab"]') ?? []);
                  const current = tabs.indexOf(e.target as HTMLElement);
                  const next = tabNavIndex(2, current >= 0 ? current : historyTab === 'agents' ? 1 : 0, e.key);
                  if (next === null) return;
                  e.preventDefault();
                  e.stopPropagation?.();
                  switchHistoryTab(next === 1 ? 'agents' : 'chats');
                  (tabs[next] as HTMLElement | undefined)?.focus?.({ preventScroll: true });
                }}
              >
                <button
                  type="button"
                  role="tab"
                  id="history-tab-chats"
                  aria-selected={historyTab === 'chats'}
                  aria-controls="history-panel-chats"
                  tabIndex={historyTab === 'chats' ? 0 : -1}
                  className={`space-switch-btn history-tab-btn${historyTab === 'chats' ? ' on' : ''}`}
                  onClick={() => switchHistoryTab('chats')}
                >
                  Chats
                  <span className="history-tab-count">{historyCounts.chats}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  id="history-tab-agents"
                  aria-selected={historyTab === 'agents'}
                  aria-controls="history-panel-agents"
                  tabIndex={historyTab === 'agents' ? 0 : -1}
                  className={`space-switch-btn history-tab-btn${historyTab === 'agents' ? ' on' : ''}`}
                  aria-label={
                    agentWaitingCount > 0
                      ? `Agents, ${historyCounts.agents} matching, ${agentWaitingCount} waiting for you`
                      : agentRunningCount > 0
                        ? `Agents, ${historyCounts.agents} matching, ${agentRunningCount} active`
                        : `Agents, ${historyCounts.agents} matching`
                  }
                  onClick={() => switchHistoryTab('agents')}
                >
                  {agentDotStatus && <StatusDot status={agentDotStatus} />}
                  Agents
                  <span className="history-tab-count">{historyCounts.agents}</span>
                </button>
              </div>
              </div>
              {crossHintTarget && (
                <button
                  type="button"
                  className="history-cross-tab-hint"
                  data-nav-item
                  onClick={() => {
                    switchHistoryTab(crossHintTarget);
                    focusHistoryTab(crossHintTarget);
                  }}
                >
                  {(() => {
                    const count = crossHintTarget === 'agents' ? historyCounts.agents : historyCounts.chats;
                    const noun = crossHintTarget === 'agents' ? (count === 1 ? 'agent' : 'agents') : (count === 1 ? 'chat' : 'chats');
                    return `Show ${count} matching ${noun}`;
                  })()}
                </button>
              )}
              {historyTab === 'chats' ? (
                <div role="tabpanel" id="history-panel-chats" aria-labelledby="history-tab-chats">
                  {/* #186: chat-owned standalone runs only — no Run-Sets or agent runs in Chats. */}
                  {chatRuns.length > 0 && (
                    <RunsInbox
                      runSets={[]}
                      runs={chatRuns}
                      query={historyQuery}
                      workspaceName={wsName}
                      expandedId={expandedRunSetId}
                      onToggle={(batchId) => setExpandedRunSetId((current) => (current === batchId ? null : batchId))}
                      onJump={(sessionId) => {
                        onSelectSession(sessionId);
                        setExpandedRunSetId(null);
                        setOpenMenu(null);
                      }}
                      onDeleteSession={(sessionId) => onDeleteSession(sessionId)}
                    />
                  )}
                  <section aria-label="Open tabs">
                    {(openChatTabs.length === 0 || dedupedOpenChatTabs.length > 0) && (
                      <div className="popover-heading">Open tabs</div>
                    )}
                    {openChatTabs.length === 0 && (
                      <div className="popover-heading">{historyQuery.trim() ? 'No matching open tabs' : 'No open tabs'}</div>
                    )}
                    {dedupedOpenChatTabs.map((s) => {
                      if (isDraftSessionId(s.sessionId)) {
                        return (
                          <button
                            key={s.sessionId}
                            type="button"
                            className="popover-item history-tab-result"
                            data-nav-item
                            aria-current={activeSession?.sessionId === s.sessionId ? 'true' : undefined}
                            onClick={() => {
                              onSelectSession(s.sessionId);
                              setOpenMenu(null);
                            }}
                          >
                            {openTabTitle(s)}
                          </button>
                        );
                      }
                      // #153: open real sessions use the same rich row as the
                      // Sessions list since they no longer also appear there.
                      return renderHistoryRow(s, openTabTitle(s));
                    })}
                  </section>
                  {(matchingChatSessions.length === 0 || dedupedChatSessions.length > 0) && (
                    <div className="popover-heading">Sessions in {wsName}</div>
                  )}
                  {matchingChatSessions.length === 0 ? (
                    <div className="popover-heading">{historyQuery.trim() ? 'No matching saved sessions' : 'No saved sessions yet'}</div>
                  ) : (
                    dedupedChatSessions.map((s) => renderHistoryRow(s, meaningfulTabTitle(s) || formatTabLabel(s, sessions)))
                  )}
                </div>
              ) : (
                <div role="tabpanel" id="history-panel-agents" aria-labelledby="history-tab-agents">
                  <RunsInbox
                    runSets={runSets}
                    runs={agentRuns}
                    availableSessionIds={sessionsById}
                    query={historyQuery}
                    workspaceName={wsName}
                    expandedId={expandedRunSetId}
                    onToggle={(batchId) => setExpandedRunSetId((current) => (current === batchId ? null : batchId))}
                    onJump={(sessionId) => {
                      onSelectSession(sessionId);
                      setExpandedRunSetId(null);
                      setOpenMenu(null);
                    }}
                    onDeleteSession={(sessionId) => onDeleteSession(sessionId)}
                    onDeleteRunSet={onDeleteRunSet ? (batchId) => {
                      if (expandedRunSetId === batchId) setExpandedRunSetId(null);
                      return onDeleteRunSet(batchId);
                    } : undefined}
                  />
                  <div className="popover-heading history-agents-heading">
                    <span>Agents in {wsName}</span>
                    {canClearFinished && (clearingFinished || (clearFinishedCount > 0 && !clearCandidates && (!historyQuery.trim() || matchingAgentSessions.length > 0 || matchingRunSets.length > 0 || agentRuns.length > 0))) && (
                      <button
                        type="button"
                        className="history-clear-btn"
                        data-nav-item
                        title="Permanently delete finished agent sessions and Run-Sets in this workspace"
                        disabled={clearingFinished}
                        onClick={() => {
                          setConfirmDeleteId(null);
                          setClearCandidates({ sessionIds: standaloneFinishedClearIds, runSetIds: finishedClearRunSetIds });
                        }}
                      >
                        {clearingFinished ? 'Clearing…' : 'Clear finished'}
                      </button>
                    )}
                  </div>
                  {clearCandidates && (
                    <div className="history-clear-confirm" role="group" aria-label="Confirm clear finished agents">
                      <span>{confirmedClearCount ? `Clear ${confirmedClearCount} finished?` : 'No selected items are still eligible.'}</span>
                      <button
                        type="button"
                        className="popover-delete-confirm"
                        data-nav-item
                        title="Confirm clear finished agents"
                        disabled={!confirmedClearCount}
                        onClick={clearFinishedAgents}
                      >
                        Clear finished
                      </button>
                      <button
                        type="button"
                        className="popover-delete-cancel"
                        data-nav-item
                        ref={cancelClearRef}
                        title="Cancel clear finished"
                        onClick={() => {
                          setClearCandidates(null);
                          focusHistoryTab('agents');
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                  {matchingAgentSessions.length === 0 ? (
                    <div className="popover-heading">{historyQuery.trim() ? 'No matching agents' : 'No agents yet'}</div>
                  ) : (
                    dedupedAgentSessions.map((s) => renderHistoryRow(s, meaningfulTabTitle(s) || formatTabLabel(s, sessions)))
                  )}
                </div>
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
            <span className="ws-chip-name">
              <span className="ws-chip-head">{chipName.head}</span>
              {chipName.tail && <span className="ws-chip-tail">{chipName.tail}</span>}
            </span>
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

              {onToggleWidgets && (
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={Boolean(widgetsEnabled)}
                  data-nav-item
                  className="popover-item"
                  onClick={() => {
                    onToggleWidgets(!widgetsEnabled);
                    closeWorkspaceAfterSelect();
                  }}
                >
                  <span className="popover-item-title">Generative UI widgets</span>
                  <span className="popover-item-sub">{widgetsEnabled ? 'On' : 'Off'}</span>
                </button>
              )}

              {workspace.recentWorkspaces.length > 1 && (
                <>
                  <div className="popover-heading">Recent workspaces</div>
                  {workspace.recentWorkspaces.slice(0, 6).map((p) => {
                    const isActiveHook = Boolean(workspace.hookCwd && p === workspace.hookCwd);
                    return (
                      <button
                        key={p}
                        type="button"
                        data-nav-item
                        data-active={p === workspace.cwd ? 'true' : undefined}
                        className={`popover-item ${p === workspace.cwd ? 'active' : ''}`}
                        onClick={() => {
                          if (isActiveHook) {
                            onFollowActiveWorkspace();
                          } else {
                            (onSwitchWorkspace || onPinWorkspace)(p);
                          }
                          closeWorkspaceAfterSelect();
                        }}
                      >
                        <span className="popover-item-title">{basename(p)}</span>
                        <span className="popover-item-sub">{isActiveHook ? 'active' : p.slice(-22)}</span>
                      </button>
                    );
                  })}
                </>
              )}

              {(onApplyPreset || onSavePreset) && (
                <>
                  <div className="popover-heading">Workspace presets</div>
                  {presets.length === 0 && <div className="popover-heading">No presets saved yet</div>}
                  {presets.map((p) => {
                    const agent = agents.find((a) => a.id === p.agentId);
                    const unavailable = Boolean(agent && agent.status !== 'available') || (agents.length > 0 && !agent);
                    // #152: show the model's display name when the agent's
                    // capabilities are known; fall back to the id tail.
                    const presetModel = p.modelId
                      ? agent?.capabilities?.models?.find((m) => m.id === p.modelId)
                      : undefined;
                    const label = [
                      agent?.name || p.agentId,
                      presetModel?.name || (p.modelId ? p.modelId.split('/').pop() : null),
                      p.effortValue || null,
                      p.modeId,
                    ]
                      .filter(Boolean)
                      .join(' · ');
                    return (
                      <div key={p.name} className={`popover-item popover-row preset-row${unavailable ? ' preset-unavailable' : ''}`}>
                        <button
                          type="button"
                          data-nav-item
                          className="popover-item-hit"
                          disabled={unavailable || !onApplyPreset}
                          title={unavailable ? `Agent "${agent?.name || p.agentId}" is unavailable` : `Start a draft with ${p.name}`}
                          onClick={() => {
                            onApplyPreset?.(p);
                            closeWorkspaceAfterSelect();
                          }}
                        >
                          <span className="popover-item-text">
                            <span className="popover-item-title">{p.name}</span>
                            <span className="popover-item-sub preset-sub">{unavailable ? `${label} · unavailable` : label}</span>
                          </span>
                        </button>
                        {onDeletePreset && (
                          <button
                            type="button"
                            className="popover-delete"
                            data-nav-item
                            title={`Remove preset ${p.name}`}
                            aria-label={`Remove preset ${p.name}`}
                            onClick={() => onDeletePreset(p.name)}
                          >
                            ×
                          </button>
                        )}
                      </div>
                    );
                  })}
                  {onSavePreset && (
                    <div className="ws-input-row">
                      <input
                        className="ws-input"
                        aria-label="Preset name"
                        placeholder="Preset name"
                        value={presetName}
                        onChange={(e) => setPresetName(e.currentTarget.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && presetName.trim()) {
                            e.preventDefault();
                            void Promise.resolve(onSavePreset(presetName.trim())).then((ok) => {
                              if (ok !== false) setPresetName('');
                            });
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="btn-subtle"
                        data-nav-item
                        disabled={!presetName.trim()}
                        title="Save the current agent, model, effort and mode for this project"
                        onClick={() => {
                          void Promise.resolve(onSavePreset(presetName.trim())).then((ok) => {
                            if (ok !== false) setPresetName('');
                          });
                        }}
                      >
                        Save current
                      </button>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>

    </header>
  );
});
