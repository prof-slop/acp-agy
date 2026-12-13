// #80: session binding & configuration extracted from acp-hub.mjs.
// Owns ACP session binding (create/load/rebind with mode, model and effort
// application #68), agent capability resolution, session CRUD, and
// acp_session_configure-style preference/model/effort/mode updates.
import path from 'node:path';
import { canonicalPath } from './worktrees.mjs';
import { fileURLToPath } from 'node:url';
import { applyEffortToSession, extractEffortOption, normalizeModelSelection } from './acp-connection.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function createSessionConfig(ctx) {
  const {
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connections,
    agentMetaCache,
    activeTurns,
    backgroundStreams,
    loadingSessions,
    sessionRuntime,
    draftStore,
    widgetStore,
    lastTurnResults,
    promptQueue,
    cleanAgyConversation,
    shared,
    getConnectionKey,
    resolveConnectionKey,
    touchConnectionActivity,
    closeIsolatedConnection,
    getOrCreateConnection,
    finalizeBackgroundStream,
  } = ctx;

  function resolveEffort(meta) {
    if (!meta || typeof meta !== 'object') return null;
    if (meta.effort !== undefined) return meta.effort;
    return extractEffortOption(meta.configOptions || []);
  }

  function isWidgetsEnabledForCwd(cwd) {
    if (!cwd) return false;
    return prefsStore.load().widgetsEnabledByCwd?.[canonicalPath(cwd)] === true;
  }

  // #157: build the stdio `acp-genui` MCP server entry for a session. Only
  // injected for widgets-enabled workspaces while the widget SSE endpoint is
  // live (Task 4 wires `getWidgetServerConfig`); otherwise no servers.
  function buildGenuiMcpServers(session) {
    if (!session?.cwd || !isWidgetsEnabledForCwd(session.cwd)) return [];
    let widgetConfig = null;
    try {
      widgetConfig = ctx.getWidgetServerConfig?.();
    } catch {
      return [];
    }
    if (!widgetConfig?.origin || !widgetConfig?.token) return [];
    return [
      {
        name: 'acp-genui',
        command: process.execPath,
        args: [path.resolve(__dirname, 'genui-mcp.mjs')],
        env: [
          { name: 'ACP_AGY_WIDGET_ENDPOINT', value: `${widgetConfig.origin}/widgets` },
          { name: 'ACP_AGY_WIDGET_TOKEN', value: String(widgetConfig.token) },
          { name: 'ACP_AGY_SESSION_ID', value: session.sessionId || '' },
          { name: 'ACP_AGY_WORKSPACE_CWD', value: path.resolve(session.cwd) },
        ],
      },
    ];
  }

  function buildSessionCapabilities(sessionId, agentId) {
    const cached = agentMetaCache.get(agentId) || {
      models: [],
      modes: [],
      configOptions: [],
      commands: [],
      effort: null,
    };
    const rt = sessionId ? sessionRuntime.get(sessionId) : null;
    return {
      models: cached.models || [],
      modes: cached.modes || [],
      commands: cached.commands || [],
      configOptions: rt?.configOptions !== undefined ? rt.configOptions : cached.configOptions || [],
      effort: rt?.effort !== undefined ? rt.effort : (cached.effort ?? null),
      currentModeId: cached.currentModeId || null,
      currentModelId: rt?.modelId ?? cached.currentModelId ?? null,
    };
  }

  async function applyModelToBoundSession(
    conn,
    acpSessionId,
    agentId,
    desiredModel,
    currentModelId,
    knownModels,
    { effort = null } = {},
  ) {
    // #128: a legacy `<model>[<effort>]` spec becomes { model, effort } when the bare model
    // is advertised; an explicit effort always wins over the bracketed suffix.
    const selection = normalizeModelSelection(desiredModel, effort, knownModels);
    const target = selection.model;
    const base = { requestedEffort: selection.effort, normalized: selection.normalized };
    if (!target || target === currentModelId) {
      return { ...base, modelId: currentModelId || null, modelWarning: null, changed: false };
    }
    if (knownModels.length > 0 && !knownModels.some((m) => m.id === target)) {
      return {
        ...base,
        modelId: currentModelId || null,
        changed: false,
        modelWarning: `Requested model "${target}" is not supported by agent "${agentId}"${currentModelId ? `; keeping "${currentModelId}"` : ''}.`,
      };
    }
    try {
      await conn.setModel(acpSessionId, target);
      const appliedModel = conn.sessionMeta?.get(acpSessionId)?.currentModelId || target;
      const changed = appliedModel !== currentModelId;
      if (appliedModel !== target) {
        return {
          ...base,
          modelId: appliedModel,
          changed,
          modelWarning: `Agent "${agentId}" did not switch to requested model "${target}"; using "${appliedModel}".`,
        };
      }
      return { ...base, modelId: appliedModel, modelWarning: null, changed };
    } catch (err) {
      const fallbackModel = conn.sessionMeta?.get(acpSessionId)?.currentModelId ?? currentModelId ?? null;
      return {
        ...base,
        modelId: fallbackModel,
        changed: fallbackModel !== currentModelId,
        modelWarning: `Failed to apply model "${target}" on agent "${agentId}": ${err?.message || String(err)}${fallbackModel ? `; keeping "${fallbackModel}"` : ''}.`,
      };
    }
  }

  // Returns { effort, effortWarning }. Must be called AFTER any model switch (#128: OpenCode
  // resets effort and swaps the advertised options per model). An explicit `effortOverride`
  // (delegation) wins over the session/prefs selection and reports a warning when the agent
  // does not support or rejects it. Never mutates prefs (#28).
  async function applyDesiredEffortToBoundSession(
    conn,
    acpSessionId,
    session,
    agentId,
    modelId,
    currentEffort,
    { preferSavedForModel = false, effortOverride = null } = {},
  ) {
    const override = typeof effortOverride === 'string' && effortOverride.trim() ? effortOverride.trim() : null;
    if (override) {
      return applyEffortToSession(conn, acpSessionId, override, { agentId, fallbackEffort: currentEffort });
    }
    if (!currentEffort || !currentEffort.configId || !Array.isArray(currentEffort.options) || currentEffort.options.length === 0) {
      return { effort: null, effortWarning: null };
    }
    const prefs = prefsStore.load();
    const effortByKey = prefs.effortByKey || {};
    const byModel = modelId ? effortByKey[`${agentId}:${modelId}`] || null : null;
    const byAgent = effortByKey[agentId] || null;
    const desired = preferSavedForModel ? byModel : (session?.effortValue || byModel || byAgent || null);
    if (
      desired &&
      desired !== currentEffort.currentValue &&
      currentEffort.options.some((o) => o.id === desired) &&
      typeof conn.setConfigOption === 'function'
    ) {
      try {
        await conn.setConfigOption(acpSessionId, currentEffort.configId, desired);
        const latestMeta = conn.sessionMeta?.get(acpSessionId);
        const latestEffort = resolveEffort(latestMeta);
        if (latestEffort) return { effort: latestEffort, effortWarning: null };
        return { effort: { ...currentEffort, currentValue: desired }, effortWarning: null };
      } catch {
        // Non-fatal: keep agent's current effort if rejected
      }
    }
    return { effort: currentEffort, effortWarning: null };
  }

  function pushSessionMeta(session) {
    const caps = buildSessionCapabilities(session.sessionId, session.agentId);
    eventBus.push('session/meta', {
      sessionId: session.sessionId,
      agentId: session.agentId,
      configOptions: caps.configOptions,
      modes: caps.modes,
      models: caps.models,
      effort: caps.effort,
      currentModeId: caps.currentModeId,
      currentModelId: caps.currentModelId,
    });
  }

  // #128: persist the resolved model/effort selection for a session (never prefs, #28).
  // Returns the updated record when something changed, otherwise null.
  function persistSessionSelection(sessionId, { modelId, effort, persistModel = false, persistEffort = false }) {
    const stored = sessionStore.get(sessionId);
    if (!stored) return null;
    const patch = {};
    if (persistModel && modelId && modelId !== (stored.modelId ?? null)) patch.modelId = modelId;
    if (persistEffort) {
      const nextConfigId = effort?.configId || null;
      const nextValue = effort?.currentValue || null;
      if (nextConfigId !== (stored.effortConfigId ?? null)) patch.effortConfigId = nextConfigId;
      if (nextValue !== (stored.effortValue ?? null)) patch.effortValue = nextValue;
    }
    if (Object.keys(patch).length === 0) return null;
    return sessionStore.update(sessionId, patch);
  }

  function pushSessionUpdated(updated) {
    if (!updated) return;
    const hydrated = ctx.hydrateSessionUsage ? ctx.hydrateSessionUsage(updated) : updated;
    eventBus.push('session/updated', { session: hydrated });
  }

  // #82: single-flight per-session bind deduplication so concurrent tab clicks
  // never spawn duplicate session/load or session/new RPCs.
  const bindingPromises = new Map();

  // #158: remove an ACP session orphaned by a load-failure rebind (its local id was
  // overwritten by a fresh session/new). Mirrors deleteSession's agent cleanup:
  // session/delete first, session/close as fallback, then local meta only. Never
  // throws — orphan cleanup must not fail the replacement bind.
  async function removeOrphanedAcpSession(conn, acpSessionId) {
    if (!conn || !acpSessionId) return;
    try {
      const caps = conn.getCapabilities?.() || {};
      let removed = false;
      if (caps.sessionCapabilities?.delete && typeof conn.deleteSession === 'function') {
        const d = await conn.deleteSession(acpSessionId);
        removed = Boolean(d?.ok);
      }
      if (!removed && caps.sessionCapabilities?.close && typeof conn.closeSession === 'function') {
        const c = await conn.closeSession(acpSessionId);
        removed = Boolean(c?.ok);
      }
      if (!removed) {
        conn.sessionMeta?.delete(acpSessionId);
        conn.acpToLocalSession?.delete(acpSessionId);
      }
    } catch {
      try {
        conn.sessionMeta?.delete(acpSessionId);
        conn.acpToLocalSession?.delete(acpSessionId);
      } catch {
        // Best-effort only.
      }
    }
  }

  function requireSession(sessionId) {
    const stored = sessionStore.get(sessionId);
    if (!stored) throw new Error(`Session "${sessionId}" was deleted while binding`);
    return stored;
  }

  async function ensureAcpSessionBound(session, { modeOverride, modelOverride, effortOverride } = {}) {
    const isolateProcess = Boolean(
      session.isolateProcess || (session.agentId === 'opencode' && isWidgetsEnabledForCwd(session.cwd)),
    );
    const connectionKey = getConnectionKey(session.agentId, session.sessionId, isolateProcess);
    const rt = sessionRuntime.get(session.sessionId);
    const migratingProcess = Boolean(
      session.agentId === 'opencode' && isolateProcess && !session.isolateProcess && session.acpSessionId,
    );
    const existingBind = bindingPromises.get(session.sessionId);
    if (existingBind) {
      if (!modeOverride && !modelOverride && !effortOverride) return existingBind;
      await existingBind;
      if (bindingPromises.get(session.sessionId) === existingBind) bindingPromises.delete(session.sessionId);
      return ensureAcpSessionBound(requireSession(session.sessionId), {
        modeOverride,
        modelOverride,
        effortOverride,
      });
    }
    const conn = getOrCreateConnection(session.agentId, {
      sessionId: session.sessionId,
      isolateProcess,
    });
    touchConnectionActivity(connectionKey);
    if (rt && rt.acpSessionId && rt.connectionKey === connectionKey && conn.getStatus().state === 'ready') {
      const targetMode = modeOverride || session.modeId || prefsStore.load().mode;
      const meta = agentMetaCache.get(session.agentId);
      if (targetMode && targetMode !== rt.mode) {
        const resolved = agentRegistry.resolveModeForAgent(targetMode, meta?.modes || []);
        if (resolved.nativeModeId) {
          try {
            await conn.setMode(rt.acpSessionId, resolved.nativeModeId);
          } catch {
            // Client-side policy still applies
          }
        }
        rt.mode = targetMode;
      }
      const desiredModel = modelOverride || session.modelId || prefsStore.load().modelsByAgent[session.agentId] || null;
      const liveModels = conn.sessionMeta?.get(rt.acpSessionId)?.models;
      const knownModels = liveModels?.length ? liveModels : meta?.models || [];
      const prevEffortValue = rt.effort?.currentValue ?? null;
      // #128: model first, then effort against the post-switch options.
      const modelRes = await applyModelToBoundSession(
        conn,
        rt.acpSessionId,
        session.agentId,
        desiredModel,
        rt.modelId,
        knownModels,
        { effort: effortOverride },
      );
      rt.modelId = modelRes.modelId;
      const desiredEffort = modelRes.requestedEffort;
      let effortWarning = null;
      const touchedEffort = Boolean(desiredEffort) || modelRes.changed;
      if (touchedEffort) {
        const liveMeta = conn.sessionMeta?.get(rt.acpSessionId);
        const currentEffort = liveMeta ? resolveEffort(liveMeta) : (rt.effort ?? null);
        const applied = await applyDesiredEffortToBoundSession(
          conn,
          rt.acpSessionId,
          session,
          session.agentId,
          rt.modelId,
          currentEffort,
          { effortOverride: desiredEffort },
        );
        effortWarning = applied.effortWarning;
        const finalMeta = conn.sessionMeta?.get(rt.acpSessionId);
        if (finalMeta?.configOptions?.length) rt.configOptions = finalMeta.configOptions;
        rt.effort = applied.effort ?? null;
        const prevCache = agentMetaCache.get(session.agentId) || {};
        agentMetaCache.set(session.agentId, {
          ...prevCache,
          ...(finalMeta?.models?.length ? { models: finalMeta.models } : {}),
          ...(finalMeta?.configOptions?.length ? { configOptions: finalMeta.configOptions } : {}),
          effort: rt.effort,
          ...(rt.modelId ? { currentModelId: rt.modelId } : {}),
        });
      }
      const updated = persistSessionSelection(session.sessionId, {
        modelId: rt.modelId,
        effort: rt.effort,
        persistModel: modelRes.changed || modelRes.normalized || Boolean(modelOverride),
        persistEffort: touchedEffort,
      });
      if (updated || modelRes.changed || (rt.effort?.currentValue ?? null) !== prevEffortValue) {
        // #128: delegated model/effort changes on an already-bound tab must reach the side pane.
        pushSessionUpdated(updated || sessionStore.get(session.sessionId));
        pushSessionMeta(session);
      }
      return {
        conn,
        acpSessionId: rt.acpSessionId,
        contextReset: false,
        modelId: rt.modelId,
        effortValue: rt.effort?.currentValue ?? null,
        ...(modelRes.modelWarning ? { modelWarning: modelRes.modelWarning } : {}),
        ...(effortWarning ? { effortWarning } : {}),
      };
    }

    const bindPromise = (async () => {
      let contextReset = false;
      let bound;
      let loadedFromAgent = false;
      const priorAcpSessionId = session.acpSessionId || null;
      if (session.acpSessionId) {
        try {
          await conn.ensureStarted();
          if (conn.getCapabilities().loadSession) {
            loadingSessions.add(session.sessionId);
            try {
              bound = await conn.loadSession({
                acpSessionId: session.acpSessionId,
                cwd: session.cwd,
                localSessionId: session.sessionId,
                mcpServers: buildGenuiMcpServers(session),
              });
              loadedFromAgent = Boolean(bound);
            } finally {
              loadingSessions.delete(session.sessionId);
            }
          }
        } catch {
          bound = null;
        }
      }
      if (migratingProcess && !bound) {
        throw new Error('Could not move this OpenCode session to its dedicated widget process; the existing session remains available.');
      }
      const effectiveMode = modeOverride || session.modeId || prefsStore.load().mode;
      const effectiveModel = modelOverride || session.modelId || prefsStore.load().modelsByAgent[session.agentId] || null;

      let desiredEffort = typeof effortOverride === 'string' && effortOverride.trim() ? effortOverride.trim() : null;
      let modelNormalized = false;
      let effortAppliedInCreate = false;
      if (!bound) {
        contextReset = Boolean(session.acpSessionId);
        // #128: createSession splits legacy `<model>[<effort>]` specs and applies effort after the model.
        bound = await conn.createSession({
          cwd: session.cwd,
          localSessionId: session.sessionId,
          mode: effectiveMode,
          modelId: effectiveModel,
          ...(desiredEffort ? { effort: desiredEffort } : {}),
          mcpServers: buildGenuiMcpServers(session),
        });
        // Only a new, unrecorded binding needs agent-side cleanup here.
        // A loaded session is already handled by deleteSession (including localOnly).
        if (!sessionStore.get(session.sessionId)) {
          await removeOrphanedAcpSession(conn, bound.acpSessionId);
          throw new Error(`Session "${session.sessionId}" was deleted while binding`);
        }
        sessionStore.update(session.sessionId, { acpSessionId: bound.acpSessionId, bindDeferred: false });
        // #158: the replacement bind orphaned the previous ACP session (failed load);
        // remove it agent-side instead of leaving a permanent blank thread behind.
        if (priorAcpSessionId && priorAcpSessionId !== bound.acpSessionId) {
          await removeOrphanedAcpSession(conn, priorAcpSessionId);
        }
        if (bound.requestedEffort) desiredEffort = bound.requestedEffort;
        effortAppliedInCreate = Boolean(desiredEffort);
        modelNormalized = Boolean(effectiveModel && bound.currentModelId && effectiveModel !== bound.currentModelId);
      }
      if (loadedFromAgent && !sessionStore.get(session.sessionId)) {
        conn.sessionMeta?.delete(bound.acpSessionId);
        conn.acpToLocalSession?.delete(bound.acpSessionId);
      }
      requireSession(session.sessionId);
      if (isolateProcess) sessionStore.update(session.sessionId, { isolateProcess: true });
      if (migratingProcess && rt?.acpSessionId) {
        const oldConn = connections.get(rt.connectionKey);
        if (oldConn?.acpToLocalSession?.get(rt.acpSessionId) === session.sessionId) {
          oldConn.acpToLocalSession.delete(rt.acpSessionId);
          oldConn.sessionMeta?.delete(rt.acpSessionId);
        }
      }

      let modelWarning = bound?.modelWarning || null;
      if (loadedFromAgent && effectiveModel) {
        const knownModels = bound.models?.length ? bound.models : agentMetaCache.get(session.agentId)?.models || [];
        const modelRes = await applyModelToBoundSession(
          conn,
          bound.acpSessionId,
          session.agentId,
          effectiveModel,
          bound.currentModelId || null,
          knownModels,
          { effort: desiredEffort },
        );
        bound.currentModelId = modelRes.modelId;
        modelWarning = modelRes.modelWarning;
        desiredEffort = modelRes.requestedEffort;
        modelNormalized = modelRes.normalized || modelRes.changed;
      }

      const latestBoundMeta = conn.sessionMeta?.get(bound.acpSessionId) || bound;
      const actualModelId = latestBoundMeta.currentModelId || bound.currentModelId || null;
      const initialEffort = resolveEffort(latestBoundMeta);
      const { effort: appliedEffort, effortWarning } = effortAppliedInCreate
        ? { effort: initialEffort, effortWarning: bound?.effortWarning || null }
        : await applyDesiredEffortToBoundSession(
            conn,
            bound.acpSessionId,
            session,
            session.agentId,
            actualModelId,
            initialEffort,
            { effortOverride: desiredEffort },
          );
      // Model and effort negotiation both yield to concurrent deletes.
      requireSession(session.sessionId);
      if (shared.closed) throw new Error('Server closed while binding');
      const finalBoundMeta = conn.sessionMeta?.get(bound.acpSessionId) || latestBoundMeta;
      const finalConfigOptions = finalBoundMeta.configOptions?.length
        ? finalBoundMeta.configOptions
        : bound.configOptions || [];
      // #68: a `session/load` (or respawned binding) that reports no configOptions leaves
      // the effort state unknown, not empty. Preserve the cached effort and the persisted
      // session selection instead of clobbering them with null; buildSessionCapabilities()
      // then falls back to the cache.
      const configOptionsReported = finalConfigOptions.length > 0;
      const prevCache = agentMetaCache.get(session.agentId) || {};
      const resolvedEffort = configOptionsReported ? appliedEffort : (prevCache.effort ?? null);
      const finalModels = finalBoundMeta.models?.length ? finalBoundMeta.models : bound.models || [];

      agentMetaCache.set(session.agentId, {
        ...prevCache,
        probed: true,
        models: finalModels.length ? finalModels : prevCache.models || [],
        modes: bound.modes?.length ? bound.modes : prevCache.modes || [],
        configOptions: configOptionsReported ? finalConfigOptions : prevCache.configOptions || [],
        effort: resolvedEffort,
      });

      sessionRuntime.set(session.sessionId, {
        acpSessionId: bound.acpSessionId,
        agentId: session.agentId,
        connectionKey,
        isolateProcess,
        cwd: session.cwd,
        mode: effectiveMode,
        modelId: actualModelId,
        configOptions: configOptionsReported ? finalConfigOptions : prevCache.configOptions || [],
        // Leave effort undefined when it was not reported so capabilities fall back to the cache.
        ...(configOptionsReported ? { effort: appliedEffort } : {}),
      });

      // #128: persist the resolved selection (normalized/overridden model, applied effort)
      // so the side pane pills reflect the actual provider state.
      const updated = persistSessionSelection(session.sessionId, {
        modelId: actualModelId,
        effort: appliedEffort,
        persistModel: Boolean(modelOverride) || modelNormalized,
        persistEffort: configOptionsReported,
      });
      pushSessionUpdated(updated);

      // #68: binding or respawning after a crash must refresh already-open tabs without a reload.
      pushSessionMeta(session);

      return {
        conn,
        acpSessionId: bound.acpSessionId,
        contextReset,
        modelId: actualModelId,
        effortValue: configOptionsReported ? (appliedEffort?.currentValue ?? null) : (resolvedEffort?.currentValue ?? null),
        ...(modelWarning ? { modelWarning } : {}),
        ...(effortWarning ? { effortWarning } : {}),
      };
    })();

    if ((!modeOverride && !modelOverride && !effortOverride) || migratingProcess) {
      bindingPromises.set(session.sessionId, bindPromise);
      const clearBind = () => {
        if (bindingPromises.get(session.sessionId) === bindPromise) {
          bindingPromises.delete(session.sessionId);
        }
      };
      bindPromise.then(clearBind, clearBind);
    }

    return bindPromise;
  }

  async function createSession({
    agentId,
    cwd,
    modelId,
    mode,
    title,
    isolateProcess = false,
    focus = true,
    persistPrefs = false,
    backgroundBind = false,
    deferBind = false,
    callerConversationId = null,
    reviewSource = null,
    origin = null,
  } = {}) {
    const prefs = prefsStore.load();
    // #126: resolve against the calling conversation's workspace.
    const ws = workspaceStore.getActiveState({ conversationId: callerConversationId });
    const resolvedAgent = agentId || prefs.agent;
    const resolvedCwd = cwd ? path.resolve(cwd) : ws.cwd;
    const resolvedMode = mode || prefs.mode;
    const resolvedModel = modelId !== undefined ? modelId : prefs.modelsByAgent[resolvedAgent] || null;
    const resolvedConversationId =
      path.resolve(resolvedCwd) === path.resolve(ws.cwd) ? (ws.conversationId || null) : null;

    const session = sessionStore.create({
      agentId: resolvedAgent,
      cwd: resolvedCwd,
      conversationId: resolvedConversationId,
      title: title || 'New session',
      modelId: resolvedModel,
      modeId: resolvedMode,
      ...(reviewSource ? { reviewSource } : {}),
      ...(isolateProcess || (resolvedAgent === 'opencode' && isWidgetsEnabledForCwd(resolvedCwd))
        ? { isolateProcess: true }
        : {}),
      ...(deferBind ? { bindDeferred: true } : {}),
      ...(origin ? { origin } : {}),
    });

    if (persistPrefs) {
      prefsStore.save({
        agent: resolvedAgent,
        mode: resolvedMode,
        ...(resolvedModel ? { modelsByAgent: { [resolvedAgent]: resolvedModel } } : {}),
      });
    }

    let capabilities = buildSessionCapabilities(null, resolvedAgent);

    // #85: the UI "+" button must show the new tab immediately instead of waiting seconds
    // for the agent to spawn and answer session/new. Bind in the background with no
    // overrides (the session already stores the resolved mode/model), so the promise is
    // registered in bindingPromises and a prompt sent before it settles reuses it.
    // #158: deferBind returns the same shell without binding at all — session/new writes
    // a permanent row into the agent's own store, so an unprompted tab must not create
    // one. The first prompt binds lazily via ensureAcpSessionBound in runTurn.
    if (backgroundBind || deferBind) {
      const connKey = resolveConnectionKey(resolvedAgent, session);
      const existingStatus = connections.get(connKey)?.getStatus?.();
      const agentError =
        existingStatus?.state === 'error' && existingStatus.lastError ? existingStatus.lastError : null;
      if (!deferBind) {
        void ensureAcpSessionBound(session)
          .then((bound) => {
            if (bound?.modelWarning && bound.modelId !== session.modelId) {
              sessionStore.update(session.sessionId, { modelId: bound.modelId });
            }
          })
          .catch((err) => {
            if (shared.closed) return;
            if (!sessionStore.get(session.sessionId)) return;
            eventBus.push('agent/status', {
              agentId: resolvedAgent,
              state: 'error',
              error: err?.message || String(err),
            });
          });
      }
      if (focus) ctx.setFocusedSessionId(callerConversationId, session.sessionId);
      const hydrated = ctx.hydrateSessionUsage ? ctx.hydrateSessionUsage(session) : session;
      eventBus.push('session/created', { session: hydrated });
      return { session: hydrated, capabilities, ...(agentError ? { agentError } : {}) };
    }

    let agentError = null;
    let modelWarning = null;
    try {
      const bound = await ensureAcpSessionBound(session, { modeOverride: resolvedMode, modelOverride: resolvedModel });
      capabilities = buildSessionCapabilities(session.sessionId, resolvedAgent);
      if (bound.modelWarning) {
        modelWarning = bound.modelWarning;
        if (bound.modelId !== session.modelId) {
          sessionStore.update(session.sessionId, { modelId: bound.modelId });
        }
      }
    } catch (err) {
      // Allow creating an empty session shell even if agent isn't ready yet, but surface the error
      agentError = err?.message || String(err);
    }

    const rawUpdated = requireSession(session.sessionId);
    if (focus) ctx.setFocusedSessionId(callerConversationId, session.sessionId);
    const updated = ctx.hydrateSessionUsage ? ctx.hydrateSessionUsage(rawUpdated) : rawUpdated;
    eventBus.push('session/created', { session: updated });
    return {
      session: updated,
      capabilities,
      ...(modelWarning ? { modelWarning } : {}),
      ...(agentError ? { agentError } : {}),
    };
  }

  async function openSession(sessionId, { focus = true, backgroundBind = false, callerConversationId = null } = {}) {
    sessionStore?.ingestHeadlessRuns?.();
    const session = sessionStore.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (focus) ctx.setFocusedSessionId(callerConversationId, session.sessionId);
    const transcript = sessionStore.readTranscript(session.sessionId);
    // #158: a deferred shell (created with deferBind, flag persisted on the record) has
    // no ACP session to load; binding on open would recreate the blank agent-side
    // session deferBind avoided. It binds lazily on its first prompt instead. Sessions
    // whose bind merely failed have no flag, so open still retries and surfaces errors.
    // An in-flight binding still joins via bindingPromises.
    const bindDeferred =
      Boolean(session.bindDeferred) &&
      !session.acpSessionId &&
      !sessionRuntime.get(session.sessionId)?.acpSessionId &&
      !bindingPromises.has(session.sessionId);

    // #82: interactive UI tab switches must return the persisted transcript immediately
    // instead of stalling for seconds while the agent spawns or replays session/load.
    if (backgroundBind) {
      const capabilities = buildSessionCapabilities(session.sessionId, session.agentId);
      const existingConn = connections.get(resolveConnectionKey(session.agentId, session));
      const existingStatus = existingConn?.getStatus?.();
      const agentError =
        existingStatus?.state === 'error' && existingStatus.lastError ? existingStatus.lastError : null;
      if (!bindDeferred) {
        void ensureAcpSessionBound(session).catch((err) => {
          if (shared.closed) return;
          if (!sessionStore.get(session.sessionId)) return;
          const msg = err?.message || String(err);
          eventBus.push('agent/status', {
            agentId: session.agentId,
            state: 'error',
            error: msg,
          });
        });
      }
      const hydrated = ctx.hydrateSessionUsage ? ctx.hydrateSessionUsage(session) : session;
      return {
        session: hydrated,
        transcript,
        capabilities,
        contextReset: false,
        stagedDraft: ctx.stagedDraftText(session.sessionId),
        ...(agentError ? { agentError } : {}),
      };
    }

    let contextReset = false;
    let agentError = null;
    if (!bindDeferred) {
      try {
        const bound = await ensureAcpSessionBound(session);
        contextReset = bound.contextReset;
      } catch (err) {
        // Still return persisted transcript if agent cannot start yet, and surface the error
        agentError = err?.message || String(err);
      }
    }
    const capabilities = buildSessionCapabilities(session.sessionId, session.agentId);
    const rawSession = requireSession(session.sessionId);
    const hydrated = ctx.hydrateSessionUsage ? ctx.hydrateSessionUsage(rawSession) : rawSession;
    return {
      session: hydrated,
      transcript,
      capabilities,
      contextReset,
      stagedDraft: ctx.stagedDraftText(session.sessionId),
      ...(agentError ? { agentError } : {}),
    };
  }

  function isSessionBusy(session) {
    const { sessionId } = session;
    return Boolean(
      session.pendingTurn ||
      activeTurns.has(sessionId) ||
      backgroundStreams?.has(sessionId) ||
      promptQueue.state(sessionId).count > 0 ||
      lastTurnResults.get(sessionId)?.status === 'needs_permission' ||
      eventBus.listPendingPermissions().some((p) => p.sessionId === sessionId) ||
      eventBus.listPendingElicitations().some((e) => e.sessionId === sessionId)
    );
  }

  async function deleteSession(sessionId, { localOnly = false, finishedAgentOnly = false } = {}) {
    const session = sessionStore.get(sessionId);
    if (finishedAgentOnly && (
      !session ||
      (session.origin !== 'gemini' && session.source !== 'headless') ||
      isSessionBusy(session)
    )) return { ok: false, reason: 'not_finished_agent' };
    const rt = sessionRuntime.get(sessionId);
    const agentId = rt?.agentId || session?.agentId || null;
    const isolateProcess = Boolean(rt?.isolateProcess || session?.isolateProcess);
    const connKey = agentId ? (rt?.connectionKey || getConnectionKey(agentId, sessionId, isolateProcess)) : null;

    if (activeTurns.has(sessionId)) {
      const turn = activeTurns.get(sessionId);
      promptQueue.forget(sessionId, { persistDeletion: false });
      turn.deleting = true;
      eventBus.cancelSessionPermissions(sessionId, 'session deleted');
      eventBus.cancelSessionElicitations?.(sessionId, 'session deleted');
      let timer;
      try {
        await Promise.race([
          Promise.all([ctx.cancelTurn(sessionId, turn.turnId).catch(() => {}), turn.donePromise]),
          new Promise((resolve) => { timer = setTimeout(resolve, 2000); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      if (activeTurns.get(sessionId) === turn) activeTurns.delete(sessionId);
    }

    // A bind may have finished while cancellation was pending.
    const acpSessionId = sessionStore.get(sessionId)?.acpSessionId || rt?.acpSessionId || null;
    // Close any post-turn background stream before the transcript is removed.
    finalizeBackgroundStream(sessionId);

    eventBus.cancelSessionPermissions(sessionId, 'session deleted');
    eventBus.cancelSessionElicitations?.(sessionId, 'session deleted');
    if (connKey) {
      connections.get(connKey)?.terminalManager?.killAllForSession?.(sessionId);
    }
    sessionRuntime.delete(sessionId);
    bindingPromises.delete(sessionId);
    lastTurnResults.delete(sessionId);
    draftStore.deleteSession(sessionId);
    try {
      widgetStore?.deleteForSession?.(sessionId);
    } catch {
      // Best-effort widget cleanup; never fail session deletion.
    }
    promptQueue.forget(sessionId, { persistDeletion: false });
    ctx.forgetFocusedSession(sessionId);

    // Remove local state before yielding to a potentially slow provider RPC.
    const res = sessionStore.delete(sessionId);
    eventBus.push('session/deleted', { sessionId });
    let agentDeleted = false;
    let agentClosed = false;
    let warning;

    if (!localOnly && acpSessionId && agentId) {
      let conn = connections.get(connKey) || null;
      let startErr = null;
      if (!conn || conn.getStatus().state !== 'ready') {
        try {
          conn = getOrCreateConnection(agentId, { sessionId, isolateProcess });
          await conn.ensureStarted();
        } catch (err) {
          startErr = err?.message || String(err);
          conn = null;
        }
      }

      if (conn) {
        const caps = conn.getCapabilities?.() || {};
        if (caps.sessionCapabilities?.delete && typeof conn.deleteSession === 'function') {
          const d = await conn.deleteSession(acpSessionId);
          if (d?.ok) agentDeleted = true;
          else warning = d?.error || `Failed to delete session on agent "${agentId}"; removed local history only.`;
        } else if (caps.sessionCapabilities?.close && typeof conn.closeSession === 'function') {
          const c = await conn.closeSession(acpSessionId);
          if (c?.ok) agentClosed = true;
          else warning = c?.error || `Failed to close session on agent "${agentId}"; removed local history only.`;
        } else {
          conn.sessionMeta?.delete(acpSessionId);
          conn.acpToLocalSession?.delete(acpSessionId);
          warning = `Agent "${agentId}" does not advertise session delete or close; removed local history only (agent-side session may still exist).`;
        }
      } else if (startErr) {
        warning = `Could not connect to agent "${agentId}" to remove remote session (${startErr}); removed local history only.`;
      }

      if (agentId === 'agy' && typeof cleanAgyConversation === 'function') {
        try {
          await cleanAgyConversation(acpSessionId);
          agentDeleted = true;
          warning = undefined;
        } catch (err) {
          warning = `Failed to clean Antigravity CLI conversation "${acpSessionId}" (${err?.message || String(err)}); removed local history only.`;
        }
      }
    }

    if (isolateProcess && connKey) {
      closeIsolatedConnection(connKey, sessionId);
    }

    return {
      ok: res.ok,
      agentDeleted,
      agentClosed,
      ...(warning ? { warning } : {}),
    };
  }

  // #157: persist the per-workspace Generative UI widgets opt-in and, when the
  // target session is idle and bound to an agent that advertises loadSession,
  // rebind it via session/load directly so the acp-genui MCP server set changes
  // immediately. The runtime is NEVER deleted first: if loadSession rejects,
  // the existing binding (and its conversation context) stays intact instead
  // of falling through to a context-losing session/new. A streaming turn is
  // never aborted or rebound.
  async function setWorkspaceWidgets({ cwd, enabled, sessionId, callerConversationId = null } = {}) {
    const ws = workspaceStore.getActiveState({ conversationId: callerConversationId });
    const hasExplicitSessionId = typeof sessionId === 'string' && sessionId.trim().length > 0;
    const explicitSession = hasExplicitSessionId ? sessionStore.get(sessionId) : null;
    const rawCwd =
      (typeof cwd === 'string' && cwd.trim() ? cwd.trim() : null) || explicitSession?.cwd || ws.cwd;
    const resolvedCwd = canonicalPath(rawCwd);
    const nextEnabled = Boolean(enabled);

    const nextWidgets = { ...(prefsStore.load().widgetsEnabledByCwd || {}) };
    if (nextEnabled) nextWidgets[resolvedCwd] = true;
    else delete nextWidgets[resolvedCwd];
    const prefs = prefsStore.save({ widgetsEnabledByCwd: nextWidgets });

    // An explicit but unknown sessionId must not fall back to the focused
    // session or any other session.
    let targetSession = explicitSession;
    if (!targetSession && !hasExplicitSessionId) {
      const focusedId = ctx.getFocusedSessionId?.(callerConversationId);
      targetSession = focusedId ? sessionStore.get(focusedId) : null;
    }
    if (!targetSession && !hasExplicitSessionId) {
      for (const boundId of sessionRuntime.keys()) {
        const candidate = sessionStore.get(boundId);
        if (candidate && path.resolve(candidate.cwd || '') === resolvedCwd) {
          targetSession = candidate;
          break;
        }
      }
    }
    const targetCwdMatches = Boolean(
      targetSession && targetSession.cwd && path.resolve(targetSession.cwd) === resolvedCwd,
    );
    eventBus.push('prefs/updated', { prefs, session: targetSession || null });

    if (!targetCwdMatches) {
      return { enabled: nextEnabled, cwd: resolvedCwd, prefs, rebound: false, notice: null };
    }

    const result = (rebound, notice) => ({ enabled: nextEnabled, cwd: resolvedCwd, prefs, rebound, notice });

    // Rebind one idle bound session via conn.loadSession directly. Returns
    // { status: 'rebound' | 'failed' | 'skipped', reason? }. On success the
    // runtime is refreshed in place; on failure it is left untouched.
    async function tryRebindSession(candidate) {
      const currentRt = sessionRuntime.get(candidate.sessionId);
      const acpSessionId = currentRt?.acpSessionId || candidate.acpSessionId;
      if (!acpSessionId) return { status: 'skipped', reason: 'unbound' };
      if (
        activeTurns.has(candidate.sessionId) ||
        loadingSessions.has(candidate.sessionId) ||
        bindingPromises.has(candidate.sessionId)
      ) {
        return { status: 'skipped', reason: 'busy' };
      }
      const isolateGenuiProcess =
        candidate.agentId === 'opencode' &&
        isWidgetsEnabledForCwd(candidate.cwd) &&
        !candidate.isolateProcess;
      if (isolateGenuiProcess) {
        try {
          await ensureAcpSessionBound(candidate);
          return { status: 'rebound' };
        } catch (err) {
          return { status: 'failed', reason: 'migration-failed', error: err };
        }
      }
      const connKey = currentRt?.connectionKey || resolveConnectionKey(candidate.agentId, candidate);
      const conn = connections.get(connKey);
      const canLoad = Boolean(conn?.getCapabilities?.()?.loadSession ?? conn?.agentCapabilities?.loadSession);
      if (!conn || !canLoad) return { status: 'skipped', reason: 'no-load' };

      loadingSessions.add(candidate.sessionId);
      let bound;
      try {
        bound = await conn.loadSession({
          acpSessionId,
          cwd: candidate.cwd,
          localSessionId: candidate.sessionId,
          mcpServers: buildGenuiMcpServers(candidate),
        });
      } catch (err) {
        return { status: 'failed', reason: 'load-failed', error: err };
      } finally {
        loadingSessions.delete(candidate.sessionId);
      }
      // Only update the runtime after a successful load, preserving fields
      // the load response did not report.
      const latestRt = sessionRuntime.get(candidate.sessionId);
      if (latestRt) {
        const refreshed = {
          ...latestRt,
          acpSessionId: bound?.acpSessionId || acpSessionId,
          cwd: candidate.cwd,
          connectionKey: connKey,
        };
        if (bound?.currentModelId) refreshed.modelId = bound.currentModelId;
        if (Array.isArray(bound?.configOptions) && bound.configOptions.length > 0) {
          refreshed.configOptions = bound.configOptions;
        }
        if (
          bound &&
          'effort' in bound &&
          Array.isArray(bound.configOptions) &&
          bound.configOptions.length > 0
        ) {
          refreshed.effort = bound.effort;
        }
        sessionRuntime.set(candidate.sessionId, refreshed);
      }
      return { status: 'rebound' };
    }

    // Best-effort rebind of every OTHER idle bound session in this workspace.
    async function rebindOtherSessionsInWorkspace() {
      for (const boundId of Array.from(sessionRuntime.keys())) {
        if (boundId === targetSession.sessionId) continue;
        const candidate = sessionStore.get(boundId);
        if (!candidate || !candidate.cwd || path.resolve(candidate.cwd) !== resolvedCwd) continue;
        await tryRebindSession(candidate).catch(() => {});
      }
    }

    const rt = sessionRuntime.get(targetSession.sessionId);
    if (!rt?.acpSessionId && !targetSession.acpSessionId) {
      // Not bound yet: the next bind picks up the new preference automatically.
      await rebindOtherSessionsInWorkspace();
      return result(false, null);
    }
    const targetAttempt = await tryRebindSession(sessionStore.get(targetSession.sessionId) || targetSession);
    await rebindOtherSessionsInWorkspace();
    if (targetAttempt.status === 'rebound') {
      return result(true, null);
    }
    if (targetAttempt.reason === 'busy') {
      return result(
        false,
        'Generative UI widgets preference saved for this workspace; it will take effect on the next new session after the current turn finishes.',
      );
    }
    if (targetAttempt.reason === 'no-load') {
      return result(
        false,
        'Generative UI widgets preference saved for this workspace; this agent does not support session/load, so it will take effect on the next new session.',
      );
    }
    return result(
      false,
      'Widgets preference saved — applies to new sessions (active session could not be rebound without losing context).',
    );
  }

  async function configureSession({ sessionId, agentId, modelId: requestedModelId, mode, configId, value, callerConversationId = null } = {}) {
    let modelId = requestedModelId;
    const focusedId = ctx.getFocusedSessionId(callerConversationId);
    const targetSession = sessionId ? sessionStore.get(sessionId) : focusedId ? sessionStore.get(focusedId) : null;
    const targetAgent = agentId || targetSession?.agentId || prefsStore.load().agent;

    // #128: a legacy Codex `<model>[<effort>]` pick becomes the bare model plus an effort value.
    let legacyEffort = null;
    if (typeof modelId === 'string' && modelId) {
      const liveRt = targetSession ? sessionRuntime.get(targetSession.sessionId) : null;
      const liveConn = liveRt ? connections.get(liveRt.connectionKey || resolveConnectionKey(targetSession.agentId, targetSession)) : null;
      const liveModels = liveRt ? liveConn?.sessionMeta?.get(liveRt.acpSessionId)?.models : null;
      const known = liveModels?.length ? liveModels : agentMetaCache.get(targetAgent)?.models || [];
      const selection = normalizeModelSelection(modelId, null, known);
      if (selection.normalized) {
        modelId = selection.model;
        legacyEffort = selection.effort;
      }
    }

    const patch = {};
    if (agentId) patch.agent = agentId;
    if (mode) patch.mode = mode;
    if (modelId !== undefined && targetAgent) {
      patch.modelsByAgent = { [targetAgent]: modelId };
    }
    let prefs = prefsStore.save(patch);

    let updatedSession = targetSession;
    let metaChanged = false;
    if (targetSession) {
      updatedSession = sessionStore.update(targetSession.sessionId, {
        ...(mode ? { modeId: mode } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
      });
      const rt = sessionRuntime.get(targetSession.sessionId);
      const connKey = rt?.connectionKey || resolveConnectionKey(targetSession.agentId, targetSession);
      const conn = connections.get(connKey);
      if (rt && conn && conn.getStatus().state === 'ready') {
        touchConnectionActivity(connKey);
        if (mode) {
          const meta = agentMetaCache.get(targetSession.agentId);
          const resolved = agentRegistry.resolveModeForAgent(mode, meta?.modes || []);
          rt.mode = mode;
          if (resolved.nativeModeId) {
            try {
              await conn.setMode(rt.acpSessionId, resolved.nativeModeId);
            } catch {
              // Fallback handled client-side
            }
          }
        }
        if (modelId) {
          try {
            await conn.setModel(rt.acpSessionId, modelId);
            const connMeta = conn.sessionMeta?.get(rt.acpSessionId);
            rt.modelId = connMeta?.currentModelId || modelId;
            // #128: effort is re-applied after the switch against the new model's options
            // (OpenCode resets effort to its default on every model change).
            const refreshedEffort = resolveEffort(connMeta);
            const { effort: syncedEffort } = await applyDesiredEffortToBoundSession(
              conn,
              rt.acpSessionId,
              updatedSession,
              targetSession.agentId,
              rt.modelId,
              refreshedEffort,
              legacyEffort ? { effortOverride: legacyEffort } : { preferSavedForModel: true },
            );
            const finalMeta = conn.sessionMeta?.get(rt.acpSessionId) || connMeta;
            rt.configOptions = finalMeta?.configOptions || [];
            rt.effort = syncedEffort;
            const prevCache = agentMetaCache.get(targetSession.agentId) || {};
            agentMetaCache.set(targetSession.agentId, {
              ...prevCache,
              ...(finalMeta?.models?.length ? { models: finalMeta.models } : {}),
              configOptions: rt.configOptions,
              effort: syncedEffort,
              currentModelId: rt.modelId,
            });
            updatedSession = sessionStore.update(targetSession.sessionId, {
              modelId: rt.modelId,
              effortConfigId: syncedEffort?.configId || null,
              effortValue: syncedEffort?.currentValue || null,
            });
            metaChanged = true;
          } catch {
            // Keep existing rt.modelId if model switch fails
          }
        }
        if (configId && value !== undefined) {
          try {
            await conn.setConfigOption(rt.acpSessionId, configId, value);
            const connMeta = conn.sessionMeta?.get(rt.acpSessionId);
            const refreshedEffort = resolveEffort(connMeta);
            const isEffortConfig =
              refreshedEffort?.configId === configId ||
              rt.effort?.configId === configId ||
              ['thought_level', 'reasoning_effort', 'effort'].includes(String(configId).toLowerCase());
            if (connMeta?.configOptions) {
              rt.configOptions = connMeta.configOptions;
            }
            if (isEffortConfig) {
              const nextEffort = refreshedEffort
                ? { ...refreshedEffort, currentValue: refreshedEffort.currentValue || String(value) }
                : rt.effort
                  ? { ...rt.effort, currentValue: String(value) }
                  : null;
              rt.effort = nextEffort;
              const prevCache = agentMetaCache.get(targetSession.agentId) || {};
              agentMetaCache.set(targetSession.agentId, {
                ...prevCache,
                ...(connMeta?.configOptions ? { configOptions: connMeta.configOptions } : {}),
                effort: nextEffort,
              });
              const effModel = rt.modelId || updatedSession?.modelId || null;
              const effKey = effModel ? `${targetAgent}:${effModel}` : targetAgent;
              prefs = prefsStore.save({ effortByKey: { [effKey]: String(value) } });
              updatedSession = sessionStore.update(targetSession.sessionId, {
                effortConfigId: nextEffort?.configId || configId,
                effortValue: nextEffort?.currentValue || String(value),
              });
              metaChanged = true;
            }
          } catch {
            // Ignore
          }
        }
      } else if (configId && value !== undefined) {
        const prevCache = agentMetaCache.get(targetAgent);
        const isEffortConfig =
          targetSession.effortConfigId === configId ||
          prevCache?.effort?.configId === configId ||
          ['thought_level', 'reasoning_effort', 'effort'].includes(String(configId).toLowerCase());
        if (isEffortConfig) {
          const effModel = updatedSession?.modelId || prefs.modelsByAgent?.[targetAgent] || null;
          const effKey = effModel ? `${targetAgent}:${effModel}` : targetAgent;
          prefs = prefsStore.save({ effortByKey: { [effKey]: String(value) } });
          if (prevCache?.effort) {
            agentMetaCache.set(targetAgent, {
              ...prevCache,
              effort: { ...prevCache.effort, currentValue: String(value) },
            });
          }
          updatedSession = sessionStore.update(targetSession.sessionId, {
            effortConfigId: configId,
            effortValue: String(value),
          });
          metaChanged = true;
        }
      }
    } else if (configId && value !== undefined) {
      const prevCache = agentMetaCache.get(targetAgent);
      const isEffortConfig =
        prevCache?.effort?.configId === configId ||
        ['thought_level', 'reasoning_effort', 'effort'].includes(String(configId).toLowerCase());
      if (isEffortConfig && targetAgent) {
        const effModel = prefs.modelsByAgent?.[targetAgent] || null;
        const effKey = effModel ? `${targetAgent}:${effModel}` : targetAgent;
        prefs = prefsStore.save({ effortByKey: { [effKey]: String(value) } });
        if (prevCache?.effort) {
          agentMetaCache.set(targetAgent, {
            ...prevCache,
            effort: { ...prevCache.effort, currentValue: String(value) },
          });
        }
      }
    }

    const capabilities = buildSessionCapabilities(updatedSession?.sessionId || null, targetAgent);
    if (metaChanged && updatedSession) {
      eventBus.push('session/meta', {
        sessionId: updatedSession.sessionId,
        agentId: updatedSession.agentId,
        configOptions: capabilities.configOptions,
        modes: capabilities.modes,
        models: capabilities.models,
        effort: capabilities.effort,
        currentModeId: capabilities.currentModeId,
        currentModelId: capabilities.currentModelId,
      });
    }
    eventBus.push('prefs/updated', { prefs, session: updatedSession });
    if (updatedSession) {
      eventBus.push('session/updated', { session: updatedSession });
    }
    return { prefs, session: updatedSession, capabilities };
  }

  return {
    resolveEffort,
    isWidgetsEnabledForCwd,
    buildGenuiMcpServers,
    buildSessionCapabilities,
    applyModelToBoundSession,
    applyDesiredEffortToBoundSession,
    ensureAcpSessionBound,
    createSession,
    openSession,
    deleteSession,
    isSessionBusy,
    configureSession,
    setWorkspaceWidgets,
  };
}
