import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AcpConnection, extractEffortOption, extractSessionMeta } from './acp-connection.mjs';
import { computeUnifiedDiff, isPathWithinRoots } from './fs-terminal.mjs';
import { createTurnJournal } from './turn-journal.mjs';

function makeTitleFromText(text) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New session';
  return cleaned.length > 52 ? `${cleaned.slice(0, 51)}…` : cleaned;
}

function extractToolText(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'content' && item.content?.type === 'text' && item.content.text) {
      parts.push(String(item.content.text));
    } else if (item.type === 'text' && item.text) {
      parts.push(String(item.text));
    }
  }
  return parts.join('\n').trim();
}

// #75: ACP `plan` updates carry a full checklist snapshot. Malformed or empty
// entries are dropped so the transcript card never renders blank steps.
function normalizePlanEntries(entries) {
  if (!Array.isArray(entries)) return [];
  const out = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const content = typeof entry.content === 'string' ? entry.content.replace(/\s+/g, ' ').trim() : '';
    if (!content) continue;
    const status =
      entry.status === 'in_progress' || entry.status === 'completed' ? entry.status : 'pending';
    const priority =
      entry.priority === 'high' || entry.priority === 'medium' || entry.priority === 'low'
        ? entry.priority
        : 'medium';
    out.push({ content, priority, status });
  }
  return out;
}

function extractToolDiff(content) {
  if (!Array.isArray(content)) return null;
  for (const item of content) {
    if (item && item.type === 'diff' && item.path) {
      const { diff, additions, deletions } = computeUnifiedDiff(
        item.path,
        String(item.oldText ?? ''),
        String(item.newText ?? ''),
      );
      return { path: item.path, diff, additions, deletions };
    }
  }
  return null;
}

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

// #76: agents report usage in several shapes — canonical ACP `{ used, size, cost }`,
// flat `contextUsed`/`contextSize` variants, or a nested `usage` object. Normalize
// defensively; anything without a finite non-negative number is treated as absent.
function normalizeUsage(update) {
  if (!update || typeof update !== 'object') return null;
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
  const sources = [update, update.usage];
  let used = null;
  let size = null;
  let costAmount = null;
  let costCurrency = null;
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    if (used === null) used = num(src.used ?? src.contextUsed ?? src.context_used);
    if (size === null) size = num(src.size ?? src.contextSize ?? src.context_size);
    const cost = src.cost;
    if (cost && typeof cost === 'object') {
      if (costAmount === null) costAmount = num(cost.amount);
      if (costCurrency === null && typeof cost.currency === 'string' && cost.currency.trim()) {
        costCurrency = cost.currency.trim().toUpperCase();
      }
    }
  }
  if (used === null && size === null && costAmount === null && costCurrency === null) return null;
  return { used, size, costAmount, costCurrency };
}

export function createAcpHub({
  prefsStore,
  workspaceStore,
  sessionStore,
  agentRegistry,
  eventBus,
  connectionFactory,
  backgroundIdleMs,
  dataDir,
  turnJournalOptions,
} = {}) {
  const turnJournal = createTurnJournal(dataDir || prefsStore?.dataDir || process.env.ACP_AGY_DATA_DIR || process.env.PLUGIN_DATA || path.join(process.cwd(), '.data'), turnJournalOptions);
  const connections = new Map();
  const agentMetaCache = new Map();
  const activeTurns = new Map();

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
  const BACKGROUND_IDLE_MS =
    Number.isFinite(Number(backgroundIdleMs)) && Number(backgroundIdleMs) > 0
      ? Number(backgroundIdleMs)
      : 4000;
  const lastTurnResults = new Map();
  const sessionRuntime = new Map(); // sessionId -> { acpSessionId, agentId, policy, mode, modelId, cwd, configOptions, effort, usage }
  // #66: passive composer drop-off drafts (sessionId -> text) and queued follow-ups.
  const stagedDrafts = new Map();
  const queuedPrompts = new Map(); // sessionId -> Array<{ queueId, text, source, mode, modelId, queuedAt }>
  const MAX_QUEUED_PROMPTS = 10;
  let closed = false;
  let focusedSessionId = null;
  let lastObservedHookCwd = workspaceStore.getActiveState().hookCwd;
  let lastObservedConversationId = workspaceStore.getActiveState().conversationId;

  function resolveEffort(meta) {
    if (!meta || typeof meta !== 'object') return null;
    if (meta.effort !== undefined) return meta.effort;
    return extractEffortOption(meta.configOptions || []);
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

  function checkWorkspaceChanged() {
    const state = workspaceStore.getActiveState();
    const cwdChanged = Boolean(state.hookCwd && state.hookCwd !== lastObservedHookCwd);
    const convoChanged = state.conversationId !== lastObservedConversationId;
    if (!state.pinned && (cwdChanged || convoChanged)) {
      if (state.hookCwd) lastObservedHookCwd = state.hookCwd;
      lastObservedConversationId = state.conversationId;
      // Clear stale focusedSessionId if it belongs to another workspace or conversation
      if (focusedSessionId) {
        const focused = sessionStore.get(focusedSessionId);
        const wrongCwd = !focused || path.resolve(focused.cwd) !== path.resolve(state.cwd);
        const wrongConvo = Boolean(state.conversationId && focused?.conversationId !== state.conversationId);
        if (wrongCwd || wrongConvo) {
          focusedSessionId = null;
        }
      }
      eventBus.push('workspace/changed', {
        cwd: state.cwd,
        workspacePaths: state.workspacePaths,
        conversationId: state.conversationId,
        cwdChanged,
        conversationChanged: convoChanged,
        workspace: state,
      });
    } else if (!state.pinned) {
      if (state.hookCwd) lastObservedHookCwd = state.hookCwd;
      lastObservedConversationId = state.conversationId;
    }
    return state;
  }

  function listBackgroundRuns() {
    const out = [];
    for (const turn of activeTurns.values()) {
      const sess = sessionStore.get(turn.sessionId);
      out.push({
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        agentId: turn.agentId,
        source: turn.source,
        title: sess?.title || 'Running session',
        startedAt: turn.startedAt,
      });
    }
    return out;
  }

  function updateTranscriptItem(sessionId, item, opts = {}) {
    sessionStore.appendItem(sessionId, item, opts);
    eventBus.push('session/item', { sessionId, item });
  }

  function finalizeCurrentAssistant(turn, sessionId, agentId, opts = { flush: false, touchIndex: false }) {
    if (!turn?.currentAssistantId) return;
    updateTranscriptItem(
      sessionId,
      {
        id: turn.currentAssistantId,
        turnId: turn.turnId,
        kind: 'assistant',
        agentId,
        text: turn.currentAssistantText,
        streaming: false,
        modelId: turn.modelId ?? null,
        turnDurationMs: Math.max(0, Date.now() - turn.startedAt),
      },
      opts,
    );
    turn.currentAssistantId = null;
    turn.currentAssistantText = '';
  }

  function closeOpenThought(stream, opts = { flush: false, touchIndex: false }) {
    if (!stream?.currentThoughtId || stream.thoughtClosed) return;
    stream.thoughtClosed = true;
    updateTranscriptItem(
      stream.sessionId,
      {
        id: stream.currentThoughtId,
        turnId: stream.turnId ?? null,
        kind: 'thought',
        text: stream.thoughtText,
        durationMs: Date.now() - (stream.thoughtStartedAt || Date.now()),
        streaming: false,
      },
      opts,
    );
  }

  function sessionIsBound(localSessionId) {
    return Boolean(sessionRuntime.get(localSessionId)?.acpSessionId || sessionStore.get(localSessionId)?.acpSessionId);
  }

  function getBackgroundStream(localSessionId, agentId) {
    let stream = backgroundStreams.get(localSessionId);
    if (!stream) {
      const session = sessionStore.get(localSessionId);
      stream = {
        idPrefix: `bg_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        turnId: null,
        sessionId: localSessionId,
        agentId: agentId || session?.agentId || null,
        seq: 1,
        thoughtStartedAt: null,
        thoughtText: '',
        thoughtClosed: false,
        currentThoughtId: null,
        currentAssistantId: null,
        currentAssistantText: '',
        currentPlanId: null, // #75: one live plan card per background stream
        responseText: '',
        tools: new Map(),
        touchedFiles: new Map(),
        idleTimer: null,
        notifyProgress: () => {},
      };
      backgroundStreams.set(localSessionId, stream);
    }
    return stream;
  }

  function scheduleBackgroundFinalize(sessionId) {
    const stream = backgroundStreams.get(sessionId);
    if (!stream) return;
    if (stream.idleTimer) clearTimeout(stream.idleTimer);
    const timer = setTimeout(() => handleBackgroundIdle(sessionId), BACKGROUND_IDLE_MS);
    timer.unref?.();
    stream.idleTimer = timer;
  }

  function backgroundStreamHasLiveTools(stream) {
    for (const tool of stream.tools.values()) {
      if (tool.status === 'in_progress' || tool.status === 'pending') return true;
    }
    return false;
  }

  function handleBackgroundIdle(sessionId) {
    const stream = backgroundStreams.get(sessionId);
    if (!stream) return;
    stream.idleTimer = null;
    if (backgroundStreamHasLiveTools(stream)) {
      // Keep `stream.tools`/`idPrefix` alive so a late tool_call_update patches the same row
      // instead of appending a duplicate with a fresh id. Only close text that is still streaming.
      closeOpenThought(stream, { flush: false, touchIndex: false });
      if (stream.currentAssistantId) {
        finalizeCurrentAssistant(stream, sessionId, stream.agentId, { flush: false, touchIndex: false });
      }
      sessionStore.flushTranscript?.(sessionId);
      return;
    }
    finalizeBackgroundStream(sessionId);
  }

  function finalizeBackgroundStream(sessionId) {
    const stream = backgroundStreams.get(sessionId);
    if (!stream) return;
    if (stream.idleTimer) {
      clearTimeout(stream.idleTimer);
      stream.idleTimer = null;
    }
    closeOpenThought(stream, { flush: false, touchIndex: false });
    if (stream.currentAssistantId) {
      finalizeCurrentAssistant(stream, sessionId, stream.agentId, { flush: false, touchIndex: true });
    }
    sessionStore.flushTranscript?.(sessionId);
    sessionStore.update(sessionId, {});
    backgroundStreams.delete(sessionId);
  }

  function handleSessionUpdate({ localSessionId, agentId, update }) {
    if (!update || typeof update !== 'object') return;
    const kind = update.sessionUpdate;
    const turn = activeTurns.get(localSessionId);

    if (kind === 'available_commands_update') {
      const commands = Array.isArray(update.availableCommands)
        ? update.availableCommands.map((c) => ({
            name: c.name,
            description: c.description || '',
            inputHint: c.input?.hint || '',
          }))
        : [];
      const prev = agentMetaCache.get(agentId) || {};
      agentMetaCache.set(agentId, { ...prev, commands });
      eventBus.push('agent/commands', { agentId, sessionId: localSessionId, commands });
      return;
    }

    if (kind === 'current_mode_update' && update.currentModeId) {
      const prev = agentMetaCache.get(agentId) || {};
      agentMetaCache.set(agentId, { ...prev, currentModeId: update.currentModeId });
      eventBus.push('session/meta', { sessionId: localSessionId, currentModeId: update.currentModeId });
      return;
    }

    // Agent-provided session title (#71). Titles that arrive while a `session/load`
    // replay is in flight are historical, so they must never overwrite the current title.
    if (kind === 'session_info_update') {
      if (loadingSessions.has(localSessionId)) return;
      if (typeof update.title !== 'string') return;
      const title = update.title.replace(/\s+/g, ' ').trim();
      if (!title) return;
      const capped = title.length > 120 ? `${title.slice(0, 119)}…` : title;
      const session = sessionStore.update(localSessionId, { title: capped });
      if (session) eventBus.push('session/updated', { session });
      return;
    }

    if (kind === 'config_option_update' && Array.isArray(update.configOptions)) {
      const prev = agentMetaCache.get(agentId) || {};
      const extracted = extractSessionMeta({ configOptions: update.configOptions });
      const nextCache = {
        ...prev,
        configOptions: update.configOptions,
        modes: extracted.modes.length > 0 ? extracted.modes : prev.modes || [],
        models: extracted.models.length > 0 ? extracted.models : prev.models || [],
        effort: extracted.effort,
        currentModeId: extracted.currentModeId || prev.currentModeId || null,
        currentModelId: extracted.currentModelId || prev.currentModelId || null,
      };
      agentMetaCache.set(agentId, nextCache);
      const rt = sessionRuntime.get(localSessionId);
      if (rt) {
        rt.configOptions = update.configOptions;
        rt.effort = extracted.effort;
        if (extracted.currentModelId) rt.modelId = extracted.currentModelId;
      }
      eventBus.push('session/meta', {
        sessionId: localSessionId,
        agentId,
        configOptions: update.configOptions,
        modes: nextCache.modes,
        models: nextCache.models,
        effort: extracted.effort,
        currentModeId: nextCache.currentModeId,
        currentModelId: nextCache.currentModelId,
      });
      return;
    }

    // Agents emit usage at the end of a prompt; it is the cleanest signal that a
    // post-turn background stream (background subagent/shell wake) is finished.
    if (kind === 'usage_update') {
      if (!turn) finalizeBackgroundStream(localSessionId);
      // #76: usage replayed during `session/load` is historical — same rule as titles.
      if (loadingSessions.has(localSessionId)) return;
      const usage = normalizeUsage(update);
      if (!usage) return;
      const rt = sessionRuntime.get(localSessionId);
      if (rt) rt.usage = usage;
      sessionStore.update(localSessionId, { usage });
      eventBus.push('session/meta', { sessionId: localSessionId, usage });
      return;
    }

    // #75: live plan checklists. The agent sends the whole checklist with every
    // update, so the card is replaced in place instead of stacking duplicates.
    if (kind === 'plan') {
      // Historical `session/load` replay and the pre-sendPrompt binding window stay suppressed (#33).
      if (loadingSessions.has(localSessionId)) return;
      if (turn && !turn.acceptingUpdates) return;

      let stream = turn;
      let isBackground = false;
      if (!stream) {
        // No active turn: accept unsolicited post-turn plans for already-bound sessions (#42).
        if (!sessionIsBound(localSessionId)) return;
        stream = getBackgroundStream(localSessionId, agentId);
        isBackground = true;
      }

      const entries = normalizePlanEntries(update.entries);
      if (entries.length === 0) return;

      if (!stream.currentPlanId) {
        // Background streams are rebuilt after every idle window, so their plan id
        // stays stable per session to avoid stacking duplicate cards (#75).
        stream.currentPlanId = isBackground ? `plan_bg_${localSessionId}` : `plan_${stream.idPrefix}`;
      }

      updateTranscriptItem(
        localSessionId,
        {
          id: stream.currentPlanId,
          turnId: stream.turnId ?? null,
          kind: 'plan',
          entries,
        },
        { touchIndex: false },
      );
      if (isBackground) scheduleBackgroundFinalize(localSessionId);
      return;
    }

    const isContentUpdate =
      kind === 'agent_thought_chunk' ||
      kind === 'agent_message_chunk' ||
      kind === 'tool_call' ||
      kind === 'tool_call_update';
    if (!isContentUpdate) return;

    // Historical `session/load` replay and the pre-sendPrompt binding window must stay suppressed (#33).
    if (loadingSessions.has(localSessionId)) return;
    if (turn && !turn.acceptingUpdates) return;

    let stream = turn;
    let isBackground = false;
    if (!stream) {
      // No active turn: accept unsolicited post-turn updates for already-bound sessions (#42).
      if (!sessionIsBound(localSessionId)) return;
      stream = getBackgroundStream(localSessionId, agentId);
      isBackground = true;
    }

    let handled = false;

    if (kind === 'agent_thought_chunk') {
      const delta = update.content?.type === 'text' ? String(update.content.text || '') : '';
      if (delta) {
        // A new thought after a closed thought (or an open assistant bubble) starts a fresh item.
        if (!stream.currentThoughtId || stream.thoughtClosed) {
          if (stream.currentAssistantId) {
            finalizeCurrentAssistant(stream, localSessionId, stream.agentId, { flush: false, touchIndex: false });
          }
          stream.currentThoughtId = `thought_${stream.idPrefix}_${stream.seq++}`;
          stream.thoughtStartedAt = Date.now();
          stream.thoughtText = '';
          stream.thoughtClosed = false;
        }
        stream.thoughtText += delta;
        const durationMs = Date.now() - stream.thoughtStartedAt;
        sessionStore.appendItem(
          localSessionId,
          {
            id: stream.currentThoughtId,
            turnId: stream.turnId,
            kind: 'thought',
            text: stream.thoughtText,
            durationMs,
            streaming: true,
          },
          { flush: false, touchIndex: false },
        );
        eventBus.push('session/delta', {
          sessionId: localSessionId,
          id: stream.currentThoughtId,
          turnId: stream.turnId,
          kind: 'thought',
          delta,
          durationMs,
          streaming: true,
        });
        handled = true;
      }
    } else if (kind === 'agent_message_chunk') {
      const delta = update.content?.type === 'text' ? String(update.content.text || '') : '';
      if (delta) {
        closeOpenThought(stream, { flush: true, touchIndex: false });
        if (!stream.currentAssistantId) {
          stream.currentAssistantId = `asst_${stream.idPrefix}_${stream.seq++}`;
          stream.currentAssistantText = '';
          if (stream.responseText.length > 0 && !stream.responseText.endsWith('\n\n')) {
            stream.responseText += stream.responseText.endsWith('\n') ? '\n' : '\n\n';
          }
        }
        stream.currentAssistantText += delta;
        stream.responseText += delta;
        sessionStore.appendItem(
          localSessionId,
          {
            id: stream.currentAssistantId,
            turnId: stream.turnId,
            kind: 'assistant',
            agentId,
            text: stream.currentAssistantText,
            streaming: true,
          },
          { flush: false, touchIndex: false },
        );
        eventBus.push('session/delta', {
          sessionId: localSessionId,
          id: stream.currentAssistantId,
          turnId: stream.turnId,
          kind: 'assistant',
          agentId,
          delta,
          streaming: true,
        });
        stream.notifyProgress?.(`Streaming response (${stream.responseText.length} chars)`);
        handled = true;
      }
    } else {
      const toolCallId = String(update.toolCallId || `tc_${Date.now()}`);
      const knownTool = stream.tools.has(toolCallId);
      if (stream.currentAssistantId && (kind === 'tool_call' || !knownTool)) {
        finalizeCurrentAssistant(stream, localSessionId, stream.agentId, { flush: false, touchIndex: false });
      }
      closeOpenThought(stream, { flush: false, touchIndex: false });
      const itemId = `tool_${stream.idPrefix}_${toolCallId}`;
      const existing = stream.tools.get(toolCallId) || {
        id: itemId,
        turnId: stream.turnId,
        kind: 'tool',
        toolCallId,
        title: update.title || 'Tool call',
        toolKind: update.kind || 'other',
        status: update.status || 'in_progress',
        output: '',
        files: [],
        diff: null,
        additions: 0,
        deletions: 0,
        startedAt: Date.now(),
      };
      if (update.title) existing.title = update.title;
      if (update.kind) existing.toolKind = update.kind;
      if (update.status) existing.status = update.status;
      if ((existing.status === 'completed' || existing.status === 'failed') && existing.durationMs === undefined && existing.startedAt) {
        existing.durationMs = Math.max(0, Date.now() - existing.startedAt);
      }
      const textOut = extractToolText(update.content);
      if (textOut) existing.output = textOut;
      const diffInfo = extractToolDiff(update.content);
      if (diffInfo) {
        existing.diff = diffInfo.diff;
        existing.additions = diffInfo.additions;
        existing.deletions = diffInfo.deletions;
        if (!existing.files.includes(diffInfo.path)) existing.files.push(diffInfo.path);
        stream.touchedFiles.set(diffInfo.path, diffInfo);
      }
      if (Array.isArray(update.locations)) {
        for (const loc of update.locations) {
          if (loc?.path && !existing.files.includes(loc.path)) {
            existing.files.push(loc.path);
          }
        }
      }
      stream.tools.set(toolCallId, existing);
      updateTranscriptItem(localSessionId, { ...existing }, { touchIndex: false });
      stream.notifyProgress?.(`${existing.title} (${existing.status})`);
      handled = true;
    }

    if (isBackground && handled) scheduleBackgroundFinalize(localSessionId);
  }

  function handleFileWritten(evt) {
    const turn = activeTurns.get(evt.localSessionId);
    let stream = null;
    let isBackground = false;
    if (turn) {
      if (turn.acceptingUpdates && !loadingSessions.has(evt.localSessionId)) stream = turn;
    } else if (!loadingSessions.has(evt.localSessionId) && sessionIsBound(evt.localSessionId)) {
      // Post-turn background writes are legitimate for an already-bound idle session (#42).
      stream = getBackgroundStream(evt.localSessionId, evt.agentId);
      isBackground = true;
    }
    if (stream) {
      if (stream.currentAssistantId) {
        finalizeCurrentAssistant(stream, evt.localSessionId, stream.agentId, { flush: false, touchIndex: false });
      }
      closeOpenThought(stream, { flush: false, touchIndex: false });
      stream.touchedFiles.set(evt.path, {
        path: evt.path,
        diff: evt.diff,
        additions: evt.additions,
        deletions: evt.deletions,
      });
      const id = `edit_${stream.idPrefix}_${path.basename(evt.path)}`;
      updateTranscriptItem(
        evt.localSessionId,
        {
          id,
          turnId: stream.turnId,
          kind: 'tool',
          toolCallId: id,
          title: `Edited ${path.basename(evt.path)}`,
          toolKind: 'edit',
          status: 'completed',
          output: '',
          files: [evt.path],
          diff: evt.diff,
          additions: evt.additions,
          deletions: evt.deletions,
        },
        { touchIndex: false },
      );
      if (isBackground) scheduleBackgroundFinalize(evt.localSessionId);
    }
    eventBus.push('session/file_written', {
      sessionId: evt.localSessionId,
      path: evt.path,
      additions: evt.additions,
      deletions: evt.deletions,
    });
  }

  function getOrCreateConnection(agentId) {
    const existing = connections.get(agentId);
    if (existing) return existing;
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
      resolveSessionContext: ({ localSessionId }) => {
        const rt = sessionRuntime.get(localSessionId);
        const turn = activeTurns.get(localSessionId);
        const ws = workspaceStore.getActiveState();
        const cwd = rt?.cwd || sessionStore.get(localSessionId)?.cwd || ws.cwd;
        const mode = turn?.mode || rt?.mode || prefsStore.load().mode;
        const allowedRoots = isPathWithinRoots(cwd, ws.workspacePaths || [])
          ? Array.from(new Set([cwd, ...(ws.workspacePaths || [])]))
          : [cwd];
        return {
          sessionId: localSessionId,
          cwd,
          workspacePaths: allowedRoots,
          policy: agentRegistry.classifyMode(mode),
          isDelegated: turn?.source === 'gemini',
          onHeadlessPermissionBlocked: (reason) => {
            if (turn) {
              turn.headlessBlockedReason = reason;
            }
          },
          onPermissionRequested: (permission) => {
            if (turn && permission?.id) {
              turn.status = 'needs_permission';
              turn.pendingPermission = permission;
              turnJournal.writePermission(turn, permission);
            }
          },
          onPermissionResolved: (permissionId) => {
            if (turn?.pendingPermission?.id === permissionId) {
              turn.pendingPermission = null;
              turn.status = 'running';
              turnJournal.writeRunning(turn);
            }
          },
        };
      },
      resolveMode: agentRegistry.resolveModeForAgent,
      onSessionUpdate: handleSessionUpdate,
      onFileWritten: handleFileWritten,
      onChildExit: ({ agentId: exitedAgentId, affectedSessions }) => {
        agentMetaCache.delete(exitedAgentId || agentId);
        for (const sid of affectedSessions) {
          finalizeBackgroundStream(sid);
          sessionRuntime.delete(sid);
        }
      },
    });
    connections.set(agentId, conn);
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
        effort: resolveEffort(probeSess),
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
      if (probeSess?.acpSessionId && typeof conn.closeSession === 'function') {
        await conn.closeSession(probeSess.acpSessionId);
      }
    }
  }

  async function applyModelToBoundSession(conn, acpSessionId, agentId, desiredModel, currentModelId, knownModels) {
    if (!desiredModel || desiredModel === currentModelId) {
      return { modelId: currentModelId || null, modelWarning: null };
    }
    if (knownModels.length > 0 && !knownModels.some((m) => m.id === desiredModel)) {
      return {
        modelId: currentModelId || null,
        modelWarning: `Requested model "${desiredModel}" is not supported by agent "${agentId}"${currentModelId ? `; keeping "${currentModelId}"` : ''}.`,
      };
    }
    try {
      await conn.setModel(acpSessionId, desiredModel);
      const appliedModel = conn.sessionMeta?.get(acpSessionId)?.currentModelId || desiredModel;
      if (appliedModel !== desiredModel) {
        return {
          modelId: appliedModel,
          modelWarning: `Agent "${agentId}" did not switch to requested model "${desiredModel}"; using "${appliedModel}".`,
        };
      }
      return { modelId: appliedModel, modelWarning: null };
    } catch (err) {
      const fallbackModel = conn.sessionMeta?.get(acpSessionId)?.currentModelId ?? currentModelId ?? null;
      return {
        modelId: fallbackModel,
        modelWarning: `Failed to apply model "${desiredModel}" on agent "${agentId}": ${err?.message || String(err)}${fallbackModel ? `; keeping "${fallbackModel}"` : ''}.`,
      };
    }
  }

  async function applyDesiredEffortToBoundSession(
    conn,
    acpSessionId,
    session,
    agentId,
    modelId,
    currentEffort,
    { preferSavedForModel = false } = {},
  ) {
    if (!currentEffort || !currentEffort.configId || !Array.isArray(currentEffort.options) || currentEffort.options.length === 0) {
      return null;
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
        if (latestEffort) return latestEffort;
        return { ...currentEffort, currentValue: desired };
      } catch {
        // Non-fatal: keep agent's current effort if rejected
      }
    }
    return currentEffort;
  }

  async function ensureAcpSessionBound(session, { modeOverride, modelOverride } = {}) {
    const conn = getOrCreateConnection(session.agentId);
    const rt = sessionRuntime.get(session.sessionId);
    if (rt && rt.acpSessionId && conn.getStatus().state === 'ready') {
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
      const knownModels = meta?.models || conn.sessionMeta?.get(rt.acpSessionId)?.models || [];
      const modelRes = await applyModelToBoundSession(
        conn,
        rt.acpSessionId,
        session.agentId,
        desiredModel,
        rt.modelId,
        knownModels,
      );
      rt.modelId = modelRes.modelId;
      return {
        conn,
        acpSessionId: rt.acpSessionId,
        contextReset: false,
        modelId: rt.modelId,
        ...(modelRes.modelWarning ? { modelWarning: modelRes.modelWarning } : {}),
      };
    }

    let contextReset = false;
    let bound;
    let loadedFromAgent = false;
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

    const effectiveMode = modeOverride || session.modeId || prefsStore.load().mode;
    const effectiveModel = modelOverride || session.modelId || prefsStore.load().modelsByAgent[session.agentId] || null;

    if (!bound) {
      contextReset = Boolean(session.acpSessionId);
      bound = await conn.createSession({
        cwd: session.cwd,
        localSessionId: session.sessionId,
        mode: effectiveMode,
        modelId: effectiveModel,
      });
      sessionStore.update(session.sessionId, { acpSessionId: bound.acpSessionId });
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
      );
      bound.currentModelId = modelRes.modelId;
      modelWarning = modelRes.modelWarning;
    }

    const latestBoundMeta = conn.sessionMeta?.get(bound.acpSessionId) || bound;
    const actualModelId = latestBoundMeta.currentModelId || bound.currentModelId || null;
    const initialEffort = resolveEffort(latestBoundMeta);
    const appliedEffort = await applyDesiredEffortToBoundSession(
      conn,
      bound.acpSessionId,
      session,
      session.agentId,
      actualModelId,
      initialEffort,
    );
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

    agentMetaCache.set(session.agentId, {
      ...prevCache,
      probed: true,
      models: bound.models?.length ? bound.models : prevCache.models || [],
      modes: bound.modes?.length ? bound.modes : prevCache.modes || [],
      configOptions: configOptionsReported ? finalConfigOptions : prevCache.configOptions || [],
      effort: resolvedEffort,
    });

    sessionRuntime.set(session.sessionId, {
      acpSessionId: bound.acpSessionId,
      agentId: session.agentId,
      cwd: session.cwd,
      mode: effectiveMode,
      modelId: actualModelId,
      configOptions: configOptionsReported ? finalConfigOptions : prevCache.configOptions || [],
      // Leave effort undefined when it was not reported so capabilities fall back to the cache.
      ...(configOptionsReported ? { effort: appliedEffort } : {}),
    });

    if (configOptionsReported) {
      const nextEffortConfigId = appliedEffort?.configId || null;
      const nextEffortValue = appliedEffort?.currentValue || null;
      if (
        nextEffortConfigId !== (session.effortConfigId ?? null) ||
        nextEffortValue !== (session.effortValue ?? null)
      ) {
        sessionStore.update(session.sessionId, {
          effortConfigId: nextEffortConfigId,
          effortValue: nextEffortValue,
        });
      }
    }

    // #68: binding or respawning after a crash must refresh already-open tabs without a reload.
    const boundCapabilities = buildSessionCapabilities(session.sessionId, session.agentId);
    eventBus.push('session/meta', {
      sessionId: session.sessionId,
      agentId: session.agentId,
      configOptions: boundCapabilities.configOptions,
      modes: boundCapabilities.modes,
      models: boundCapabilities.models,
      effort: boundCapabilities.effort,
      currentModeId: boundCapabilities.currentModeId,
      currentModelId: boundCapabilities.currentModelId,
    });

    return {
      conn,
      acpSessionId: bound.acpSessionId,
      contextReset,
      modelId: actualModelId,
      ...(modelWarning ? { modelWarning } : {}),
    };
  }

  async function createSession({ agentId, cwd, modelId, mode, title, focus = true, persistPrefs = false } = {}) {
    const prefs = prefsStore.load();
    const ws = workspaceStore.getActiveState();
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
    });

    if (persistPrefs) {
      prefsStore.save({
        agent: resolvedAgent,
        mode: resolvedMode,
        ...(resolvedModel ? { modelsByAgent: { [resolvedAgent]: resolvedModel } } : {}),
      });
    }

    let capabilities = buildSessionCapabilities(null, resolvedAgent);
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

    if (focus) focusedSessionId = session.sessionId;
    const updated = sessionStore.get(session.sessionId) || session;
    eventBus.push('session/created', { session: updated });
    return {
      session: updated,
      capabilities,
      ...(modelWarning ? { modelWarning } : {}),
      ...(agentError ? { agentError } : {}),
    };
  }

  async function openSession(sessionId, { focus = true } = {}) {
    const session = sessionStore.get(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    if (focus) focusedSessionId = session.sessionId;
    const transcript = sessionStore.readTranscript(session.sessionId);
    let contextReset = false;
    let agentError = null;
    try {
      const bound = await ensureAcpSessionBound(session);
      contextReset = bound.contextReset;
    } catch (err) {
      // Still return persisted transcript if agent cannot start yet, and surface the error
      agentError = err?.message || String(err);
    }
    const capabilities = buildSessionCapabilities(session.sessionId, session.agentId);
    return {
      session: sessionStore.get(session.sessionId) || session,
      transcript,
      capabilities,
      contextReset,
      stagedDraft: stagedDrafts.get(session.sessionId) || null,
      ...(agentError ? { agentError } : {}),
    };
  }

  async function deleteSession(sessionId, { localOnly = false } = {}) {
    const session = sessionStore.get(sessionId);
    const rt = sessionRuntime.get(sessionId);
    const acpSessionId = rt?.acpSessionId || session?.acpSessionId || null;
    const agentId = rt?.agentId || session?.agentId || null;

    if (activeTurns.has(sessionId)) {
      const turn = activeTurns.get(sessionId);
      await cancelTurn(sessionId).catch(() => {});
      await Promise.race([turn.donePromise, new Promise((r) => setTimeout(r, 2000))]);
    }

    // Close any post-turn background stream before the transcript is removed.
    finalizeBackgroundStream(sessionId);

    eventBus.cancelSessionPermissions(sessionId, 'session deleted');
    if (agentId) {
      connections.get(agentId)?.terminalManager?.killAllForSession?.(sessionId);
    }
    sessionRuntime.delete(sessionId);
    lastTurnResults.delete(sessionId);
    stagedDrafts.delete(sessionId);
    queuedPrompts.delete(sessionId);
    if (focusedSessionId === sessionId) focusedSessionId = null;

    let agentDeleted = false;
    let agentClosed = false;
    let warning;

    if (!localOnly && acpSessionId && agentId) {
      let conn = connections.get(agentId) || null;
      let startErr = null;
      if (!conn || conn.getStatus().state !== 'ready') {
        try {
          conn = getOrCreateConnection(agentId);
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
    }

    const res = sessionStore.delete(sessionId);
    eventBus.push('session/deleted', { sessionId });
    return {
      ok: res.ok,
      agentDeleted,
      agentClosed,
      ...(warning ? { warning } : {}),
    };
  }

  async function configureSession({ sessionId, agentId, modelId, mode, configId, value } = {}) {
    const targetSession = sessionId ? sessionStore.get(sessionId) : focusedSessionId ? sessionStore.get(focusedSessionId) : null;
    const targetAgent = agentId || targetSession?.agentId || prefsStore.load().agent;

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
      const conn = connections.get(targetSession.agentId);
      if (rt && conn && conn.getStatus().state === 'ready') {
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
            const refreshedEffort = resolveEffort(connMeta);
            const syncedEffort = await applyDesiredEffortToBoundSession(
              conn,
              rt.acpSessionId,
              updatedSession,
              targetSession.agentId,
              rt.modelId,
              refreshedEffort,
              { preferSavedForModel: true },
            );
            const finalMeta = conn.sessionMeta?.get(rt.acpSessionId) || connMeta;
            rt.configOptions = finalMeta?.configOptions || [];
            rt.effort = syncedEffort;
            const prevCache = agentMetaCache.get(targetSession.agentId) || {};
            agentMetaCache.set(targetSession.agentId, {
              ...prevCache,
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

  function startTurn({ session, text, files = [], source = 'user', mode, modelId }) {
    if (activeTurns.has(session.sessionId)) {
      throw new Error(`Session "${session.sessionId}" is currently busy`);
    }
    // A new prompt supersedes any still-open post-turn background stream.
    finalizeBackgroundStream(session.sessionId);

    const turnId = `turn_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const existingTranscript = sessionStore.readTranscript(session.sessionId);
    let refreshedSession;
    if (existingTranscript.length === 0 || session.title === 'New session') {
      refreshedSession = sessionStore.update(session.sessionId, { title: makeTitleFromText(text), lastSource: source });
    } else {
      refreshedSession = sessionStore.update(session.sessionId, { lastSource: source });
    }
    if (refreshedSession) {
      eventBus.push('session/updated', { session: refreshedSession });
    }

    const userItem = {
      id: `user_${turnId}`,
      turnId,
      kind: 'user',
      source,
      text,
      files: Array.isArray(files) ? files : [],
      ts: Date.now(),
    };
    updateTranscriptItem(session.sessionId, userItem, { touchIndex: false });

    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const effectiveMode = mode || session.modeId || prefsStore.load().mode;
    const effectiveModel = modelId || session.modelId || prefsStore.load().modelsByAgent[session.agentId] || null;

    const turn = {
      idPrefix: turnId,
      turnId,
      sessionId: session.sessionId,
      agentId: session.agentId,
      source,
      mode: effectiveMode,
      modelId: effectiveModel,
      modelWarning: null,
      startedAt: Date.now(),
      thoughtStartedAt: null,
      thoughtText: '',
      thoughtClosed: false,
      currentThoughtId: null,
      currentAssistantId: null,
      currentAssistantText: '',
      currentPlanId: null, // #75: one live plan card per turn
      seq: 1,
      responseText: '',
      tools: new Map(),
      touchedFiles: new Map(),
      status: 'running',
      acceptingUpdates: false,
      error: null,
      headlessBlockedReason: null,
      progressListeners: new Set(),
      donePromise,
      resolveDone,
      notifyProgress(message) {
        const payload = {
          sessionId: session.sessionId,
          turnId,
          message,
          chars: turn.responseText.length,
        };
        for (const fn of turn.progressListeners) {
          try {
            fn(payload);
          } catch {
            // Ignore listener errors
          }
        }
      },
    };

    turnJournal.writeRunning(turn);

    activeTurns.set(session.sessionId, turn);
    eventBus.push('turn/started', {
      sessionId: session.sessionId,
      turnId,
      agentId: session.agentId,
      source,
      title: sessionStore.get(session.sessionId)?.title || session.title,
    });

    const promptBlocks = [{ type: 'text', text }];
    for (const relOrAbs of files || []) {
      const abs = path.isAbsolute(relOrAbs) ? relOrAbs : path.resolve(session.cwd, relOrAbs);
      promptBlocks.push({
        type: 'resource_link',
        uri: pathToFileURL(abs).href,
        name: path.basename(abs),
      });
    }

    (async () => {
      try {
        const bound = await ensureAcpSessionBound(session, {
          modeOverride: effectiveMode,
          modelOverride: effectiveModel,
        });
        turn.modelId = bound.modelId ?? null;
        if (bound.modelWarning) {
          turn.modelWarning = bound.modelWarning;
        }
        turn.acceptingUpdates = true;
        const promptRes = await bound.conn.sendPrompt({ acpSessionId: bound.acpSessionId, promptBlocks });
        if (turn.currentThoughtId && !turn.thoughtClosed) {
          turn.thoughtClosed = true;
          updateTranscriptItem(
            session.sessionId,
            {
              id: turn.currentThoughtId,
              turnId,
              kind: 'thought',
              text: turn.thoughtText,
              durationMs: Date.now() - (turn.thoughtStartedAt || turn.startedAt),
              streaming: false,
            },
            { flush: false, touchIndex: false },
          );
        }
        if (turn.currentAssistantId) {
          finalizeCurrentAssistant(turn, session.sessionId, session.agentId, { flush: true, touchIndex: true });
        } else {
          sessionStore.flushTranscript?.(session.sessionId);
          sessionStore.update(session.sessionId, {});
        }
        if (turn.headlessBlockedReason) {
          turn.status = 'needs_permission';
          turn.error = `Action requires approval in ACP pane (${turn.headlessBlockedReason}). Open the ACP pane or switch mode to Auto.`;
        } else if (promptRes?.stopReason === 'cancelled') {
          turn.status = 'cancelled';
        } else {
          turn.status = 'completed';
        }
      } catch (err) {
        turn.status = turn.headlessBlockedReason ? 'needs_permission' : 'error';
        turn.error = err?.message || String(err);
        if (turn.currentAssistantId) {
          finalizeCurrentAssistant(turn, session.sessionId, session.agentId, { flush: false, touchIndex: false });
        }
        updateTranscriptItem(session.sessionId, {
          id: `err_${turnId}`,
          turnId,
          kind: 'error',
          text: turn.error,
          ts: Date.now(),
        });
      } finally {
        if (turn.currentThoughtId && !turn.thoughtClosed) {
          turn.thoughtClosed = true;
          updateTranscriptItem(
            session.sessionId,
            {
              id: turn.currentThoughtId,
              turnId,
              kind: 'thought',
              text: turn.thoughtText,
              durationMs: Date.now() - (turn.thoughtStartedAt || turn.startedAt),
              streaming: false,
            },
            { flush: false, touchIndex: false },
          );
        }
        if (turn.currentAssistantId) {
          finalizeCurrentAssistant(turn, session.sessionId, session.agentId, { flush: true, touchIndex: true });
        } else {
          sessionStore.flushTranscript?.(session.sessionId);
          sessionStore.update(session.sessionId, {});
        }
        // The turn has ended either way: a headless-blocked needs_permission turn is
        // terminal (not paused waiting for approval), so it must leave the journal's
        // active set instead of being clobbered by markServerExited() later (#69).
        turn.pendingPermission = null;
        turnJournal.writeTerminal(turn, turn.status);
        activeTurns.delete(session.sessionId);
        const result = buildTurnResult(turn);
        lastTurnResults.set(session.sessionId, result);
        eventBus.push('turn/completed', {
          sessionId: session.sessionId,
          turnId,
          status: result.status,
          error: result.error || null,
        });
        turn.resolveDone(result);
        // #66: auto-drain queued follow-ups once the active turn finishes.
        if (result.status === 'cancelled') {
          // An explicit Stop must not fire queued prompts afterwards.
          const pending = queuedPrompts.get(session.sessionId);
          if (pending && pending.length > 0) {
            queuedPrompts.delete(session.sessionId);
            eventBus.push('session/queue', { sessionId: session.sessionId, count: 0, preview: null });
          }
        } else if (!closed) {
          const q = queuedPrompts.get(session.sessionId);
          if (q && q.length > 0) {
            const next = q.shift();
            if (q.length === 0) queuedPrompts.delete(session.sessionId);
            eventBus.push('session/queue', {
              sessionId: session.sessionId,
              count: q.length,
              preview: q[0]?.text.slice(0, 80) || null,
            });
            queueMicrotask(() => {
              const fresh = sessionStore.get(session.sessionId);
              if (fresh && !activeTurns.has(fresh.sessionId) && !closed) {
                startTurn({
                  session: fresh,
                  text: next.text,
                  source: next.source,
                  mode: next.mode,
                  modelId: next.modelId,
                });
              }
            });
          }
        }
      }
    })();

    return turn;
  }

  function buildTurnResult(turn) {
    return {
      status: turn.status,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      agent: turn.agentId,
      model: turn.modelId,
      mode: turn.mode,
      responseText: turn.responseText,
      ...(turn.status === 'running' ? { partialOutput: turn.responseText } : {}),
      touchedFiles: Array.from(turn.touchedFiles.values()).map((f) => ({
        path: f.path,
        additions: f.additions || 0,
        deletions: f.deletions || 0,
      })),
      ...(turn.modelWarning ? { modelWarning: turn.modelWarning } : {}),
      ...(turn.error ? { error: turn.error } : {}),
    };
  }

  async function sendUserPrompt({ sessionId, text, files = [], agentId, cwd, modelId, mode } = {}) {
    const cleaned = String(text || '').trim();
    if (!cleaned) throw new Error('Prompt text is required');

    let session = sessionId ? sessionStore.get(sessionId) : null;
    if (!session) {
      const created = await createSession({ agentId, cwd, modelId, mode, focus: true, persistPrefs: true });
      session = created.session;
    } else {
      focusedSessionId = session.sessionId;
    }

    // #54: user-initiated pane prompts make the active agent sticky; acp_delegate
    // overrides remain scoped and never touch prefs (#28).
    if (session.agentId && prefsStore.load().agent !== session.agentId) {
      prefsStore.save({ agent: session.agentId });
    }

    // #66: sending a real prompt consumes any staged composer draft for that session.
    stagedDrafts.delete(session.sessionId);

    const turn = startTurn({
      session,
      text: cleaned,
      files,
      source: 'user',
      mode: mode || prefsStore.load().mode,
      modelId: modelId || session.modelId,
    });
    return { sessionId: session.sessionId, turnId: turn.turnId };
  }

  async function cancelTurn(sessionId) {
    const rt = sessionRuntime.get(sessionId);
    if (!rt) return { ok: false };
    const conn = connections.get(rt.agentId);
    if (!conn) return { ok: false };
    await conn.cancel(rt.acpSessionId);
    return { ok: true };
  }

  async function waitOnTurn(turn, waitSec = 45, onProgress) {
    const isExplicitZero =
      waitSec !== undefined &&
      waitSec !== null &&
      waitSec !== '' &&
      typeof waitSec !== 'boolean' &&
      Number(waitSec) === 0;
    if (isExplicitZero) {
      return buildTurnResult(turn);
    }
    const parsed = Number(waitSec);
    const effectiveSec = Number.isFinite(parsed) && parsed > 0 ? parsed : 45;
    const clampedMs = Math.max(100, Math.min(300_000, effectiveSec * 1000));
    if (typeof onProgress === 'function') turn.progressListeners.add(onProgress);
    let timer = null;
    try {
      const result = await Promise.race([
        turn.donePromise,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(buildTurnResult(turn)), clampedMs);
        }),
      ]);
      return result;
    } finally {
      if (timer) clearTimeout(timer);
      if (typeof onProgress === 'function') turn.progressListeners.delete(onProgress);
    }
  }

  function queuePromptForSession(session, { text, source = 'gemini', mode, modelId }) {
    const q = queuedPrompts.get(session.sessionId) || [];
    if (q.length >= MAX_QUEUED_PROMPTS) {
      return {
        status: 'error',
        sessionId: session.sessionId,
        error: `Session "${session.sessionId}" already has ${q.length} queued prompts (max ${MAX_QUEUED_PROMPTS})`,
        responseText: '',
        touchedFiles: [],
      };
    }
    const queueId = `queue_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    q.push({ queueId, text, source, mode, modelId, queuedAt: Date.now() });
    queuedPrompts.set(session.sessionId, q);
    eventBus.push('session/queue', {
      sessionId: session.sessionId,
      count: q.length,
      preview: text.slice(0, 80),
    });
    return {
      status: 'queued',
      sessionId: session.sessionId,
      queueId,
      queuePosition: q.length,
      agent: session.agentId,
      model: modelId ?? null,
      mode: mode ?? null,
      responseText: '',
      touchedFiles: [],
    };
  }

  async function delegatePrompt({
    prompt,
    agent,
    model,
    mode,
    cwd,
    sessionId,
    newSession = false,
    waitSec = 45,
    stageOnly = false,
    queueIfBusy = false,
    onProgress,
  } = {}) {
    const cleaned = String(prompt || '').trim();
    if (!cleaned) {
      return { status: 'error', error: 'Prompt is required', responseText: '', touchedFiles: [] };
    }

    const prefs = prefsStore.load();
    const ws = workspaceStore.getActiveState();
    const targetAgent = agent || prefs.agent;
    const targetCwd = cwd ? path.resolve(cwd) : ws.cwd;
    const targetMode = mode || prefs.mode;
    const explicitModel = typeof model === 'string' && model.trim() ? model.trim() : null;
    const targetModel = explicitModel || prefs.modelsByAgent[targetAgent] || null;

    let session = null;

    if (sessionId) {
      session = sessionStore.get(sessionId);
      if (!session) {
        return { status: 'error', error: `Session not found: ${sessionId}`, responseText: '', touchedFiles: [] };
      }
      // #66: stageOnly never fails on a busy session; queueIfBusy queues instead of erroring.
      if (!stageOnly && activeTurns.has(session.sessionId)) {
        if (queueIfBusy) {
          return queuePromptForSession(session, {
            text: cleaned,
            mode: targetMode,
            modelId: targetModel,
          });
        }
        return {
          status: 'error',
          sessionId: session.sessionId,
          error: `Session "${session.sessionId}" is currently busy`,
          responseText: '',
          touchedFiles: [],
        };
      }
    } else if (!newSession && focusedSessionId) {
      const focused = sessionStore.get(focusedSessionId);
      const focusedModel = focused ? focused.modelId || prefs.modelsByAgent[targetAgent] || null : null;
      const modelMatches = !explicitModel || explicitModel === focusedModel;
      const convoMatches = !ws.conversationId || focused?.conversationId === ws.conversationId;
      const focusedBusy = focused ? activeTurns.has(focused.sessionId) : false;
      // #66: stageOnly/queueIfBusy may target the busy focused tab instead of forking.
      const allowsBusy = stageOnly || queueIfBusy;
      if (
        focused &&
        (!focusedBusy || allowsBusy) &&
        focused.agentId === targetAgent &&
        path.resolve(focused.cwd) === targetCwd &&
        modelMatches &&
        convoMatches
      ) {
        session = focused;
        if (focusedBusy && !stageOnly && queueIfBusy) {
          return queuePromptForSession(session, {
            text: cleaned,
            mode: targetMode,
            modelId: targetModel,
          });
        }
      }
    }

    if (!session) {
      const created = await createSession({
        agentId: targetAgent,
        cwd: targetCwd,
        modelId: targetModel,
        mode: targetMode,
        focus: !focusedSessionId,
        persistPrefs: false,
      });
      session = created.session;
    }

    // #66: passive drop-off — fill the composer draft without starting an LLM turn.
    if (stageOnly) {
      stagedDrafts.set(session.sessionId, cleaned);
      eventBus.push('session/draft', { sessionId: session.sessionId, text: cleaned });
      return {
        status: 'staged',
        sessionId: session.sessionId,
        agent: session.agentId,
        model: session.modelId || targetModel,
        stagedText: cleaned,
        responseText: '',
        touchedFiles: [],
      };
    }

    const turn = startTurn({
      session,
      text: cleaned,
      source: 'gemini',
      mode: targetMode,
      modelId: targetModel,
    });

    return waitOnTurn(turn, waitSec, onProgress);
  }

  async function waitForTurn({ sessionId, turnId, waitSec = 45, onProgress } = {}) {
    const turn = activeTurns.get(sessionId);
    if (turn && (!turnId || turn.turnId === turnId)) {
      return waitOnTurn(turn, waitSec, onProgress);
    }
    const done = lastTurnResults.get(sessionId);
    if (done && (!turnId || done.turnId === turnId)) {
      return done;
    }
    return {
      status: 'error',
      sessionId,
      turnId: turnId || null,
      responseText: '',
      touchedFiles: [],
      error: `No active or recent turn found for session "${sessionId}"`,
    };
  }

  function readSession({ sessionId, maxTurns = 10 } = {}) {
    const activeCwd = workspaceStore.getActiveState().cwd;
    const focused = focusedSessionId ? sessionStore.get(focusedSessionId) : null;
    const validFocused = focused && path.resolve(focused.cwd) === path.resolve(activeCwd) ? focused.sessionId : null;
    const targetId = sessionId || validFocused || sessionStore.list(activeCwd)[0]?.sessionId || null;
    if (!targetId) {
      return { session: null, status: 'idle', turns: [], touchedFiles: [] };
    }
    const session = sessionStore.get(targetId);
    if (!session) {
      return { session: null, status: 'not_found', turns: [], touchedFiles: [] };
    }
    const items = sessionStore.readTranscript(targetId);
    const limit = Math.max(1, Math.min(50, Number(maxTurns) || 10));
    const slice = items.slice(-limit * 4);
    const MAX_FIELD_CHARS = 4_000;
    const MAX_TOTAL_CHARS = 120_000;
    let totalChars = 0;
    const trimmed = [];
    for (let i = slice.length - 1; i >= 0; i--) {
      const raw = slice[i];
      const sanitized = { ...raw };
      if (typeof sanitized.output === 'string' && sanitized.output.length > MAX_FIELD_CHARS) {
        sanitized.output = `${sanitized.output.slice(0, MAX_FIELD_CHARS)}\n…[truncated ${sanitized.output.length - MAX_FIELD_CHARS} chars]`;
      }
      if (typeof sanitized.diff === 'string' && sanitized.diff.length > MAX_FIELD_CHARS) {
        sanitized.diff = `${sanitized.diff.slice(0, MAX_FIELD_CHARS)}\n…[truncated ${sanitized.diff.length - MAX_FIELD_CHARS} chars]`;
      }
      if (typeof sanitized.text === 'string' && sanitized.text.length > MAX_FIELD_CHARS * 4) {
        sanitized.text = `${sanitized.text.slice(0, MAX_FIELD_CHARS * 4)}\n…[truncated]`;
      }
      const size = JSON.stringify(sanitized).length;
      if (totalChars + size > MAX_TOTAL_CHARS && trimmed.length > 0) break;
      totalChars += size;
      trimmed.unshift(sanitized);
    }
    const touchedFiles = [];
    const seen = new Set();
    for (const item of items) {
      if (item.kind === 'tool' && Array.isArray(item.files)) {
        for (const f of item.files) {
          if (!seen.has(f)) {
            seen.add(f);
            touchedFiles.push(f);
          }
        }
      }
    }
    return {
      session,
      status: activeTurns.has(targetId) ? 'running' : 'idle',
      turns: trimmed,
      touchedFiles,
    };
  }

  function bootstrap({ cwd } = {}) {
    const workspace = checkWorkspaceChanged();
    const effectiveCwd = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd.trim()) : workspace.cwd;
    const overridden = effectiveCwd !== workspace.cwd;
    const effectiveWorkspace = overridden ? { ...workspace, cwd: effectiveCwd, conversationId: null } : workspace;
    const prefs = prefsStore.load();
    const agents = agentRegistry.listAgents().map((a) => ({
      ...a,
      capabilities: agentMetaCache.get(a.id) || null,
    }));
    const sessions = sessionStore.list(effectiveCwd);
    const activeConvoId = effectiveWorkspace.conversationId;
    const candidateSessions = activeConvoId
      ? sessions.filter((s) => s.conversationId === activeConvoId)
      : sessions;
    const activeSession =
      (focusedSessionId && candidateSessions.find((s) => s.sessionId === focusedSessionId)) ||
      candidateSessions[0] ||
      null;
    focusedSessionId = activeSession ? activeSession.sessionId : null;
    const transcript = activeSession ? sessionStore.readTranscript(activeSession.sessionId) : [];
    const activeCapabilities =
      activeSession && (sessionRuntime.has(activeSession.sessionId) || agentMetaCache.get(activeSession.agentId)?.probed)
        ? buildSessionCapabilities(activeSession.sessionId, activeSession.agentId)
        : null;
    return {
      workspace: effectiveWorkspace,
      agents,
      prefs,
      sessions,
      activeSession,
      activeCapabilities,
      transcript,
      stagedDraft: activeSession ? stagedDrafts.get(activeSession.sessionId) || null : null,
      pendingPermissions: eventBus.listPendingPermissions(),
      backgroundRuns: listBackgroundRuns(),
      seq: eventBus.getSeq(),
    };
  }

  async function poll({ afterSeq = 0, timeoutMs = 12_000, viewId = 'default' } = {}) {
    const workspaceBefore = checkWorkspaceChanged();
    const polled = await eventBus.poll(afterSeq, timeoutMs, viewId);
    const workspace =
      polled.events.length === 0 && !polled.truncated
        ? checkWorkspaceChanged()
        : workspaceBefore;
    return {
      ...polled,
      backgroundRuns: listBackgroundRuns(),
      workspace,
    };
  }

  function setWorkspaceOverride({ cwd, followActive } = {}) {
    const prevWorkspace = workspaceStore.getActiveState();
    const prevCwd = prevWorkspace.cwd;
    const prevConvo = prevWorkspace.conversationId;
    const workspace = followActive ? workspaceStore.clearManualPin() : workspaceStore.setManualPin(cwd);
    if (followActive) {
      if (workspace.hookCwd) lastObservedHookCwd = workspace.hookCwd;
      lastObservedConversationId = workspace.conversationId;
    }
    const sessions = sessionStore.list(workspace.cwd);
    const candidates = workspace.conversationId
      ? sessions.filter((s) => s.conversationId === workspace.conversationId)
      : sessions;
    focusedSessionId = candidates[0]?.sessionId || null;
    eventBus.push('workspace/changed', {
      cwd: workspace.cwd,
      workspacePaths: workspace.workspacePaths,
      conversationId: workspace.conversationId,
      cwdChanged: path.resolve(prevCwd) !== path.resolve(workspace.cwd),
      conversationChanged: prevConvo !== workspace.conversationId,
      workspace,
    });
    return { workspace, sessions };
  }

  function getRuntimeModelForTest(sessionId) {
    return sessionRuntime.get(sessionId)?.modelId || null;
  }

  function close() {
    closed = true;
    turnJournal.markServerExited();
    stagedDrafts.clear();
    queuedPrompts.clear();
    for (const sessionId of Array.from(backgroundStreams.keys())) {
      finalizeBackgroundStream(sessionId);
    }
    sessionStore.flushAll?.();
    const closePromises = [];
    for (const rt of sessionRuntime.values()) {
      const conn = connections.get(rt.agentId);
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
    createSession,
    openSession,
    deleteSession,
    configureSession,
    sendUserPrompt,
    cancelTurn,
    delegatePrompt,
    waitForTurn,
    readSession,
    poll,
    setWorkspaceOverride,
    getRuntimeModelForTest,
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
