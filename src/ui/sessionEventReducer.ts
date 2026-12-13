// #80: pure reducer for `acp_poll` / SSE event batches, extracted from the
// if/else chain that used to live inline in App.tsx's applyEventBatch.
// App mirrors its refs (activeSessionRef, workspaceCwdRef, stagedDraftsRef,
// agentsRef, isStreamingRef) into an EventBatchState snapshot each render and
// applies the returned state diff; every branch below is behavior-identical to
// the pre-refactor inline mutations (streaming coalescing via
// applyTranscriptEvents, #66 staged drafts, #73 crash dedup, #76 usage meta).
import { applyTranscriptEvents } from './transcriptEvents';
import type { TranscriptEvent } from './transcriptEvents';
import { formatAgentErrorBanner } from './agentErrors';
import { sessionInScope } from './keptTabs';
import { sessionOrigin } from './geminiSpace';
import type {
  AgentCapabilities,
  AgentDescriptor,
  BackgroundRun,
  EffortConfig,
  QueueState,
  PrefsState,
  SessionRecord,
  SessionUsage,
  TabAttention,
  TranscriptItem,
  WorkspaceState,
} from './types';

/**
 * Snapshot of every piece of App state the event batch can mutate. Unchanged
 * fields keep their input references so React can bail out of re-renders.
 * (`pendingPermissions` / `backgroundRuns` are handled in App like before —
 * the reducer only owns per-event state mutations.)
 */
export interface EventBatchState {
  sessions: SessionRecord[];
  activeSession: SessionRecord | null;
  transcript: TranscriptItem[];
  agentCaps: Record<string, AgentCapabilities>;
  sessionEffortMap: Record<string, EffortConfig | null>;
  prefs: PrefsState;
  workspace: WorkspaceState;
  /** Mirrors App's workspaceCwdRef — the last accepted host workspace cwd. */
  workspaceCwd: string;
  deferredWorkspaceCwd: string | null;
  ephemeralCwd: string | null;
  composerInsert: { seq: number; text: string };
  /** Staged drop-off drafts (sessionId -> text), mirroring App's stagedDraftsRef. */
  drafts: Record<string, string>;
  /** #99: queued follow-up prompts per tab, from bootstrap and `session/queue` events. */
  queues: Record<string, QueueState>;
  /** #100: unseen done/failed/permission outcomes keyed by inactive sessionId. */
  attention: Record<string, TabAttention>;
  errorBanner: string | null;
  /** #73: agent id when the current banner came from an `agent/status` crash. */
  crashAgentId: string | null;
  agents: AgentDescriptor[];
  isStreaming: boolean;
  /** #179: live runs; `turn/step` updates their step label and `turn/completed` clears it. */
  backgroundRuns?: BackgroundRun[];
  /** #126: conversation this pane is bound to; null/absent for global views. */
  ownerConversationId?: string | null;
}

/** A raw poll/SSE response; the reducer defensively checks the events array. */
export interface EventBatch {
  events?: unknown;
}

export interface EventBatchResult {
  state: EventBatchState;
  /**
   * #55: how many non-streaming `workspace/changed` events arrived. App must
   * refreshBootstrap() so the host workspace switch is applied server-side.
   */
  resyncs: number;
}

/** #100: copy-on-write helpers so unchanged maps keep their reference. */
function withAttention(map: Record<string, TabAttention>, sessionId: string, kind: TabAttention) {
  return map[sessionId] === kind ? map : { ...map, [sessionId]: kind };
}
function withoutAttention(map: Record<string, TabAttention>, sessionId: string) {
  if (!(sessionId in map)) return map;
  const next = { ...map };
  delete next[sessionId];
  return next;
}

/**
 * Folds one event batch into the next state. Pure: never mutates the input
 * state (copy-on-write per field) and reports side effects instead of running
 * them, so it is directly unit-testable without React.
 */
export function reduceEventBatch(state: EventBatchState, batch: EventBatch): EventBatchResult {
  let resyncs = 0;
  const events: TranscriptEvent[] = Array.isArray(batch?.events) ? batch.events : [];

  // Working copy: each mutation replaces only the affected field, so untouched
  // fields keep their input references (`st.activeSession`, `st.workspaceCwd`,
  // `st.errorBanner` and `st.crashAgentId` double as the intra-batch
  // mirrors of the refs the inline handler used to update — a `session/created`
  // earlier in the same batch is visible to later events).
  const st: EventBatchState = { ...state };

  let hasTranscriptEvents = false;
  let batchErrorItem: any = null;

  for (const evt of events) {
    if ((evt.type === 'session/delta' && evt.payload?.id) || (evt.type === 'session/item' && evt.payload?.item)) {
      hasTranscriptEvents = true;
      if (evt.type === 'session/item' && evt.payload.item?.kind === 'error' && evt.payload.sessionId === st.activeSession?.sessionId) {
        batchErrorItem = evt.payload.item;
      }
    } else if (evt.type === 'session/created' && evt.payload?.session) {
      const created = evt.payload.session as SessionRecord;
      // #126: ignore sessions created in another project, and never auto-focus
      // a blank pane onto a session created for a different conversation.
      // #185: an isolated-worktree session of this repo (cwd inside the worktree,
      // repo root recorded) is local too — bootstrap lists it via worktreeRepoRoot,
      // so the live event must not drop it until reload.
      if (!st.workspace.cwd || sessionInScope(created, { cwd: st.workspace.cwd, canonicalCwd: st.workspace.canonicalCwd })) {
        st.sessions = [created, ...st.sessions.filter((s) => s.sessionId !== created.sessionId)];
        // #179: a delegated (gemini-origin) session never steals the pane; the Gemini space follows it.
        if (
          !st.activeSession &&
          sessionOrigin(created) !== 'gemini' &&
          (!st.workspace.conversationId || created.conversationId === st.workspace.conversationId)
        ) {
          st.activeSession = created;
        }
      }
    } else if (evt.type === 'session/updated' && evt.payload?.session) {
      const updated = evt.payload.session as SessionRecord;
      st.sessions = st.sessions.map((s) => (s.sessionId === updated.sessionId ? updated : s));
      if (st.activeSession?.sessionId === updated.sessionId) {
        st.activeSession = updated;
      }
    } else if (evt.type === 'session/deleted' && evt.payload?.sessionId) {
      const deletedId = evt.payload.sessionId as string;
      st.sessions = st.sessions.filter((s) => s.sessionId !== deletedId);
      st.attention = withoutAttention(st.attention, deletedId);
      // #185: a session deleted elsewhere (another pane/client) must not linger as
      // the active tab — the pane would keep showing its transcript and a send
      // would silently mint a fresh session on the server.
      if (st.activeSession?.sessionId === deletedId) {
        st.activeSession = null;
        st.transcript = [];
      }
      if (deletedId in st.drafts) {
        st.drafts = { ...st.drafts };
        delete st.drafts[deletedId];
      }
      if (st.backgroundRuns?.some((run) => run.sessionId === deletedId)) {
        st.backgroundRuns = st.backgroundRuns.filter((run) => run.sessionId !== deletedId);
      }
      if (deletedId in st.queues) {
        const nextQueues = { ...st.queues };
        delete nextQueues[deletedId];
        st.queues = nextQueues;
      }
      if (deletedId in st.sessionEffortMap) {
        const nextEffortMap = { ...st.sessionEffortMap };
        delete nextEffortMap[deletedId];
        st.sessionEffortMap = nextEffortMap;
      }
    } else if (evt.type === 'session/meta' && evt.payload) {
      if (evt.payload.agentId) {
        st.agentCaps = {
          ...st.agentCaps,
          [evt.payload.agentId]: {
            ...(st.agentCaps[evt.payload.agentId] || {}),
            ...(Array.isArray(evt.payload.models) ? { models: evt.payload.models } : {}),
            ...(Array.isArray(evt.payload.modes) ? { modes: evt.payload.modes } : {}),
            ...(Array.isArray(evt.payload.configOptions) ? { configOptions: evt.payload.configOptions } : {}),
            ...('effort' in evt.payload ? { effort: evt.payload.effort ?? null } : {}),
            ...(evt.payload.currentModeId ? { currentModeId: evt.payload.currentModeId } : {}),
            ...(evt.payload.currentModelId ? { currentModelId: evt.payload.currentModelId } : {}),
          },
        };
      }
      if (evt.payload.sessionId && 'effort' in evt.payload) {
        st.sessionEffortMap = {
          ...st.sessionEffortMap,
          [evt.payload.sessionId]: evt.payload.effort ?? null,
        };
      }
      // #76: usage meta arrives as { sessionId, usage } with no agentId, so it must
      // be handled outside the agentId gate or the composer meter would never move.
      if (typeof evt.payload.sessionId === 'string' && evt.payload.usage !== undefined) {
        const usageSessionId = evt.payload.sessionId as string;
        const usage = (
          evt.payload.usage && typeof evt.payload.usage === 'object' ? evt.payload.usage : null
        ) as SessionUsage | null;
        st.sessions = st.sessions.map((s) => (s.sessionId === usageSessionId ? { ...s, usage } : s));
        if (st.activeSession && st.activeSession.sessionId === usageSessionId) {
          st.activeSession = { ...st.activeSession, usage };
        }
      }
    } else if (evt.type === 'session/draft' && evt.payload?.sessionId && typeof evt.payload.text === 'string') {
      // #66: passive drop-off fills the composer of the targeted tab.
      const draftSessionId = evt.payload.sessionId as string;
      const draftText = evt.payload.text as string;
      if (draftSessionId === st.activeSession?.sessionId) {
        st.composerInsert = { seq: st.composerInsert.seq + 1, text: draftText };
        const nextDrafts = { ...st.drafts };
        delete nextDrafts[draftSessionId];
        st.drafts = nextDrafts;
      } else {
        st.drafts = { ...st.drafts, [draftSessionId]: draftText };
      }
    } else if (evt.type === 'turn/started' && typeof evt.payload?.sessionId === 'string') {
      // #100: a new turn supersedes the previous unseen outcome.
      st.attention = withoutAttention(st.attention, evt.payload.sessionId);
    } else if (evt.type === 'turn/step' && typeof evt.payload?.sessionId === 'string' && st.backgroundRuns) {
      // #179: live step label for the Gemini space; ignored once the run is gone.
      const { sessionId: stepSessionId, turnId: stepTurnId } = evt.payload as { sessionId: string; turnId?: string };
      const step = typeof evt.payload.step === 'string' && evt.payload.step ? evt.payload.step : null;
      const idx = st.backgroundRuns.findIndex(
        (r) => r.sessionId === stepSessionId && (!stepTurnId || r.turnId === stepTurnId) && (r.step ?? null) !== step,
      );
      if (idx >= 0) {
        st.backgroundRuns = st.backgroundRuns.map((r, i) => (i === idx ? { ...r, step } : r));
      }
    } else if (evt.type === 'turn/completed' && typeof evt.payload?.sessionId === 'string') {
      // #179: a finished turn has no live step any more.
      if (st.backgroundRuns?.some((r) => r.sessionId === evt.payload.sessionId && r.step)) {
        st.backgroundRuns = st.backgroundRuns.map((r) => (r.sessionId === evt.payload.sessionId ? { ...r, step: null } : r));
      }
      // #100: record how a background tab ended; the focused tab already shows its transcript.
      const sid = evt.payload.sessionId as string;
      const status = evt.payload.status as string | undefined;
      const kind: TabAttention | null =
        status === 'completed'
          ? 'done'
          : status === 'error' || status === 'server_exited'
            ? 'failed'
            : status === 'needs_permission'
              ? 'permission'
              : null; // a user Stop (cancelled) is not news
      st.attention = kind ? withAttention(st.attention, sid, kind) : withoutAttention(st.attention, sid);
    } else if (evt.type === 'permission/requested' && typeof evt.payload?.sessionId === 'string') {
      st.attention = withAttention(st.attention, evt.payload.sessionId, 'permission');
    } else if (evt.type === 'permission/resolved' && typeof evt.payload?.sessionId === 'string') {
      if (st.attention[evt.payload.sessionId] === 'permission') {
        st.attention = withoutAttention(st.attention, evt.payload.sessionId);
      }
    } else if (evt.type === 'session/queue' && typeof evt.payload?.sessionId === 'string') {
      // #99: the server owns queue state; mirror count/paused/previews per tab.
      const queueSessionId = evt.payload.sessionId as string;
      const count = Number(evt.payload.count) || 0;
      const nextQueues = { ...st.queues };
      if (count > 0) {
        nextQueues[queueSessionId] = {
          count,
          paused: Boolean(evt.payload.paused),
          previews: Array.isArray(evt.payload.previews) ? evt.payload.previews.map(String) : [],
        };
      } else {
        delete nextQueues[queueSessionId];
      }
      st.queues = nextQueues;
    } else if (evt.type === 'agent/commands' && evt.payload?.agentId) {
      st.agentCaps = {
        ...st.agentCaps,
        [evt.payload.agentId]: {
          ...(st.agentCaps[evt.payload.agentId] || {}),
          commands: evt.payload.commands || [],
        },
      };
    } else if (evt.type === 'prefs/updated' && evt.payload?.prefs) {
      st.prefs = evt.payload.prefs;
    } else if (evt.type === 'agent/status' && evt.payload?.state === 'error') {
      // #73: the transcript's terminal error row is the single crash surface; the
      // top banner only appears when the transcript does not already end with it.
      const lastItem = state.transcript[state.transcript.length - 1];
      if (!(st.activeSession && lastItem?.kind === 'error')) {
        st.errorBanner = formatAgentErrorBanner(evt.payload, state.agents);
        st.crashAgentId = evt.payload.agentId || null;
      }
    } else if (
      (evt.type === 'workspace/hook' || evt.type === 'workspace/changed') &&
      evt.payload?.targetConversationId !== undefined &&
      (evt.payload.targetConversationId ?? null) !== (state.ownerConversationId ?? null)
    ) {
      // #126: addressed to another pane scope (another conversation or the
      // global view); applying it would pull this pane to that workspace.
    } else if (evt.type === 'workspace/hook' && evt.payload?.workspace) {
      // #123: while pinned, refresh workspace metadata (hookCwd) so StatusStrip
      // can offer a 1-click Follow action without pulling the user off the pin.
      st.workspace = evt.payload.workspace as WorkspaceState;
    } else if (evt.type === 'workspace/changed' && evt.payload?.workspace) {
      const nextWs = evt.payload.workspace as WorkspaceState;
      const isDifferentCwd =
        typeof evt.payload.cwdChanged === 'boolean'
          ? evt.payload.cwdChanged
          : Boolean(st.workspaceCwd && nextWs.cwd && nextWs.cwd !== st.workspaceCwd);
      if (state.isStreaming) {
        if (isDifferentCwd) {
          st.deferredWorkspaceCwd = nextWs.cwd;
        } else {
          // Same project, different conversation: no redundant Switch banner.
          st.deferredWorkspaceCwd = null;
        }
      } else {
        st.ephemeralCwd = null;
        st.workspaceCwd = nextWs.cwd || '';
        st.workspace = nextWs;
        st.deferredWorkspaceCwd = null;
        // #125: drop the previous scope's active tab now; the resync bootstrap is
        // async, and until it resolves the old session would read as active in
        // (and be kept by) the new conversation's tab strip.
        if (st.activeSession && !sessionInScope(st.activeSession, nextWs)) {
          st.activeSession = null;
          st.transcript = [];
        }
        resyncs += 1;
      }
    }
  }
  // #100: the focused tab never carries a marker (events racing a tab switch included).
  if (st.activeSession) st.attention = withoutAttention(st.attention, st.activeSession.sessionId);
  // #73: an inline terminal error for the active session supersedes a crash
  // banner raised moments earlier (same batch or a previous one).
  if (batchErrorItem && st.crashAgentId) {
    st.errorBanner = null;
    st.crashAgentId = null;
  }
  if (hasTranscriptEvents) {
    st.transcript = applyTranscriptEvents(st.transcript, events, st.activeSession?.sessionId || null);
  }

  return { state: st, resyncs };
}
