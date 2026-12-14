import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { buildStarterChips } from './starterChips';
import { useApp, useHostStyles } from '@modelcontextprotocol/ext-apps/react';
import { ResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { TopBar, selectVisibleTabs, type TabCloseOptions } from './components/TopBar';
import { StatusStrip } from './components/StatusStrip';
import { GeminiSpace } from './components/GeminiSpace';
import { Transcript } from './components/Transcript';
import { PermissionBanner } from './components/PermissionBanner';
import { ElicitationBanner } from './components/ElicitationBanner';
import { runStatus } from './toolFormat';
import { Composer } from './components/Composer';
import { draftCreateArgs, draftEffort, draftWithAgent, isDraftSessionId, newDraftTab } from './draftTab';
import { reduceEventBatch } from './sessionEventReducer';
import { forgetKeptTab, keptTabScope, sessionInScope, trackKeptTabs } from './keptTabs';
import type { KeptTabs } from './keptTabs';
import { addClosedTab, loadClosedTabs, reopenClosedTab, saveClosedTabs } from './closedTabs';
import {
  buildAgentRows,
  type AgentRow,
  finishedAgentSessionIds,
  finishedRunSetIds,
  hiddenClearedIds,
  isFinishedStatus,
  nextFollowTarget,
  selectChatSessions,
  selectGeminiSessions,
  sessionOrigin,
  shouldWideLayout,
  spaceSummary,
} from './geminiSpace';
import {
  addClearedAgents,
  dropClearedAt,
  loadClearedAgents,
  loadClearedAt,
  loadSpace,
  saveClearedAgents,
  saveClearedAt,
  saveSpace,
} from './geminiSpacePrefs';
import type { Space } from './geminiSpacePrefs';
import type { EventBatchState } from './sessionEventReducer';
import { normalizeModelId } from './modelSpec';
export { formatAgentErrorBanner } from './agentErrors';
import type {
  AgentCapabilities,
  AgentDescriptor,
  BackgroundRun,
  BootstrapPayload,
  ComposerDraft,
  EffortConfig,
  ElicitationResponse,
  PendingElicitation,
  PendingPermission,
  PrefsState,
  QueueMutationResult,
  QueueState,
  QueuedPrompt,
  RunSetListPayload,
  ReviewSourceLink,
  SessionRecord,
  SlashCommand,
  TabAttention,
  TranscriptItem,
  WorkspacePreset,
  WorkspaceState,
} from './types';
import { LOCAL_WIDGET_COMMANDS, formatPromptWithWidgetContext, parseLocalWidgetCommand } from './widgetCommands';
import { ReviewLinkBar } from './components/ReviewLinkBar';
import { keepIfEqual } from './stableState';
import { WidgetOverlay, parseWidgetBridgeMessage } from './components/WidgetRow';

/** Returns a function with constant identity that always calls the latest `fn`. */
function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}

/** #199: keeps the previous reference while `value` holds the same data, so memoized children can bail out. */
function useStableValue<T>(value: T): T {
  const ref = useRef(value);
  ref.current = keepIfEqual(ref.current, value);
  return ref.current;
}

function toFileUri(filePath: string, cwd: string): string {
  const cleaned = filePath.trim();
  const abs = cleaned.startsWith('/') ? cleaned : `${cwd.replace(/\/+$/, '')}/${cleaned.replace(/^\.\//, '')}`;
  const encoded = abs
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `file://${encoded}`;
}

function basename(p: string): string {
  const cleaned = p.replace(/\/+$/, '');
  const parts = cleaned.split('/');
  return parts[parts.length - 1] || cleaned || '/';
}

/** #157: derive the widget-viewer theme payload from a host context object. */
function widgetThemeFromHostContext(ctx: unknown): { theme: 'light' | 'dark'; variables: Record<string, string> } {
  const record = ctx && typeof ctx === 'object' ? (ctx as Record<string, unknown>) : {};
  const theme = record.theme === 'dark' ? 'dark' : 'light';
  const variables: Record<string, string> = {};
  const rawStyles = record.styles && typeof record.styles === 'object' ? (record.styles as Record<string, unknown>) : null;
  const rawVars = rawStyles?.variables && typeof rawStyles.variables === 'object' ? (rawStyles.variables as Record<string, unknown>) : null;
  if (rawVars) {
    for (const [key, value] of Object.entries(rawVars)) {
      if (typeof value === 'string') variables[key] = value;
      else if (value !== null && value !== undefined) variables[key] = String(value);
    }
  }
  return { theme, variables };
}

/** #157: widget `open-file` URIs may be file:// URLs or plain paths; handleOpenFile wants a path. */
function widgetUriToFilePath(uri: string): string {
  const trimmed = uri.trim();
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.pathname) return decodeURIComponent(parsed.pathname);
    } catch {
      // Fall through to the stripped form below.
    }
    return trimmed.replace(/^file:\/\//i, '');
  }
  return trimmed;
}

/** Elapsed label for the run-strip crown: `Xs` under a minute, `Xm YYs` after. */
function formatRunElapsed(totalSeconds: number): string {
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${minutes}m ${String(secs).padStart(2, '0')}s`;
}

function RunStrip({ step, steps, startedAt, waiting = false }: { step: string; steps: number; startedAt: number; waiting?: boolean }) {
  const elapsed = () => Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  const [seconds, setSeconds] = useState(elapsed);
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(elapsed()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);

  function scrollToWork() {
    const running = document.querySelectorAll('.work-step.is-running');
    const targets = running.length ? running : document.querySelectorAll('.work-run');
    targets[targets.length - 1]?.scrollIntoView({ block: 'nearest' });
  }

  return (
    <button
      type="button"
      className={`run-strip${waiting ? ' is-waiting' : ''}`}
      onClick={scrollToWork}
      title={step}
      aria-label={`Jump to current work: ${step}`}
    >
      {waiting ? (
        <svg className="run-strip-pause" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <rect x="3.1" y="2.4" width="1.9" height="7.2" rx="0.9" fill="currentColor" />
          <rect x="7" y="2.4" width="1.9" height="7.2" rx="0.9" fill="currentColor" />
        </svg>
      ) : (
        <svg className="run-strip-spinner" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
          <circle cx="6" cy="6" r="4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeDasharray="20 8.3" />
        </svg>
      )}
      <span className="run-strip-step">{step}</span>
      <span className="run-strip-meta">
        {steps > 0 && (
          <span className="run-strip-steps">{steps} {steps === 1 ? 'step' : 'steps'}</span>
        )}
        <span className="run-strip-elapsed">{formatRunElapsed(seconds)}</span>
      </span>
      <svg className="run-strip-jump" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
        <path d="M2.5 7.5 6 4l3.5 3.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

export function App() {
  const viewIdRef = useRef(`view_${Math.random().toString(36).slice(2, 10)}`);
  // #126: conversation this pane is bound to (from acp_bootstrap); scopes SSE
  // and drops workspace events addressed to other conversations' panes.
  const ownerConversationIdRef = useRef<string | null>(null);
  const seqRef = useRef(0);
  const bootstrapSeqRef = useRef(0);
  const agentSwitchSeqRef = useRef(0);
  const selectSeqRef = useRef(0);
  const creatingSessionRef = useRef(false);
  const activeSessionRef = useRef<SessionRecord | null>(null);
  const transcriptCacheRef = useRef<Record<string, TranscriptItem[]>>({});
  const isStreamingRef = useRef(false);
  const agentsRef = useRef<AgentDescriptor[]>([]);
  // #80: pure-reducer snapshot of every state field an event batch can mutate;
  // refreshed each render so batches always observe last-render values.
  const eventStateRef = useRef<EventBatchState | null>(null);
  const workspaceCwdRef = useRef<string>('');
  // #66: drafts staged for sessions that are not the active tab.
  const stagedDraftsRef = useRef<Record<string, string>>({});

  const [workspace, setWorkspace] = useState<WorkspaceState>({
    cwd: '',
    workspacePaths: [],
    conversationId: null,
    pinned: false,
    autoSynced: false,
    hookCwd: null,
    recentWorkspaces: [],
    updatedAt: null,
  });
  const [agents, setAgents] = useState<AgentDescriptor[]>([]);
  const agentNames = useMemo(() => Object.fromEntries(agents.map((a) => [a.id, a.name])), [agents]);
  const [agentCaps, setAgentCaps] = useState<Record<string, AgentCapabilities>>({});
  // #108: agents whose capability probe failed, so the model-slot placeholder stops waiting.
  const [capsProbeFailed, setCapsProbeFailed] = useState<Record<string, boolean>>({});
  const [sessionEffortMap, setSessionEffortMap] = useState<Record<string, EffortConfig | null>>({});
  const [prefs, setPrefs] = useState<PrefsState>({
    agent: 'claude',
    mode: 'ask',
    modelsByAgent: {},
    effortByKey: {},
    cwd: null,
    pinnedCwd: null,
  });
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [activeSession, setActiveSession] = useState<SessionRecord | null>(null);
  // #136: tabs closed with × (session kept in History); persisted like tab order.
  const [closedTabIds, setClosedTabIds] = useState<string[]>(loadClosedTabs);
  const openedSessionId = activeSession?.sessionId ?? null;
  useEffect(() => saveClosedTabs(closedTabIds), [closedTabIds]);
  // Becoming active again (History pick, delegated focus) brings a closed tab back.
  useEffect(() => {
    setClosedTabIds((prev) => reopenClosedTab(prev, openedSessionId));
  }, [openedSessionId]);
  // #115: the "+" tab stays a local draft (never in `sessions`, never on the server)
  // until the first prompt materializes it.
  const [draftTab, setDraftTab] = useState<SessionRecord | null>(null);
  const draftTabRef = useRef<SessionRecord | null>(null);
  const [draftActive, setDraftActive] = useState(false);
  // #124/#125: tabs opened in the current workspace + conversation scope stay in the
  // strip; shared by TopBar and the close/delete fallback below.
  const keptTabsRef = useRef<KeptTabs>({ scope: '', ids: [] });
  const [transcript, setTranscript] = useState<TranscriptItem[]>([]);
  const [pendingPermissions, setPendingPermissions] = useState<PendingPermission[]>([]);
  // #156: agent question forms (elicitation) awaiting an answer, like permissions.
  const [pendingElicitations, setPendingElicitations] = useState<PendingElicitation[]>([]);
  const [backgroundRuns, setBackgroundRuns] = useState<BackgroundRun[]>([]);
  const runsScope = keptTabScope(workspace);
  const runsScopeRef = useRef(runsScope);
  runsScopeRef.current = runsScope;
  const runRequest = useRef(0);
  const [runActivity, setRunActivity] = useState<{ scope: string; data: RunSetListPayload } | null>(null);
  const [deferredWorkspaceCwd, setDeferredWorkspaceCwd] = useState<string | null>(null);
  const [ephemeralCwd, setEphemeralCwd] = useState<string | null>(null);
  const [ephemeralAgent, setEphemeralAgent] = useState<string | null>(null);
  const [bootstrapped, setBootstrapped] = useState(false);
  const [sseConfig, setSseConfig] = useState<{ url: string; token: string } | null>(null);
  // #157: Generative UI widget bridge state. `expandedWidget` is the full-pane
  // overlay target; `widgetContextBySession` is the replaceable per-tab widget
  // context slot updated by `acp-widget:context` (Task 6 wires it into the
  // Composer); `widgetHeights` holds live `acp-widget:resize` heights by id.
  const [expandedWidget, setExpandedWidget] = useState<{ widgetId: string; title: string } | null>(null);
  const [widgetContextBySession, setWidgetContextBySession] = useState<Record<string, string>>({});
  const [widgetHeights, setWidgetHeights] = useState<Record<string, number>>({});
  const [widgetTheme, setWidgetTheme] = useState<'light' | 'dark'>('light');
  const widgetIframeWindowsRef = useRef<Set<Window>>(new Set());
  const themeRef = useRef<{ theme: 'light' | 'dark'; variables: Record<string, string> }>({ theme: 'light', variables: {} });
  // Live-only auto-expand bookkeeping: session that owns the overlay + the
  // transcript item ids already auto-expanded (redeliveries must not reopen).
  const expandedWidgetSessionRef = useRef<string | null>(null);
  const expandedWidgetIdRef = useRef<string | null>(null);
  const autoExpandedWidgetItemIdsRef = useRef<Set<string>>(new Set());
  const [sseFailedKey, setSseFailedKey] = useState<string | null>(null);
  const [toolInitSeq, setToolInitSeq] = useState(0);
  const [switchingAgentId, setSwitchingAgentId] = useState<string | null>(null);
  const [errorBanner, setErrorBannerState] = useState<string | null>(null);
  // #73: agent id when the current banner came from an `agent/status` crash.
  const [crashBannerAgentId, setCrashBannerAgentId] = useState<string | null>(null);
  const [restartPending, setRestartPending] = useState(false);
  const [stoppingTurns, setStoppingTurns] = useState<string[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  // Bumped only by user-initiated session switches so the composer takes focus then,
  // and never on bootstrap or poll-driven session changes (#23).
  const [composerFocusSeq, setComposerFocusSeq] = useState(0);
  // #46/#66: fills the composer draft without sending (starter chips, staged drop-offs).
  // #99: persisted composer drafts (from bootstrap) and queued prompts per tab.
  const [drafts, setDrafts] = useState<Record<string, ComposerDraft>>({});
  const [queues, setQueues] = useState<Record<string, QueueState>>({});
  // #151: full waiting items, fetched on demand for the open queued-prompt editor.
  const [queueItems, setQueueItems] = useState<Record<string, QueuedPrompt[]>>({});
  // #100: unseen done/failed/permission outcomes on inactive tabs (cleared on focus).
  const [attention, setAttention] = useState<Record<string, TabAttention>>({});
  const [composerInsert, setComposerInsert] = useState<{ seq: number; text: string }>({ seq: 0, text: '' });

  const pendingInitRef = useRef<{ cwd?: string | null; agent?: string | null; sessionId?: string | null }>({});

  // #179: Chats | Gemini space, remembered per Antigravity conversation like other UI prefs.
  const convKey = workspace.conversationId ?? null;
  const storedSpace = useMemo(() => loadSpace(convKey), [convKey]);
  const [spaceState, setSpaceState] = useState<{ key: string | null; space: Space } | null>(null);
  const space: Space = spaceState && spaceState.key === convKey ? spaceState.space : storedSpace;
  // Keep the bounded dismissal list and its turn baselines together, including
  // across consecutive SSE batches that arrive before the next render.
  const storedCleared = useMemo(() => ({
    key: convKey, ids: loadClearedAgents(convKey), at: loadClearedAt(convKey),
  }), [convKey]);
  const [clearedState, setClearedState] = useState(storedCleared);
  const cleared = clearedState.key === convKey ? clearedState : storedCleared;
  const { ids: clearedIds, at: clearedAt } = cleared;
  const clearedRef = useRef(cleared);
  clearedRef.current = cleared;
  const deletedActiveRef = useRef(false);
  const saveDismissals = useCallback((next: typeof storedCleared) => {
    clearedRef.current = next;
    setClearedState(next);
    saveClearedAgents(next.key, next.ids);
    saveClearedAt(next.key, next.at);
  }, []);
  const restoreAgents = useCallback((ids: string[], key = clearedRef.current.key) => {
    const current = clearedRef.current.key === key ? clearedRef.current
      : { key, ids: loadClearedAgents(key), at: loadClearedAt(key) };
    const drop = new Set(ids);
    const next = current.ids.filter((id) => !drop.has(id));
    const at = dropClearedAt(current.at, drop);
    if (next.length !== current.ids.length || at !== current.at) saveDismissals({ key, ids: next, at });
  }, [saveDismissals]);
  const [follow, setFollow] = useState(true);
  const [geminiListOpen, setGeminiListOpen] = useState(false);
  const [, setClockTick] = useState(0);
  const [shellEl, setShellEl] = useState<HTMLElement | null>(null);
  const [paneWidth, setPaneWidth] = useState(0);
  const lastIdBySpaceRef = useRef<{ chats: string | null; gemini: string | null }>({ chats: null, gemini: null });
  const applySpace = useCallback((key: string | null, next: Space) => {
    setSpaceState({ key, space: next });
    saveSpace(key, next);
  }, []);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2200);
  }, []);

  const setErrorBanner = useCallback((text: string | null, crashAgentId: string | null = null) => {
    setErrorBannerState(text);
    setCrashBannerAgentId(text ? crashAgentId : null);
  }, []);

  // #66: fill the composer with a staged draft (server-side drop-off) for a session.
  const applyStagedDraft = useCallback(
    (sessionId: string | undefined | null, text: string | null | undefined) => {
      if (!sessionId || !text) return;
      setComposerInsert((prev) => ({ seq: prev.seq + 1, text }));
      delete stagedDraftsRef.current[sessionId];
    },
    [],
  );

  const { app, isConnected, error: connectError } = useApp({
    appInfo: { name: 'acp-agy', version: '0.1.0' },
    capabilities: {},
    // #70: the host sizes this iframe itself (side pane / global view) and
    // ignores size-changed reports. ext-apps' autoResize rewrites
    // documentElement.height to "max-content" on every resize frame, which
    // clamps .transcript.scrollTop to 0 and jumps the transcript back to the
    // start of the conversation while the pane is dragged.
    autoResize: false,
    onAppCreated: (createdApp) => {
      createdApp.ontoolresult = (result: any) => {
        const sc = result?.structuredContent;
        if (!sc) return;
        pendingInitRef.current = {
          cwd: sc.initialCwd || null,
          agent: sc.initialAgent || null,
          sessionId: sc.initialSessionId || null,
        };
        setToolInitSeq((n) => n + 1);
      };
    },
  });

  useHostStyles(app, app?.getHostContext());

  const hostCaps = app?.getHostCapabilities() as Record<string, unknown> | undefined;
  const canSendToHost = Boolean(hostCaps?.message);
  const canAttachToHost = Boolean(hostCaps?.updateModelContext);
  const canOpenFiles = canSendToHost || canAttachToHost;

  const activeRun = backgroundRuns.find((r) => r.sessionId === activeSession?.sessionId);
  const isStreaming = Boolean(activeRun);
  const awaitingApproval =
    pendingPermissions.some((p) => !activeSession?.sessionId || p.sessionId === activeSession.sessionId) ||
    pendingElicitations.some((e) => !activeSession?.sessionId || e.sessionId === activeSession.sessionId);
  const status = runStatus(transcript, isStreaming, awaitingApproval);
  const isStopping = Boolean(activeRun && stoppingTurns.includes(activeRun.turnId));

  // #178: bump once when the active tab's turn finishes so the top-bar Changes
  // button re-reads git exactly once per turn (no polling).
  const [changesRefreshSeq, setChangesRefreshSeq] = useState(0);
  const wasStreamingRef = useRef(false);
  useEffect(() => {
    if (wasStreamingRef.current && !isStreaming) setChangesRefreshSeq((n) => n + 1);
    wasStreamingRef.current = isStreaming;
  }, [isStreaming]);

  useEffect(() => {
    setStoppingTurns((prev) => {
      const running = prev.filter((id) => backgroundRuns.some((run) => run.turnId === id));
      return running.length === prev.length ? prev : running;
    });
  }, [backgroundRuns]);

  let lastUserPrompt: TranscriptItem | null = null;
  for (let i = transcript.length - 1; i >= 0; i -= 1) {
    if (transcript[i].kind === 'user') {
      lastUserPrompt = transcript[i];
      break;
    }
  }
  // #80: the event-batch reducer consumes this pure snapshot, refreshed every
  // render. Refs (activeSessionRef, agentsRef, isStreamingRef, workspaceCwdRef,
  // stagedDraftsRef) mirror exactly what the pre-reducer inline handlers read.
  eventStateRef.current = {
    sessions,
    activeSession: activeSessionRef.current,
    transcript,
    agentCaps,
    sessionEffortMap,
    prefs,
    workspace,
    workspaceCwd: workspaceCwdRef.current,
    deferredWorkspaceCwd,
    ephemeralCwd,
    composerInsert,
    queues,
    attention,
    drafts: stagedDraftsRef.current,
    errorBanner,
    crashAgentId: crashBannerAgentId,
    agents: agentsRef.current,
    isStreaming: isStreamingRef.current,
    ownerConversationId: ownerConversationIdRef.current,
    backgroundRuns,
  };

  useEffect(() => {
    activeSessionRef.current = activeSession;
    draftTabRef.current = draftTab;
    isStreamingRef.current = isStreaming;
    agentsRef.current = agents;
  }, [activeSession, draftTab, isStreaming, agents]);

  const callTool = useCallback(
    async <T = any,>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
      if (!app) throw new Error('App not connected');
      const res: any = await app.callServerTool({ name, arguments: args });
      if (res?.isError) {
        const msg = res?.structuredContent?.error || res?.content?.[0]?.text || `${name} failed`;
        throw new Error(msg);
      }
      return (res?.structuredContent ?? {}) as T;
    },
    [app],
  );

  // #151: bounded, server-scoped read path for the History Runs inbox. Best-effort:
  // a transient failure must never disturb the pane or clear a usable snapshot.
  const refreshRunSets = useCallback(async () => {
    if (!app) return;
    const request = ++runRequest.current;
    try {
      const data = await callTool<RunSetListPayload>('acp_run_set_list');
      if (request === runRequest.current && runsScope === runsScopeRef.current && Array.isArray(data?.runSets)) {
        setRunActivity({ scope: runsScope, data });
      }
    } catch {
      // Keep the last good snapshot.
    }
  }, [app, callTool, runsScope]);

  const probeAgentCaps = useCallback(
    // #73: `force` triggers a real reconnect/restart on the server when invoked
    // from the crash-recovery UI.
    async (agentId: string, cwd?: string, force?: boolean) => {
      try {
        const res = await callTool<AgentCapabilities & { status: string; hint?: string }>(
          'acp_agent_probe',
          force ? { agentId, cwd, force: true } : { agentId, cwd },
        );
        if (res.status !== 'available') {
          throw new Error(res.hint || `Agent "${agentId}" is unavailable.`);
        }
        setCapsProbeFailed((prev) => (prev[agentId] ? { ...prev, [agentId]: false } : prev));
        setAgentCaps((prev) => ({
          ...prev,
          [agentId]: {
            models: res.models || [],
            modes: res.modes || [],
            commands: res.commands || [],
            configOptions: res.configOptions || [],
            effort: res.effort ?? null,
          },
        }));
        return true;
      } catch (err: any) {
        setCapsProbeFailed((prev) => ({ ...prev, [agentId]: true }));
        if (force) {
          setErrorBanner(err?.message || `Failed to restart agent "${agentId}".`, agentId);
        }
        // Non-fatal on passive probe: agent may require login or not be ready yet
        return false;
      }
    },
    [callTool, setErrorBanner],
  );

  // #68: a null effort is only meaningful when the agent actually reported its config
  // options (e.g. a model with no reasoning effort) or the bind succeeded. When the
  // agent could not report capabilities, keep the previous pill state instead of
  // poisoning the map with null, so a later refresh can restore it.
  const rememberSessionEffort = useCallback(
    (session: { sessionId?: string } | null | undefined, capabilities: any, agentError?: unknown) => {
      if (!session?.sessionId || !capabilities || !('effort' in capabilities)) return;
      const effort = capabilities.effort ?? null;
      const reportedConfigOptions =
        Array.isArray(capabilities.configOptions) && capabilities.configOptions.length > 0;
      if (effort === null && (agentError || !reportedConfigOptions)) return;
      setSessionEffortMap((prev) => ({ ...prev, [session.sessionId as string]: effort }));
    },
    [],
  );

  const refreshBootstrap = useCallback(async (overrideCwd?: string | null) => {
    const seq = ++bootstrapSeqRef.current;
    try {
      const init = pendingInitRef.current;
      pendingInitRef.current = {};
      const requestedCwd = overrideCwd !== undefined ? overrideCwd : init.cwd || null;
      if (init.cwd) setEphemeralCwd(init.cwd);
      else if (overrideCwd === null) setEphemeralCwd(null);
      setEphemeralAgent(init.agent || null);
      setSwitchingAgentId(null);

      const data = await callTool<BootstrapPayload>(
        'acp_bootstrap',
        requestedCwd ? { cwd: requestedCwd } : {},
      );
      if (seq !== bootstrapSeqRef.current) return;
      seqRef.current = data.seq || 0;
      ownerConversationIdRef.current = data.ownerConversationId ?? null;
      workspaceCwdRef.current = data.workspace.cwd || '';
      setWorkspace(data.workspace);
      agentsRef.current = data.agents || [];
      setAgents(data.agents || []);
      setPrefs(data.prefs);
      setSessions(data.sessions || []);
      // #115: drop any unprompted draft tab belonging to a different workspace or conversation.
      const prevDraft = draftTabRef.current;
      if (prevDraft) {
        const sameScope =
          prevDraft.cwd === data.workspace.cwd &&
          (prevDraft.conversationId ?? null) === (data.workspace.conversationId ?? null);
        if (!sameScope) {
          draftTabRef.current = null;
          setDraftTab(null);
          setDraftActive(false);
        }
      }
      setDrafts(data.drafts || {});
      setQueues(data.queues || {});
      // #100: a reload still flags inactive tabs that are waiting on a permission.
      setAttention(() => {
        const seeded: Record<string, TabAttention> = {};
        for (const p of data.pendingPermissions || []) {
          if (p.sessionId && p.sessionId !== data.activeSession?.sessionId) seeded[p.sessionId] = 'permission';
        }
        for (const e of data.pendingElicitations || []) {
          if (e.sessionId && e.sessionId !== data.activeSession?.sessionId) seeded[e.sessionId] = 'permission';
        }
        return seeded;
      });
      setPendingPermissions(data.pendingPermissions || []);
      setPendingElicitations(data.pendingElicitations || []);
      setBackgroundRuns(data.backgroundRuns || []);
      setDeferredWorkspaceCwd(null);
      // #73: a fresh bootstrap re-syncs everything — drop any stale crash banner.
      setErrorBanner(null);
      const nextSse = data.sse && data.sse.url && data.sse.token ? { url: data.sse.url, token: data.sse.token } : null;
      setSseConfig((prev) =>
        prev && nextSse && prev.url === nextSse.url && prev.token === nextSse.token ? prev : nextSse,
      );

      const capsMap: Record<string, AgentCapabilities> = {};
      for (const a of data.agents || []) {
        if (a.capabilities) capsMap[a.id] = a.capabilities;
      }
      setAgentCaps((prev) => ({ ...prev, ...capsMap }));

      if (init.sessionId) {
        try {
          const opened = await callTool<any>('acp_session_open', { sessionId: init.sessionId });
          if (seq !== bootstrapSeqRef.current) return;
          activeSessionRef.current = opened.session;
          setActiveSession(opened.session);
          setTranscript(opened.transcript || []);
          // #179: explicitly opening a delegated session shows it in the Gemini space.
          if (opened.session && sessionOrigin(opened.session) === 'gemini') {
            applySpace(data.workspace.conversationId ?? null, 'gemini');
            setFollow(false);
            restoreAgents([opened.session.sessionId], data.workspace.conversationId ?? null);
          }
          if (opened.capabilities && opened.session) {
            setAgentCaps((prev) => ({ ...prev, [opened.session.agentId]: opened.capabilities }));
            rememberSessionEffort(opened.session, opened.capabilities, opened.agentError);
          }
          if (opened.agentError) setErrorBanner(opened.agentError);
          applyStagedDraft(init.sessionId, opened.stagedDraft || null);
          setBootstrapped(true);
          return;
        } catch {
          // Fall through to default active session
        }
      }

      if (seq !== bootstrapSeqRef.current) return;
      const nextActive =
        init.agent && data.activeSession && data.activeSession.agentId !== init.agent
          ? null
          : data.activeSession || null;
      activeSessionRef.current = nextActive;
      setActiveSession(nextActive);
      setTranscript(nextActive ? data.transcript || [] : []);
      if (nextActive && data.activeCapabilities) {
        setAgentCaps((prev) => ({ ...prev, [nextActive.agentId]: data.activeCapabilities! }));
        rememberSessionEffort(nextActive, data.activeCapabilities);
      }
      // #66: rehydrate a staged draft for the tab restored on bootstrap.
      applyStagedDraft(nextActive?.sessionId || null, data.stagedDraft || null);
      setBootstrapped(true);

      // #123: when switching to a directory with a blank session, prefer the agent
      // last used in that directory (if still available) before global prefs.agent.
      const dirSessionAgent =
        !nextActive &&
        Array.isArray(data.sessions) &&
        data.sessions.length > 0 &&
        (data.agents || []).some((a) => a.id === data.sessions[0].agentId && a.status === 'available')
          ? data.sessions[0].agentId
          : null;
      const targetAgent = init.agent || nextActive?.agentId || dirSessionAgent || data.prefs.agent;
      if (targetAgent) {
        probeAgentCaps(targetAgent, requestedCwd || data.workspace.cwd);
      }
    } catch (err: any) {
      if (seq !== bootstrapSeqRef.current) return;
      setErrorBanner(err?.message || 'Failed to connect to ACP server.');
      setBootstrapped(true);
    }
  }, [callTool, probeAgentCaps, applyStagedDraft, rememberSessionEffort, applySpace, restoreAgents]);

  // #100: focusing a tab acknowledges its outcome. Pending permissions stay flagged
  // until they are actually answered, regardless of focus history.
  const activeSessionId = activeSession?.sessionId || null;
  useEffect(() => {
    if (!activeSessionId) return;
    setAttention((prev) => {
      if (!(activeSessionId in prev)) return prev;
      const next = { ...prev };
      delete next[activeSessionId];
      return next;
    });
  }, [activeSessionId]);
  const tabAttention: Record<string, TabAttention> = { ...attention };
  for (const p of pendingPermissions) {
    if (p.sessionId && p.sessionId !== activeSessionId) tabAttention[p.sessionId] = 'permission';
  }
  for (const e of pendingElicitations) {
    if (e.sessionId && e.sessionId !== activeSessionId) tabAttention[e.sessionId] = 'permission';
  }

  useEffect(() => {
    if (isConnected && app) {
      refreshBootstrap();
    }
  }, [isConnected, app, toolInitSeq, refreshBootstrap]);

  // #151: refresh the Run-Set inbox when live running/permission state changes
  // (start, approval, finish). Polls replace the arrays, so compare their ids
  // rather than re-reading every Run-Set file on an unchanged poll.
  const backgroundRunSignal = backgroundRuns.map((run) => `${run.sessionId}:${run.turnId}`).join('|');
  const pendingPermissionSignal = pendingPermissions.map((permission) => permission.permissionId).join('|');
  useEffect(() => {
    if (bootstrapped) void refreshRunSets();
  }, [bootstrapped, backgroundRunSignal, pendingPermissionSignal, refreshRunSets]);

  const applyEventBatch = useCallback(
    async (res: any): Promise<boolean> => {
      if (!res || typeof res !== 'object') return false;
      if (res.truncated) {
        await refreshBootstrap();
        return true;
      }
      if (typeof res.seq === 'number') seqRef.current = res.seq;
      // #199: every response carries fresh arrays; keep the old ones while their content is unchanged.
      if (Array.isArray(res.pendingPermissions)) {
        const incoming = res.pendingPermissions as PendingPermission[];
        setPendingPermissions((prev) => keepIfEqual(prev, incoming));
      }
      if (Array.isArray(res.pendingElicitations)) {
        const incoming = res.pendingElicitations as PendingElicitation[];
        setPendingElicitations((prev) => keepIfEqual(prev, incoming));
      }
      // #80: the per-event if/else chain now lives in the pure, unit-tested
      // reducer (src/ui/sessionEventReducer.ts); this wrapper only applies the
      // returned state (React bails out on unchanged references) and runs the
      // reported side effects.
      const wasActiveId = eventStateRef.current?.activeSession?.sessionId || null;
      // #179: `turn/step` / `turn/completed` events update the live step on the runs; start from
      // this response's run snapshot when it carries one.
      const batchState = Array.isArray(res.backgroundRuns)
        ? {
            ...eventStateRef.current!,
            backgroundRuns: keepIfEqual(eventStateRef.current!.backgroundRuns, res.backgroundRuns as BackgroundRun[]),
          }
        : eventStateRef.current!;
      const { state: next, resyncs } = reduceEventBatch(batchState, res);
      eventStateRef.current = next;
      if (next.backgroundRuns) setBackgroundRuns(next.backgroundRuns);
      setSessions(next.sessions);
      activeSessionRef.current = next.activeSession;
      setActiveSession(next.activeSession);
      setTranscript(next.transcript);
      setAgentCaps(next.agentCaps);
      setSessionEffortMap(next.sessionEffortMap);
      setPrefs(next.prefs);
      setWorkspace(next.workspace);
      workspaceCwdRef.current = next.workspaceCwd;
      setDeferredWorkspaceCwd(next.deferredWorkspaceCwd);
      setEphemeralCwd(next.ephemeralCwd);
      setComposerInsert(next.composerInsert);
      setQueues(next.queues);
      setAttention(next.attention);
      stagedDraftsRef.current = next.drafts;
      setErrorBanner(next.errorBanner, next.crashAgentId);
      // #157: live-only auto-expand. A newly arrived `session/item` in this
      // event batch with widgetMode === 'pane' for the active session opens
      // the full-pane overlay. This runs only for live poll/SSE batches —
      // never on bootstrap (refreshBootstrap) or session switch
      // (handleSelectSession), and truncated batches returned above via
      // refreshBootstrap — so historical pane widgets render inline only.
      // Each transcript item id auto-expands at most once, so a redelivered
      // batch cannot reopen an overlay the user already closed.
      if (Array.isArray(res.events)) {
        // #157: a deleted session's widget context slot must not linger.
        // #185: same for cleared/baseline + composer-draft entries, and remember
        // when the deleted session was the active one so Chats can fall back.
        const deletedIds: string[] = [];
        for (const evt of res.events as Array<{ type?: string; payload?: any }>) {
          if (!evt || evt.type !== 'session/deleted') continue;
          const deletedId = typeof evt.payload?.sessionId === 'string' ? evt.payload.sessionId : null;
          if (!deletedId) continue;
          deletedIds.push(deletedId);
          delete transcriptCacheRef.current[deletedId];
          keptTabsRef.current = forgetKeptTab(keptTabsRef.current, deletedId);
          if (deletedId === wasActiveId) {
            selectSeqRef.current += 1;
            deletedActiveRef.current = true;
          }
          setWidgetContextBySession((prev) => {
            if (!(deletedId in prev)) return prev;
            const pruned = { ...prev };
            delete pruned[deletedId];
            return pruned;
          });
          setDrafts((prev) => {
            if (!(deletedId in prev)) return prev;
            const pruned = { ...prev };
            delete pruned[deletedId];
            return pruned;
          });
        }
        if (deletedIds.length) restoreAgents(deletedIds);
        // #187: a Run-Set (or any session) deleted elsewhere must drop out of
        // the Runs inbox here too, not only after reopening History.
        if (
          deletedIds.length ||
          (res.events as Array<{ type?: string }>).some((evt) => evt?.type === 'runset/deleted')
        ) {
          void refreshRunSets();
        }
        const targetSessionId = next.activeSession?.sessionId || null;
        let widgetToExpand: { widgetId: string; title: string } | null = null;
        for (const evt of res.events as Array<{ type?: string; payload?: any }>) {
          if (!evt || evt.type !== 'session/item') continue;
          const item = evt.payload?.item;
          if (!item || item.kind !== 'widget' || item.widgetMode !== 'pane') continue;
          if (typeof item.widgetId !== 'string' || !item.widgetId) continue;
          if (!targetSessionId || evt.payload?.sessionId !== targetSessionId) continue;
          if (typeof item.id === 'string' && item.id) {
            if (autoExpandedWidgetItemIdsRef.current.has(item.id)) continue;
            autoExpandedWidgetItemIdsRef.current.add(item.id);
          }
          widgetToExpand = {
            widgetId: item.widgetId,
            title: typeof item.title === 'string' && item.title.trim() ? item.title : 'Widget',
          };
        }
        if (widgetToExpand) {
          expandedWidgetSessionRef.current = targetSessionId;
          expandedWidgetIdRef.current = widgetToExpand.widgetId;
          setExpandedWidget(widgetToExpand);
        }
      }
      // #55: the host workspace moved while no turn was streaming — re-sync from
      // the server so the switch is applied server-side.
      if (resyncs) refreshBootstrap(null);
      return false;
    },
    [refreshBootstrap, restoreAgents, refreshRunSets],
  );

  // Live event stream: prefer loopback SSE (streams during blocking acp_delegate/acp_wait),
  // falling back cleanly to acp_poll if SSE is unavailable or errors out.
  useEffect(() => {
    if (!isConnected || !app || !bootstrapped) return;
    let cancelled = false;

    const sseKey = sseConfig ? `${sseConfig.url}|${sseConfig.token}` : null;
    const canUseSse = Boolean(
      sseConfig && sseKey && sseFailedKey !== sseKey && typeof EventSource !== 'undefined',
    );

    if (canUseSse && sseConfig && sseKey) {
      const streamUrl = `${sseConfig.url}?token=${encodeURIComponent(sseConfig.token)}&afterSeq=${seqRef.current}&viewId=${encodeURIComponent(viewIdRef.current)}${
        ownerConversationIdRef.current ? `&conversationId=${encodeURIComponent(ownerConversationIdRef.current)}` : ''
      }`;
      try {
        const es = new EventSource(streamUrl);
        es.onmessage = (msg) => {
          if (cancelled) return;
          try {
            const res = JSON.parse(msg.data);
            void applyEventBatch(res);
          } catch {
            // Ignore malformed SSE frame
          }
        };
        es.onerror = () => {
          if (cancelled) return;
          es.close();
          setSseFailedKey(sseKey);
        };
        return () => {
          cancelled = true;
          es.close();
        };
      } catch {
        setSseFailedKey(sseKey);
        return;
      }
    }

    const loop = async () => {
      while (!cancelled) {
        try {
          const res = await callTool<any>('acp_poll', {
            afterSeq: seqRef.current,
            timeoutMs: 10_000,
            viewId: viewIdRef.current,
          });
          if (cancelled) break;
          await applyEventBatch(res);
        } catch {
          if (!cancelled) {
            await new Promise((r) => setTimeout(r, 1200));
          }
        }
      }
    };

    loop();
    return () => {
      cancelled = true;
    };
  }, [isConnected, app, bootstrapped, sseConfig, sseFailedKey, callTool, applyEventBatch]);

  // Bumped only by user-initiated session switches so the composer takes focus then,
  // and never on bootstrap or poll-driven session changes (#23).
  const requestComposerFocus = () => setComposerFocusSeq((n) => n + 1);

  // #81: keyboard tab switches pass focusComposer:false so arrow keys keep moving focus between tabs.
  // #82: switch active tab optimistically and drop stale out-of-order responses via selectSeqRef.
  const handleSelectSession = async (sessionId: string, options: { focusComposer?: boolean } = {}) => {
    const seq = ++selectSeqRef.current;
    if (isDraftSessionId(sessionId)) {
      if (!draftTab || draftTab.sessionId !== sessionId) return;
      setErrorBanner(null);
      const leavingId = activeSessionRef.current?.sessionId;
      if (leavingId) transcriptCacheRef.current[leavingId] = transcript;
      activeSessionRef.current = null;
      setActiveSession(null);
      setTranscript([]);
      setDraftActive(true);
      setPrefs((prev) => (prev.agent === draftTab.agentId ? prev : { ...prev, agent: draftTab.agentId }));
      if (options.focusComposer !== false) requestComposerFocus();
      return;
    }
    setDraftActive(false);
    // #73: a session switch discards stale error banners for the previous tab.
    setErrorBanner(null);
    const prevId = activeSessionRef.current?.sessionId;
    if (prevId) transcriptCacheRef.current[prevId] = transcript;
    const optimistic = sessions.find((s) => s.sessionId === sessionId) || null;
    if (optimistic && optimistic.sessionId !== prevId) {
      activeSessionRef.current = optimistic;
      setActiveSession(optimistic);
      setTranscript(transcriptCacheRef.current[sessionId] || []);
      setPrefs((prev) => (prev.agent === optimistic.agentId ? prev : { ...prev, agent: optimistic.agentId }));
      if (options.focusComposer !== false) requestComposerFocus();
    }
    try {
      const opened = await callTool<any>('acp_session_open', { sessionId });
      if (seq !== selectSeqRef.current) return;
      const nextTranscript = opened.transcript || [];
      transcriptCacheRef.current[opened.session.sessionId] = nextTranscript;
      activeSessionRef.current = opened.session;
      setActiveSession(opened.session);
      setTranscript(nextTranscript);
      setPrefs((prev) =>
        prev.agent === opened.session.agentId ? prev : { ...prev, agent: opened.session.agentId },
      );
      if ((!optimistic || optimistic.sessionId === prevId) && options.focusComposer !== false) {
        requestComposerFocus();
      }
      // #66: a staged drop-off draft lands in this tab's composer once, then clears.
      applyStagedDraft(sessionId, opened.stagedDraft || stagedDraftsRef.current[sessionId] || null);
      if (opened.agentError) setErrorBanner(opened.agentError);
      if (opened.capabilities) {
        setAgentCaps((prev) => ({ ...prev, [opened.session.agentId]: opened.capabilities }));
        rememberSessionEffort(opened.session, opened.capabilities, opened.agentError);
      }
    } catch (err: any) {
      if (seq !== selectSeqRef.current) return;
      setErrorBanner(err?.message || 'Failed to open session');
    } finally {
      if (seq === selectSeqRef.current) bootstrapSeqRef.current += 1;
    }
  };

  // #115: "+" opens (or refocuses) a local draft tab. No session is created and no
  // agent is bound until the first prompt is sent.
  const handleNewSession = async () => {
    setErrorBanner(null);
    // #85: a tab-open still in flight must not overwrite the draft when it resolves.
    selectSeqRef.current += 1;
    const prevId = activeSessionRef.current?.sessionId;
    if (prevId) transcriptCacheRef.current[prevId] = transcript;
    if (
      draftTab &&
      draftTab.cwd === workspace.cwd &&
      (draftTab.conversationId ?? null) === (workspace.conversationId ?? null)
    ) {
      await handleSelectSession(draftTab.sessionId);
      return;
    }
    const agentId = activeSession?.agentId || selectedAgentId || prefs.agent;
    const draft = newDraftTab({
      agentId,
      cwd: workspace.cwd,
      conversationId: workspace.conversationId,
      modelId: prefs.modelsByAgent[agentId] || null,
      mode: prefs.mode,
    });
    setDraftTab(draft);
    setDraftActive(true);
    activeSessionRef.current = null;
    setActiveSession(null);
    setTranscript([]);
    requestComposerFocus();
    if (!agentCaps[agentId]) void probeAgentCaps(agentId, workspace.cwd);
  };

  // #136/#150: × hides the tab. TopBar supplies the neighbor in the displayed order.
  const handleCloseTab = async (sessionId: string, options: TabCloseOptions) => {
    setClosedTabIds((prev) => addClosedTab(prev, sessionId));
    keptTabsRef.current = forgetKeptTab(keptTabsRef.current, sessionId);
    if (activeSessionRef.current?.sessionId !== sessionId && options.focusComposer) return;
    if (options.nextId) {
      await handleSelectSession(options.nextId, options);
    } else {
      selectSeqRef.current += 1;
      activeSessionRef.current = null;
      setActiveSession(null);
      setTranscript([]);
    }
  };

  const handleDeleteSession = async (sessionId: string, options?: TabCloseOptions) => {
    if (isDraftSessionId(sessionId)) {
      // #115: discarding an unprompted draft is purely local — no confirmation, no server call.
      setDraftTab(null);
      setDraftActive(false);
      if (options) {
        if (options.nextId) await handleSelectSession(options.nextId, options);
        return;
      }
      if (!activeSessionRef.current) {
        // #125: go back to the tab the draft was opened from (the most recently
        // active kept tab), else the first visible tab.
        const keepIds = keptTabsRef.current.ids;
        const lastKeptId = [...keepIds].reverse().find((id) => sessions.some((s) => s.sessionId === id));
        const nextId =
          lastKeptId || selectVisibleTabs(sessions, null, workspace.conversationId, undefined, keepIds, closedTabIds)[0]?.sessionId;
        if (nextId) await handleSelectSession(nextId);
      }
      return;
    }
    try {
      const res = await callTool<{ ok?: boolean; agentDeleted?: boolean; agentClosed?: boolean; warning?: string }>(
        'acp_session_delete',
        { sessionId },
      );
      delete transcriptCacheRef.current[sessionId];
      setWidgetContextBySession((prev) => {
        if (!(sessionId in prev)) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      keptTabsRef.current = forgetKeptTab(keptTabsRef.current, sessionId);
      setClosedTabIds((prev) => reopenClosedTab(prev, sessionId));
      // #185: read post-await truth from the refs/state mirrors, not the render
      // captured at click time — a session created while the delete RPC was in
      // flight must not be clobbered by a stale setSessions(remaining).
      restoreAgents([sessionId]);
      setDrafts((prev) => {
        if (!(sessionId in prev)) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      });
      setSessions((prev) => prev.filter((s) => s.sessionId !== sessionId));
      const current = activeSessionRef.current;
      if (current?.sessionId === sessionId) {
        selectSeqRef.current += 1;
        activeSessionRef.current = null;
        setActiveSession(null);
        setTranscript([]);
        if (sessionOrigin(current) === 'user') {
          const remaining = (eventStateRef.current?.sessions ?? sessions).filter((s) => s.sessionId !== sessionId);
          const nextTab = firstRemainingChat(selectChatSessions(remaining));
          if (nextTab) await handleSelectSession(nextTab.sessionId);
        }
      }
      // #187: a deleted standalone run must leave RunsInbox immediately, not
      // linger in the cached run-activity snapshot until the next refresh.
      void refreshRunSets();
      if (res?.warning) {
        showToast(res.warning);
      }
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to delete session');
    }
  };

  // #186: check the current pane scope, then let the server guard each deletion.
  const handleDeleteSessions = async (sessionIds: string[]) => {
    const sourceSessions = eventStateRef.current?.sessions ?? sessions;
    const cwd = workspace.cwd;
    const waiting = new Set<string>();
    for (const p of pendingPermissions) if (p.sessionId) waiting.add(p.sessionId);
    for (const e of pendingElicitations) if (e.sessionId) waiting.add(e.sessionId);
    const eligible = new Set(
      finishedAgentSessionIds(sourceSessions.filter((s) => sessionInScope(s, { cwd, canonicalCwd: workspace.canonicalCwd })), {
        backgroundRuns: eventStateRef.current?.backgroundRuns ?? backgroundRuns,
        waitingSessionIds: waiting,
        runs: runActivity?.scope === runsScope ? runActivity.data.runs : [],
        queues: eventStateRef.current?.queues ?? queues,
      }),
    );
    const targets = [...new Set(sessionIds)].filter((id) => eligible.has(id) && !isDraftSessionId(id));
    if (!targets.length) return;
    const deleted = new Set<string>();
    let firstWarning: string | null = null;
    let firstError: unknown = null;
    let skipped = 0;
    for (const sessionId of targets) {
      if (workspaceCwdRef.current !== cwd) break;
      try {
        const res = await callTool<{ ok: boolean; warning?: string }>('acp_session_delete', {
          sessionId,
          finishedAgentOnly: true,
        });
        if (!res.ok) {
          skipped += 1;
          continue;
        }
        deleted.add(sessionId);
        delete transcriptCacheRef.current[sessionId];
        keptTabsRef.current = forgetKeptTab(keptTabsRef.current, sessionId);
        if (res?.warning && !firstWarning) firstWarning = res.warning;
      } catch (err: any) {
        if (!firstError) firstError = err;
      }
    }
    if (deleted.size) {
      setWidgetContextBySession((prev) => {
        if (![...deleted].some((id) => id in prev)) return prev;
        const next = { ...prev };
        for (const id of deleted) delete next[id];
        return next;
      });
      setClosedTabIds((prev) => prev.filter((id) => !deleted.has(id)));
      // #185: deleted agents leave the cleared list + baselines, never resurrect.
      restoreAgents([...deleted]);
      setDrafts((prev) => {
        if (![...deleted].some((id) => id in prev)) return prev;
        const next = { ...prev };
        for (const id of deleted) delete next[id];
        return next;
      });
      setSessions((prev) => prev.filter((s) => !deleted.has(s.sessionId)));
      const current = activeSessionRef.current;
      if (current && deleted.has(current.sessionId)) {
        selectSeqRef.current += 1;
        activeSessionRef.current = null;
        setActiveSession(null);
        setTranscript([]);
        if (sessionOrigin(current) === 'user' && workspaceCwdRef.current === cwd) {
          const remaining = (eventStateRef.current?.sessions ?? sessions).filter((s) => !deleted.has(s.sessionId));
          const nextTab = firstRemainingChat(selectChatSessions(remaining));
          if (nextTab) await handleSelectSession(nextTab.sessionId);
        }
      }
    }
    if (deleted.size) void refreshRunSets();
    if (firstWarning || skipped) showToast(firstWarning || 'Some agents were no longer eligible to clear');
    if (firstError) {
      setErrorBanner(firstError instanceof Error ? firstError.message : 'Failed to delete finished agents');
    }
  };

  // #187: delete one Run-Set via the app-only tool, then prune every local
  // trace of its child sessions (the server also emits session/deleted per
  // child, which the reducer handles for other panes).
  const handleDeleteRunSet = async (batchId: string, finishedOnly = false): Promise<void> => {
    try {
      const res = await callTool<{ ok?: boolean; deletedSessionIds?: string[]; warning?: string; reason?: string }>(
        'acp_run_set_delete',
        { batchId, finishedOnly },
      );
      if (res?.reason === 'not_finished_run_set') {
        showToast('A Run-Set was no longer eligible to clear');
        await refreshRunSets();
        return;
      }
      if (!res?.ok) throw new Error('Failed to delete Run-Set');
      const deletedIds = new Set(res.deletedSessionIds || []);
      if (deletedIds.size) {
        for (const id of deletedIds) {
          delete transcriptCacheRef.current[id];
          keptTabsRef.current = forgetKeptTab(keptTabsRef.current, id);
        }
        restoreAgents([...deletedIds]);
        setWidgetContextBySession((prev) => {
          if (![...deletedIds].some((id) => id in prev)) return prev;
          const next = { ...prev };
          for (const id of deletedIds) delete next[id];
          return next;
        });
        setDrafts((prev) => {
          if (![...deletedIds].some((id) => id in prev)) return prev;
          const next = { ...prev };
          for (const id of deletedIds) delete next[id];
          return next;
        });
        setAttention((prev) => {
          if (![...deletedIds].some((id) => id in prev)) return prev;
          const next = { ...prev };
          for (const id of deletedIds) delete next[id];
          return next;
        });
        setClosedTabIds((prev) => prev.filter((id) => !deletedIds.has(id)));
        setSessions((prev) => prev.filter((s) => !deletedIds.has(s.sessionId)));
        const current = activeSessionRef.current;
        if (current && deletedIds.has(current.sessionId)) {
          selectSeqRef.current += 1;
          activeSessionRef.current = null;
          setActiveSession(null);
          setTranscript([]);
          if (sessionOrigin(current) === 'user' && workspaceCwdRef.current === workspace.cwd) {
            const remaining = (eventStateRef.current?.sessions ?? sessions).filter((s) => !deletedIds.has(s.sessionId));
            const nextTab = firstRemainingChat(selectChatSessions(remaining));
            if (nextTab) await handleSelectSession(nextTab.sessionId);
          }
        }
      }
      setRunActivity((prev) =>
        prev && prev.scope === runsScope
          ? {
              scope: runsScope,
              data: {
                runSets: prev.data.runSets.filter((rs) => rs.batchId !== batchId),
                runs: prev.data.runs.filter((r) => !deletedIds.has(r.sessionId)),
              },
            }
          : prev,
      );
      await refreshRunSets();
      if (res?.warning) showToast(res.warning);
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to delete Run-Set');
    }
  };

  // #187: guarded bulk Run-Set delete — eligibility is re-checked against the
  // current snapshot + live signals at call time, never trusting the caller.
  const handleDeleteRunSets = async (batchIds: string[]) => {
    const snapshot = runActivity?.scope === runsScope ? runActivity.data.runSets : [];
    const cwd = workspace.cwd;
    const waiting = new Set<string>();
    for (const p of pendingPermissions) if (p.sessionId) waiting.add(p.sessionId);
    for (const e of pendingElicitations) if (e.sessionId) waiting.add(e.sessionId);
    const liveRuns = eventStateRef.current?.backgroundRuns ?? backgroundRuns;
    const eligible = new Set(
      finishedRunSetIds(snapshot.filter((rs) => batchIds.includes(rs.batchId)), {
        runningIds: liveRuns.map((r) => r.sessionId),
        waitingSessionIds: waiting,
        backgroundRuns: liveRuns,
        queues: eventStateRef.current?.queues ?? queues,
      }),
    );
    for (const batchId of [...new Set(batchIds)].filter((id) => eligible.has(id))) {
      if (workspaceCwdRef.current !== cwd) break;
      await handleDeleteRunSet(batchId, true);
    }
  };

  // #187: Clear finished — Run-Sets first (children go with them), then the
  // remaining eligible standalone finished agents (re-checked in
  // handleDeleteSessions); chats and live work are never touched.
  const handleClearFinished = async ({ sessionIds, runSetIds }: { sessionIds: string[]; runSetIds: string[] }) => {
    const snapshot = runActivity?.scope === runsScope ? runActivity.data.runSets : [];
    const childIds = new Set(snapshot.flatMap((rs) => rs.tasks.map((task) => task.sessionId)));
    const standaloneIds = sessionIds.filter((id) => !childIds.has(id));
    if (runSetIds.length) await handleDeleteRunSets(runSetIds);
    if (standaloneIds.length) await handleDeleteSessions(standaloneIds);
  };

  const handleSelectAgent = async (agentId: string) => {
    const seq = ++agentSwitchSeqRef.current;
    setErrorBanner(null);
    void probeAgentCaps(agentId, workspace.cwd);
    // #115: an unprompted tab just updates its local selections; no session is
    // created or deleted on the server.
    if (draftTab && (draftActive || !activeSession)) {
      setDraftTab(draftWithAgent(draftTab, agentId, prefs.modelsByAgent[agentId] || null));
      setDraftActive(true);
      setPrefs((p) => ({ ...p, agent: agentId }));
      requestComposerFocus();
      return;
    }
    if (!activeSession) {
      setEphemeralAgent(agentId);
      setPrefs((p) => ({ ...p, agent: agentId }));
      requestComposerFocus();
      return;
    }
    setSwitchingAgentId(agentId);
    try {
      // A legacy empty persisted tab is discarded; the new agent gets a draft.
      if (transcript.length === 0) {
        const emptyId = activeSession.sessionId;
        await callTool('acp_session_delete', { sessionId: emptyId });
        if (agentSwitchSeqRef.current !== seq) return;
        delete transcriptCacheRef.current[emptyId];
        setSessions((prev) => prev.filter((s) => s.sessionId !== emptyId));
      } else {
        transcriptCacheRef.current[activeSession.sessionId] = transcript;
      }
      const draft = draftTab
        ? draftWithAgent(draftTab, agentId, prefs.modelsByAgent[agentId] || null)
        : newDraftTab({
            agentId,
            cwd: workspace.cwd,
            conversationId: workspace.conversationId,
            modelId: prefs.modelsByAgent[agentId] || null,
            mode: prefs.mode,
          });
      setDraftTab(draft);
      setDraftActive(true);
      activeSessionRef.current = null;
      setActiveSession(null);
      setTranscript([]);
      setEphemeralAgent(null);
      setPrefs((p) => ({ ...p, agent: agentId }));
      requestComposerFocus();
    } catch (err: any) {
      if (agentSwitchSeqRef.current === seq) {
        setErrorBanner(err?.message || 'Failed to switch agent');
      }
    } finally {
      if (agentSwitchSeqRef.current === seq) {
        setSwitchingAgentId(null);
        bootstrapSeqRef.current += 1;
      }
    }
  };

  const handleSelectModel = async (modelId: string) => {
    if (showingDraft && draftTab) {
      setDraftTab((d) => d && { ...d, modelId, effortConfigId: null, effortValue: null });
      return;
    }
    try {
      const targetAgent = activeSession?.agentId || selectedAgentId || prefs.agent;
      const res = await callTool<any>('acp_session_configure', {
        sessionId: activeSession?.sessionId,
        agentId: targetAgent,
        modelId,
      });
      if (res.prefs) setPrefs(res.prefs);
      if (res.session) setActiveSession(res.session);
      if (res.capabilities) {
        setAgentCaps((prev) => ({ ...prev, [targetAgent]: res.capabilities }));
        rememberSessionEffort(res.session, res.capabilities);
      }
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to switch model');
    }
  };

  const handleSelectEffort = async (configId: string, value: string) => {
    if (showingDraft && draftTab) {
      setDraftTab((d) => d && { ...d, effortConfigId: configId, effortValue: value });
      return;
    }
    try {
      const targetAgent = activeSession?.agentId || selectedAgentId || prefs.agent;
      const res = await callTool<any>('acp_session_configure', {
        sessionId: activeSession?.sessionId,
        agentId: targetAgent,
        configId,
        value,
      });
      if (res.prefs) setPrefs(res.prefs);
      if (res.session) setActiveSession(res.session);
      if (res.capabilities) {
        setAgentCaps((prev) => ({ ...prev, [targetAgent]: res.capabilities }));
        rememberSessionEffort(res.session, res.capabilities);
      }
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to update effort');
    }
  };

  const handleSelectMode = async (mode: string) => {
    if (showingDraft && draftTab) {
      setDraftTab((d) => d && { ...d, modeId: mode });
      setPrefs((p) => ({ ...p, mode }));
      return;
    }
    try {
      const res = await callTool<any>('acp_session_configure', {
        sessionId: activeSession?.sessionId,
        mode,
      });
      if (res.prefs) setPrefs(res.prefs);
      if (res.session) setActiveSession(res.session);
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to switch mode');
    }
  };

  // #157: clear one tab's widget context slot (chip dismiss, or after send consumes it).
  const clearWidgetContextForSession = useCallback((sessionId: string) => {
    setWidgetContextBySession((prev) => {
      if (!(sessionId in prev)) return prev;
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
  }, []);

  const handleClearWidgetContext = useCallback(() => {
    const sid = activeSessionRef.current?.sessionId;
    if (sid) clearWidgetContextForSession(sid);
  }, [clearWidgetContextForSession]);

  // #157: persist the per-workspace Generative UI widgets opt-in via the app-only
  // tool; always toast the server notice (or the enabled/disabled state).
  const applyWorkspaceWidgetsEnabled = async (enabled: boolean, cwd: string) => {
    try {
      const res = await callTool<any>('acp_workspace_widgets', {
        cwd,
        enabled,
        sessionId: activeSessionRef.current?.sessionId,
      });
      if (res?.prefs) setPrefs(res.prefs);
      showToast(
        res?.notice ||
          `Generative UI widgets ${res?.enabled ?? enabled ? 'enabled' : 'disabled'} for ${res?.cwd || cwd}`,
      );
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to update Generative UI widgets');
    }
  };

  const handleSend = async (text: string, files: string[]) => {
    setErrorBanner(null);
    // #157: /widgets and /genui are local commands — handle them here and never
    // forward them to the agent as prompts.
    const localWidgetCommand = parseLocalWidgetCommand(text);
    if (localWidgetCommand) {
      if (localWidgetCommand.action === 'status') {
        const enabled = prefs.widgetsEnabledByCwd?.[effectiveCwd] === true;
        showToast(`Generative UI widgets ${enabled ? 'enabled' : 'disabled'} for ${effectiveCwd}`);
      } else {
        const enabled =
          localWidgetCommand.action === 'toggle'
            ? !(prefs.widgetsEnabledByCwd?.[effectiveCwd] === true)
            : localWidgetCommand.action === 'on';
        await applyWorkspaceWidgetsEnabled(enabled, effectiveCwd);
      }
      return;
    }
    try {
      let target: SessionRecord | null = activeSession;
      // #157: the active tab's widget context rides along on this prompt only;
      // the typed text itself stays untouched in the composer until send.
      const contextSessionId = target?.sessionId || null;
      const widgetContext = contextSessionId ? widgetContextBySession[contextSessionId] : null;
      const outgoingText = formatPromptWithWidgetContext(text, widgetContext);
      if (showingDraft && draftTab) {
        // #115: first prompt on a draft tab — create the real session and swap it in
        // for the draft in one step, so the tab never flickers.
        const created = await callTool<any>('acp_session_create', draftCreateArgs(draftTab, effectiveCwd));
        // #151: keep the review provenance even if an older server omits it.
        target = draftTab.reviewSource
          ? { ...(created.session as SessionRecord), reviewSource: draftTab.reviewSource }
          : (created.session as SessionRecord);
        if (draftTab.effortConfigId && draftTab.effortValue) {
          try {
            await callTool('acp_session_configure', {
              sessionId: target.sessionId,
              configId: draftTab.effortConfigId,
              value: draftTab.effortValue,
            });
          } catch {
            // Effort is best-effort; the prompt still goes out with the agent default.
          }
        }
        activeSessionRef.current = target;
        setActiveSession(target);
        setSessions((prev) => [target as SessionRecord, ...prev.filter((x) => x.sessionId !== target!.sessionId)]);
        setTranscript([]);
        setDraftTab(null);
        setDraftActive(false);
      }
      const res = await callTool<any>('acp_prompt_send', {
        sessionId: target?.sessionId,
        text: outgoingText,
        files,
        agentId: target?.agentId || selectedAgentId || prefs.agent,
        cwd: effectiveCwd,
        mode: target?.modeId || prefs.mode,
      });
      // #157: the context was consumed by this send — clear the tab's slot.
      if (contextSessionId && widgetContext) clearWidgetContextForSession(contextSessionId);
      setEphemeralAgent(null);
      if (!target || target.sessionId !== res.sessionId) {
        const opened = await callTool<any>('acp_session_open', { sessionId: res.sessionId });
        activeSessionRef.current = opened.session;
        setActiveSession(opened.session);
        setTranscript(opened.transcript || []);
        if (opened.capabilities && opened.session) {
          setAgentCaps((prev) => ({ ...prev, [opened.session.agentId]: opened.capabilities }));
          rememberSessionEffort(opened.session, opened.capabilities, opened.agentError);
        }
        if (opened.agentError) setErrorBanner(opened.agentError);
      }
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to send prompt');
    }
  };

  // #99: fire-and-forget draft persistence; the Composer debounces and flushes on tab switch.
  const handleDraftChange = useCallback(
    (sessionId: string, text: string, files: string[]) => {
      // #115: a draft tab has no server record; its text lives in the composer only.
      if (isDraftSessionId(sessionId)) return;
      callTool('acp_draft_save', { sessionId, text, files }).catch(() => {});
    },
    [callTool],
  );

  // #103: lazy Git-derived change-set fetch (only invoked when user expands Changes card).
  const handleFetchChangeset = useCallback(
    () =>
      callTool<any>('acp_session_changeset', {
        sessionId: activeSessionRef.current?.sessionId,
        cwd: workspace.cwd,
      }),
    [callTool, workspace.cwd],
  );

  // #103: stage a concise review prompt into a sibling ACP tab's composer draft.
  const handleStageReviewToTab = useCallback(
    async (targetSessionId: string, prompt: string) => {
      try {
        const existing = drafts[targetSessionId];
        const existingText = existing?.text?.trim() ? existing.text.trimEnd() : '';
        const nextText = existingText ? `${existingText}\n\n${prompt}` : prompt;
        const nextFiles = existing?.files ? [...existing.files] : [];
        await callTool('acp_draft_save', { sessionId: targetSessionId, text: nextText, files: nextFiles });
        setDrafts((prev) => ({ ...prev, [targetSessionId]: { text: nextText, files: nextFiles } }));
        showToast('Staged review prompt in tab');
      } catch (err: any) {
        setErrorBanner(err?.message || 'Failed to stage review prompt');
      }
    },
    [callTool, drafts, setDrafts, showToast, setErrorBanner],
  );

  // #151: the queued-prompt editor mutates by stable queueId. A prompt that
  // started while the editor was open returns `item_not_found` (a non-error
  // no-op), so we refresh the list instead of mutating the next item.
  const applyQueueMutation = useCallback((sessionId: string, data: QueueMutationResult) => {
    if (Array.isArray(data?.items)) {
      setQueueItems((prev) => ({ ...prev, [sessionId]: data.items }));
    }
    if (!data?.queue) return;
    const { queue } = data;
    setQueues((prev) => {
      if (!queue.count) {
        if (!(sessionId in prev)) return prev;
        const next = { ...prev };
        delete next[sessionId];
        return next;
      }
      return {
        ...prev,
        [sessionId]: {
          count: queue.count,
          paused: Boolean(queue.paused),
          previews: Array.isArray(queue.previews) ? queue.previews : [],
        },
      };
    });
  }, []);

  const loadQueueItems = useCallback(
    async (sessionId: string) => {
      try {
        const data = await callTool<{ items?: QueuedPrompt[] }>('acp_queue_list', { sessionId });
        if (Array.isArray(data?.items)) {
          setQueueItems((prev) => ({ ...prev, [sessionId]: data.items as QueuedPrompt[] }));
        }
      } catch (err: any) {
        setErrorBanner(err?.message || 'Failed to load queued prompts');
      }
    },
    [callTool, setErrorBanner],
  );

  const handleLoadQueue = useCallback(() => {
    const sid = activeSessionRef.current?.sessionId;
    if (sid) void loadQueueItems(sid);
  }, [loadQueueItems]);

  const handleQueueUpdate = useCallback(
    async (queueId: string, text: string) => {
      const sid = activeSessionRef.current?.sessionId;
      if (!sid) return false;
      try {
        const data = await callTool<QueueMutationResult>('acp_queue_update', { sessionId: sid, queueId, text });
        if (!data.ok) {
          if (data.reason === 'item_not_found') {
            showToast('That queued prompt already started.');
            void loadQueueItems(sid);
          } else {
            setErrorBanner(data.error || 'Failed to update queued prompt');
          }
          return false;
        }
        applyQueueMutation(sid, data);
        return data.changed !== false;
      } catch (err: any) {
        setErrorBanner(err?.message || 'Failed to update queued prompt');
        return false;
      }
    },
    [applyQueueMutation, callTool, loadQueueItems, setErrorBanner, showToast],
  );

  const handleQueueMove = useCallback(
    async (queueId: string, direction: 'earlier' | 'later') => {
      const sid = activeSessionRef.current?.sessionId;
      if (!sid) return false;
      try {
        const data = await callTool<QueueMutationResult>('acp_queue_move', { sessionId: sid, queueId, direction });
        if (!data.ok) {
          if (data.reason === 'item_not_found') {
            showToast('That queued prompt already started.');
            void loadQueueItems(sid);
          } else {
            setErrorBanner(data.error || 'Failed to reorder queued prompt');
          }
          return false;
        }
        applyQueueMutation(sid, data);
        return data.changed !== false;
      } catch (err: any) {
        setErrorBanner(err?.message || 'Failed to reorder queued prompt');
        return false;
      }
    },
    [applyQueueMutation, callTool, loadQueueItems, setErrorBanner, showToast],
  );

  const handleQueueRemove = useCallback(
    async (queueId: string) => {
      const sid = activeSessionRef.current?.sessionId;
      if (!sid) return false;
      try {
        const data = await callTool<QueueMutationResult>('acp_queue_remove', { sessionId: sid, queueId });
        if (!data.ok) {
          if (data.reason === 'item_not_found') {
            showToast('That queued prompt already started.');
            void loadQueueItems(sid);
          } else {
            setErrorBanner(data.error || 'Failed to remove queued prompt');
          }
          return false;
        }
        applyQueueMutation(sid, data);
        showToast('Queued prompt removed');
        return true;
      } catch (err: any) {
        setErrorBanner(err?.message || 'Failed to remove queued prompt');
        return false;
      }
    },
    [applyQueueMutation, callTool, loadQueueItems, setErrorBanner, showToast],
  );

  // #151: open a captured-diff review as a new local draft for the chosen agent.
  // Nothing is created or sent until the user presses Send in the new tab.
  const handleStageReviewInNewTab = (
    agentId: string,
    prompt: string,
    source: ReviewSourceLink,
  ) => {
    const agent = agents.find((a) => a.id === agentId);
    if (!agent || agent.status !== 'available') {
      showToast(`Agent "${agent?.name || agentId}" is unavailable`);
      return;
    }
    setErrorBanner(null);
    // Drop any in-flight tab open so it cannot replace this new draft.
    selectSeqRef.current += 1;
    const prevId = activeSessionRef.current?.sessionId;
    if (prevId) transcriptCacheRef.current[prevId] = transcript;
    const sourceTitle =
      source.sourceTitle ||
      sessions.find((s) => s.sessionId === source.sourceSessionId)?.title ||
      (activeSessionRef.current?.sessionId === source.sourceSessionId ? activeSessionRef.current.title : null) ||
      (draftTabRef.current?.sessionId === source.sourceSessionId ? draftTabRef.current.title : null) ||
      null;
    const draft = newDraftTab({
      agentId,
      cwd: workspace.cwd,
      conversationId: workspace.conversationId,
      modelId: prefs.modelsByAgent[agentId] || null,
      mode: prefs.mode,
      reviewSource: { ...source, sourceTitle },
    });
    setDraftTab(draft);
    setDraftActive(true);
    activeSessionRef.current = null;
    setActiveSession(null);
    setTranscript([]);
    setEphemeralAgent(null);
    setComposerInsert((prev) => ({ seq: prev.seq + 1, text: prompt }));
    requestComposerFocus();
    if (!agentCaps[agentId]) void probeAgentCaps(agentId, workspace.cwd);
    showToast('Staged review in new tab');
  };

  const updateWorkspacePresets = (res: any) => {
    if (res?.prefs) {
      setPrefs(res.prefs);
      return;
    }
    if (Array.isArray(res?.presets)) {
      setPrefs((prev) => ({
        ...prev,
        presetsByCwd: { ...(prev.presetsByCwd || {}), [workspace.cwd]: res.presets },
      }));
    }
  };

  const handleSaveWorkspacePreset = async (name: string): Promise<boolean> => {
    const trimmed = name.trim();
    if (!trimmed) return false;
    try {
      const preset: WorkspacePreset = {
        name: trimmed,
        agentId: selectedAgentId,
        // #152: capture the model the composer is displaying (its first
        // model when nothing was explicitly picked), not just the selection.
        modelId: selectedModelId || composerModels[0]?.id || null,
        modeId: showingDraft && draftTab ? draftTab.modeId : prefs.mode,
        effortConfigId: composerEffort?.configId ?? null,
        effortValue: composerEffort?.currentValue ?? null,
        updatedAt: Date.now(),
      };
      const res = await callTool<any>('acp_workspace_presets', {
        action: 'save',
        cwd: workspace.cwd,
        preset,
      });
      updateWorkspacePresets(res);
      showToast(`Saved preset "${trimmed}"`);
      return true;
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to save workspace preset');
      return false;
    }
  };

  const handleDeleteWorkspacePreset = async (name: string) => {
    try {
      const res = await callTool<any>('acp_workspace_presets', {
        action: 'delete',
        cwd: workspace.cwd,
        name,
      });
      updateWorkspacePresets(res);
      showToast(`Removed preset "${name}"`);
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to remove workspace preset');
    }
  };

  // #151: presets apply only to a fresh local draft; persisted defaults stay as-is.
  const handleApplyWorkspacePreset = (preset: WorkspacePreset) => {
    const agent = agents.find((a) => a.id === preset.agentId);
    if (!agent || agent.status !== 'available') {
      showToast(`Agent "${agent?.name || preset.agentId}" is unavailable`);
      return;
    }
    setErrorBanner(null);
    selectSeqRef.current += 1;
    const prevId = activeSessionRef.current?.sessionId;
    if (prevId) transcriptCacheRef.current[prevId] = transcript;
    const draft = newDraftTab({
      agentId: preset.agentId,
      cwd: workspace.cwd,
      conversationId: workspace.conversationId,
      modelId: preset.modelId ?? prefs.modelsByAgent[preset.agentId] ?? null,
      mode: preset.modeId || prefs.mode,
      effortConfigId: preset.effortConfigId ?? null,
      effortValue: preset.effortValue ?? null,
    });
    setDraftTab(draft);
    setDraftActive(true);
    activeSessionRef.current = null;
    setActiveSession(null);
    setTranscript([]);
    setEphemeralAgent(null);
    requestComposerFocus();
    if (!agentCaps[preset.agentId]) void probeAgentCaps(preset.agentId, workspace.cwd);
    showToast(`Preset "${preset.name}" ready`);
  };

  const handleClearQueue = useCallback(async () => {
    const sid = activeSessionRef.current?.sessionId;
    if (!sid) return;
    try {
      await callTool('acp_queue_clear', { sessionId: sid });
      setQueueItems((prev) => {
        if (!(sid in prev)) return prev;
        const next = { ...prev };
        delete next[sid];
        return next;
      });
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to clear queue');
    }
  }, [callTool, setErrorBanner]);

  const handleResumeQueue = useCallback(async () => {
    const sid = activeSessionRef.current?.sessionId;
    if (!sid) return;
    try {
      await callTool('acp_queue_resume', { sessionId: sid });
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to resume queue');
    }
  }, [callTool, setErrorBanner]);

  const handleStop = async () => {
    if (!activeRun || isStopping) return;
    const { sessionId, turnId } = activeRun;
    setStoppingTurns((prev) => [...prev, turnId]);
    try {
      const res = await callTool<{ ok: boolean }>('acp_prompt_cancel', { sessionId, turnId });
      if (!res.ok) setStoppingTurns((prev) => prev.filter((id) => id !== turnId));
    } catch (err: any) {
      setStoppingTurns((prev) => prev.filter((id) => id !== turnId));
      setErrorBanner(err?.message || 'Failed to stop turn');
    }
  };

  // #73: retry the last user prompt in the active session. Re-sending via handleSend
  // clears the error banner and respawns the crashed agent through acp-hub.
  const handleRetryLastPrompt = async () => {
    if (isStreaming || restartPending || !activeSession || !lastUserPrompt?.text) return;
    await handleSend(lastUserPrompt.text, lastUserPrompt.files || []);
  };

  // #73: reconnect the active agent (fresh probe) so the user can verify it is
  // healthy again without re-sending a prompt.
  const handleRestartAgent = async (bannerAgentId?: string) => {
    if (restartPending || isStreaming) return;
    const agentId = bannerAgentId || activeSession?.agentId || selectedAgentId || prefs.agent;
    setRestartPending(true);
    setErrorBanner(null);
    try {
      if (await probeAgentCaps(agentId, workspace.cwd, true)) showToast('Agent ready');
    } finally {
      setRestartPending(false);
    }
  };

  const handleRespondPermission = async (
    permissionId: string,
    outcome: 'selected' | 'cancelled',
    optionId?: string,
  ) => {
    try {
      await callTool('acp_permission_respond', { permissionId, outcome, optionId });
      setPendingPermissions((prev) => prev.filter((p) => p.permissionId !== permissionId));
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to answer permission');
    }
  };

  // #156: answer an agent question form (accept content / cancel).
  const handleRespondElicitation = async (elicitationId: string, response: ElicitationResponse) => {
    try {
      await callTool(
        'acp_elicitation_respond',
        response.action === 'accept'
          ? { elicitationId, action: 'accept', content: response.content }
          : { elicitationId, action: response.action },
      );
      setPendingElicitations((prev) => prev.filter((e) => e.elicitationId !== elicitationId));
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to answer agent question');
    }
  };

  const applyWorkspaceOverride = async (cwd: string, pin: boolean) => {
    try {
      setEphemeralCwd(null);
      setEphemeralAgent(null);
      setSwitchingAgentId(null);
      const res = await callTool<any>('acp_workspace_set', pin ? { cwd } : { cwd, pin: false });
      workspaceCwdRef.current = res.workspace?.cwd || '';
      setWorkspace(res.workspace);
      setSessions(res.sessions || []);
      draftTabRef.current = null;
      setDraftTab(null);
      setDraftActive(false);
      setDeferredWorkspaceCwd(null);
      const nextSession = res.sessions?.[0] || null;
      activeSessionRef.current = nextSession;
      setActiveSession(nextSession);
      setTranscript([]);
      if (nextSession) {
        handleSelectSession(nextSession.sessionId);
      }
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to update workspace');
    }
  };

  const handlePinWorkspace = (cwd: string) => applyWorkspaceOverride(cwd, true);
  const handleSwitchWorkspace = (cwd: string) => applyWorkspaceOverride(cwd, false);

  const handleFollowActiveWorkspace = async () => {
    try {
      setEphemeralCwd(null);
      setEphemeralAgent(null);
      setSwitchingAgentId(null);
      const res = await callTool<any>('acp_workspace_set', { followActive: true });
      workspaceCwdRef.current = res.workspace?.cwd || '';
      setWorkspace(res.workspace);
      setSessions(res.sessions || []);
      // #125: refreshBootstrap below is async; drop the previous scope's active tab
      // now so it is never shown (or kept) as part of the new conversation.
      if (res.workspace && activeSessionRef.current && !sessionInScope(activeSessionRef.current, res.workspace)) {
        activeSessionRef.current = null;
        setActiveSession(null);
        setTranscript([]);
      }
      draftTabRef.current = null;
      setDraftTab(null);
      setDraftActive(false);
      setDeferredWorkspaceCwd(null);
      refreshBootstrap(null);
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to restore auto-sync');
    }
  };

  const handleSearchFiles = useCallback(
    async (query: string) => {
      const res = await callTool<{ files: string[] }>('acp_workspace_files', {
        cwd: workspace.cwd,
        query,
        limit: 25,
      });
      return res.files || [];
    },
    [callTool, workspace.cwd],
  );

  const handleSendToGemini = async (text: string) => {
    if (!app || !canSendToHost) return;
    const label = activeAgent?.name || 'ACP';
    try {
      const res: any = await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: `[From ${label}]\n${text}` }],
      });
      showToast(res?.isError ? 'Antigravity declined the message' : 'Sent to Gemini chat');
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to send to Gemini');
    }
  };

  const handleAttachToGemini = async (text: string) => {
    if (!app || !canAttachToHost) return;
    const label = activeAgent?.name || 'ACP';
    try {
      await app.updateModelContext({
        content: [{ type: 'text', text: `[From ${label}]\n${text}` }],
      });
      showToast('Attached to next Gemini message');
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to attach context');
    }
  };

  const handleOpenFile = async (filePath: string) => {
    if (!app) return;
    try {
      const res = await (app as any).request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri: toFileUri(filePath, workspace.cwd) },
        },
        ResultSchema,
      );
      if (res?.isError) showToast('Could not open file in side pane');
    } catch {
      showToast('File viewer unavailable in this view');
    }
  };

  // #177: file links in agent prose. The global view has no side pane, so the
  // host would refuse to open the file; copy the path rather than do nothing.
  const handleOpenFileLink = async (filePath: string) => {
    if (!canOpenFiles) {
      try {
        await navigator.clipboard.writeText(filePath);
        showToast('No side pane here, so the path was copied');
      } catch {
        showToast(`Can't open files in this view: ${filePath}`);
      }
      return;
    }
    await handleOpenFile(filePath);
  };

  const handleOpenLink = async (url: string) => {
    if (!app) return;
    try {
      await app.openLink({ url });
    } catch {
      // Ignore unsupported link open
    }
  };

  const handleCopyText = async (content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      showToast('Copied');
    } catch {
      showToast('Clipboard unavailable');
    }
  };

  // Stable identities so memoized transcript rows do not re-render on unrelated state changes.
  const stableSendToGemini = useStableCallback(handleSendToGemini);
  const stableAttachToGemini = useStableCallback(handleAttachToGemini);
  const stableCopyText = useStableCallback(handleCopyText);
  const stableOpenFile = useStableCallback(handleOpenFile);
  const stableOpenLink = useStableCallback(handleOpenLink);
  const stableOpenFileLink = useStableCallback(handleOpenFileLink);
  const stableHandleSend = useStableCallback(handleSend);

  // #157: widget iframe window registry (WidgetRow/WidgetOverlay register on
  // mount, unregister on unmount) so the bridge can verify event.source.
  const registerWidgetWindow = useCallback((win: Window) => {
    widgetIframeWindowsRef.current.add(win);
  }, []);
  const unregisterWidgetWindow = useCallback((win: Window) => {
    widgetIframeWindowsRef.current.delete(win);
  }, []);
  const handleExpandWidget = useCallback((widgetId: string, title: string) => {
    if (!widgetId) return;
    expandedWidgetSessionRef.current = activeSessionRef.current?.sessionId || null;
    expandedWidgetIdRef.current = widgetId;
    setExpandedWidget({ widgetId, title: title.trim() || 'Widget' });
  }, []);
  const handleCloseWidgetOverlay = useCallback(() => {
    expandedWidgetSessionRef.current = null;
    expandedWidgetIdRef.current = null;
    setExpandedWidget(null);
  }, []);
  const postWidgetTheme = useCallback((win: Window) => {
    try {
      win.postMessage(
        { type: 'acp-widget:theme', theme: themeRef.current.theme, variables: themeRef.current.variables },
        '*',
      );
    } catch {
      // Iframe gone or already navigated; the next ready/theme broadcast retries.
    }
  }, []);
  const broadcastWidgetTheme = useCallback(() => {
    for (const win of widgetIframeWindowsRef.current) postWidgetTheme(win);
  }, [postWidgetTheme]);

  // #157: keep themeRef/widgetTheme in sync with the host context and
  // broadcast `acp-widget:theme` to every mounted widget on changes.
  // `useHostStyles` subscribes via addEventListener; prefer the same composing
  // API (falling back to the onhostcontextchanged setter) so neither replaces
  // the other.
  useEffect(() => {
    if (!app) return;
    const applyHostContext = (ctx: unknown) => {
      const full = widgetThemeFromHostContext((app as any).getHostContext?.() ?? ctx);
      const partial = widgetThemeFromHostContext(ctx);
      const ctxHasTheme = Boolean(ctx && typeof ctx === 'object' && 'theme' in (ctx as Record<string, unknown>) && (ctx as Record<string, unknown>).theme);
      const resolvedTheme = ctxHasTheme ? partial.theme : full.theme;
      const variables = Object.keys(partial.variables).length > 0 ? partial.variables : full.variables;
      themeRef.current = { theme: resolvedTheme, variables };
      setWidgetTheme((prev) => (prev === resolvedTheme ? prev : resolvedTheme));
      broadcastWidgetTheme();
    };
    themeRef.current = widgetThemeFromHostContext((app as any).getHostContext?.());
    setWidgetTheme((prev) => (prev === themeRef.current.theme ? prev : themeRef.current.theme));
    const hostListener = (ctx: unknown) => applyHostContext(ctx);
    if (typeof (app as any).addEventListener === 'function') {
      (app as any).addEventListener('hostcontextchanged', hostListener);
      return () => {
        try {
          (app as any).removeEventListener?.('hostcontextchanged', hostListener);
        } catch {
          // Listener already gone.
        }
      };
    }
    const previous = (app as any).onhostcontextchanged as ((ctx: unknown) => void) | undefined;
    try {
      (app as any).onhostcontextchanged = (ctx: unknown) => {
        applyHostContext(ctx);
        previous?.(ctx);
      };
    } catch {
      return;
    }
    return () => {
      try {
        (app as any).onhostcontextchanged = previous;
      } catch {
        // App gone; nothing to restore.
      }
    };
  }, [app, broadcastWidgetTheme]);

  // #157: two-way postMessage bridge. Every message is validated against the
  // registered iframe window set before dispatch; unknown sources are dropped.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const onWidgetMessage = (event: MessageEvent) => {
      const parsed = parseWidgetBridgeMessage(event, widgetIframeWindowsRef.current);
      if (!parsed) return;
      switch (parsed.type) {
        case 'acp-widget:ready': {
          const source = event.source as Window | null;
          if (source) postWidgetTheme(source);
          break;
        }
        case 'acp-widget:resize':
          setWidgetHeights((prev) =>
            prev[parsed.widgetId] === parsed.height ? prev : { ...prev, [parsed.widgetId]: parsed.height },
          );
          break;
        case 'acp-widget:ask':
          // A widget must never invoke local /widgets /genui commands.
          if (parseLocalWidgetCommand(parsed.prompt)) {
            showToast('Widgets cannot run local commands');
            break;
          }
          void stableHandleSend(parsed.prompt, []);
          break;
        case 'acp-widget:close':
          if (!expandedWidgetIdRef.current || expandedWidgetIdRef.current === parsed.widgetId) {
            handleCloseWidgetOverlay();
          }
          break;
        case 'acp-widget:context': {
          const sessionId = activeSessionRef.current?.sessionId;
          if (!sessionId) break;
          setWidgetContextBySession((prev) => {
            if (!parsed.text) {
              if (!(sessionId in prev)) return prev;
              const next = { ...prev };
              delete next[sessionId];
              return next;
            }
            return prev[sessionId] === parsed.text ? prev : { ...prev, [sessionId]: parsed.text };
          });
          break;
        }
        case 'acp-widget:open-link':
          void stableOpenLink(parsed.url);
          break;
        case 'acp-widget:open-file':
          void stableOpenFile(widgetUriToFilePath(parsed.uri));
          break;
      }
    };
    window.addEventListener('message', onWidgetMessage);
    return () => window.removeEventListener('message', onWidgetMessage);
  }, [postWidgetTheme, stableHandleSend, stableOpenFile, stableOpenLink, showToast, handleCloseWidgetOverlay]);

  // #157: switching sessions closes the overlay (manual or auto-expanded) for
  // the previous session; it must never carry over or reopen on switch.
  const prevActiveSessionIdRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const prev = prevActiveSessionIdRef.current;
    prevActiveSessionIdRef.current = activeSessionId;
    if (prev === undefined || prev === activeSessionId) return;
    if (expandedWidgetSessionRef.current && expandedWidgetSessionRef.current !== activeSessionId) {
      expandedWidgetSessionRef.current = null;
      expandedWidgetIdRef.current = null;
      setExpandedWidget(null);
    }
  }, [activeSessionId]);

  // ---- #179: Gemini space -------------------------------------------------------------
  const chatSessions = selectChatSessions(sessions);
  const waitingSessionIds = new Set<string>();
  for (const p of pendingPermissions) if (p.sessionId) waitingSessionIds.add(p.sessionId);
  for (const e of pendingElicitations) if (e.sessionId) waitingSessionIds.add(e.sessionId);
  // A cleared agent that is working again (follow-up from Gemini) comes back on its own.
  // #185: "working again" also covers a turn that started after the dismissal and
  // already finished before any live render (fast turn / reload mid-turn).
  const liveSessionIds = new Set<string>([...backgroundRuns.map((r) => r.sessionId), ...waitingSessionIds]);
  const visibleClearedIds = hiddenClearedIds(clearedIds, { sessions, liveSessionIds, clearedAt });
  const geminiSessions = selectGeminiSessions(sessions.filter((s) => sessionInScope(s, workspace)), {
    conversationId: workspace.conversationId,
    clearedIds: visibleClearedIds,
  });
  const geminiRows = buildAgentRows(geminiSessions, {
    runs: backgroundRuns,
    waitingSessionIds,
    now: Date.now(),
  });
  const geminiSummary = spaceSummary(geminiRows);
  const geminiAnyLive = geminiSummary.running + geminiSummary.waiting > 0;
  const geminiRowsSignal = geminiRows.map((r) => `${r.sessionId}:${r.status}`).join('|');
  const wideLayout = shouldWideLayout(paneWidth);
  useEffect(() => {
    if (geminiListOpen && (!geminiRows.length || wideLayout || space !== 'gemini')) setGeminiListOpen(false);
  }, [geminiListOpen, wideLayout, space, geminiRows.length]);
  // Install before All can be opened so an immediate Escape is never lost.
  useEffect(() => {
    if (typeof window === 'undefined' || !window.addEventListener) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setGeminiListOpen(false);
    };
    window.addEventListener('keydown', dismiss);
    return () => window.removeEventListener('keydown', dismiss);
  }, []);
  const selectedGeminiRow =
    space === 'gemini' && activeSession ? geminiRows.find((r) => r.sessionId === activeSession.sessionId) || null : null;

  const clearActiveSession = () => {
    selectSeqRef.current += 1;
    const prevId = activeSessionRef.current?.sessionId;
    if (prevId) transcriptCacheRef.current[prevId] = transcript;
    activeSessionRef.current = null;
    setActiveSession(null);
    setTranscript([]);
  };

  // Back to Chats: the remembered chat tab, else the first open chat tab, else the draft, else blank.
  const goToChats = (remembered: string | null) => {
    if (remembered && (chatSessions.some((s) => s.sessionId === remembered) || draftTab?.sessionId === remembered)) {
      return handleSelectSession(remembered, { focusComposer: false });
    }
    const firstTab = selectVisibleTabs(
      chatSessions,
      null,
      workspace.conversationId,
      undefined,
      keptTabsRef.current.ids,
      closedTabIds,
    )[0];
    if (firstTab) return handleSelectSession(firstTab.sessionId, { focusComposer: false });
    if (draftTab && draftTab.cwd === workspace.cwd) return handleSelectSession(draftTab.sessionId, { focusComposer: false });
    clearActiveSession();
    return Promise.resolve();
  };

  const handleSpaceChange = (next: Space) => {
    if (next === space) return;
    const leaving = activeSessionRef.current;
    const leavingId = leaving
      ? (sessionOrigin(leaving) === 'gemini') === (space === 'gemini')
        ? leaving.sessionId
        : null
      : space === 'chats' && draftTab && draftActive
        ? draftTab.sessionId
        : null;
    if (leavingId) lastIdBySpaceRef.current[space] = leavingId;
    applySpace(convKey, next);
    setGeminiListOpen(false);
    if (next === 'gemini') {
      const remembered = lastIdBySpaceRef.current.gemini;
      const current = remembered && geminiRows.some((r) => r.sessionId === remembered) ? remembered : null;
      const target = nextFollowTarget(geminiRows, current, follow);
      if (target) void handleSelectSession(target, { focusComposer: false });
      else clearActiveSession();
    } else {
      void goToChats(lastIdBySpaceRef.current.chats);
    }
  };

  // Picking a session from History, a recent list or a banner switches to the space it belongs to.
  const openSession = (sessionId: string, options?: { focusComposer?: boolean }) => {
    const target = sessions.find((s) => s.sessionId === sessionId);
    if (target && sessionOrigin(target) === 'gemini') {
      if (space !== 'gemini') applySpace(convKey, 'gemini');
      setFollow(false);
      restoreAgents([sessionId]);
    } else if (space === 'gemini') {
      applySpace(convKey, 'chats');
    }
    return handleSelectSession(sessionId, options);
  };

  // Picking a chip or row is a manual choice: stop following.
  const handlePickAgent = (sessionId: string) => {
    setFollow(false);
    setGeminiListOpen(false);
    if (activeSessionRef.current?.sessionId !== sessionId) void handleSelectSession(sessionId, { focusComposer: false });
  };

  const dismissAgents = (ids: string[]) => {
    if (ids.length === 0) return;
    const remembered = lastIdBySpaceRef.current.gemini;
    if (remembered && ids.includes(remembered)) lastIdBySpaceRef.current.gemini = null;
    const next = addClearedAgents(clearedRef.current.ids, ids);
    const at = { ...clearedRef.current.at };
    const byId = new Map(sessions.map((s) => [s.sessionId, s]));
    for (const id of ids) at[id] = byId.get(id)?.lastTurn?.startedAt ?? 0;
    const retained = new Set(next);
    for (const id of Object.keys(at)) if (!retained.has(id)) delete at[id];
    saveDismissals({ key: convKey, ids: next, at });
    if (ids.length === geminiRows.length) setGeminiListOpen(false);
  };

  const canDismiss = (row: AgentRow) => isFinishedStatus(row.status) && !liveSessionIds.has(row.sessionId);
  const handleCloseAgent = (sessionId: string) => {
    const row = geminiRows.find((r) => r.sessionId === sessionId);
    if (row && canDismiss(row)) dismissAgents([sessionId]);
  };

  const handleClearDoneAgents = () => {
    dismissAgents(geminiRows.filter(canDismiss).map((r) => r.sessionId));
    setGeminiListOpen(false);
  };

  // Follow mode: keep the view on the agent that needs you, else the newest running one.
  useEffect(() => {
    if (!bootstrapped || space !== 'gemini') return;
    const currentId =
      activeSession && geminiRows.some((r) => r.sessionId === activeSession.sessionId) ? activeSession.sessionId : null;
    const target = nextFollowTarget(geminiRows, currentId, follow);
    if (target === currentId) {
      if (!target && activeSession) clearActiveSession();
      return;
    }
    if (target) void handleSelectSession(target, { focusComposer: false });
  }, [bootstrapped, space, follow, geminiRowsSignal, activeSession?.sessionId]);

  // A delegated session never sits in the Chats space (server focus, bootstrap, stray selection).
  useEffect(() => {
    if (!bootstrapped || space !== 'chats') return;
    if (activeSession && sessionOrigin(activeSession) === 'gemini') void goToChats(lastIdBySpaceRef.current.chats);
  }, [bootstrapped, space, activeSession?.sessionId]);

  // Persist un-clearing when a cleared agent starts working again (live now, or a
  // turn that started after its dismissal baseline — #185).
  useEffect(() => {
    if (visibleClearedIds.length === clearedIds.length) return;
    const hidden = new Set(visibleClearedIds);
    restoreAgents(clearedIds.filter((id) => !hidden.has(id)), convKey);
  }, [convKey, clearedIds, visibleClearedIds, restoreAgents]);

  function firstRemainingChat(chats: SessionRecord[]) {
    return selectVisibleTabs(chats, null, workspace.conversationId, undefined, keptTabsRef.current.ids, closedTabIds)[0];
  }

  // For remote deletes, select after the reducer has applied the full batch.
  // In Agents the follow effect already picks the next agent.
  useEffect(() => {
    if (!deletedActiveRef.current) return;
    deletedActiveRef.current = false;
    if (!bootstrapped || space !== 'chats' || draftActive || activeSession) return;
    const nextTab = firstRemainingChat(chatSessions);
    if (nextTab) void handleSelectSession(nextTab.sessionId, { focusComposer: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bootstrapped, space, draftActive, activeSession?.sessionId]);

  // Live elapsed times in the agent list.
  useEffect(() => {
    if (space !== 'gemini' || !geminiAnyLive) return;
    const timer = setInterval(() => setClockTick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [space, geminiAnyLive]);

  // Pane width picks the layout: list column when wide, rail + overlay when narrow.
  useEffect(() => {
    if (!shellEl) return;
    const measure = () => setPaneWidth(shellEl.clientWidth || shellEl.getBoundingClientRect?.().width || 0);
    measure();
    const RO = (globalThis as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver;
    const observer = typeof RO === 'function' ? new RO(measure) : null;
    observer?.observe(shellEl);
    return () => observer?.disconnect();
  }, [shellEl]);

  const spaceOfSession = (sessionId: string | undefined | null): Space => {
    const s = sessionId ? sessions.find((x) => x.sessionId === sessionId) : null;
    return s && sessionOrigin(s) === 'gemini' ? 'gemini' : 'chats';
  };
  // Approvals show in the space their session lives in; the switch badge flags the other one.
  const spacePermissions = pendingPermissions.filter((p) => spaceOfSession(p.sessionId) === space);
  const spaceElicitations = pendingElicitations.filter((e) => spaceOfSession(e.sessionId) === space);
  const geminiPlaceholder = selectedGeminiRow
    ? `${selectedGeminiRow.status === 'running' || selectedGeminiRow.status === 'waiting' ? 'Steer' : 'Follow up with'} ${
        agents.find((a) => a.id === selectedGeminiRow.agentId)?.name || selectedGeminiRow.agentId
      }…${selectedGeminiRow.status === 'running' || selectedGeminiRow.status === 'waiting' ? ' (Gemini sees this)' : ''}`
    : undefined;

  const effectiveCwd = ephemeralCwd || workspace.cwd;
  // #115: the draft tab is on screen only while no real session is active.
  const showingDraft = Boolean(space === 'chats' && draftTab && draftActive && !activeSession);
  // #151: show the captured review provenance for a review draft or materialized tab.
  const activeReviewSource = (showingDraft ? draftTab?.reviewSource : activeSession?.reviewSource) || null;
  const reviewSourceTitle = activeReviewSource
    ? activeReviewSource.sourceTitle ||
      sessions.find((s) => s.sessionId === activeReviewSource.sourceSessionId)?.title ||
      activeReviewSource.sourceSessionId
    : '';
  const reviewSourceAvailable = Boolean(
    activeReviewSource && sessions.some((s) => s.sessionId === activeReviewSource.sourceSessionId),
  );
  const workspacePresets = prefs.presetsByCwd?.[workspace.cwd] || [];
  const handleOpenReviewSource = () => {
    if (!activeReviewSource) return;
    if (!reviewSourceAvailable) {
      showToast('Source session is no longer available');
      return;
    }
    void handleSelectSession(activeReviewSource.sourceSessionId);
  };
  // #123: on a blank session in a directory that already has prior sessions,
  // default to the agent last used in that directory (if available).
  const directoryAgentId =
    !activeSession &&
    sessions.length > 0 &&
    agents.some((a) => a.id === sessions[0].agentId && a.status === 'available')
      ? sessions[0].agentId
      : null;
  const selectedAgentId =
    switchingAgentId ||
    activeSession?.agentId ||
    (showingDraft ? draftTab!.agentId : null) ||
    ephemeralAgent ||
    directoryAgentId ||
    prefs.agent;
  const activeAgent = agents.find((a) => a.id === selectedAgentId) || agents[0];
  const currentCaps = agentCaps[selectedAgentId] || {};
  const switchingCaps = switchingAgentId ? agentCaps[switchingAgentId] : null;
  const composerModels = switchingAgentId
    ? switchingCaps?.models?.length
      ? switchingCaps.models
      : []
    : currentCaps.models || [];
  const modelsLoading = !capsProbeFailed[selectedAgentId] && (switchingAgentId ? !switchingCaps : !agentCaps[selectedAgentId]);
  const composerModes = switchingAgentId ? switchingCaps?.modes || [] : currentCaps.modes || [];
  const composerCommands = switchingAgentId ? switchingCaps?.commands || [] : currentCaps.commands || [];
  const rawFallbackEffort = currentCaps.effort ?? null;
  const resolvedFallbackEffort: EffortConfig | null =
    rawFallbackEffort &&
    activeSession?.effortValue &&
    rawFallbackEffort.options.some((o) => o.id === activeSession.effortValue)
      ? { ...rawFallbackEffort, currentValue: activeSession.effortValue }
      : rawFallbackEffort;
  const composerEffort: EffortConfig | null = switchingAgentId
    ? switchingCaps?.effort ?? null
    : showingDraft
      ? draftEffort(rawFallbackEffort, draftTab!)
      : activeSession && activeSession.sessionId in sessionEffortMap
      ? sessionEffortMap[activeSession.sessionId]
      : resolvedFallbackEffort;
  const starterChips = buildStarterChips(composerCommands);
  // #157: local /widgets + /genui join only the Composer `/` autocomplete
  // (deduplicated against agent commands); starter chips stay agent-only above.
  const composerCommandsWithWidgets: SlashCommand[] = [...composerCommands];
  for (const cmd of LOCAL_WIDGET_COMMANDS) {
    if (!composerCommandsWithWidgets.some((c) => c.name === cmd.name)) composerCommandsWithWidgets.push(cmd);
  }
  const workspaceWidgetsEnabled = prefs.widgetsEnabledByCwd?.[workspace.cwd] === true;
  // #79: server-side turn start keeps the live elapsed timer accurate across polls/reloads.
  const activeTurnStartedAt = activeRun?.startedAt ?? null;
  // #79: three most recently updated sessions for the empty tab (sessions are already sorted by updatedAt).
  // #179: only sessions the user started belong in the Chats space.
  const recentSessions = chatSessions
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .filter((s) => s.sessionId !== activeSession?.sessionId)
    .slice(0, 3);
  const selectedModelId = normalizeModelId(
    switchingAgentId && switchingAgentId !== activeSession?.agentId
      ? prefs.modelsByAgent[switchingAgentId] || null
      : activeSession?.modelId || (showingDraft ? draftTab!.modelId : null) || prefs.modelsByAgent[selectedAgentId] || null,
    composerModels,
  );
  // #73: Retry is only offered when there is a prior user prompt to re-send and no turn is running.
  const canRetryLastPrompt = Boolean(activeSession && lastUserPrompt?.text && !isStreaming);
  const statusToast = restartPending ? 'Restarting agent…' : isStopping ? 'Stopping…' : toast;
  // #124/#125: remember each real session active in this workspace + conversation scope;
  // a scope change (project or conversation switch) starts a fresh list.
  keptTabsRef.current = trackKeptTabs(keptTabsRef.current, keptTabScope(workspace), activeSession?.sessionId);

  // #199: streamed delta batches re-render App ~25x/s. Hand the memoized
  // children (TopBar, Composer, StatusStrip, banners) stable references so they
  // only re-render when their own data changes. Stable callbacks always call the
  // latest handler, so behavior is unchanged.
  const stableTabAttention = useStableValue(tabAttention);
  const stableGeminiSummary = useStableValue(geminiSummary);
  const stableWaitingSessionIds = useStableValue(waitingSessionIds);
  const stableWorkspacePresets = useStableValue(workspacePresets);
  const stableSpacePermissions = useStableValue(spacePermissions);
  const stableSpaceElicitations = useStableValue(spaceElicitations);
  const stableComposerModels = useStableValue(composerModels);
  const stableComposerModes = useStableValue(composerModes);
  const stableComposerEffort = useStableValue(composerEffort);
  const stableComposerCommands = useStableValue(composerCommandsWithWidgets);
  const stableSiblingSessions = useStableValue(chatSessions.filter((s) => s.sessionId !== activeSession?.sessionId));
  const stableSpaceChange = useStableCallback(handleSpaceChange);
  const stableOpenSession = useStableCallback(openSession);
  const stableNewSession = useStableCallback(handleNewSession);
  const stableDeleteSession = useStableCallback(handleDeleteSession);
  const stableDeleteSessions = useStableCallback(handleDeleteSessions);
  const stableDeleteRunSet = useStableCallback(handleDeleteRunSet);
  const stableDeleteRunSets = useStableCallback(handleDeleteRunSets);
  const stableClearFinished = useStableCallback(handleClearFinished);
  const stableCloseTab = useStableCallback(handleCloseTab);
  const stablePinWorkspace = useStableCallback(handlePinWorkspace);
  const stableSwitchWorkspace = useStableCallback(handleSwitchWorkspace);
  const stableFollowActiveWorkspace = useStableCallback(handleFollowActiveWorkspace);
  const stableApplyPreset = useStableCallback(handleApplyWorkspacePreset);
  const stableSavePreset = useStableCallback(handleSaveWorkspacePreset);
  const stableDeletePreset = useStableCallback(handleDeleteWorkspacePreset);
  const stableToggleWidgets = useStableCallback((enabled: boolean) => void applyWorkspaceWidgetsEnabled(enabled, workspace.cwd));
  const stableStageReviewToTab = useStableCallback(handleStageReviewToTab);
  const stableStageReviewInNewTab = useStableCallback(handleStageReviewInNewTab);
  const stableSwitchWorkspaceNow = useStableCallback(() => refreshBootstrap(null));
  const stableRespondPermission = useStableCallback(handleRespondPermission);
  const stableRespondElicitation = useStableCallback(handleRespondElicitation);
  const stableStop = useStableCallback(handleStop);
  const stableSelectAgent = useStableCallback(handleSelectAgent);
  const stableSelectModel = useStableCallback(handleSelectModel);
  const stableSelectEffort = useStableCallback(handleSelectEffort);
  const stableSelectMode = useStableCallback(handleSelectMode);
  const changesProps = useStableValue(
    workspace.cwd
      ? {
          sessionKey: activeSession?.sessionId || null,
          refreshSeq: changesRefreshSeq,
          canSendToHost,
          canOpenFiles,
          siblingSessions: stableSiblingSessions,
          reviewAgents: agents,
          onFetchChangeset: handleFetchChangeset,
          onSendToGemini: stableSendToGemini,
          onStageReviewToTab: stableStageReviewToTab,
          onStageReviewInNewTab: stableStageReviewInNewTab,
          onCopyText: stableCopyText,
          onOpenFile: stableOpenFile,
        }
      : undefined,
  );
  const showRunStrip = Boolean(status && activeRun);
  const runStripStep = status?.step ?? '';
  const runStripSteps = status?.steps ?? 0;
  const runStripTurnId = activeRun?.turnId;
  const runStripStartedAt = activeRun?.startedAt as number;
  const runStrip = useMemo(
    () =>
      showRunStrip
        ? <RunStrip key={runStripTurnId} step={runStripStep} steps={runStripSteps} startedAt={runStripStartedAt} waiting={awaitingApproval} />
        : undefined,
    [showRunStrip, runStripStep, runStripSteps, runStripTurnId, runStripStartedAt, awaitingApproval],
  );

  if (connectError) {
    return (
      <div className="acp-shell">
        <div className="error-banner">{connectError.message}</div>
      </div>
    );
  }

  if (!bootstrapped) {
    return (
      <div className="acp-shell">
        <div className="acp-boot-loading" role="status" aria-label="Loading ACP">
          Loading…
        </div>
      </div>
    );
  }

  return (
    <div className="acp-shell" ref={setShellEl}>
      <TopBar
        sessions={sessions}
        draftSession={draftTab}
        keepIds={keptTabsRef.current.ids}
        agentNames={agentNames}
        activeSession={activeSession || (showingDraft ? draftTab : null)}
        space={space}
        onSpaceChange={stableSpaceChange}
        geminiSummary={stableGeminiSummary}
        workspace={workspace}
        backgroundRuns={backgroundRuns}
        runSets={runActivity?.scope === runsScope ? runActivity.data.runSets : undefined}
        runs={runActivity?.scope === runsScope ? runActivity.data.runs : undefined}
        onRefreshRuns={refreshRunSets}
        attention={stableTabAttention}
        onSelectSession={stableOpenSession}
        onNewSession={stableNewSession}
        onDeleteSession={stableDeleteSession}
        onDeleteSessions={stableDeleteSessions}
        onDeleteRunSet={stableDeleteRunSet}
        onDeleteRunSets={stableDeleteRunSets}
        onClearFinished={stableClearFinished}
        waitingSessionIds={stableWaitingSessionIds}
        queues={queues}
        onCloseTab={stableCloseTab}
        closedIds={closedTabIds}
        onPinWorkspace={stablePinWorkspace}
        onSwitchWorkspace={stableSwitchWorkspace}
        onFollowActiveWorkspace={stableFollowActiveWorkspace}
        presets={stableWorkspacePresets}
        agents={agents}
        onApplyPreset={stableApplyPreset}
        onSavePreset={stableSavePreset}
        onDeletePreset={stableDeletePreset}
        widgetsEnabled={workspaceWidgetsEnabled}
        onToggleWidgets={stableToggleWidgets}
        changes={changesProps}
      />

      <StatusStrip
        deferredWorkspaceCwd={deferredWorkspaceCwd}
        workspaceCwd={workspace.cwd}
        pinned={workspace.pinned}
        hookCwd={workspace.hookCwd}
        onSwitchWorkspaceNow={stableSwitchWorkspaceNow}
        onFollowActiveWorkspace={stableFollowActiveWorkspace}
      />

      {errorBanner && (
        <div className="error-banner" role="alert">
          <span>{errorBanner}</span>
          <span className="error-banner-actions">
            {crashBannerAgentId && (
              <>
                {canRetryLastPrompt && (
                  <button type="button" className="error-banner-action" title="Resend last prompt" onClick={handleRetryLastPrompt}>
                    Retry
                  </button>
                )}
                <button type="button" className="error-banner-action" disabled={isStreaming || restartPending} onClick={() => handleRestartAgent(crashBannerAgentId)}>
                  Restart agent
                </button>
              </>
            )}
            <button type="button" onClick={() => setErrorBanner(null)} aria-label="Dismiss error">
              ×
            </button>
          </span>
        </div>
      )}

      <GeminiSpace
        active={space === 'gemini'}
        rows={geminiRows}
        agents={agents}
        selectedId={activeSession?.sessionId || null}
        follow={follow}
        wide={wideLayout}
        listOpen={geminiListOpen}
        onToggleList={() => setGeminiListOpen((open) => !open)}
        onSelect={handlePickAgent}
        onToggleFollow={() => setFollow((on) => !on)}
        onClearDone={handleClearDoneAgents}
        onCloseAgent={handleCloseAgent}
      >
      <Transcript
        items={transcript}
        activeAgentName={activeAgent?.name || 'ACP'}
        models={composerModels}
        activeModelId={selectedModelId}
        workspaceName={basename(workspace.cwd || '.')}
        workspaceCwd={workspace.cwd}
        canSendToHost={canSendToHost}
        canAttachToHost={canAttachToHost}
        canOpenFiles={canOpenFiles}
        onSendToGemini={stableSendToGemini}
        onAttachToGemini={stableAttachToGemini}
        onCopyText={stableCopyText}
        onOpenFile={stableOpenFile}
        onOpenLink={stableOpenLink}
        onOpenFileLink={stableOpenFileLink}
        sessionKey={activeSession?.sessionId || null}
        starterChips={starterChips}
        onPickStarter={(text) => setComposerInsert((prev) => ({ seq: prev.seq + 1, text }))}
        onRetry={canRetryLastPrompt ? handleRetryLastPrompt : undefined}
        onRestart={isStreaming ? undefined : handleRestartAgent}
        restartPending={restartPending}
        activeTurnStartedAt={activeTurnStartedAt}
        isStreaming={isStreaming}
        recentSessions={recentSessions}
        onSelectSession={openSession}
        sse={sseConfig}
        widgetTheme={widgetTheme}
        widgetHeights={widgetHeights}
        onExpandWidget={handleExpandWidget}
        onRegisterWidgetWindow={registerWidgetWindow}
        onUnregisterWidgetWindow={unregisterWidgetWindow}
      />

      <PermissionBanner
        permissions={stableSpacePermissions}
        activeSessionId={activeSession?.sessionId || null}
        sessions={sessions}
        agents={agents}
        onRespond={stableRespondPermission}
        onJumpToSession={stableOpenSession}
      />

      <ElicitationBanner
        elicitations={stableSpaceElicitations}
        activeSessionId={activeSession?.sessionId || null}
        sessions={sessions}
        agents={agents}
        onRespond={stableRespondElicitation}
        onJumpToSession={stableOpenSession}
      />

      {activeReviewSource && (
        <ReviewLinkBar
          source={activeReviewSource}
          sourceTitle={reviewSourceTitle}
          sourceAvailable={reviewSourceAvailable}
          onOpenSource={handleOpenReviewSource}
        />
      )}

      <Composer
        runStrip={runStrip}
        agents={agents}
        selectedAgentId={selectedAgentId}
        models={stableComposerModels}
        modelsLoading={modelsLoading}
        selectedModelId={selectedModelId}
        effort={stableComposerEffort}
        modes={stableComposerModes}
        selectedMode={showingDraft ? draftTab!.modeId : prefs.mode}
        commands={stableComposerCommands}
        isStreaming={isStreaming}
        onSend={stableHandleSend}
        onStop={stableStop}
        isStopping={isStopping}
        onSelectAgent={stableSelectAgent}
        onSelectModel={stableSelectModel}
        onSelectEffort={stableSelectEffort}
        onSelectMode={stableSelectMode}
        onSearchFiles={handleSearchFiles}
        focusSeq={composerFocusSeq}
        insert={composerInsert}
        sessionId={activeSession?.sessionId || (showingDraft ? draftTab!.sessionId : null)}
        drafts={drafts}
        onDraftChange={handleDraftChange}
        queue={activeSession ? queues[activeSession.sessionId] || null : null}
        queueItems={activeSession ? queueItems[activeSession.sessionId] ?? null : null}
        onLoadQueue={handleLoadQueue}
        onQueueUpdate={handleQueueUpdate}
        onQueueMove={handleQueueMove}
        onQueueRemove={handleQueueRemove}
        onClearQueue={handleClearQueue}
        onResumeQueue={handleResumeQueue}
        hasMessages={transcript.length > 0}
        usage={activeSession?.usage ?? null}
        widgetContext={activeSession?.sessionId ? widgetContextBySession[activeSession.sessionId] || null : null}
        onClearWidgetContext={handleClearWidgetContext}
        placeholder={geminiPlaceholder}
      />
      </GeminiSpace>

      {expandedWidget && (
        <WidgetOverlay
          widgetId={expandedWidget.widgetId}
          title={expandedWidget.title}
          sse={sseConfig}
          theme={widgetTheme}
          onClose={handleCloseWidgetOverlay}
          onRegisterWindow={registerWidgetWindow}
          onUnregisterWindow={unregisterWidgetWindow}
        />
      )}

      {statusToast && <div className="toast" aria-hidden="true">{statusToast}</div>}
      <div className="sr-only" role="status" aria-live="polite">
        {statusToast || (isStreaming ? 'Generating response…' : '')}
      </div>
    </div>
  );
}
