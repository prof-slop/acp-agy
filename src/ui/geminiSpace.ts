import type { BackgroundRun, SessionRecord } from './types';

/** #179: pure selection / status / follow logic for the Gemini space. */

export type Origin = 'user' | 'gemini';
export type AgentStatus = 'waiting' | 'running' | 'done' | 'failed' | 'stopped' | 'idle';

export interface AgentRow {
  sessionId: string;
  agentId: string;
  title: string;
  status: AgentStatus;
  step: string;
  startedAt: number;
  elapsedMs: number;
}

interface StatusCtx {
  runs: BackgroundRun[];
  waitingSessionIds: Set<string> | string[];
}

export function sessionOrigin(s: SessionRecord): Origin {
  if (s.origin === 'user' || s.origin === 'gemini') return s.origin;
  return s.lastSource === 'gemini' ? 'gemini' : 'user';
}

export function selectChatSessions(sessions: SessionRecord[]): SessionRecord[] {
  return sessions.filter((s) => sessionOrigin(s) === 'user');
}

/**
 * #186: History separates user chats from agentic sessions. Agentic means a
 * Gemini-delegated session (`sessionOrigin(s) === 'gemini'`) or a headless run
 * (`source === 'headless'`). Headless records carry origin 'user' server-side,
 * so they can be chat tabs; History still classifies them as agents (and the
 * Agents list includes them even while tabbed, so an open tab is never orphaned).
 */
export type HistoryTab = 'chats' | 'agents';

export function isAgenticHistorySession(s: SessionRecord): boolean {
  return sessionOrigin(s) === 'gemini' || s.source === 'headless';
}

export interface HistoryPartition {
  chats: SessionRecord[];
  agents: SessionRecord[];
}

/** Partition History sessions; `matches` optionally pre-filters (e.g. the search query). */
export function partitionHistorySessions(
  sessions: SessionRecord[],
  matches?: (s: SessionRecord) => boolean,
): HistoryPartition {
  const chats: SessionRecord[] = [];
  const agents: SessionRecord[] = [];
  for (const s of sessions || []) {
    if (matches && !matches(s)) continue;
    (isAgenticHistorySession(s) ? agents : chats).push(s);
  }
  return { chats, agents };
}

/** #186: History opens on Agents from the Agents space, else on Chats. */
export function defaultHistoryTab(space: string | null | undefined): HistoryTab {
  return space === 'gemini' ? 'agents' : 'chats';
}

/** #186: the other tab to offer while searching when the active tab has no matches. */
export function crossTabHintTarget(
  active: HistoryTab,
  counts: { chats: number; agents: number },
  query: string,
): HistoryTab | null {
  if (!String(query || '').trim()) return null;
  if (active === 'chats') return counts.chats === 0 && counts.agents > 0 ? 'agents' : null;
  return counts.agents === 0 && counts.chats > 0 ? 'chats' : null;
}

export interface FinishedAgentContext {
  runningIds?: Iterable<string> | null;
  waitingSessionIds?: Iterable<string> | null;
  /** Standalone run activity (`RunActivity`); live statuses block clearing. */
  runs?: Array<{ sessionId: string; status?: string; pendingPermission?: unknown }> | null;
  backgroundRuns?: Array<{ sessionId: string }> | null;
  queues?: Record<string, { count: number }>;
}

function idSetOf(ids: Iterable<string> | null | undefined): Set<string> {
  return ids instanceof Set ? ids : new Set(ids || []);
}

function runBlocksClearing(run: { status?: string; pendingPermission?: unknown }): boolean {
  if (run.pendingPermission) return true;
  switch (String(run.status || '').toLowerCase()) {
    case 'running':
    case 'queued':
    case 'pending':
    case 'needs_permission':
    case 'needs_approval':
    case 'blocked':
      return true;
    default:
      return false;
  }
}

/**
 * #186: an agent session is safely "finished" for Clear-finished only when it is
 * agentic and neither running (background run / live run activity) nor waiting
 * for permission/elicitation. Idle/staged agents count as finished.
 */
export function isFinishedAgentSession(s: SessionRecord, ctx: FinishedAgentContext = {}): boolean {
  if (!isAgenticHistorySession(s) || s.pendingTurn || ctx.queues?.[s.sessionId]?.count) return false;
  if (idSetOf(ctx.waitingSessionIds).has(s.sessionId)) return false;
  if (idSetOf(ctx.runningIds).has(s.sessionId)) return false;
  if ((ctx.backgroundRuns || []).some((r) => r.sessionId === s.sessionId)) return false;
  if ((ctx.runs || []).some((r) => r.sessionId === s.sessionId && runBlocksClearing(r))) return false;
  return true;
}

export function finishedAgentSessionIds(sessions: SessionRecord[], ctx: FinishedAgentContext = {}): string[] {
  return sessions.filter((s) => isFinishedAgentSession(s, ctx)).map((s) => s.sessionId);
}

/**
 * #187: a Run-Set is safely "finished" for Clear-finished only when it is
 * terminal (not running / needs_permission / queued) and none of its child
 * tasks is running, queued, or awaiting approval (and no child session is
 * live/waiting/queued per the shared live signals).
 */
export interface FinishedRunSetContext {
  runningIds?: Iterable<string> | null;
  waitingSessionIds?: Iterable<string> | null;
  backgroundRuns?: Array<{ sessionId: string }> | null;
  queues?: Record<string, { count: number }>;
}

const RUN_SET_ACTIVE_STATUSES = new Set(['running', 'queued', 'pending']);
const RUN_SET_WAITING_STATUSES = new Set(['needs_permission', 'needs_approval', 'blocked']);
const RUN_SET_TERMINAL_STATUSES = new Set(['completed', 'partial_error', 'error', 'server_exited', 'finished', 'failed']);

export function isFinishedRunSet(
  runSet: {
    batchId?: string;
    status?: string;
    terminal?: boolean;
    tasks?: Array<{ sessionId?: string | null; status?: string; pendingPermission?: unknown }> | null;
  } | null | undefined,
  ctx: FinishedRunSetContext = {},
): boolean {
  if (!runSet?.batchId) return false;
  const status = String(runSet.status || '').toLowerCase();
  if (RUN_SET_ACTIVE_STATUSES.has(status) || RUN_SET_WAITING_STATUSES.has(status)) return false;
  const waiting = idSetOf(ctx.waitingSessionIds);
  const running = idSetOf(ctx.runningIds);
  const backgroundIds = new Set((ctx.backgroundRuns || []).map((r) => r.sessionId));
  for (const task of runSet.tasks || []) {
    const taskStatus = String(task?.status || '').toLowerCase();
    if (task?.pendingPermission || RUN_SET_WAITING_STATUSES.has(taskStatus) || RUN_SET_ACTIVE_STATUSES.has(taskStatus)) {
      return false;
    }
    const sid = task?.sessionId || null;
    if (sid && (waiting.has(sid) || running.has(sid) || backgroundIds.has(sid) || ctx.queues?.[sid]?.count)) return false;
  }
  return runSet.terminal === true || RUN_SET_TERMINAL_STATUSES.has(status);
}

export function finishedRunSetIds(
  runSets: Array<Parameters<typeof isFinishedRunSet>[0]> | null | undefined,
  ctx: FinishedRunSetContext = {},
): string[] {
  return (runSets || []).filter((rs) => isFinishedRunSet(rs, ctx)).map((rs) => rs!.batchId!);
}

export function selectGeminiSessions(
  sessions: SessionRecord[],
  opts: { conversationId?: string | null; clearedIds?: Iterable<string> | null } = {},
): SessionRecord[] {
  const cleared = new Set(opts.clearedIds ?? []);
  const cid = typeof opts.conversationId === 'string' && opts.conversationId ? opts.conversationId : null;
  return sessions.filter(
    (s) =>
      sessionOrigin(s) === 'gemini' &&
      !cleared.has(s.sessionId) &&
      (cid === null || s.conversationId === cid),
  );
}

function isWaiting(ids: Set<string> | string[], id: string): boolean {
  return Array.isArray(ids) ? ids.includes(id) : ids.has(id);
}

export function agentStatus(session: SessionRecord, ctx: StatusCtx): AgentStatus {
  if (isWaiting(ctx.waitingSessionIds, session.sessionId)) return 'waiting';
  if (ctx.runs.some((r) => r.sessionId === session.sessionId)) return 'running';
  switch (session.lastTurn?.status) {
    case 'done':
      return 'done';
    case 'failed':
      return 'failed';
    case 'cancelled':
      return 'stopped';
    default:
      return 'idle';
  }
}

function stepFor(status: AgentStatus, run: BackgroundRun | undefined, session: SessionRecord): string {
  switch (status) {
    case 'waiting':
      return 'Needs approval';
    case 'running':
      return run?.step || 'Working';
    case 'done': {
      const n = session.lastTurn?.filesEdited ?? 0;
      return n > 0 ? `Done · ${n} ${n === 1 ? 'file' : 'files'} edited` : 'Done';
    }
    case 'failed':
      return 'Failed';
    case 'stopped':
      return 'Stopped';
    default:
      return 'Idle';
  }
}

const GROUP: Record<AgentStatus, number> = {
  waiting: 0,
  running: 1,
  done: 2,
  failed: 2,
  stopped: 2,
  idle: 2,
};

export function buildAgentRows(
  sessions: SessionRecord[],
  ctx: StatusCtx & { now: number },
): AgentRow[] {
  const rows = sessions.map((s) => {
    const run = ctx.runs.find((r) => r.sessionId === s.sessionId);
    const status = agentStatus(s, ctx);
    const live = status === 'running' || status === 'waiting';
    const startedAt = run?.startedAt ?? s.lastTurn?.startedAt ?? s.createdAt;
    const end = live ? ctx.now : (s.lastTurn?.endedAt ?? ctx.now);
    return {
      sessionId: s.sessionId,
      agentId: s.agentId,
      title: s.title || run?.title || s.agentId,
      status,
      step: stepFor(status, run, s),
      startedAt,
      elapsedMs: Math.max(0, end - startedAt),
    };
  });
  return rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) => GROUP[a.r.status] - GROUP[b.r.status] || b.r.startedAt - a.r.startedAt || a.i - b.i)
    .map((x) => x.r);
}

export function formatElapsed(ms: number): string {
  const sec = Math.floor(Math.max(0, ms) / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h`;
}

export function spaceSummary(rows: AgentRow[]) {
  return {
    total: rows.length,
    running: rows.filter((r) => r.status === 'running').length,
    waiting: rows.filter((r) => r.status === 'waiting').length,
    failed: rows.filter((r) => r.status === 'failed').length,
    done: rows.filter((r) => r.status === 'done').length,
  };
}

/**
 * #185: which cleared (dismissed) agents must stay hidden. A cleared agent comes
 * back when it is live again, or when a turn started after the dismissal baseline
 * (its `lastTurn.startedAt` moved past the snapshot taken at dismiss time) — the
 * second case covers fast turns and reloads that never render the live window.
 * Legacy cleared entries without a baseline only revive via the live path.
 */
export function hiddenClearedIds(
  clearedIds: Iterable<string>,
  ctx: { sessions: SessionRecord[]; liveSessionIds: Iterable<string>; clearedAt?: Record<string, number> | null },
): string[] {
  const live = ctx.liveSessionIds instanceof Set ? ctx.liveSessionIds : new Set(ctx.liveSessionIds);
  const byId = new Map(ctx.sessions.map((s) => [s.sessionId, s]));
  const out: string[] = [];
  for (const id of clearedIds) {
    if (live.has(id)) continue;
    const base = ctx.clearedAt?.[id];
    if (base === undefined) {
      out.push(id);
      continue;
    }
    const startedAt = byId.get(id)?.lastTurn?.startedAt ?? 0;
    if (!(startedAt > base)) out.push(id);
  }
  return out;
}

/** #185: index chip/row arrow navigation moves to (wraps, like the Chats tab strip). */
export function agentKeyboardIndex(count: number, current: number, key: string): number | null {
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

export function nextFollowTarget(
  rows: AgentRow[],
  currentId: string | null,
  follow: boolean,
): string | null {
  const current = currentId ? rows.find((r) => r.sessionId === currentId) : undefined;
  if (!follow) return current ? currentId : (rows[0]?.sessionId ?? null);
  const waiting = rows.find((r) => r.status === 'waiting');
  if (waiting) return waiting.sessionId;
  if (current?.status === 'running') return current.sessionId;
  const running = rows
    .filter((r) => r.status === 'running')
    .sort((a, b) => b.startedAt - a.startedAt)[0];
  if (running) return running.sessionId;
  if (current) return current.sessionId;
  return rows[0]?.sessionId ?? null;
}

/** A 560px host pane leaves the app ~558px inside its border, so the cutoff sits a little below 560. */
export const WIDE_LAYOUT_MIN_WIDTH = 540;

export function shouldWideLayout(paneWidth: number): boolean {
  return paneWidth >= WIDE_LAYOUT_MIN_WIDTH;
}

export function isFinishedStatus(status: AgentStatus): boolean {
  return status !== 'running' && status !== 'waiting';
}

/** Aggregate state shown by the dot on the Chats | Gemini switch. */
export function summaryStatus(summary: { total: number; running: number; waiting: number; failed?: number; done?: number }): AgentStatus | 'none' {
  if (summary.waiting > 0) return 'waiting';
  if (summary.running > 0) return 'running';
  if ((summary.failed ?? 0) > 0) return 'failed';
  // #185: summaries without a done count (legacy callers) keep the old read;
  // a real summary with zero done agents is idle (e.g. only staged sessions).
  const done = summary.done ?? (summary.total > 0 ? 1 : 0);
  if (done > 0) return 'done';
  return summary.total > 0 ? 'idle' : 'none';
}
