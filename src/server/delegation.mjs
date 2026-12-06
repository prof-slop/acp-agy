// #80: turn & delegation coordination extracted from acp-hub.mjs.
// Owns startTurn's journal/stream lifecycle, sendUserPrompt, delegatePrompt
// (with #66 stageOnly / queueIfBusy), waitForTurn, cancellation and readSession.
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildTurnSummary } from './turn-summary.mjs';

function makeTitleFromText(text) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New session';
  return cleaned.length > 52 ? `${cleaned.slice(0, 51)}…` : cleaned;
}

const MAX_QUEUED_PROMPTS = 10;

export function createDelegation(ctx) {
  const {
    prefsStore,
    workspaceStore,
    sessionStore,
    eventBus,
    turnJournal,
    activeTurns,
    lastTurnResults,
    sessionRuntime,
    stagedDrafts,
    queuedPrompts,
    connections,
    shared,
    ensureAcpSessionBound,
    createSession,
    updateTranscriptItem,
    finalizeCurrentAssistant,
    finalizeBackgroundStream,
  } = ctx;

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
      // #92: carry the workspace scope so the live SSE event matches the scoped
      // `backgroundRuns` payload from bootstrap/poll.
      cwd: session.cwd,
      conversationId: session.conversationId || null,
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
        } else if (!shared.closed) {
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
              if (fresh && !activeTurns.has(fresh.sessionId) && !shared.closed) {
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
      summary: buildTurnSummary(turn),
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
      shared.focusedSessionId = session.sessionId;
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
    } else if (!newSession && shared.focusedSessionId) {
      const focused = sessionStore.get(shared.focusedSessionId);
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
        focus: !shared.focusedSessionId,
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
    const focused = shared.focusedSessionId ? sessionStore.get(shared.focusedSessionId) : null;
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
    for (let i = slice.length - 1; i >= 0; i -= 1) {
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

  return {
    startTurn,
    buildTurnResult,
    sendUserPrompt,
    cancelTurn,
    waitOnTurn,
    queuePromptForSession,
    delegatePrompt,
    waitForTurn,
    readSession,
  };
}

export { makeTitleFromText };
