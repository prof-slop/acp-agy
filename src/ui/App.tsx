import React, { useCallback, useEffect, useRef, useState } from 'react';
import { buildStarterChips } from './starterChips';
import { useApp, useHostStyles } from '@modelcontextprotocol/ext-apps/react';
import { ResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { TopBar, selectVisibleTabs } from './components/TopBar';
import { StatusStrip } from './components/StatusStrip';
import { Transcript } from './components/Transcript';
import { PermissionBanner } from './components/PermissionBanner';
import { Composer } from './components/Composer';
import { applyTranscriptEvents } from './transcriptEvents';
import { formatAgentErrorBanner } from './agentErrors';
export { formatAgentErrorBanner } from './agentErrors';
import type {
  AgentCapabilities,
  AgentDescriptor,
  BackgroundRun,
  BootstrapPayload,
  EffortConfig,
  PendingPermission,
  PrefsState,
  SessionRecord,
  SessionUsage,
  TranscriptItem,
  WorkspaceState,
} from './types';

/** Returns a function with constant identity that always calls the latest `fn`. */
function useStableCallback<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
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

export function App() {
  const viewIdRef = useRef(`view_${Math.random().toString(36).slice(2, 10)}`);
  const seqRef = useRef(0);
  const bootstrapSeqRef = useRef(0);
  const agentSwitchSeqRef = useRef(0);
  const activeSessionRef = useRef<SessionRecord | null>(null);
  const isStreamingRef = useRef(false);
  const agentsRef = useRef<AgentDescriptor[]>([]);
  const transcriptRef = useRef<TranscriptItem[]>([]);
  // #73: mirrors the crash-banner agent so the poll loop can react without stale closures.
  const crashBannerAgentIdRef = useRef<string | null>(null);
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
  const [agentCaps, setAgentCaps] = useState<Record<string, AgentCapabilities>>({});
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
  const [transcript, setTranscript] = useState<TranscriptItem[]>([]);
  const [pendingPermissions, setPendingPermissions] = useState<PendingPermission[]>([]);
  const [backgroundRuns, setBackgroundRuns] = useState<BackgroundRun[]>([]);
  const [deferredWorkspaceCwd, setDeferredWorkspaceCwd] = useState<string | null>(null);
  const [ephemeralCwd, setEphemeralCwd] = useState<string | null>(null);
  const [ephemeralAgent, setEphemeralAgent] = useState<string | null>(null);
  const [bootstrapped, setBootstrapped] = useState(false);
  const [sseConfig, setSseConfig] = useState<{ url: string; token: string } | null>(null);
  const [sseFailedKey, setSseFailedKey] = useState<string | null>(null);
  const [toolInitSeq, setToolInitSeq] = useState(0);
  const [switchingAgentId, setSwitchingAgentId] = useState<string | null>(null);
  const [errorBanner, setErrorBannerState] = useState<string | null>(null);
  // #73: agent id when the current banner came from an `agent/status` crash.
  const [crashBannerAgentId, setCrashBannerAgentId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  // Bumped only by user-initiated session switches so the composer takes focus then,
  // and never on bootstrap or poll-driven session changes (#23).
  const [composerFocusSeq, setComposerFocusSeq] = useState(0);
  // #46/#66: fills the composer draft without sending (starter chips, staged drop-offs).
  const [composerInsert, setComposerInsert] = useState<{ seq: number; text: string }>({ seq: 0, text: '' });

  const pendingInitRef = useRef<{ cwd?: string | null; agent?: string | null; sessionId?: string | null }>({});

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 2200);
  }, []);

  const setErrorBanner = useCallback((text: string | null, crashAgentId: string | null = null) => {
    setErrorBannerState(text);
    const id = text ? crashAgentId : null;
    crashBannerAgentIdRef.current = id;
    setCrashBannerAgentId(id);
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

  const isStreaming = Boolean(
    activeSession && backgroundRuns.some((r) => r.sessionId === activeSession.sessionId),
  );

  let lastUserPrompt: TranscriptItem | null = null;
  for (let i = transcript.length - 1; i >= 0; i -= 1) {
    if (transcript[i].kind === 'user') {
      lastUserPrompt = transcript[i];
      break;
    }
  }
  transcriptRef.current = transcript;

  useEffect(() => {
    activeSessionRef.current = activeSession;
    isStreamingRef.current = isStreaming;
    agentsRef.current = agents;
  }, [activeSession, isStreaming, agents]);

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

  const probeAgentCaps = useCallback(
    // #73: `force` triggers a real reconnect/restart on the server when invoked
    // from the crash-recovery UI.
    async (agentId: string, cwd?: string, force?: boolean) => {
      try {
        const res = await callTool<AgentCapabilities & { agentId: string; status: string }>(
          'acp_agent_probe',
          force ? { agentId, cwd, force: true } : { agentId, cwd },
        );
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
      } catch (err: any) {
        if (force) {
          setErrorBanner(err?.message || `Failed to restart agent "${agentId}".`, agentId);
        }
        // Non-fatal on passive probe: agent may require login or not be ready yet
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
      if (init.agent) setEphemeralAgent(init.agent);

      const data = await callTool<BootstrapPayload>(
        'acp_bootstrap',
        requestedCwd ? { cwd: requestedCwd } : {},
      );
      if (seq !== bootstrapSeqRef.current) return;
      seqRef.current = data.seq || 0;
      workspaceCwdRef.current = data.workspace.cwd || '';
      setWorkspace(data.workspace);
      agentsRef.current = data.agents || [];
      setAgents(data.agents || []);
      setPrefs(data.prefs);
      setSessions(data.sessions || []);
      setPendingPermissions(data.pendingPermissions || []);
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

      const targetAgent = init.agent || nextActive?.agentId || data.prefs.agent;
      if (targetAgent) {
        probeAgentCaps(targetAgent, requestedCwd || data.workspace.cwd);
      }
    } catch (err: any) {
      if (seq !== bootstrapSeqRef.current) return;
      setErrorBanner(err?.message || 'Failed to connect to ACP server.');
      setBootstrapped(true);
    }
  }, [callTool, probeAgentCaps, applyStagedDraft, rememberSessionEffort]);

  useEffect(() => {
    if (isConnected && app) {
      refreshBootstrap();
    }
  }, [isConnected, app, toolInitSeq, refreshBootstrap]);

  const applyEventBatch = useCallback(
    async (res: any): Promise<boolean> => {
      if (!res || typeof res !== 'object') return false;
      if (res.truncated) {
        await refreshBootstrap();
        return true;
      }
      if (typeof res.seq === 'number') seqRef.current = res.seq;
      if (Array.isArray(res.pendingPermissions)) setPendingPermissions(res.pendingPermissions);
      if (Array.isArray(res.backgroundRuns)) setBackgroundRuns(res.backgroundRuns);

      const events = Array.isArray(res.events) ? res.events : [];
      let hasTranscriptEvents = false;
      let batchErrorItem: any = null;
      for (const evt of events) {
        if ((evt.type === 'session/delta' && evt.payload?.id) || (evt.type === 'session/item' && evt.payload?.item)) {
          hasTranscriptEvents = true;
          if (evt.type === 'session/item' && evt.payload.item?.kind === 'error' && evt.payload.sessionId === activeSessionRef.current?.sessionId) {
            batchErrorItem = evt.payload.item;
          }
        } else if (evt.type === 'session/created' && evt.payload?.session) {
          const created = evt.payload.session as SessionRecord;
          setSessions((prev) => [created, ...prev.filter((s) => s.sessionId !== created.sessionId)]);
          if (!activeSessionRef.current) {
            activeSessionRef.current = created;
            setActiveSession(created);
          }
        } else if (evt.type === 'session/updated' && evt.payload?.session) {
          const updated = evt.payload.session as SessionRecord;
          setSessions((prev) => prev.map((s) => (s.sessionId === updated.sessionId ? updated : s)));
          if (activeSessionRef.current?.sessionId === updated.sessionId) {
            activeSessionRef.current = updated;
            setActiveSession(updated);
          }
        } else if (evt.type === 'session/deleted' && evt.payload?.sessionId) {
          const deletedId = evt.payload.sessionId as string;
          setSessions((prev) => prev.filter((s) => s.sessionId !== deletedId));
          setSessionEffortMap((prev) => {
            if (!(deletedId in prev)) return prev;
            const next = { ...prev };
            delete next[deletedId];
            return next;
          });
        } else if (evt.type === 'session/meta' && evt.payload) {
          if (evt.payload.agentId) {
            setAgentCaps((prev) => ({
              ...prev,
              [evt.payload.agentId]: {
                ...(prev[evt.payload.agentId] || {}),
                ...(Array.isArray(evt.payload.models) ? { models: evt.payload.models } : {}),
                ...(Array.isArray(evt.payload.modes) ? { modes: evt.payload.modes } : {}),
                ...(Array.isArray(evt.payload.configOptions) ? { configOptions: evt.payload.configOptions } : {}),
                ...('effort' in evt.payload ? { effort: evt.payload.effort ?? null } : {}),
                ...(evt.payload.currentModeId ? { currentModeId: evt.payload.currentModeId } : {}),
                ...(evt.payload.currentModelId ? { currentModelId: evt.payload.currentModelId } : {}),
              },
            }));
          }
          if (evt.payload.sessionId && 'effort' in evt.payload) {
            setSessionEffortMap((prev) => ({
              ...prev,
              [evt.payload.sessionId]: evt.payload.effort ?? null,
            }));
          }
          // #76: usage meta arrives as { sessionId, usage } with no agentId, so it must
          // be handled outside the agentId gate or the composer meter would never move.
          if (typeof evt.payload.sessionId === 'string' && evt.payload.usage !== undefined) {
            const usageSessionId = evt.payload.sessionId as string;
            const usage = (
              evt.payload.usage && typeof evt.payload.usage === 'object' ? evt.payload.usage : null
            ) as SessionUsage | null;
            setSessions((prev) => prev.map((s) => (s.sessionId === usageSessionId ? { ...s, usage } : s)));
            const currentActive = activeSessionRef.current;
            if (currentActive && currentActive.sessionId === usageSessionId) {
              const nextActive = { ...currentActive, usage };
              activeSessionRef.current = nextActive;
              setActiveSession(nextActive);
            }
          }
        } else if (evt.type === 'session/draft' && evt.payload?.sessionId && typeof evt.payload.text === 'string') {
          // #66: passive drop-off fills the composer of the targeted tab.
          const draftSessionId = evt.payload.sessionId as string;
          const draftText = evt.payload.text as string;
          if (draftSessionId === activeSessionRef.current?.sessionId) {
            setComposerInsert((prev) => ({ seq: prev.seq + 1, text: draftText }));
            delete stagedDraftsRef.current[draftSessionId];
          } else {
            stagedDraftsRef.current[draftSessionId] = draftText;
          }
        } else if (evt.type === 'agent/commands' && evt.payload?.agentId) {
          setAgentCaps((prev) => ({
            ...prev,
            [evt.payload.agentId]: {
              ...(prev[evt.payload.agentId] || {}),
              commands: evt.payload.commands || [],
            },
          }));
        } else if (evt.type === 'prefs/updated' && evt.payload?.prefs) {
          setPrefs(evt.payload.prefs);
        } else if (evt.type === 'agent/status' && evt.payload?.state === 'error') {
          const lastItem = transcriptRef.current[transcriptRef.current.length - 1];
          if (!(activeSessionRef.current && lastItem?.kind === 'error')) {
            setErrorBanner(formatAgentErrorBanner(evt.payload, agentsRef.current), evt.payload.agentId || null);
          }
        } else if (evt.type === 'workspace/changed' && evt.payload?.workspace) {
          const nextWs = evt.payload.workspace as WorkspaceState;
          const isDifferentCwd =
            typeof evt.payload.cwdChanged === 'boolean'
              ? evt.payload.cwdChanged
              : Boolean(workspaceCwdRef.current && nextWs.cwd && nextWs.cwd !== workspaceCwdRef.current);
          if (isStreamingRef.current) {
            if (isDifferentCwd) {
              setDeferredWorkspaceCwd(nextWs.cwd);
            } else {
              // Same project, different conversation: no redundant Switch banner.
              setDeferredWorkspaceCwd(null);
            }
          } else {
            setEphemeralCwd(null);
            workspaceCwdRef.current = nextWs.cwd || '';
            setWorkspace(nextWs);
            setDeferredWorkspaceCwd(null);
            refreshBootstrap(null);
          }
        }
      }
      if (batchErrorItem && crashBannerAgentIdRef.current) {
        setErrorBanner(null);
      }
      if (hasTranscriptEvents) {
        setTranscript((prev) => {
          const next = applyTranscriptEvents(prev, events, activeSessionRef.current?.sessionId || null);
          transcriptRef.current = next;
          return next;
        });
      }
      return false;
    },
    [refreshBootstrap],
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
      const streamUrl = `${sseConfig.url}?token=${encodeURIComponent(sseConfig.token)}&afterSeq=${seqRef.current}&viewId=${encodeURIComponent(viewIdRef.current)}`;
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

  const handleSelectSession = async (sessionId: string) => {
    // #73: a session switch discards stale error banners for the previous tab.
    setErrorBanner(null);
    try {
      const opened = await callTool<any>('acp_session_open', { sessionId });
      activeSessionRef.current = opened.session;
      setActiveSession(opened.session);
      setTranscript(opened.transcript || []);
      setPrefs((prev) =>
        prev.agent === opened.session.agentId ? prev : { ...prev, agent: opened.session.agentId },
      );
      requestComposerFocus();
      // #66: a staged drop-off draft lands in this tab's composer once, then clears.
      applyStagedDraft(sessionId, opened.stagedDraft || stagedDraftsRef.current[sessionId] || null);
      if (opened.agentError) setErrorBanner(opened.agentError);
      if (opened.capabilities) {
        setAgentCaps((prev) => ({ ...prev, [opened.session.agentId]: opened.capabilities }));
        rememberSessionEffort(opened.session, opened.capabilities, opened.agentError);
      }
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to open session');
    } finally {
      bootstrapSeqRef.current += 1;
    }
  };

  const handleNewSession = async () => {
    // #73: starting a fresh session discards stale error banners.
    setErrorBanner(null);
    try {
      const created = await callTool<any>('acp_session_create', {
        agentId: activeSession?.agentId || prefs.agent,
        cwd: workspace.cwd,
        mode: prefs.mode,
      });
      setActiveSession(created.session);
      setTranscript([]);
      setSessions((prev) => [created.session, ...prev.filter((s) => s.sessionId !== created.session.sessionId)]);
      requestComposerFocus();
      if (created.agentError) setErrorBanner(created.agentError);
      if (created.capabilities) {
        setAgentCaps((prev) => ({ ...prev, [created.session.agentId]: created.capabilities }));
        rememberSessionEffort(created.session, created.capabilities, created.agentError);
      }
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to start session');
    } finally {
      bootstrapSeqRef.current += 1;
    }
  };

  const handleDeleteSession = async (sessionId: string) => {
    try {
      const res = await callTool<{ ok?: boolean; agentDeleted?: boolean; agentClosed?: boolean; warning?: string }>(
        'acp_session_delete',
        { sessionId },
      );
      const remaining = sessions.filter((s) => s.sessionId !== sessionId);
      setSessions(remaining);
      if (activeSession?.sessionId === sessionId) {
        const nextTab = selectVisibleTabs(remaining, null, workspace.conversationId)[0] || null;
        if (nextTab) {
          await handleSelectSession(nextTab.sessionId);
        } else {
          setActiveSession(null);
          setTranscript([]);
        }
      }
      if (res?.warning) {
        showToast(res.warning);
      }
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to delete session');
    }
  };

  const handleSelectAgent = async (agentId: string) => {
    const seq = ++agentSwitchSeqRef.current;
    setSwitchingAgentId(agentId);
    setErrorBanner(null);
    void probeAgentCaps(agentId, workspace.cwd);

    try {
      const hasTurns = transcript.length > 0;
      let deletedSessionId: string | null = null;
      if (!hasTurns && activeSession) {
        deletedSessionId = activeSession.sessionId;
        await callTool('acp_session_configure', { agentId });
        if (agentSwitchSeqRef.current !== seq) return;
      }
      const created = await callTool<any>('acp_session_create', {
        agentId,
        cwd: workspace.cwd,
        mode: prefs.mode,
      });
      if (agentSwitchSeqRef.current !== seq) return;
      if (deletedSessionId) {
        await callTool('acp_session_delete', { sessionId: deletedSessionId });
        if (agentSwitchSeqRef.current !== seq) return;
      }

      activeSessionRef.current = created.session;
      setActiveSession(created.session);
      setTranscript([]);
      setEphemeralAgent(null);
      setSessions((prev) => [
        created.session,
        ...prev.filter((s) => s.sessionId !== created.session.sessionId && s.sessionId !== deletedSessionId),
      ]);
      setPrefs((p) => ({ ...p, agent: agentId }));
      if (created.capabilities) {
        setAgentCaps((prev) => ({ ...prev, [agentId]: created.capabilities }));
        rememberSessionEffort(created.session, created.capabilities, created.agentError);
      }
      if (created.agentError) setErrorBanner(created.agentError);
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
    try {
      const targetAgent = activeSession?.agentId || prefs.agent;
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

  const handleSend = async (text: string, files: string[]) => {
    setErrorBanner(null);
    try {
      const res = await callTool<any>('acp_prompt_send', {
        sessionId: activeSession?.sessionId,
        text,
        files,
        agentId: activeSession?.agentId || ephemeralAgent || prefs.agent,
        cwd: effectiveCwd,
        mode: prefs.mode,
      });
      setEphemeralAgent(null);
      if (!activeSession || activeSession.sessionId !== res.sessionId) {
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

  const handleStop = async () => {
    if (!activeSession) return;
    try {
      await callTool('acp_prompt_cancel', { sessionId: activeSession.sessionId });
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to stop turn');
    }
  };

  // #73: retry the last user prompt in the active session. Re-sending via handleSend
  // clears the error banner and respawns the crashed agent through acp-hub.
  const handleRetryLastPrompt = async () => {
    if (isStreaming || !activeSession || !lastUserPrompt?.text) return;
    await handleSend(lastUserPrompt.text, lastUserPrompt.files || []);
  };

  // #73: reconnect the active agent (fresh probe) so the user can verify it is
  // healthy again without re-sending a prompt.
  const handleRestartAgent = async () => {
    setErrorBanner(null);
    const agentId = activeSession?.agentId || selectedAgentId || prefs.agent;
    await probeAgentCaps(agentId, workspace.cwd, true);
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

  const handlePinWorkspace = async (cwd: string) => {
    try {
      setEphemeralCwd(null);
      const res = await callTool<any>('acp_workspace_set', { cwd });
      setWorkspace(res.workspace);
      setSessions(res.sessions || []);
      setActiveSession(res.sessions?.[0] || null);
      setTranscript([]);
      if (res.sessions?.[0]) {
        handleSelectSession(res.sessions[0].sessionId);
      }
    } catch (err: any) {
      setErrorBanner(err?.message || 'Failed to update workspace');
    }
  };

  const handleFollowActiveWorkspace = async () => {
    try {
      setEphemeralCwd(null);
      const res = await callTool<any>('acp_workspace_set', { followActive: true });
      setWorkspace(res.workspace);
      setSessions(res.sessions || []);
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

  const effectiveCwd = ephemeralCwd || workspace.cwd;
  const selectedAgentId = switchingAgentId || activeSession?.agentId || ephemeralAgent || prefs.agent;
  const activeAgent = agents.find((a) => a.id === selectedAgentId) || agents[0];
  const currentCaps = agentCaps[selectedAgentId] || {};
  const switchingCaps = switchingAgentId ? agentCaps[switchingAgentId] : null;
  const composerModels = switchingAgentId
    ? switchingCaps?.models?.length
      ? switchingCaps.models
      : []
    : currentCaps.models || [];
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
    : activeSession && activeSession.sessionId in sessionEffortMap
      ? sessionEffortMap[activeSession.sessionId]
      : resolvedFallbackEffort;
  const starterChips = buildStarterChips(composerCommands);
  const selectedModelId =
    switchingAgentId && switchingAgentId !== activeSession?.agentId
      ? prefs.modelsByAgent[switchingAgentId] || null
      : activeSession?.modelId || prefs.modelsByAgent[selectedAgentId] || null;
  // #73: Retry is only offered when there is a prior user prompt to re-send and no turn is running.
  const canRetryLastPrompt = Boolean(activeSession && lastUserPrompt?.text && !isStreaming);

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
    <div className="acp-shell">
      <TopBar
        sessions={sessions}
        activeSession={activeSession}
        workspace={workspace}
        backgroundRuns={backgroundRuns}
        onSelectSession={handleSelectSession}
        onNewSession={handleNewSession}
        onDeleteSession={handleDeleteSession}
        onPinWorkspace={handlePinWorkspace}
        onFollowActiveWorkspace={handleFollowActiveWorkspace}
      />

      <StatusStrip
        backgroundRuns={backgroundRuns}
        activeSessionId={activeSession?.sessionId || null}
        agents={agents}
        deferredWorkspaceCwd={deferredWorkspaceCwd}
        onJumpToSession={handleSelectSession}
        onSwitchWorkspaceNow={() => refreshBootstrap(null)}
      />

      {errorBanner && (
        <div className="error-banner" role="alert">
          <span>{errorBanner}</span>
          <span className="error-banner-actions">
            {crashBannerAgentId && (
              <>
                {canRetryLastPrompt && (
                  <button type="button" className="error-banner-action" onClick={handleRetryLastPrompt}>
                    Retry
                  </button>
                )}
                <button type="button" className="error-banner-action" onClick={handleRestartAgent}>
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

      <Transcript
        items={transcript}
        activeAgentName={activeAgent?.name || 'ACP'}
        models={composerModels}
        activeModelId={selectedModelId}
        workspaceName={basename(workspace.cwd || '.')}
        canSendToHost={canSendToHost}
        canAttachToHost={canAttachToHost}
        canOpenFiles={canOpenFiles}
        onSendToGemini={stableSendToGemini}
        onAttachToGemini={stableAttachToGemini}
        onCopyText={stableCopyText}
        onOpenFile={stableOpenFile}
        onOpenLink={stableOpenLink}
        sessionKey={activeSession?.sessionId || null}
        starterChips={starterChips}
        onPickStarter={(text) => setComposerInsert((prev) => ({ seq: prev.seq + 1, text }))}
        onRetry={canRetryLastPrompt ? handleRetryLastPrompt : undefined}
        onRestart={handleRestartAgent}
      />

      <PermissionBanner
        permissions={pendingPermissions}
        activeSessionId={activeSession?.sessionId || null}
        sessions={sessions}
        agents={agents}
        onRespond={handleRespondPermission}
        onJumpToSession={handleSelectSession}
      />

      <Composer
        agents={agents}
        selectedAgentId={selectedAgentId}
        models={composerModels}
        selectedModelId={selectedModelId}
        effort={composerEffort}
        modes={composerModes}
        selectedMode={prefs.mode}
        commands={composerCommands}
        isStreaming={isStreaming}
        onSend={handleSend}
        onStop={handleStop}
        onSelectAgent={handleSelectAgent}
        onSelectModel={handleSelectModel}
        onSelectEffort={handleSelectEffort}
        onSelectMode={handleSelectMode}
        onSearchFiles={handleSearchFiles}
        focusSeq={composerFocusSeq}
        insert={composerInsert}
        hasMessages={transcript.length > 0}
        usage={activeSession?.usage ?? null}
      />

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
