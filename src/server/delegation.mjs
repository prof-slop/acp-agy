// #80: turn & delegation coordination extracted from acp-hub.mjs.
// Owns startTurn's journal/stream lifecycle, sendUserPrompt, delegatePrompt
// (with #66 stageOnly / queueIfBusy), waitForTurn, cancellation and readSession.
import { randomUUID } from 'node:crypto';
import { exec, execFile } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildTurnSummary } from './turn-summary.mjs';
import { buildResumeCommand } from './resume-command.mjs';
import { getGitChangesetSummary } from './git-changeset.mjs';
import { createSessionWorktree, isSamePath } from './worktrees.mjs';

function makeTitleFromText(text) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'New session';
  return cleaned.length > 52 ? `${cleaned.slice(0, 51)}…` : cleaned;
}

const MAX_QUEUED_PROMPTS = 10;

// #183: self-verifying delegations.
export const VERIFY_TIMEOUT_MS = 180_000;
export const VERIFY_OUTPUT_TAIL_CHARS = 1500;

export function clampMaxRetries(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(3, Math.max(0, Math.floor(n)));
}

export function tailText(text, max = VERIFY_OUTPUT_TAIL_CHARS) {
  const s = String(text ?? '');
  return s.length <= max ? s : s.slice(s.length - max);
}

function execShell(command, cwd, timeoutMs = VERIFY_TIMEOUT_MS) {
  return new Promise((resolve) => {
    exec(
      command,
      { cwd, shell: true, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        let exitCode = 0;
        if (err) {
          exitCode = typeof err.code === 'number' ? err.code : 1;
        }
        resolve({ exitCode, output: `${stdout || ''}${stderr || ''}` });
      },
    );
  });
}

function execGitStatus(cwd) {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['status', '--porcelain'],
      { cwd, timeout: 30_000, maxBuffer: 1024 * 1024, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, output: `${stdout || ''}${stderr || ''}`.trim() });
          return;
        }
        resolve({ ok: true, output: String(stdout || '') });
      },
    );
  });
}

export async function runVerification({
  verifyCmd = null,
  requireCleanGit = false,
  cwd,
  attempts = 1,
  timeoutMs = VERIFY_TIMEOUT_MS,
} = {}) {
  const command = typeof verifyCmd === 'string' && verifyCmd.trim() ? verifyCmd.trim() : null;
  let exitCode = command ? null : 0;
  let output = '';
  let passed = true;

  if (command) {
    const res = await execShell(command, cwd, timeoutMs);
    exitCode = res.exitCode;
    output = res.output;
    passed = res.exitCode === 0;
  }

  // Always report cleanGit when we can determine it; only gate `passed` on
  // it when requireCleanGit was requested.
  let cleanGit = null;
  const gitRes = await execGitStatus(cwd);
  if (gitRes.ok) {
    cleanGit = gitRes.output.trim() === '';
    if (requireCleanGit && !cleanGit) {
      passed = false;
      output = `${output}${output && !output.endsWith('\n') ? '\n' : ''}${gitRes.output}`;
      if (!command) exitCode = 1;
    }
  } else if (requireCleanGit) {
    cleanGit = false;
    passed = false;
    if (gitRes.output) output = `${output}${output ? '\n' : ''}${gitRes.output}`;
    if (!command) exitCode = 1;
  }

  return {
    passed,
    command,
    exitCode,
    attempts,
    cleanGit,
    outputTail: tailText(output, VERIFY_OUTPUT_TAIL_CHARS),
  };
}

export function buildVerificationRetryPrompt(verification, { retryNumber = 1, maxRetries = 0 } = {}) {
  const lines = [
    'Verification failed. Please fix the problem and try again.',
    `Retry ${retryNumber} of ${maxRetries}.`,
  ];
  if (verification?.command) lines.push(`Verification command: ${verification.command}`);
  if (typeof verification?.exitCode === 'number') lines.push(`Exit code: ${verification.exitCode}`);
  if (verification && 'cleanGit' in verification) {
    lines.push(`Git working tree clean: ${verification.cleanGit === true ? 'yes' : verification.cleanGit === false ? 'no' : 'unknown'}`);
  }
  if (verification?.outputTail) {
    lines.push('', 'Verification output (tail):', verification.outputTail);
  }
  return lines.join('\n');
}

export function createDelegation(ctx) {
  const {
    prefsStore,
    workspaceStore,
    sessionStore,
    eventBus,
    turnJournal,
    dataDir,
    activeTurns,
    lastTurnResults,
    sessionRuntime,
    draftStore,
    promptQueue,
    connections,
    shared,
    resolveConnectionKey,
    touchConnectionActivity,
    ensureAcpSessionBound,
    createSession,
    updateTranscriptItem,
    finalizeCurrentAssistant,
    finalizeBackgroundStream,
  } = ctx;

  function startTurn({
    session,
    text,
    files = [],
    source = 'user',
    mode,
    modelId,
    effort = null,
    preserveTitle = false,
    verifyCmd = null,
    maxRetries = 0,
    requireCleanGit = false,
  }) {
    const verifyCommand = typeof verifyCmd === 'string' && verifyCmd.trim() ? verifyCmd.trim() : null;
    const verifyMaxRetries = clampMaxRetries(maxRetries);
    const verifyRequireCleanGit = Boolean(requireCleanGit);
    const hasVerification = Boolean(verifyCommand || verifyRequireCleanGit);
    if (activeTurns.has(session.sessionId)) {
      throw new Error(`Session "${session.sessionId}" is currently busy`);
    }
    // A new prompt supersedes any still-open post-turn background stream.
    finalizeBackgroundStream(session.sessionId);

    const turnId = `turn_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const existingTranscript = sessionStore.readTranscript(session.sessionId);
    const startedAt = Date.now();
    const refreshedSession = sessionStore.update(session.sessionId, {
      lastSource: source,
      pendingTurn: { pid: process.pid, startedAt },
      ...(!preserveTitle && (!existingTranscript.length || session.title === 'New session')
        ? { title: makeTitleFromText(text) } : {}),
    });
    if (!refreshedSession) throw new Error(`Session not found: ${session.sessionId}`);
    eventBus.push('session/updated', { session: refreshedSession });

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
    // #128: only an explicit (delegated/queued) effort is an override; otherwise the bound
    // session keeps its own/saved effort selection.
    const effortOverride = typeof effort === 'string' && effort.trim() ? effort.trim() : null;

    const turn = {
      idPrefix: turnId,
      worktreePath: session.worktreePath,
      worktreeBranch: session.worktreeBranch,
      turnId,
      sessionId: session.sessionId,
      agentId: session.agentId,
      source,
      mode: effectiveMode,
      modelId: effectiveModel,
      modelWarning: null,
      effort: effortOverride,
      effortWarning: null,
      startedAt,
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
      verification: null,
      verifyCmd: verifyCommand,
      maxRetries: verifyMaxRetries,
      requireCleanGit: verifyRequireCleanGit,
      headlessBlockedReason: null,
      step: null, // #179: live label for BackgroundRun.step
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
      step: null,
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
          ...(effortOverride ? { effortOverride } : {}),
        });
        if (shared.closed || turn.cancelBeforePrompt) {
          turn.status = 'cancelled';
          return;
        }
        turn.modelId = bound.modelId ?? null;
        if (bound.modelWarning) {
          turn.modelWarning = bound.modelWarning;
        }
        turn.effort = bound.effortValue ?? turn.effort ?? null;
        if (bound.effortWarning) {
          turn.effortWarning = bound.effortWarning;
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
          turn.status = hasVerification ? 'running' : 'completed';
        }

        // #183: self-verification loop on the same bound ACP session. The
        // outer turn (donePromise / waiters / Run-Set finish) only resolves
        // after verification passes or retries are exhausted.
        if (turn.status === 'running' && hasVerification) {
          let attempts = 0;
          while (true) {
            attempts += 1;
            turn.verifying = true;
            const verification = await runVerification({
              verifyCmd: verifyCommand,
              requireCleanGit: verifyRequireCleanGit,
              cwd: session.cwd,
              attempts,
            });
            turn.verifying = false;
            turn.verification = verification;
            if (verification.passed || turn.cancelBeforePrompt) break;
            if (attempts > verifyMaxRetries) break;

            const retryText = buildVerificationRetryPrompt(verification, {
              retryNumber: attempts,
              maxRetries: verifyMaxRetries,
            });
            updateTranscriptItem(
              session.sessionId,
              {
                id: `user_${turnId}_retry_${attempts}`,
                turnId,
                kind: 'user',
                source: 'gemini',
                text: retryText,
                files: [],
                ts: Date.now(),
              },
              { touchIndex: false },
            );

            let retryRes;
            try {
              retryRes = await bound.conn.sendPrompt({
                acpSessionId: bound.acpSessionId,
                promptBlocks: [{ type: 'text', text: retryText }],
              });
            } catch (retryErr) {
              turn.status = turn.headlessBlockedReason ? 'needs_permission' : 'error';
              turn.error = retryErr?.message || String(retryErr);
              break;
            }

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
              break;
            }
            if (retryRes?.stopReason === 'cancelled') {
              turn.status = 'cancelled';
              break;
            }
            // Re-verify now that the retry prompt has finished.
          }
          if (turn.status === 'running') turn.status = turn.cancelBeforePrompt ? 'cancelled' : 'completed';
          if (turn.status === 'completed' && turn.verification && !turn.verification.passed) {
            turn.verificationWarning = `Verification failed after ${turn.verification.attempts} attempt(s)${turn.verification.command ? ` running "${turn.verification.command}"` : ''}${turn.verification.cleanGit === false ? ' (working tree is not clean)' : ''}.`;
          }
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
        if (turn.status === 'cancelled') {
          updateTranscriptItem(session.sessionId, {
            id: `stopped_${turnId}`,
            turnId,
            kind: 'stopped',
            text: 'Stopped',
            ts: Date.now(),
          });
        }
        // The turn has ended either way: a headless-blocked needs_permission turn is
        // terminal (not paused waiting for approval), so it must leave the journal's
        // active set instead of being clobbered by markServerExited() later (#69).
        turn.pendingPermission = null;
        turnJournal.writeTerminal(turn, turn.status);
        if (activeTurns.get(session.sessionId) === turn) activeTurns.delete(session.sessionId);
        ctx.flushRunStep?.(turn);
        // #179: summary of the finished turn, kept on the record for the Gemini space.
        const finishedSession = !shared.closed && sessionStore.update(session.sessionId, {
          lastTurn: {
            status: turn.status === 'completed' ? 'done' : turn.status === 'cancelled' ? 'cancelled' : 'failed',
            startedAt: turn.startedAt,
            endedAt: Date.now(),
            filesEdited: turn.touchedFiles.size,
          },
        });
        if (finishedSession) eventBus.push('session/updated', { session: finishedSession });
        touchConnectionActivity(resolveConnectionKey(session.agentId, session));
        const result = buildTurnResult(turn);
        if (finishedSession) lastTurnResults.set(session.sessionId, result);
        eventBus.push('turn/completed', {
          sessionId: session.sessionId,
          turnId,
          status: result.status,
          error: result.error || null,
        });
        turn.resolveDone(result);
        // #66: auto-drain queued follow-ups once the active turn finishes.
        // #99: paused queues (restored after a restart) never auto-drain.
        if (result.status === 'cancelled') {
          // An explicit Stop must not fire queued prompts afterwards.
          promptQueue.clear(session.sessionId);
        } else if (!shared.closed && !turn.deleting) {
          const next = promptQueue.shift(session.sessionId);
          if (next) {
            queueMicrotask(() => {
              const fresh = sessionStore.get(session.sessionId);
              if (fresh && !activeTurns.has(fresh.sessionId) && !shared.closed) {
                startTurn({
                  session: fresh,
                  text: next.text,
                  files: next.files || [],
                  source: next.source,
                  mode: next.mode,
                  modelId: next.modelId,
                  effort: next.effort ?? null,
                  verifyCmd: next.verifyCmd, maxRetries: next.maxRetries, requireCleanGit: next.requireCleanGit,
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
    const sess = sessionStore.get(turn.sessionId);
    const cwd = turn.source !== 'user' ? sess?.cwd || null : null;
    const gitChangeset = cwd ? getGitChangesetSummary(cwd) : null;
    return {
      status: turn.status,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      agent: turn.agentId,
      model: turn.modelId,
      effort: turn.effort ?? null,
      mode: turn.mode,
      responseText: turn.responseText,
      ...(turn.status === 'running' ? { partialOutput: turn.responseText } : {}),
      ...(sess?.worktreePath ? { worktreePath: sess.worktreePath } : {}),
      ...(sess?.worktreeBranch ? { branch: sess.worktreeBranch } : {}),
      touchedFiles: Array.from(turn.touchedFiles.values()).map((f) => ({
        path: f.path,
        additions: f.additions || 0,
        deletions: f.deletions || 0,
      })),
      summary: buildTurnSummary(turn, { gitChangeset }),
      ...(turn.verification ? { verification: turn.verification } : {}),
      ...(turn.verificationWarning ? { verificationWarning: turn.verificationWarning } : {}),
      ...(turn.modelWarning ? { modelWarning: turn.modelWarning } : {}),
      ...(turn.effortWarning ? { effortWarning: turn.effortWarning } : {}),
      ...(turn.error ? { error: turn.error } : {}),
    };
  }

  async function sendUserPrompt({ sessionId, text, files = [], agentId, cwd, modelId, mode, callerConversationId = null } = {}) {
    const cleaned = String(text || '').trim();
    if (!cleaned) throw new Error('Prompt text is required');

    let session = sessionId ? sessionStore.get(sessionId) : null;
    if (sessionId && !session) throw new Error(`Session not found: ${sessionId}`);
    if (!session) {
      const created = await createSession({ agentId, cwd, modelId, mode, focus: true, persistPrefs: true, callerConversationId });
      session = created.session;
    } else {
      ctx.setFocusedSessionId(callerConversationId, session.sessionId);
    }

    // #54: user-initiated pane prompts make the active agent sticky; acp_delegate
    // overrides remain scoped and never touch prefs (#28).
    if (session.agentId && prefsStore.load().agent !== session.agentId) {
      prefsStore.save({ agent: session.agentId });
    }

    // #66: sending a real prompt consumes any staged composer draft for that session.
    draftStore.deleteDraft(session.sessionId);

    // #133: a pane send on a busy tab queues (with its files) and drains after the turn.
    if (activeTurns.has(session.sessionId)) {
      const queued = queuePromptForSession(session, {
        text: cleaned,
        files,
        source: 'user',
        mode: mode || prefsStore.load().mode,
        modelId: modelId || session.modelId,
      });
      if (queued.status === 'error') throw new Error(queued.error);
      return { sessionId: session.sessionId, queued: true, queueId: queued.queueId, queuePosition: queued.queuePosition };
    }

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

  async function cancelTurn(sessionId, turnId) {
    if (turnId || activeTurns.get(sessionId)?.verifying) {
      const turn = activeTurns.get(sessionId);
      if (turnId && turn?.turnId !== turnId) return { ok: false };
      if (turn.verifying || !turn.acceptingUpdates) {
        turn.cancelBeforePrompt = true;
        return { ok: true };
      }
    }
    const rt = sessionRuntime.get(sessionId);
    if (!rt) return { ok: false };
    const connKey = rt.connectionKey || resolveConnectionKey(rt.agentId, sessionId);
    const conn = connections.get(connKey);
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

  function queuePromptForSession(session, { text, files = [], source = 'gemini', mode, modelId, effort = null, verificationOptions }) {
    const length = promptQueue.length(session.sessionId);
    if (length >= MAX_QUEUED_PROMPTS) {
      return {
        status: 'error',
        sessionId: session.sessionId,
        error: `Session "${session.sessionId}" already has ${length} queued prompts (max ${MAX_QUEUED_PROMPTS})`,
        responseText: '',
        touchedFiles: [],
      };
    }
    const queueId = `queue_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const position = promptQueue.push(session.sessionId, {
      queueId,
      text,
      ...(files.length ? { files } : {}),
      source,
      mode,
      modelId,
      ...(effort ? { effort } : {}),
      ...verificationOptions,
      queuedAt: Date.now(),
    });
    return {
      status: 'queued',
      sessionId: session.sessionId,
      queueId,
      queuePosition: position,
      agent: session.agentId,
      model: modelId ?? null,
      effort: effort ?? null,
      mode: mode ?? null,
      responseText: '',
      touchedFiles: [],
    };
  }

  async function delegatePrompt({
    prompt,
    agent,
    model,
    effort,
    mode,
    autoMode = false,
    cwd,
    sessionId,
    newSession = false,
    isolateProcess = false,
    isolate = null,
    baseRef = null,
    title = null,
    batchId = null,
    waitSec = 45,
    stageOnly = false,
    queueIfBusy = false,
    verifyCmd = null,
    maxRetries = 0,
    requireCleanGit = false,
    onProgress,
    callerConversationId = null,
  } = {}) {
    const cleaned = String(prompt || '').trim();
    if (!cleaned) {
      return { status: 'error', error: 'Prompt is required', responseText: '', touchedFiles: [] };
    }

    const normalizedIsolate = typeof isolate === 'string' && isolate.trim() ? isolate.trim() : null;
    if (normalizedIsolate && normalizedIsolate !== 'worktree') {
      return {
        status: 'error',
        error: `Unsupported isolate mode: "${normalizedIsolate}". Supported values: "worktree".`,
        responseText: '',
        touchedFiles: [],
      };
    }

    const prefs = prefsStore.load();
    // #126: Gemini's calls carry their conversation; resolve and focus within it.
    const ws = workspaceStore.getActiveState({ conversationId: callerConversationId });
    const focusedSessionId = ctx.getFocusedSessionId(callerConversationId);
    const targetAgent = agent || prefs.agent;
    const targetCwd = cwd ? path.resolve(cwd) : ws.cwd;
    // #183: normalize verification options (clamped retries) once, here.
    const verificationOptions = {
      verifyCmd: typeof verifyCmd === 'string' && verifyCmd.trim() ? verifyCmd.trim() : null,
      maxRetries: clampMaxRetries(maxRetries),
      requireCleanGit: Boolean(requireCleanGit),
    };
    const explicitMode = typeof mode === 'string' && mode.trim() ? mode.trim() : null;
    // Worktree writes are already fenced to the worktree boundary, so an
    // implicit delegation there defaults to auto instead of inheriting a
    // possibly-ask prefs.mode. An explicit mode (e.g. from Run-Sets, which
    // resolves prefs itself) is always honoured.
    const targetMode =
      explicitMode ||
      (normalizedIsolate === 'worktree' || autoMode ? 'auto' : prefs.mode);
    const explicitModel = typeof model === 'string' && model.trim() ? model.trim() : null;
    const targetModel = explicitModel || prefs.modelsByAgent[targetAgent] || null;
    // #128: delegated effort is scoped to the target session and never written to prefs (#28).
    const targetEffort = typeof effort === 'string' && effort.trim() ? effort.trim() : null;
    const explicitTitle = typeof title === 'string' && title.trim() ? title.trim() : null;

    let session = null;

    if (normalizedIsolate === 'worktree') {
      const wtSessionId = `sess_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      let wt;
      try {
        wt = createSessionWorktree({
          repoCwd: targetCwd,
          dataDir: dataDir || prefsStore?.dataDir,
          sessionId: wtSessionId,
          baseRef: baseRef || 'HEAD',
        });
      } catch (err) {
        return {
          status: 'error',
          error: err?.message || String(err),
          responseText: '',
          touchedFiles: [],
        };
      }
      const sameWorkspace = isSamePath(targetCwd, ws.cwd) || isSamePath(wt.repoRoot, ws.cwd);
      const resolvedConversationId = sameWorkspace ? (ws.conversationId || null) : null;
      session = sessionStore.create({
        sessionId: wtSessionId,
        agentId: targetAgent,
        cwd: wt.worktreePath,
        conversationId: resolvedConversationId,
        title: explicitTitle || makeTitleFromText(cleaned),
        modelId: targetModel,
        modeId: targetMode,
        isolateProcess: true,
        worktreePath: wt.worktreePath,
        worktreeBranch: wt.branch,
        worktreeRepoRoot: wt.repoRoot,
        ...(batchId ? { batchId } : {}),
        lastSource: 'gemini',
        origin: 'gemini',
      });
      if (!focusedSessionId) {
        ctx.setFocusedSessionId(callerConversationId, session.sessionId);
      }
      const hydrated = ctx.hydrateSessionUsage ? ctx.hydrateSessionUsage(session) : session;
      eventBus.push('session/created', { session: hydrated });
    } else if (sessionId) {
      session = sessionStore.get(sessionId);
      if (!session) {
        return { status: 'error', error: `Session not found: ${sessionId}`, responseText: '', touchedFiles: [] };
      }
      // #66: stageOnly never fails on a busy session; queueIfBusy queues instead of erroring.
      if (!stageOnly && activeTurns.has(session.sessionId)) {
        if (queueIfBusy) {
          return queuePromptForSession(session, {
            text: cleaned,
            verificationOptions,
            mode: targetMode,
            modelId: explicitModel || session.modelId || prefs.modelsByAgent[session.agentId] || null,
            effort: targetEffort,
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
    } else if (stageOnly && !newSession && focusedSessionId) {
      // #179: only a passive stageOnly drop-off may land in the user's focused tab; every other
      // delegation without a sessionId gets its own origin-'gemini' session.
      const focused = sessionStore.get(focusedSessionId);
      const focusedModel = focused ? focused.modelId || prefs.modelsByAgent[targetAgent] || null : null;
      const modelMatches = !explicitModel || explicitModel === focusedModel;
      // #128: like a differing model, a differing delegated effort forks instead of retuning the user's tab.
      const effortMatches = !targetEffort || targetEffort === (focused?.effortValue ?? null);
      const convoMatches = !ws.conversationId || focused?.conversationId === ws.conversationId;
      const focusedBusy = focused ? activeTurns.has(focused.sessionId) : false;
      // #66: stageOnly/queueIfBusy may target the busy focused tab instead of forking.
      const allowsBusy = stageOnly || queueIfBusy;
      const isolationMatches = !isolateProcess || Boolean(focused?.isolateProcess);
      if (
        focused &&
        (!focusedBusy || allowsBusy) &&
        focused.agentId === targetAgent &&
        path.resolve(focused.cwd) === targetCwd &&
        modelMatches &&
        effortMatches &&
        convoMatches &&
        isolationMatches
      ) {
        session = focused;
        if (focusedBusy && !stageOnly && queueIfBusy) {
          return queuePromptForSession(session, {
            text: cleaned,
            verificationOptions,
            mode: targetMode,
            modelId: targetModel,
            effort: targetEffort,
          });
        }
      }
    }

    if (!session) {
      // #158: defer the ACP bind — a stageOnly drop-off may never be sent, and a prompted
      // turn binds lazily in runTurn. Eager binding leaves blank agent-side sessions.
      const created = await createSession({
        agentId: targetAgent,
        cwd: targetCwd,
        title: explicitTitle || makeTitleFromText(cleaned),
        modelId: targetModel,
        mode: targetMode,
        isolateProcess: Boolean(isolateProcess),
        focus: !focusedSessionId,
        persistPrefs: false,
        deferBind: true,
        callerConversationId,
        origin: 'gemini',
      });
      session = created.session;
    }

    // #66: passive drop-off — fill the composer draft without starting an LLM turn.
    if (stageOnly) {
      // #99: stageOnly shares the tab's persisted draft. A staged drop-off replaces an earlier
      // staged one, but is appended below text the user typed themselves (never discards it).
      const existing = draftStore.getDraft(session.sessionId);
      const merged = existing && !existing.staged && existing.text.trim() ? `${existing.text.replace(/\s+$/, '')}\n\n${cleaned}` : cleaned;
      draftStore.setDraft(session.sessionId, { text: merged, files: existing && !existing.staged ? existing.files : [], staged: true });
      eventBus.push('session/draft', { sessionId: session.sessionId, text: merged });
      return {
        status: 'staged',
        sessionId: session.sessionId,
        agent: session.agentId,
        model: session.modelId || targetModel,
        effort: targetEffort,
        ...(session.worktreePath ? { worktreePath: session.worktreePath } : {}),
        ...(session.worktreeBranch ? { branch: session.worktreeBranch } : {}),
        stagedText: cleaned,
        responseText: '',
        touchedFiles: [],
      };
    }

    // #128: continuing an explicitly targeted sessionId without an explicit model keeps that
    // session's model instead of clobbering it with prefs.modelsByAgent[prefs.agent].
    const turnModelId = sessionId
      ? explicitModel || session.modelId || prefs.modelsByAgent[session.agentId] || null
      : targetModel;

    const turn = startTurn({
      session,
      text: cleaned,
      source: 'gemini',
      mode: targetMode,
      modelId: turnModelId,
      effort: targetEffort,
      preserveTitle: Boolean(explicitTitle),
      ...verificationOptions,
    });

    return waitOnTurn(turn, waitSec, onProgress);
  }

  // #99: staged text for bootstrap/openSession; null once the user has edited the draft.
  function stagedDraftText(sessionId) {
    const d = draftStore.getDraft(sessionId);
    return d?.staged && d.text ? d.text : null;
  }

  // #99: composer drafts (text + @file attachments) keyed by session; UI-driven edits clear `staged`.
  function saveDraft({ sessionId, text = '', files = [] } = {}) {
    if (!sessionId || !sessionStore.get(sessionId)) return { ok: false, error: `Session not found: ${sessionId}` };
    const cleanFiles = Array.isArray(files) ? files.filter((f) => typeof f === 'string').slice(0, 50) : [];
    draftStore.setDraft(sessionId, { text: String(text ?? '').slice(0, 100_000), files: cleanFiles });
    return { ok: true };
  }

  function resumeQueue(sessionId) {
    if (!sessionStore.get(sessionId)) return { ok: false, error: `Session not found: ${sessionId}`, queue: promptQueue.state(sessionId) };
    promptQueue.resume(sessionId);
    if (!activeTurns.has(sessionId) && !shared.closed) {
      const next = promptQueue.shift(sessionId);
      if (next) {
        startTurn({
          session: sessionStore.get(sessionId),
          text: next.text,
          files: next.files || [],
          source: next.source,
          mode: next.mode,
          modelId: next.modelId,
          effort: next.effort ?? null,
          verifyCmd: next.verifyCmd, maxRetries: next.maxRetries, requireCleanGit: next.requireCleanGit,
        });
      }
    }
    return { ok: true, queue: promptQueue.state(sessionId) };
  }

  function clearQueue(sessionId) {
    promptQueue.clear(sessionId);
    return { ok: true, queue: promptQueue.state(sessionId) };
  }

  // #151: the queued-prompt editor reads full items on demand (bootstrap and
  // `session/queue` events stay compact). A missing session is a hard error.
  function getQueueDetails(sessionId) {
    if (!sessionStore.get(sessionId)) {
      return { ok: false, error: `Session not found: ${sessionId}`, queue: promptQueue.state(sessionId), items: [] };
    }
    return { ok: true, queue: promptQueue.state(sessionId), items: promptQueue.details(sessionId).items };
  }

  /**
   * #151: normalize a prompt-queue mutation into the app-only tool contract.
   * `item_not_found` is deliberately a non-error result: the item started
   * between the editor loading it and the user acting, so the UI refreshes the
   * list instead of showing a scary banner. Bad input remains an error.
   */
  function queueMutationResult(sessionId, result) {
    const queue = promptQueue.state(sessionId);
    const items = promptQueue.details(sessionId).items;
    if (result.ok) {
      return {
        ok: true,
        changed: result.changed !== false,
        ...(result.reason ? { reason: result.reason } : {}),
        queue,
        items,
        ...(result.item ? { item: result.item } : {}),
      };
    }
    const reason = result.reason || 'invalid';
    const error =
      reason === 'item_not_found'
        ? 'That queued prompt is no longer waiting (it may have started).'
        : reason === 'invalid_text'
          ? 'Queued prompt text cannot be empty.'
          : reason === 'invalid_direction'
            ? 'Direction must be "earlier" or "later".'
            : 'The queued prompt could not be updated.';
    return { ok: false, reason, error, queue, items };
  }

  function updateQueueItem({ sessionId, queueId, text } = {}) {
    if (!sessionStore.get(sessionId)) {
      return { ok: false, reason: 'session_not_found', error: `Session not found: ${sessionId}`, queue: promptQueue.state(sessionId), items: [] };
    }
    if (!queueId) {
      return { ok: false, reason: 'invalid_queue_id', error: 'queueId is required.', queue: promptQueue.state(sessionId), items: promptQueue.details(sessionId).items };
    }
    return queueMutationResult(sessionId, promptQueue.update(sessionId, queueId, text));
  }

  function moveQueueItem({ sessionId, queueId, direction } = {}) {
    if (!sessionStore.get(sessionId)) {
      return { ok: false, reason: 'session_not_found', error: `Session not found: ${sessionId}`, queue: promptQueue.state(sessionId), items: [] };
    }
    if (!queueId) {
      return { ok: false, reason: 'invalid_queue_id', error: 'queueId is required.', queue: promptQueue.state(sessionId), items: promptQueue.details(sessionId).items };
    }
    return queueMutationResult(sessionId, promptQueue.move(sessionId, queueId, direction));
  }

  function removeQueueItem({ sessionId, queueId } = {}) {
    if (!sessionStore.get(sessionId)) {
      return { ok: false, reason: 'session_not_found', error: `Session not found: ${sessionId}`, queue: promptQueue.state(sessionId), items: [] };
    }
    if (!queueId) {
      return { ok: false, reason: 'invalid_queue_id', error: 'queueId is required.', queue: promptQueue.state(sessionId), items: promptQueue.details(sessionId).items };
    }
    return queueMutationResult(sessionId, promptQueue.remove(sessionId, queueId));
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

  function readSession({ sessionId, maxTurns = 10, callerConversationId = null } = {}) {
    sessionStore?.ingestHeadlessRuns?.();
    const activeCwd = workspaceStore.getActiveState({ conversationId: callerConversationId }).cwd;
    const focusedId = ctx.getFocusedSessionId(callerConversationId);
    const focused = focusedId ? sessionStore.get(focusedId) : null;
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
    const resumeCommand = buildResumeCommand(session.agentId, session.acpSessionId);
    return {
      session: { ...session, resumeCommand },
      resumeCommand,
      status: activeTurns.has(targetId) ? 'running' : 'idle',
      turns: trimmed,
      touchedFiles,
      gitChangeset: getGitChangesetSummary(session.cwd),
    };
  }

  return {
    startTurn,
    buildTurnResult,
    stagedDraftText,
    saveDraft,
    resumeQueue,
    clearQueue,
    getQueueDetails,
    updateQueueItem,
    moveQueueItem,
    removeQueueItem,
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
