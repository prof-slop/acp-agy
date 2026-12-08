// #25 Phase 2: Explicit parallel Run-Sets coordinator.
// Runs explicit task lists (no automatic splitting) in isolated git worktrees
// and dedicated agent processes (#102), capped at 3 concurrent slots with an
// atomic per-batch JSON state file for zero-token waiting via scripts/acp-wait.mjs.
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTurnSummary } from './turn-summary.mjs';
import { resolveGitRepoRoot, validateBaseRef } from './worktrees.mjs';

export const MAX_RUN_SET_PARALLEL = 3;

const SERVER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WAIT_SCRIPT_PATH = path.join(SERVER_ROOT, 'scripts', 'acp-wait.mjs');
const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

function clipLabel(text, max = 44) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'task';
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function clampMaxParallel(value) {
  const n = Number(value);
  const raw = Number.isFinite(n) && n !== 0 ? Math.floor(n) : MAX_RUN_SET_PARALLEL;
  return Math.min(MAX_RUN_SET_PARALLEL, Math.max(1, raw));
}

function buildWaitCmd(stateFile, { status, seq } = {}) {
  const suffix = status === 'needs_permission' && Number(seq) > 0 ? ` --after-seq ${Number(seq)}` : '';
  return `node ${shellQuote(WAIT_SCRIPT_PATH)} --file ${shellQuote(stateFile)}${suffix}`;
}

export function createRunSets(ctx) {
  const {
    prefsStore,
    workspaceStore,
    turnJournal,
    dataDir,
    activeTurns,
    shared,
  } = ctx;

  const pid = process.pid;
  const batches = new Map(); // batchId -> batch
  const turnToTask = new Map(); // turnId -> { batch, task }

  function journalDirFor(targetPid = pid) {
    return path.join(path.resolve(dataDir || prefsStore?.dataDir || process.cwd()), 'turn-journal', String(targetPid));
  }

  function batchFilePath(batchId, targetPid = pid) {
    return path.join(journalDirFor(targetPid), `batch_${batchId}.json`);
  }

  function serializeTask(t) {
    return {
      index: t.index,
      taskId: t.taskId,
      title: t.title,
      sessionId: t.sessionId,
      turnId: t.turnId,
      agent: t.agent,
      model: t.model,
      effort: t.effort ?? null,
      ...(t.modelWarning ? { modelWarning: t.modelWarning } : {}),
      ...(t.effortWarning ? { effortWarning: t.effortWarning } : {}),
      mode: t.mode,
      branch: t.branch,
      worktreePath: t.worktreePath,
      status: t.status,
      summary: t.summary,
      pendingPermission: t.pendingPermission,
      error: t.error,
    };
  }

  function computeAggregateState(batch) {
    if (batch.serverExited) {
      return { status: 'server_exited', terminal: true };
    }
    const tasks = batch.tasks;
    const hasInteractivePermission = tasks.some((t) => !t.terminal && t.status === 'needs_permission');
    if (hasInteractivePermission) {
      return { status: 'needs_permission', terminal: false };
    }
    const hasActive = tasks.some((t) => !t.terminal && (t.status === 'queued' || t.status === 'running'));
    if (hasActive) {
      return { status: 'running', terminal: false };
    }
    // Every task has reached a terminal state.
    const completedCount = tasks.filter((t) => t.status === 'completed').length;
    if (completedCount === tasks.length) {
      return { status: 'completed', terminal: true };
    }
    if (completedCount > 0) {
      return { status: 'partial_error', terminal: true };
    }
    return { status: 'error', terminal: true };
  }

  function buildBatchSnapshot(batch) {
    const base = {
      pid,
      instanceId: turnJournal?.instanceId || `${pid}`,
      batchId: batch.batchId,
      status: batch.status,
      terminal: batch.terminal,
      seq: batch.seq,
      ...(batch.lastPermissionSeq > 0 ? { lastPermissionSeq: batch.lastPermissionSeq } : {}),
      maxParallel: batch.maxParallel,
      baseRef: batch.baseRef,
      cwd: batch.repoRoot,
      stateFile: batch.stateFile,
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
      tasks: batch.tasks.map(serializeTask),
    };
    if (!batch.terminal) {
      base.waitCmd = buildWaitCmd(batch.stateFile, { status: batch.status, seq: batch.seq });
    }
    return base;
  }

  function persistBatch(batch, { bumpPermissionSeq = false } = {}) {
    const agg = computeAggregateState(batch);
    batch.status = agg.status;
    batch.terminal = agg.terminal;
    batch.seq += 1;
    batch.updatedAt = Date.now();
    if (bumpPermissionSeq) {
      batch.lastPermissionSeq = batch.seq;
    }

    const dir = path.dirname(batch.stateFile);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod errors on platforms that do not support POSIX modes
    }

    const payload = {
      pid,
      instanceId: turnJournal?.instanceId || `${pid}`,
      batchId: batch.batchId,
      status: batch.status,
      ...(batch.terminal ? { terminal: true } : {}),
      seq: batch.seq,
      ...(batch.lastPermissionSeq > 0 ? { lastPermissionSeq: batch.lastPermissionSeq } : {}),
      maxParallel: batch.maxParallel,
      baseRef: batch.baseRef,
      cwd: batch.repoRoot,
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
      tasks: batch.tasks.map(serializeTask),
    };

    const tmp = path.join(dir, `.batch_${batch.batchId}.${pid}.${randomBytes(6).toString('hex')}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(tmp, batch.stateFile);

    if (batch.terminal && !batch.resolved) {
      batch.resolved = true;
      batch.resolveDone(buildBatchSnapshot(batch));
    }
    return payload;
  }

  function finishTask(batch, task, result) {
    if (task.turnId) {
      turnToTask.delete(task.turnId);
    }
    if (batch.serverExited || task.terminal) return;

    batch.runningCount = Math.max(0, batch.runningCount - 1);
    task.status = result?.status || 'error';
    task.terminal = true;
    task.model = result?.model ?? task.model;
    task.effort = result?.effort ?? task.effort;
    if (result?.modelWarning) task.modelWarning = result.modelWarning;
    if (result?.effortWarning) task.effortWarning = result.effortWarning;
    task.summary = result?.summary || null;
    task.error = result?.error || null;
    task.pendingPermission =
      task.status === 'needs_permission'
        ? result?.summary?.pendingPermission || { blocked: task.error || 'Permission required' }
        : null;

    void drainBatch(batch, { persistAfter: true });
  }

  async function launchTask(batch, task) {
    try {
      const res = await ctx.delegatePrompt({
        prompt: task.prompt,
        agent: task.agent,
        model: task.model,
        effort: task.effort || undefined,
        mode: task.mode,
        cwd: batch.repoRoot,
        isolate: 'worktree',
        baseRef: batch.baseRef,
        title: task.title,
        batchId: batch.batchId,
        waitSec: 0,
        callerConversationId: batch.callerConversationId || null,
      });

      if (batch.serverExited) return;

      task.sessionId = res.sessionId || null;
      task.turnId = res.turnId || null;
      task.branch = res.branch || null;
      task.worktreePath = res.worktreePath || null;
      task.model = res.model ?? task.model;
      task.effort = res.effort ?? task.effort;

      const liveTurn = task.sessionId ? activeTurns.get(task.sessionId) : null;
      if (liveTurn && liveTurn.turnId === task.turnId) {
        turnToTask.set(task.turnId, { batch, task });
        liveTurn.donePromise.then(
          (doneResult) => finishTask(batch, task, doneResult),
          (err) => finishTask(batch, task, { status: 'error', error: err?.message || String(err) }),
        );
      } else {
        // Turn failed to start or completed synchronously before waitSec: 0 returned
        finishTask(batch, task, res);
      }
    } catch (err) {
      if (batch.serverExited) return;
      finishTask(batch, task, { status: 'error', error: err?.message || String(err) });
    }
  }

  async function drainBatch(batch, { persistAfter = false } = {}) {
    if (batch.draining) {
      batch.drainRequested = true;
      return;
    }
    batch.draining = true;
    try {
      while (!shared.closed && !batch.serverExited && batch.runningCount < batch.maxParallel) {
        const nextTask = batch.tasks.find((t) => !t.terminal && t.status === 'queued');
        if (!nextTask) break;
        nextTask.status = 'running';
        batch.runningCount += 1;
        await launchTask(batch, nextTask);
      }
      if (persistAfter && !batch.serverExited) {
        persistBatch(batch);
      }
    } finally {
      batch.draining = false;
      if (batch.drainRequested && !shared.closed && !batch.serverExited) {
        batch.drainRequested = false;
        await drainBatch(batch, { persistAfter: true });
      }
    }
  }

  async function startRunSet({ tasks, baseRef = 'HEAD', maxParallel, cwd, waitSec = 0, callerConversationId = null } = {}) {
    if (!Array.isArray(tasks) || tasks.length === 0) {
      return { status: 'error', error: 'tasks must be a non-empty array of explicit task definitions' };
    }

    const prefs = prefsStore.load();
    const ws = workspaceStore.getActiveState({ conversationId: callerConversationId });
    const targetCwd = cwd ? path.resolve(cwd) : ws.cwd;

    let repoRoot;
    let resolvedBaseRef;
    try {
      repoRoot = resolveGitRepoRoot(targetCwd);
      resolvedBaseRef = validateBaseRef(repoRoot, baseRef || 'HEAD');
    } catch (err) {
      return { status: 'error', error: err?.message || String(err) };
    }

    const normalizedTasks = [];
    for (let i = 0; i < tasks.length; i += 1) {
      const raw = tasks[i];
      const prompt = typeof raw?.prompt === 'string' ? raw.prompt.trim() : '';
      if (!prompt) {
        return { status: 'error', error: `Task at index ${i} is missing a non-empty prompt` };
      }
      const agent = (typeof raw.agent === 'string' && raw.agent.trim()) || prefs.agent;
      const explicitModel = typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : null;
      const model = explicitModel || prefs.modelsByAgent[agent] || null;
      // #128: per-task reasoning effort, scoped to the task session (never prefs, #28).
      const effort = typeof raw.effort === 'string' && raw.effort.trim() ? raw.effort.trim() : null;
      const mode = (typeof raw.mode === 'string' && raw.mode.trim()) || prefs.mode;
      const explicitTitle = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : null;
      const rawLabel = (typeof raw.label === 'string' && raw.label.trim()) || explicitTitle || prompt;
      const title = explicitTitle && explicitTitle.startsWith('swarm:')
        ? explicitTitle
        : `swarm:${i + 1} — ${clipLabel(rawLabel)}`;

      normalizedTasks.push({
        index: i,
        taskId: `task_${i + 1}`,
        title,
        prompt,
        agent,
        model,
        effort,
        mode,
        sessionId: null,
        turnId: null,
        branch: null,
        worktreePath: null,
        status: 'queued',
        terminal: false,
        summary: null,
        pendingPermission: null,
        error: null,
      });
    }

    const effectiveMaxParallel = clampMaxParallel(maxParallel);
    const batchId = randomUUID().replace(/-/g, '').slice(0, 12);
    const stateFile = batchFilePath(batchId);
    const now = Date.now();

    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });

    const batch = {
      batchId,
      repoRoot,
      baseRef: resolvedBaseRef,
      maxParallel: effectiveMaxParallel,
      stateFile,
      status: 'running',
      terminal: false,
      serverExited: false,
      resolved: false,
      seq: 0,
      lastPermissionSeq: 0,
      runningCount: 0,
      draining: false,
      drainRequested: false,
      createdAt: now,
      updatedAt: now,
      tasks: normalizedTasks,
      callerConversationId,
      donePromise,
      resolveDone,
    };

    batches.set(batchId, batch);
    persistBatch(batch);

    // Launch initial concurrent slots (up to maxParallel) before returning so the
    // caller immediately receives sessionId/branch/worktreePath for running slots.
    await drainBatch(batch, { persistAfter: true });

    const parsedWait = Number(waitSec);
    if (Number.isFinite(parsedWait) && parsedWait > 0 && !batch.terminal) {
      const clampedMs = Math.max(100, Math.min(300_000, parsedWait * 1000));
      let timer = null;
      try {
        await Promise.race([
          batch.donePromise,
          new Promise((resolve) => {
            timer = setTimeout(resolve, clampedMs);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    return buildBatchSnapshot(batch);
  }

  function getRunSetStatus(batchId) {
    const id = typeof batchId === 'string' ? batchId.trim() : '';
    if (!id) {
      return { status: 'error', error: 'batchId is required' };
    }
    const batch = batches.get(id);
    if (batch) {
      return buildBatchSnapshot(batch);
    }
    const diskPath = batchFilePath(id);
    if (existsSync(diskPath)) {
      try {
        const parsed = JSON.parse(readFileSync(diskPath, 'utf8'));
        const terminal = Boolean(parsed.terminal);
        return {
          ...parsed,
          terminal,
          stateFile: diskPath,
          ...(!terminal ? { waitCmd: buildWaitCmd(diskPath, { status: parsed.status, seq: parsed.seq }) } : {}),
        };
      } catch {
        // Fall through to not found
      }
    }
    return { status: 'error', batchId: id, error: `Run-Set not found: ${id}` };
  }

  function onTurnPermissionRequested(turn, permission) {
    const entry = turn?.turnId ? turnToTask.get(turn.turnId) : null;
    if (!entry) return;
    const { batch, task } = entry;
    if (batch.terminal || batch.serverExited || task.terminal) return;
    task.status = 'needs_permission';
    task.pendingPermission = {
      id: String(permission.id),
      title: String(permission.title || '').slice(0, 200),
      kind: String(permission.kind || 'other').slice(0, 80),
    };
    task.summary = buildTurnSummary({ ...turn, status: 'needs_permission', pendingPermission: permission });
    persistBatch(batch, { bumpPermissionSeq: true });
  }

  function onTurnPermissionResolved(turn, permissionId) {
    const entry = turn?.turnId ? turnToTask.get(turn.turnId) : null;
    if (!entry) return;
    const { batch, task } = entry;
    if (batch.terminal || batch.serverExited || task.terminal) return;
    if (task.pendingPermission?.id === permissionId || task.status === 'needs_permission') {
      task.pendingPermission = null;
      task.status = 'running';
      persistBatch(batch);
    }
  }

  function markServerExited() {
    for (const batch of batches.values()) {
      if (batch.terminal) continue;
      batch.serverExited = true;
      for (const task of batch.tasks) {
        if (!task.terminal) {
          task.status = 'server_exited';
          task.terminal = true;
          task.pendingPermission = null;
        }
      }
      persistBatch(batch);
    }
  }

  return {
    startRunSet,
    getRunSetStatus,
    onTurnPermissionRequested,
    onTurnPermissionResolved,
    markServerExited,
  };
}
