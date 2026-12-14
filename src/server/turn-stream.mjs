// #80: turn/stream handling extracted from acp-hub.mjs.
// Owns transcript item emission for ACP `session/update` notifications and
// file-write events, including post-turn background streams (#42), the
// `session/load` replay suppression window (#33), live plan cards (#75),
// usage normalization (#76), and agent-provided titles (#71).
import { randomUUID } from 'node:crypto';
import { createStepReporter, describeToolStep } from './run-step.mjs';
import path from 'node:path';
import { extractSessionMeta } from './acp-connection.mjs';
import { computeUnifiedDiff } from './fs-terminal.mjs';
import { normalizeClaudeRateLimit, readCodexRateLimits } from './rate-limits.mjs';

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
  const rawClaudeRateLimit = update._meta?.['_claude/rateLimit'] ?? update._meta?.rateLimit ?? null;
  const rateLimits = normalizeClaudeRateLimit(rawClaudeRateLimit);
  if (used === null && size === null && costAmount === null && costCurrency === null && !rateLimits) {
    return null;
  }
  return { used, size, costAmount, costCurrency, ...(rateLimits ? { rateLimits } : {}) };
}

export function createTurnStream({
  sessionStore,
  eventBus,
  agentMetaCache,
  agentRateLimits,
  codexHome,
  activeTurns,
  loadingSessions,
  backgroundStreams,
  sessionRuntime,
  backgroundIdleMs,
}) {
  const BACKGROUND_IDLE_MS =
    Number.isFinite(Number(backgroundIdleMs)) && Number(backgroundIdleMs) > 0
      ? Number(backgroundIdleMs)
      : 4000;

  const stepReporter = createStepReporter({ eventBus });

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
        startedAt: turn.startedAt,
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
        startedAt: Date.now(),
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
      const prevRecord = sessionStore.get(localSessionId);
      const resolvedAgentId = agentId || rt?.agentId || prevRecord?.agentId || null;

      // #87: capture Claude _claude/rateLimit (preserving it across turn-end cost-only
      // usage_updates that omit _meta._claude/rateLimit) and refresh Codex rollout rate_limits.
      let rateLimits = usage.rateLimits || null;
      if (rateLimits && resolvedAgentId && agentRateLimits) {
        agentRateLimits.set(resolvedAgentId, rateLimits);
      } else if (!rateLimits && resolvedAgentId === 'codex') {
        const freshCodex = readCodexRateLimits({
          codexHome,
          acpSessionId: rt?.acpSessionId || prevRecord?.acpSessionId || null,
        });
        if (freshCodex) {
          rateLimits = freshCodex;
          agentRateLimits?.set('codex', freshCodex);
        }
      }
      if (!rateLimits && (resolvedAgentId === 'claude' || resolvedAgentId === 'codex')) {
        rateLimits =
          rt?.usage?.rateLimits ||
          prevRecord?.usage?.rateLimits ||
          agentRateLimits?.get(resolvedAgentId) ||
          null;
      }
      const isRateLimitOnly =
        usage.used === null &&
        usage.size === null &&
        usage.costAmount === null &&
        usage.costCurrency === null;
      const prevUsage = isRateLimitOnly ? rt?.usage || prevRecord?.usage || null : null;
      const mergedUsage = prevUsage
        ? {
            used: prevUsage.used ?? null,
            size: prevUsage.size ?? null,
            costAmount: prevUsage.costAmount ?? null,
            costCurrency: prevUsage.costCurrency ?? null,
          }
        : usage;
      const nextUsage = rateLimits ? { ...mergedUsage, rateLimits } : mergedUsage;

      if (rt) rt.usage = nextUsage;
      sessionStore.update(localSessionId, { usage: nextUsage });
      eventBus.push('session/meta', { sessionId: localSessionId, usage: nextUsage });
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
        // #201: plans re-send the whole checklist on every step; the debounced flush persists it.
        { flush: false, touchIndex: false },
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
        if (!isBackground) stepReporter.set(stream, 'Thinking');
        handled = true;
      }
    } else if (kind === 'agent_message_chunk') {
      const delta = update.content?.type === 'text' ? String(update.content.text || '') : '';
      if (delta) {
        closeOpenThought(stream, { flush: false, touchIndex: false });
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
            startedAt: stream.startedAt,
            // #135: the model is known up front, so the live label matches the final one.
            ...(stream.modelId ? { modelId: stream.modelId } : {}),
          },
          { flush: false, touchIndex: false },
        );
        eventBus.push('session/delta', {
          sessionId: localSessionId,
          id: stream.currentAssistantId,
          turnId: stream.turnId,
          kind: 'assistant',
          agentId,
          ...(stream.modelId ? { modelId: stream.modelId } : {}),
          delta,
          streaming: true,
        });
        stream.notifyProgress?.(`Streaming response (${stream.responseText.length} chars)`);
        if (!isBackground) stepReporter.set(stream, 'Writing reply');
        handled = true;
      }
    } else {
      const toolCallId = String(update.toolCallId || `tc_${Date.now()}`);
      const knownTool = stream.tools.has(toolCallId);
      if (stream.currentAssistantId && (kind === 'tool_call' || !knownTool)) {
        finalizeCurrentAssistant(stream, localSessionId, stream.agentId, { flush: false, touchIndex: false });
      }
      // #164: only a new tool row lands below the open thought. A progress update
      // for a tool already on screen patches it in place, so the thought keeps
      // streaming into the same card instead of splitting into "Thought for 1s" bursts.
      if (kind === 'tool_call' || !knownTool) {
        closeOpenThought(stream, { flush: false, touchIndex: false });
      }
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
      const input = update.rawInput;
      if (input && typeof input === 'object') {
        const file = input.filePath ?? input.file_path ?? (existing.toolKind === 'read' ? input.path : null);
        if (typeof file === 'string' && file.trim() && !existing.files.includes(file)) existing.files.push(file);
        // Keep only display arguments. Tool payloads can include entire file contents.
        const displayInput = { ...existing.rawInput };
        for (const key of ['pattern', 'query', 'path', 'include', 'offset', 'limit', 'startLine', 'endLine', 'StartLine', 'EndLine']) {
          if (typeof input[key] === 'string' || Number.isFinite(input[key])) {
            displayInput[key] = input[key];
          }
        }
        if (Object.keys(displayInput).length) existing.rawInput = displayInput;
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
      // #201: only a terminal tool state is written synchronously; in-progress updates
      // (status ticks, streamed output) ride the debounced flush instead of rewriting
      // the whole transcript on every event.
      const isTerminal = existing.status === 'completed' || existing.status === 'failed';
      updateTranscriptItem(localSessionId, { ...existing }, { flush: isTerminal, touchIndex: false });
      stream.notifyProgress?.(`${existing.title} (${existing.status})`);
      if (!isBackground) {
        stepReporter.set(stream, describeToolStep(existing, sessionStore.get(localSessionId)?.cwd));
      }
      handled = true;
    }

    if (isBackground && handled) scheduleBackgroundFinalize(localSessionId);
  }

  // #157: append a generative-UI widget transcript item for a loopback-hosted
  // widget record. During an active turn the open assistant bubble (and any
  // open thought) is finalized first — exactly like a tool_call — so prose
  // before the widget stays above it and later prose starts a fresh bubble
  // below it. Idle/background sessions append cleanly with turnId: null.
  function recordWidget(record) {
    if (!record || typeof record !== 'object' || typeof record.id !== 'string' || !record.id) return null;
    const sessionId = typeof record.sessionId === 'string' && record.sessionId.trim() ? record.sessionId.trim() : null;
    if (!sessionId) return null;

    const turn = activeTurns.get(sessionId);
    const background = turn ? null : backgroundStreams.get(sessionId);
    let turnId = null;
    if (turn) {
      turnId = turn.turnId;
      if (turn.currentAssistantId) {
        finalizeCurrentAssistant(turn, sessionId, turn.agentId, { flush: false, touchIndex: false });
      }
      closeOpenThought(turn, { flush: false, touchIndex: false });
    } else if (background) {
      turnId = background.turnId ?? null;
      if (background.currentAssistantId) {
        finalizeCurrentAssistant(background, sessionId, background.agentId, { flush: false, touchIndex: false });
      }
      closeOpenThought(background, { flush: false, touchIndex: false });
    }

    const item = {
      id: `widget_${turnId || 'idle'}_${record.id}_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      turnId,
      kind: 'widget',
      widgetId: record.id,
      widgetMode: record.mode === 'pane' ? 'pane' : 'inline',
      title: typeof record.title === 'string' && record.title.trim() ? record.title : 'Widget',
      libraries: Array.isArray(record.libraries) ? [...record.libraries] : [],
      height: record.height ?? null,
      createdAt: typeof record.createdAt === 'number' && Number.isFinite(record.createdAt) ? record.createdAt : Date.now(),
    };
    const streaming = Boolean(turn || background);
    updateTranscriptItem(sessionId, item, streaming ? { flush: false, touchIndex: false } : {});
    if (background) scheduleBackgroundFinalize(sessionId);
    return item;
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

  return {
    updateTranscriptItem,
    finalizeCurrentAssistant,
    closeOpenThought,
    sessionIsBound,
    getBackgroundStream,
    scheduleBackgroundFinalize,
    finalizeBackgroundStream,
    handleSessionUpdate,
    handleFileWritten,
    recordWidget,
    setRunStep: stepReporter.set,
    flushRunStep: stepReporter.flush,
  };
}
