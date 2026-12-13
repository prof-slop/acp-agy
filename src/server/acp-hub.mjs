// #80: acp-hub.mjs is now the composition root for the ACP hub. The cohesive
// subsystems live in sibling modules:
//   - turn-stream.mjs    — session/update -> transcript streaming, background streams
//   - session-config.mjs  — ACP session binding, capabilities, session CRUD/config
//   - delegation.mjs      — turn lifecycle, prompts, delegation, queueing, readSession
// This file owns shared hub state, agent connections, workspace tracking,
// bootstrap/poll and the public hub API (unchanged from before the split).
import { existsSync, watch } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AcpConnection } from './acp-connection.mjs';
import { isPathWithinRoots } from './fs-terminal.mjs';
import { createTurnJournal } from './turn-journal.mjs';
import { createDraftStore } from './stores.mjs';
import { createPromptQueue } from './prompt-queue.mjs';
import { createTurnStream } from './turn-stream.mjs';
import { createSessionConfig } from './session-config.mjs';
import { createDelegation } from './delegation.mjs';
import { createRunSets } from './run-sets.mjs';
import { listRunActivity } from './run-activity.mjs';
import { getGitChangeset } from './git-changeset.mjs';
import { readCodexRateLimits } from './rate-limits.mjs';
import { buildResumeCommand } from './resume-command.mjs';
import { cleanAgyConversation as defaultCleanAgyConversation } from './agy-cleanup.mjs';
import { canonicalPath, isSamePath, preserveSessionWorktree, pruneStaleWorktrees, removeSessionWorktree } from './worktrees.mjs';
import { presetsForCwd, removePresetForCwd, savePresetForCwd } from './workspace-presets.mjs';

const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function createAcpHub({
  prefsStore,
  workspaceStore,
  sessionStore,
  agentRegistry,
  eventBus,
  connectionFactory,
  backgroundIdleMs,
  dataDir,
  codexHome,
  turnJournalOptions,
  draftStore: injectedDraftStore,
  widgetStore,
  cleanAgyConversation: injectedCleanAgyConversation,
  getWidgetServerConfig = () => null,
  isolatedIdleMs = 10 * 60 * 1000,
  reaperIntervalMs = 60 * 1000,
} = {}) {
  const cleanAgyConversation =
    injectedCleanAgyConversation || ((acpSessionId) => defaultCleanAgyConversation(acpSessionId, { agentRegistry }));
  const resolvedDataDir = dataDir || prefsStore?.dataDir || process.env.ACP_AGY_DATA_DIR || process.env.PLUGIN_DATA || path.join(process.cwd(), '.data');
  const turnJournal = createTurnJournal(resolvedDataDir, turnJournalOptions);
  const connections = new Map();
  const isolatedConnections = new Map(); // connectionKey -> { agentId, sessionId, lastActivityAt }
  let reaperTimer = null;
  const agentMetaCache = new Map();
  const agentRateLimits = new Map(); // #87: latest account-level rateLimits per agent ('claude' | 'codex')
  const activeTurns = new Map();

  // #101: ingest any headless runs dropped while the hub was offline.
  sessionStore?.ingestHeadlessRuns?.();

  // #25: prune orphaned worktrees left behind by deleted sessions (non-fatal).
  try {
    pruneStaleWorktrees(resolvedDataDir, {
      activeSessionIds: () => new Set((sessionStore?.list?.() || []).map((s) => s.sessionId)),
    });
  } catch {
    // Startup worktree pruning is strictly non-fatal.
  }

  // #77: persist resolved permission decisions as compact transcript items so they
  // survive reloads/tab switches, and emit them live as `session/item`.
  if (eventBus && typeof eventBus.setPermissionRecorder === 'function') {
    eventBus.setPermissionRecorder((sessionId, item) => {
      if (!sessionId || !sessionStore) return;
      sessionStore.appendItem(sessionId, item);
      eventBus.push('session/item', { sessionId, item });
    });
  }
  // Sessions whose `session/load` replay is in flight; content chunks emitted during that window are historical.
  const loadingSessions = new Set();
  // Post-turn / unsolicited streams (background subagents, background shell wakes) keyed by local session.
  const backgroundStreams = new Map();
  const lastTurnResults = new Map();
  const sessionRuntime = new Map(); // sessionId -> { acpSessionId, agentId, policy, mode, modelId, cwd, configOptions, effort, usage }
  // #66/#99: composer drafts (incl. Gemini stageOnly drop-offs) and queued follow-ups are
  // durable per session. Queues restored from disk are paused until an explicit Resume.
  const draftStore = injectedDraftStore || createDraftStore(resolvedDataDir);
  const promptQueue = createPromptQueue({ draftStore, eventBus, sessionExists: (id) => Boolean(sessionStore.get(id)) });
  // Mutable hub bookkeeping shared with the extracted modules.
  const initialWsState = workspaceStore.getActiveState();
  const initialHookWs = workspaceStore.getHookWorkspace?.();
  // #126: focused tab per Antigravity conversation ('' = global / no _meta), so
  // panes bound to different conversations keep their own active tab.
  const focusedByConvo = new Map();
  const focusKey = (conversationId) => (typeof conversationId === 'string' && conversationId.trim() ? conversationId.trim() : '');
  function getFocusedSessionId(conversationId) {
    return focusedByConvo.get(focusKey(conversationId)) || null;
  }
  function setFocusedSessionId(conversationId, sessionId) {
    const key = focusKey(conversationId);
    if (sessionId) {
      focusedByConvo.delete(key);
      focusedByConvo.set(key, sessionId);
      while (focusedByConvo.size > 200) focusedByConvo.delete(focusedByConvo.keys().next().value);
    } else {
      focusedByConvo.delete(key);
    }
  }
  function forgetFocusedSession(sessionId) {
    for (const [key, id] of Array.from(focusedByConvo)) {
      if (id === sessionId) focusedByConvo.delete(key);
    }
  }
  const shared = {
    closed: false,
    // Global (no conversation) focus; kept as a property for existing callers.
    get focusedSessionId() {
      return getFocusedSessionId(null);
    },
    set focusedSessionId(sessionId) {
      setFocusedSessionId(null, sessionId);
    },
    lastObservedHookCwd: initialWsState.hookCwd,
    lastObservedConversationId: initialHookWs?.conversationId ?? initialWsState.conversationId ?? null,
  };
  // #126: last observed resolved workspace per conversation-bound pane.
  const convoObserved = new Map(); // conversationId -> { hookCwd, known }

  // Wiring: each module factory receives the shared context and contributes its
  // functions back onto it, so cross-module calls (e.g. deleteSession ->
  // cancelTurn) resolve at call time without import cycles.
  const ctx = {
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    turnJournal,
    dataDir: resolvedDataDir,
    connections,
    agentMetaCache,
    agentRateLimits,
    codexHome,
    hydrateSessionUsage,
    activeTurns,
    loadingSessions,
    backgroundStreams,
    lastTurnResults,
    sessionRuntime,
    draftStore,
    widgetStore,
    promptQueue,
    cleanAgyConversation,
    // #157: wired to the SSE widget endpoint config in index.mjs; null (no
    // acp-genui injection) until that loopback server is listening.
    getWidgetServerConfig: typeof getWidgetServerConfig === 'function' ? getWidgetServerConfig : () => null,
    shared,
    getFocusedSessionId,
    setFocusedSessionId,
    forgetFocusedSession,
    getConnectionKey,
    resolveConnectionKey,
    touchConnectionActivity,
    closeIsolatedConnection,
    preserveWorktree: (id) => preserveSessionWorktree(resolvedDataDir, id),
    getOrCreateConnection,
  };
  Object.assign(ctx, createTurnStream({ ...ctx, backgroundIdleMs }));
  Object.assign(ctx, createSessionConfig(ctx));
  Object.assign(ctx, createDelegation(ctx));
  const runSets = createRunSets(ctx);
  ctx.onTurnPermissionRequested = runSets.onTurnPermissionRequested;
  ctx.onTurnPermissionResolved = runSets.onTurnPermissionResolved;

  function checkWorkspaceChanged() {
    let state = workspaceStore.getActiveState();
    const hook = workspaceStore.getHookWorkspace?.();
    const observedHookCwd = state.hookCwd;
    const observedHookConvoId = hook?.conversationId ?? state.conversationId ?? null;
    const cwdChanged = Boolean(observedHookCwd && observedHookCwd !== shared.lastObservedHookCwd);
    const convoChanged =
      observedHookConvoId !== shared.lastObservedConversationId &&
      !(observedHookConvoId == null && shared.lastObservedConversationId != null && !cwdChanged);
    if (!state.pinned && (cwdChanged || convoChanged)) {
      // #123: a temporary workspace switch yields automatically when Antigravity moves.
      if (typeof workspaceStore.clearTemporaryWorkspace === 'function') {
        state = workspaceStore.clearTemporaryWorkspace();
      }
      if (observedHookCwd) shared.lastObservedHookCwd = observedHookCwd;
      shared.lastObservedConversationId = state.conversationId;
      // Clear stale focusedSessionId if it belongs to another workspace or conversation
      if (shared.focusedSessionId) {
        const focused = sessionStore.get(shared.focusedSessionId);
        const wrongCwd = !focused || path.resolve(focused.cwd) !== path.resolve(state.cwd);
        const wrongConvo = Boolean(state.conversationId && focused?.conversationId !== state.conversationId);
        if (wrongCwd || wrongConvo) {
          shared.focusedSessionId = null;
        }
      }
      eventBus.push('workspace/changed', {
        cwd: state.cwd,
        workspacePaths: state.workspacePaths,
        conversationId: state.conversationId,
        cwdChanged,
        conversationChanged: convoChanged,
        workspace: state,
        targetConversationId: null,
      });
    } else if (state.pinned && (cwdChanged || convoChanged)) {
      // #123: while explicitly pinned, keep the pinned folder intact but notify
      // the UI with updated hookCwd so StatusStrip can surface a 1-click Follow action.
      if (observedHookCwd) shared.lastObservedHookCwd = observedHookCwd;
      if (observedHookConvoId != null || cwdChanged) {
        shared.lastObservedConversationId = observedHookConvoId;
      }
      eventBus.push('workspace/hook', {
        cwd: state.cwd,
        hookCwd: state.hookCwd,
        conversationId: observedHookConvoId,
        cwdChanged,
        conversationChanged: convoChanged,
        workspace: state,
        targetConversationId: null,
      });
    } else if (!state.pinned) {
      if (observedHookCwd) shared.lastObservedHookCwd = observedHookCwd;
      if (observedHookConvoId != null || cwdChanged) {
        shared.lastObservedConversationId = observedHookConvoId;
      }
    }
    return state;
  }

  // #126: the per-conversation counterpart of checkWorkspaceChanged(). A pane
  // bound to conversation X only moves when X's own hook entry changes (or X is
  // recorded for the first time); turns in other conversations never touch it.
  function checkConversationWorkspace(conversationId) {
    let state = workspaceStore.getActiveState({ conversationId });
    const prev = convoObserved.get(conversationId);
    const observed = { hookCwd: state.hookCwd || null, known: Boolean(state.conversationKnown) };
    convoObserved.delete(conversationId);
    convoObserved.set(conversationId, observed);
    while (convoObserved.size > 200) convoObserved.delete(convoObserved.keys().next().value);
    if (!prev) return state;
    const cwdChanged = Boolean(observed.hookCwd && observed.hookCwd !== prev.hookCwd);
    const becameKnown = observed.known && !prev.known;
    if (!cwdChanged && !becameKnown) return state;
    if (!state.pinned) {
      const prevCwd = state.cwd;
      if (typeof workspaceStore.clearTemporaryWorkspace === 'function') state = workspaceStore.clearTemporaryWorkspace({ conversationId });
      const focusedId = getFocusedSessionId(conversationId);
      const focused = focusedId ? sessionStore.get(focusedId) : null;
      if (focusedId && (!focused || path.resolve(focused.cwd) !== path.resolve(state.cwd))) {
        setFocusedSessionId(conversationId, null);
      }
      eventBus.push('workspace/changed', {
        cwd: state.cwd,
        workspacePaths: state.workspacePaths,
        conversationId: state.conversationId,
        cwdChanged: cwdChanged || path.resolve(prevCwd) !== path.resolve(state.cwd),
        conversationChanged: false,
        workspace: state,
        targetConversationId: conversationId,
      });
    } else {
      eventBus.push('workspace/hook', {
        cwd: state.cwd,
        hookCwd: state.hookCwd,
        conversationId,
        cwdChanged,
        conversationChanged: false,
        workspace: state,
        targetConversationId: conversationId,
      });
    }
    return state;
  }

  function checkWorkspaceFor(conversationId) {
    const convo = focusKey(conversationId);
    return convo ? checkConversationWorkspace(convo) : checkWorkspaceChanged();
  }

  function checkAllWorkspaces() {
    checkWorkspaceChanged();
    for (const convo of Array.from(convoObserved.keys())) checkConversationWorkspace(convo);
  }

  // #126: workspace events are addressed to one pane scope: null = global views,
  // otherwise the pane bound to that Antigravity conversation.
  function isEventVisibleTo(evt, conversationId) {
    if (evt?.type !== 'workspace/changed' && evt?.type !== 'workspace/hook') return true;
    return (evt.payload?.targetConversationId ?? null) === (focusKey(conversationId) || null);
  }

  // #123: watch active-workspace.json so SSE and acp_poll wake up immediately
  // when Antigravity switches conversations or projects instead of waiting 8-12s.
  let workspaceWatcher = null;
  let workspaceWatchTimer = null;
  function stopWorkspaceWatcher() {
    if (workspaceWatchTimer) {
      clearTimeout(workspaceWatchTimer);
      workspaceWatchTimer = null;
    }
    if (workspaceWatcher) {
      try {
        workspaceWatcher.close();
      } catch {
        // Ignore teardown errors on already-closed watchers.
      }
      workspaceWatcher = null;
    }
  }
  try {
    if (existsSync(resolvedDataDir)) {
      workspaceWatcher = watch(resolvedDataDir, { persistent: false }, (_eventType, filename) => {
        if (shared.closed) return;
        const name = filename ? String(filename) : '';
        if (name && name !== 'active-workspace.json') return;
        if (workspaceWatchTimer) clearTimeout(workspaceWatchTimer);
        workspaceWatchTimer = setTimeout(() => {
          workspaceWatchTimer = null;
          if (!shared.closed) {
            try {
              checkAllWorkspaces();
            } catch {
              // Non-fatal; next poll will re-check.
            }
          }
        }, 25);
        workspaceWatchTimer.unref?.();
      });
      workspaceWatcher.on('error', () => {
        stopWorkspaceWatcher();
      });
    }
  } catch {
    workspaceWatcher = null;
  }

  // #92: background runs are scoped to the active workspace folder (matching
  // `sessionStore.list(effectiveCwd)`) so turns in another repo never leak into
  // the side pane, while same-workspace sessions from other conversations keep
  // their `isStreaming` / history-popover `.dot.busy` state. Each entry carries
  // its `cwd` and `conversationId` so `StatusStrip` can restrict banners to the
  // active conversation as well.
  // `workspace` is passed in by the caller so a poll never has to recompute the
  // active workspace state (#15).
  function listBackgroundRuns({ workspace = null, cwd } = {}) {
    const ws = workspace || workspaceStore.getActiveState();
    const scopeCwd = path.resolve(cwd || ws.cwd || process.cwd());
    const out = [];
    for (const turn of activeTurns.values()) {
      const sess = sessionStore.get(turn.sessionId);
      if (!sess) continue;
      const runCwd = path.resolve(sess.cwd || scopeCwd);
      if (runCwd !== scopeCwd && !(sess.worktreeRepoRoot && isSamePath(sess.worktreeRepoRoot, scopeCwd))) continue;
      const runConversationId = sess.conversationId || null;
      out.push({
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        agentId: turn.agentId,
        source: turn.source,
        title: sess.title || 'Running session',
        startedAt: turn.startedAt,
        cwd: runCwd,
        conversationId: runConversationId,
        step: turn.step ?? null,
      });
    }
    return out;
  }

  // #92: unscoped view of every live turn. `acp_list_agents` keeps using it so
  // the per-tab `running` marker still covers sessions outside the current
  // conversation (the UI payload stays scoped to the active workspace).
  function listRunningSessionIds() {
    return Array.from(activeTurns.keys());
  }

  function getConnectionKey(agentId, sessionId = null, isolateProcess = false) {
    if (isolateProcess && sessionId) return `${agentId}:${sessionId}`;
    return agentId;
  }

  function resolveConnectionKey(agentId, sessionOrId = null) {
    const sess = typeof sessionOrId === 'string' ? sessionStore.get(sessionOrId) : sessionOrId;
    const sid = sess?.sessionId || (typeof sessionOrId === 'string' ? sessionOrId : null);
    const rt = sid ? sessionRuntime.get(sid) : null;
    if (rt?.connectionKey) return rt.connectionKey;
    const isolate = Boolean(sess?.isolateProcess || rt?.isolateProcess);
    return getConnectionKey(agentId, sid, isolate);
  }

  function touchConnectionActivity(connectionKey) {
    const meta = isolatedConnections.get(connectionKey);
    if (meta) {
      meta.lastActivityAt = Date.now();
    }
  }

  function stopReaper() {
    if (reaperTimer) {
      clearInterval(reaperTimer);
      reaperTimer = null;
    }
  }

  function closeIsolatedConnection(connectionKey, sessionId = null) {
    const meta = isolatedConnections.get(connectionKey);
    if (!meta && !connectionKey?.includes(':')) return false;
    const sid = sessionId || meta?.sessionId || null;
    isolatedConnections.delete(connectionKey);
    const conn = connections.get(connectionKey);
    connections.delete(connectionKey);
    if (sid) {
      ctx.finalizeBackgroundStream(sid);
      sessionRuntime.delete(sid);
    }
    if (conn) {
      try {
        conn.close();
      } catch {
        // Best-effort teardown of isolated agent process.
      }
    }
    if (isolatedConnections.size === 0) {
      stopReaper();
    }
    return Boolean(conn || meta);
  }

  function reapIdleIsolatedConnections(now = Date.now()) {
    if (shared.closed || isolatedConnections.size === 0) {
      stopReaper();
      return;
    }
    const maxIdle = Number.isFinite(isolatedIdleMs) && isolatedIdleMs > 0 ? isolatedIdleMs : 10 * 60 * 1000;
    for (const [connKey, meta] of Array.from(isolatedConnections.entries())) {
      if (activeTurns.has(meta.sessionId)) continue;
      if (now - meta.lastActivityAt >= maxIdle) {
        closeIsolatedConnection(connKey, meta.sessionId);
      }
    }
  }

  function ensureReaperRunning() {
    if (reaperTimer || shared.closed || isolatedConnections.size === 0) return;
    const interval = Number.isFinite(reaperIntervalMs) && reaperIntervalMs > 0 ? Math.max(10, reaperIntervalMs) : 60 * 1000;
    reaperTimer = setInterval(() => {
      reapIdleIsolatedConnections();
    }, interval);
    reaperTimer.unref?.();
  }

  function getOrCreateConnection(agentId, { sessionId = null, isolateProcess = false } = {}) {
    const isIsolated = Boolean(isolateProcess && sessionId);
    const connectionKey = getConnectionKey(agentId, sessionId, isIsolated);
    const existing = connections.get(connectionKey);
    if (existing) {
      if (isIsolated) touchConnectionActivity(connectionKey);
      return existing;
    }
    const agent = agentRegistry.getAgent(agentId);
    if (!agent) throw new Error(`Unknown agent: ${agentId}`);
    if (agent.status !== 'available') {
      throw new Error(`Agent "${agent.name}" is not installed or unavailable. ${agent.hint || ''}`.trim());
    }
    const env = agentRegistry.getSpawnEnv(agentId);
    const factory =
      connectionFactory ||
      ((opts) => new AcpConnection(opts));

    const conn = factory({
      agent,
      env,
      eventBus,
      connectionKey,
      resolveSessionContext: ({ localSessionId }) => {
        const rt = sessionRuntime.get(localSessionId);
        const turn = activeTurns.get(localSessionId);
        const stored = sessionStore.get(localSessionId);
        // #126: allowed roots come from the session's own conversation workspace.
        const ws = workspaceStore.getActiveState({ conversationId: stored?.conversationId || null });
        const cwd = rt?.cwd || stored?.cwd || ws.cwd;
        const prefs = prefsStore.load();
        const mode = turn?.mode || rt?.mode || prefs.mode;
        const allowedRoots = isPathWithinRoots(cwd, ws.workspacePaths || [])
          ? Array.from(new Set([cwd, ...(ws.workspacePaths || [])]))
          : [cwd];
        return {
          sessionId: localSessionId,
          cwd,
          workspacePaths: allowedRoots,
          policy: agentRegistry.classifyMode(mode),
          // #157: gates scoped acp-genui permission auto-approval in ask mode.
          widgetsEnabled: prefs.widgetsEnabledByCwd?.[canonicalPath(cwd)] === true,
          sessionDeleted: Boolean(turn?.deleting || (localSessionId && !stored)),
          isDelegated: turn?.source === 'gemini',
          onHeadlessPermissionBlocked: (reason) => {
            if (turn) {
              turn.headlessBlockedReason = reason;
            }
          },
          onPermissionRequested: (permission) => {
            if (turn && permission?.id) {
              // #134: thinking ends here; time spent waiting on the user is not thought time.
              ctx.closeOpenThought?.(turn, { flush: true, touchIndex: false });
              turn.status = 'needs_permission';
              turn.pendingPermission = permission;
              turnJournal.writePermission(turn, permission);
              ctx.onTurnPermissionRequested?.(turn, permission);
            }
          },
          onPermissionResolved: (permissionId) => {
            if (turn?.pendingPermission?.id === permissionId) {
              turn.pendingPermission = null;
              turn.status = 'running';
              turnJournal.writeRunning(turn);
              ctx.onTurnPermissionResolved?.(turn, permissionId);
            }
          },
        };
      },
      resolveMode: agentRegistry.resolveModeForAgent,
      onSessionUpdate: ctx.handleSessionUpdate,
      onFileWritten: ctx.handleFileWritten,
      onChildExit: ({ agentId: exitedAgentId, affectedSessions }) => {
        const targetAgent = exitedAgentId || agentId;
        if (isIsolated) {
          if (connections.get(connectionKey) !== conn) return;
          connections.delete(connectionKey);
          isolatedConnections.delete(connectionKey);
          if (isolatedConnections.size === 0) stopReaper();
          const toClean = new Set(affectedSessions || []);
          if (sessionId) toClean.add(sessionId);
          for (const sid of toClean) {
            ctx.finalizeBackgroundStream(sid);
            sessionRuntime.delete(sid);
          }
        } else {
          agentMetaCache.delete(targetAgent);
          for (const sid of affectedSessions) {
            ctx.finalizeBackgroundStream(sid);
            sessionRuntime.delete(sid);
          }
        }
      },
    });
    connections.set(connectionKey, conn);
    if (isIsolated) {
      isolatedConnections.set(connectionKey, {
        agentId,
        sessionId,
        lastActivityAt: Date.now(),
      });
      ensureReaperRunning();
    }
    return conn;
  }

  async function probeAgent(agentId, cwd, { force = false } = {}) {
    const agent = agentRegistry.getAgent(agentId);
    if (!agent) throw new Error(`Unknown agent: ${agentId}`);
    if (agent.status !== 'available') {
      return {
        agentId: agent.id,
        status: agent.status,
        hint: agent.hint || '',
        models: [],
        modes: [],
        configOptions: [],
        effort: null,
        commands: [],
      };
    }
    if (force) {
      const existing = connections.get(agentId);
      if (existing) {
        connections.delete(agentId);
        try {
          existing.close();
        } catch {
          // Best-effort teardown before re-spawning the agent.
        }
      }
      agentMetaCache.delete(agentId);
    }
    const cached = agentMetaCache.get(agentId);
    if (!force && cached && cached.probed) {
      return {
        agentId,
        status: 'available',
        models: cached.models || [],
        modes: cached.modes || [],
        configOptions: cached.configOptions || [],
        effort: cached.effort ?? null,
        commands: cached.commands || [],
      };
    }
    const conn = getOrCreateConnection(agentId);
    const ws = workspaceStore.getActiveState();
    const probeSess = await conn.createSession({ cwd: cwd || ws.cwd });
    try {
      const meta = {
        probed: true,
        models: probeSess.models || [],
        modes: probeSess.modes || [],
        configOptions: probeSess.configOptions || [],
        effort: ctx.resolveEffort(probeSess),
        currentModeId: probeSess.currentModeId || null,
        currentModelId: probeSess.currentModelId || null,
        commands: agentMetaCache.get(agentId)?.commands || [],
      };
      agentMetaCache.set(agentId, meta);
      return {
        agentId,
        status: 'available',
        models: meta.models,
        modes: meta.modes,
        configOptions: meta.configOptions,
        effort: meta.effort,
        commands: meta.commands,
      };
    } finally {
      if (probeSess?.acpSessionId) {
        const supportsDelete =
          Boolean(conn.getCapabilities?.()?.sessionCapabilities?.delete) &&
          typeof conn.deleteSession === 'function';
        let deleted = false;
        if (supportsDelete) {
          try {
            const res = await conn.deleteSession(probeSess.acpSessionId);
            deleted = Boolean(res?.ok);
          } catch {
            // Fall back to closeSession without masking probe result.
          }
        }
        if (!deleted && typeof conn.closeSession === 'function') {
          try {
            await conn.closeSession(probeSess.acpSessionId);
          } catch {
            // Best-effort cleanup; never mask probe return value.
          }
        }
      }
      if (agentId === 'agy' && probeSess?.acpSessionId) {
        try {
          await cleanAgyConversation(probeSess.acpSessionId);
        } catch {
          // Best-effort cleanup of probe conversation; never throw from finally.
        }
      }
    }
  }

  // #87/#101: attach latest account-level rate limits for Claude/Codex tabs and
  // shell-safe native TUI resume command on bootstrap/open/create.
  function hydrateSessionUsage(session, { codexSnapshot } = {}) {
    if (!session) return session;
    const resumeCommand = buildResumeCommand(session.agentId, session.acpSessionId);
    const withResume = session.resumeCommand === resumeCommand ? session : { ...session, resumeCommand };
    if (withResume.agentId !== 'claude' && withResume.agentId !== 'codex') return withResume;
    let rateLimits = null;
    if (withResume.agentId === 'codex') {
      rateLimits =
        codexSnapshot !== undefined
          ? codexSnapshot
          : readCodexRateLimits({ codexHome, acpSessionId: withResume.acpSessionId || null }) ||
            agentRateLimits.get('codex') ||
            null;
      if (rateLimits) agentRateLimits.set('codex', rateLimits);
    } else if (withResume.agentId === 'claude') {
      rateLimits = agentRateLimits.get('claude') || null;
    }
    if (!rateLimits) return withResume;
    const existing = withResume.usage?.rateLimits || null;
    if (existing && (existing.updatedAt || 0) >= (rateLimits.updatedAt || 0) && existing.source === rateLimits.source) {
      return withResume;
    }
    const baseUsage = withResume.usage || { used: null, size: null, costAmount: null, costCurrency: null };
    return { ...withResume, usage: { ...baseUsage, rateLimits } };
  }

  function bootstrap({ cwd, callerConversationId } = {}) {
    sessionStore?.ingestHeadlessRuns?.();
    const ownerConversationId = focusKey(callerConversationId) || null;
    const workspace = checkWorkspaceFor(ownerConversationId);
    const effectiveCwd = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd.trim()) : workspace.cwd;
    const overridden = effectiveCwd !== workspace.cwd;
    const effectiveWorkspace = overridden ? { ...workspace, cwd: effectiveCwd, conversationId: null } : workspace;
    const prefs = prefsStore.load();
    const agents = agentRegistry.listAgents().map((a) => ({
      ...a,
      capabilities: agentMetaCache.get(a.id) || null,
    }));
    const rawSessions = sessionStore.list(effectiveCwd);
    const hasCodex = rawSessions.some((s) => s.agentId === 'codex');
    const codexSnapshot = hasCodex
      ? readCodexRateLimits({ codexHome }) || agentRateLimits.get('codex') || null
      : undefined;
    if (codexSnapshot) agentRateLimits.set('codex', codexSnapshot);
    const sessions = rawSessions.map((s) => hydrateSessionUsage(s, { codexSnapshot }));
    const activeConvoId = effectiveWorkspace.conversationId;
    const candidateSessions = activeConvoId
      ? sessions.filter((s) => s.conversationId === activeConvoId)
      : sessions;
    const focusedId = getFocusedSessionId(ownerConversationId);
    const activeSession =
      (focusedId && candidateSessions.find((s) => s.sessionId === focusedId)) ||
      candidateSessions[0] ||
      null;
    setFocusedSessionId(ownerConversationId, activeSession ? activeSession.sessionId : null);
    const transcript = activeSession ? sessionStore.readTranscript(activeSession.sessionId) : [];
    const activeCapabilities =
      activeSession && (sessionRuntime.has(activeSession.sessionId) || agentMetaCache.get(activeSession.agentId)?.probed)
        ? ctx.buildSessionCapabilities(activeSession.sessionId, activeSession.agentId)
        : null;
    return {
      workspace: effectiveWorkspace,
      ownerConversationId,
      agents,
      prefs,
      sessions,
      activeSession,
      activeCapabilities,
      transcript,
      stagedDraft: activeSession ? ctx.stagedDraftText(activeSession.sessionId) : null,
      drafts: Object.fromEntries(
        sessions
          .map((s) => [s.sessionId, draftStore.getDraft(s.sessionId)])
          .filter(([, d]) => d)
          .map(([id, d]) => [id, { text: d.text, files: d.files }]),
      ),
      queues: Object.fromEntries(sessions.map((s) => [s.sessionId, promptQueue.state(s.sessionId)]).filter(([, q]) => q.count > 0)),
      pendingPermissions: eventBus.listPendingPermissions(),
      pendingElicitations: eventBus.listPendingElicitations(),
      backgroundRuns: listBackgroundRuns({ workspace: effectiveWorkspace }),
      seq: eventBus.getSeq(),
    };
  }

  async function poll({ afterSeq = 0, timeoutMs = 12_000, viewId = 'default', callerConversationId } = {}) {
    const owner = focusKey(callerConversationId) || null;
    const deadline = Date.now() + (Number(timeoutMs) || 12_000);
    let cursor = afterSeq;
    let workspace = checkWorkspaceFor(owner);
    let polled;
    let events;
    for (;;) {
      polled = await eventBus.poll(cursor, Math.max(50, deadline - Date.now()), viewId);
      if (polled.events.length === 0 && !polled.truncated) {
        workspace = checkWorkspaceFor(owner);
        if (eventBus.getSeq() > cursor) {
          polled = await eventBus.poll(cursor, 0, viewId);
        }
      }
      events = polled.events.filter((evt) => isEventVisibleTo(evt, owner));
      // #126: if every new event was addressed to another pane, keep waiting
      // past them instead of waking this pane with an empty batch.
      if (events.length > 0 || polled.truncated || polled.events.length === 0 || deadline - Date.now() <= 50) break;
      cursor = polled.seq;
    }
    return {
      ...polled,
      events,
      backgroundRuns: listBackgroundRuns({ workspace }),
      workspace,
    };
  }

  // #151: workspace- and conversation-scoped Run-Set inbox for the History UI.
  function listRunSets({ callerConversationId } = {}) {
    const workspace = workspaceStore.getActiveState({ conversationId: callerConversationId });
    const conversationId =
      focusKey(callerConversationId) || focusKey(workspace?.conversationId) || null;
    return {
      ...runSets.listRunSets({ workspace, conversationId }),
      runs: listRunActivity({
        sessions: sessionStore.list(workspace.cwd),
        conversationId,
        activeTurns,
        lastTurnResults,
        pendingPermissions: eventBus.listPendingPermissions(),
      }),
    };
  }

  function setWorkspaceOverride({ cwd, followActive, pin = true, callerConversationId } = {}) {
    const owner = focusKey(callerConversationId) || null;
    if (owner) return setConversationWorkspaceOverride(owner, { cwd, followActive, pin });
    const prevWorkspace = workspaceStore.getActiveState();
    const prevCwd = prevWorkspace.cwd;
    const prevConvo = prevWorkspace.conversationId;
    const hookBefore = workspaceStore.getHookWorkspace?.();
    const matchesActiveHook =
      !followActive &&
      pin === false &&
      typeof cwd === 'string' &&
      cwd.trim() &&
      hookBefore?.cwd &&
      path.resolve(cwd.trim()) === path.resolve(hookBefore.cwd);
    const shouldFollow = Boolean(followActive || matchesActiveHook);
    const workspace = shouldFollow
      ? workspaceStore.clearManualPin()
      : pin === false && typeof workspaceStore.setTemporaryWorkspace === 'function'
        ? workspaceStore.setTemporaryWorkspace(cwd)
        : workspaceStore.setManualPin(cwd);
    const hookNow = workspaceStore.getHookWorkspace?.();
    if (shouldFollow || pin === false) {
      if (workspace.hookCwd) shared.lastObservedHookCwd = workspace.hookCwd;
      shared.lastObservedConversationId = hookNow?.conversationId ?? workspace.conversationId ?? null;
    }
    const sessions = sessionStore.list(workspace.cwd);
    const candidates = workspace.conversationId
      ? sessions.filter((s) => s.conversationId === workspace.conversationId)
      : sessions;
    shared.focusedSessionId = candidates[0]?.sessionId || null;
    eventBus.push('workspace/changed', {
      cwd: workspace.cwd,
      workspacePaths: workspace.workspacePaths,
      conversationId: workspace.conversationId,
      cwdChanged: path.resolve(prevCwd) !== path.resolve(workspace.cwd),
      conversationChanged: prevConvo !== workspace.conversationId,
      workspace,
      targetConversationId: null,
    });
    return { workspace, sessions };
  }

  // #126: a folder switch in a conversation-bound pane only changes that pane.
  function setConversationWorkspaceOverride(conversationId, { cwd, followActive, pin = true } = {}) {
    const scope = { conversationId };
    const prevWorkspace = workspaceStore.getActiveState(scope);
    const target = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd.trim()) : null;
    const matchesHook =
      !followActive && pin === false && target && prevWorkspace.hookCwd && target === path.resolve(prevWorkspace.hookCwd);
    const workspace = followActive || matchesHook || !target
      ? workspaceStore.clearManualPin(scope)
      : pin === false
        ? workspaceStore.setTemporaryWorkspace(target, scope)
        : workspaceStore.setManualPin(target, scope);
    convoObserved.set(conversationId, { hookCwd: workspace.hookCwd || null, known: Boolean(workspace.conversationKnown) });
    const sessions = sessionStore.list(workspace.cwd);
    const candidates = workspace.conversationId
      ? sessions.filter((s) => s.conversationId === workspace.conversationId)
      : sessions;
    setFocusedSessionId(conversationId, candidates[0]?.sessionId || null);
    eventBus.push('workspace/changed', {
      cwd: workspace.cwd,
      workspacePaths: workspace.workspacePaths,
      conversationId: workspace.conversationId,
      cwdChanged: path.resolve(prevWorkspace.cwd) !== path.resolve(workspace.cwd),
      conversationChanged: prevWorkspace.conversationId !== workspace.conversationId,
      workspace,
      targetConversationId: conversationId,
    });
    return { workspace, sessions };
  }

  function getRuntimeModelForTest(sessionId) {
    return sessionRuntime.get(sessionId)?.modelId || null;
  }

  function close() {
    shared.closed = true;
    stopReaper();
    stopWorkspaceWatcher();
    runSets.markServerExited();
    turnJournal.markServerExited();
    // #185: on graceful exit an in-flight turn is failed, not silently left at
    // its previous lastTurn (which would read as done/idle after a restart).
    // Late completions must not overwrite the exit outcome.
    for (const turn of Array.from(activeTurns.values())) {
      sessionStore?.update?.(turn.sessionId, {
        lastTurn: {
          status: 'failed',
          startedAt: turn.startedAt,
          endedAt: Date.now(),
          filesEdited: turn.touchedFiles?.size ?? 0,
        },
      });
    }
    draftStore.flush();
    promptQueue.releaseAll();
    for (const sessionId of Array.from(backgroundStreams.keys())) {
      ctx.finalizeBackgroundStream(sessionId);
    }
    sessionStore.flushAll?.();
    const closePromises = [];
    for (const [sessionId, rt] of sessionRuntime.entries()) {
      const connKey = rt.connectionKey || resolveConnectionKey(rt.agentId, sessionId);
      const conn = connections.get(connKey);
      if (
        rt.acpSessionId &&
        conn &&
        conn.getStatus().state === 'ready' &&
        conn.getCapabilities?.().sessionCapabilities?.close &&
        typeof conn.closeSession === 'function'
      ) {
        closePromises.push(conn.closeSession(rt.acpSessionId).catch(() => {}));
      }
    }
    sessionRuntime.clear();
    agentMetaCache.clear();

    const finalize = () => {
      for (const conn of connections.values()) {
        conn.close();
      }
      connections.clear();
      isolatedConnections.clear();
    };

    if (closePromises.length === 0) {
      finalize();
      return Promise.resolve();
    }

    let timer = null;
    return Promise.race([
      Promise.allSettled(closePromises),
      new Promise((resolve) => {
        timer = setTimeout(resolve, 150);
        timer.unref?.();
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer);
      finalize();
    });
  }

  return {
    bootstrap,
    probeAgent,
    createSession: ctx.createSession,
    openSession: ctx.openSession,
    deleteSession: async (sessionId, opts) => {
      const existing = sessionStore.get(sessionId);
      const res = await ctx.deleteSession(sessionId, opts);
      if (res.ok && existing?.worktreePath) {
        removeSessionWorktree(existing.worktreePath, existing.worktreeRepoRoot, {
          dataDir: resolvedDataDir,
          sessionId,
          deleteBranch: false,
          branch: existing.worktreeBranch,
        });
      }
      return res;
    },
    configureSession: ctx.configureSession,
    setWorkspaceWidgets: ctx.setWorkspaceWidgets,
    sendUserPrompt: ctx.sendUserPrompt,
    cancelTurn: ctx.cancelTurn,
    delegatePrompt: ctx.delegatePrompt,
    waitForTurn: ctx.waitForTurn,
    startRunSet: runSets.startRunSet,
    getRunSetStatus: runSets.getRunSetStatus,
    // #187: delegates to run-sets, whose child cleanup uses ctx.deleteSession
    // (session-config) so worktrees/branches are preserved, unlike the
    // worktree-removing public deleteSession wrapper above.
    deleteRunSet: runSets.deleteRunSet,
    listRunSets,
    saveDraft: ctx.saveDraft,
    resumeQueue: ctx.resumeQueue,
    clearQueue: ctx.clearQueue,
    getQueueState: (sessionId) => promptQueue.state(sessionId),
    getQueueDetails: ctx.getQueueDetails,
    updateQueueItem: ctx.updateQueueItem,
    moveQueueItem: ctx.moveQueueItem,
    removeQueueItem: ctx.removeQueueItem,
    readSession: ctx.readSession,
    // #157: loopback widget host callback — appends the widget transcript item.
    recordWidget: ctx.recordWidget,
    isWidgetSessionAvailable(sessionId) {
      const session = typeof sessionId === 'string' ? sessionStore.get(sessionId) : null;
      return Boolean(session?.cwd && prefsStore.load().widgetsEnabledByCwd?.[canonicalPath(session.cwd)] === true);
    },
    getSessionChangeset({ sessionId, cwd, callerConversationId } = {}) {
      const session = sessionId ? sessionStore.get(sessionId) : null;
      const targetCwd = session?.cwd || cwd || workspaceStore.getActiveState({ conversationId: callerConversationId }).cwd;
      return getGitChangeset(targetCwd);
    },
    // #151: presets live per project in prefs.json; global agent/mode/model defaults are untouched.
    workspacePresets({ action = 'list', cwd, preset, name, callerConversationId } = {}) {
      const active = workspaceStore.getActiveState({ conversationId: callerConversationId });
      const targetCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : active.cwd;
      let prefs = prefsStore.load();
      if (action === 'save') {
        prefs = prefsStore.save({
          presetsByCwd: savePresetForCwd(prefs.presetsByCwd, targetCwd, preset),
        });
      } else if (action === 'delete') {
        prefs = prefsStore.save({
          presetsByCwd: removePresetForCwd(prefs.presetsByCwd, targetCwd, name ?? preset?.name),
        });
      }
      return { cwd: targetCwd, presets: presetsForCwd(prefs.presetsByCwd, targetCwd), prefs };
    },
    poll,
    setWorkspaceOverride,
    getWorkspace: (callerConversationId) => workspaceStore.getActiveState({ conversationId: callerConversationId }),
    getRuntimeModelForTest,
    listRunningSessionIds,
    getTurnWaitInfo(sessionId, turnId) {
      // Only a turn that is still live in activeTurns may hand out waiter info; an
      // already-terminated turn (e.g. headless-blocked needs_permission) would point
      // the waiter at a state file that never advances (#69).
      const turn = activeTurns.get(sessionId);
      if (!turn || turn.turnId !== turnId) return null;
      const stateFile = turnJournal.stateFile(turnId);
      const seq = turn.journalSeq || turnJournal.currentSeq(turnId);
      return { stateFile, seq, waitCmd: `node ${shellQuote(path.join(SERVER_ROOT, 'scripts', 'acp-wait.mjs'))} --file ${shellQuote(stateFile)}${turn.status === 'needs_permission' ? ` --after-seq ${seq}` : ''}` };
    },
    close,
  };
}
