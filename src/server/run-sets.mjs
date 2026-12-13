// #25 Phase 2: Explicit parallel Run-Sets coordinator.
// Runs explicit task lists (no automatic splitting) in isolated git worktrees
// and dedicated agent processes (#102), capped at 3 concurrent slots with an
// atomic per-batch JSON state file for zero-token waiting via scripts/acp-wait.mjs.
import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPathWithinRoots } from './fs-terminal.mjs';
import { buildTurnSummary } from './turn-summary.mjs';
import { isSamePath, resolveGitRepoRoot, validateBaseRef } from './worktrees.mjs';

export const MAX_RUN_SET_PARALLEL = 3;
const MAX_RECENT_RUN_SETS = 12;

// #151: a test/verification command the agent actually reported running. The
// inbox only surfaces outcomes that exist in the transcript; absence is never
// treated as a pass.
const VERIFICATION_COMMAND_RE =
  /(?:^|[\s;&|(])(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|check|lint|typecheck|build|verify|ci)\b|(?:npx\s+)?(?:jest|vitest|mocha|pytest|playwright|tsc|eslint)\b|(?:go\s+test|cargo\s+(?:test|check)|make\s+(?:test|check)|mvn\s+test|gradle\s+test)\b)/i;

function clipText(value, max = 160) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function toolCommandText(item) {
  const raw = item?.rawInput;
  const command =
    typeof raw?.command === 'string'
      ? raw.command
      : typeof raw?.cmd === 'string'
        ? raw.cmd
        : typeof raw?.script === 'string'
          ? raw.script
          : '';
  if (command.trim()) return command.trim();
  return typeof item?.title === 'string' ? item.title.trim() : '';
}

export function isVerificationCommand(text) {
  return VERIFICATION_COMMAND_RE.test(String(text || ''));
}

function normalizeVerification(v) {
  if (!v || typeof v !== 'object') return null;
  if (typeof v.reported === 'boolean') return v;
  if (typeof v.passed === 'boolean') {
    return {
      ...v,
      reported: true,
      status: v.passed ? 'passed' : 'failed',
      command: v.command || null,
    };
  }
  return v;
}

function verificationStatus(item) {
  const value = String(item.status || '').toLowerCase();
  if (value === 'failed' || value === 'error') return 'failed';
  if (value === 'in_progress' || value === 'running' || value === 'pending') return 'running';
  // ACP's generic completion status says the tool finished. An exit code
  // supplies the actual outcome of the recorded verification command.
  const exitCode = String(item.output || '').match(/(?:^|\n)\s*(?:process\s+)?exit(?:ed with)? code\s*:?\s*(-?\d+)\b/i)?.[1];
  if (exitCode !== undefined) return Number(exitCode) === 0 ? 'passed' : 'failed';
  return 'unknown';
}

/** Latest reported test/verification tool call, or null when none was recorded. */
export function deriveVerificationFromTranscript(items = []) {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item || item.kind !== 'tool') continue;
    const command = toolCommandText(item);
    if (!command || (!isVerificationCommand(command) && !isVerificationCommand(item.title))) continue;
    return {
      reported: true,
      command: clipText(command),
      status: verificationStatus(item),
      ...(typeof item.ts === 'number' ? { at: item.ts } : {}),
    };
  }
  return null;
}

function normalized(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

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
    sessionStore,
    turnJournal,
    dataDir,
    activeTurns,
    shared,
  } = ctx;

  const pid = process.pid;
  const batches = new Map(); // batchId -> batch
  const turnToTask = new Map(); // turnId -> { batch, task }
  const validBatchId = (id) => /^[a-zA-Z0-9_-]{1,128}$/.test(id);
  const tombstonePath = (id) => path.join(path.dirname(journalDirFor()), 'deleted-batches', id);
  const isDeletedBatch = (id) => existsSync(tombstonePath(typeof id === 'string' ? id : id.batchId));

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
      ...(t.verification ? { verification: t.verification } : {}),
      ...(t.verificationWarning ? { verificationWarning: t.verificationWarning } : {}),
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
      ...(batch.deleted ? { deleted: true } : {}),
      tasks: batch.tasks.map(serializeTask),
    };
    if (!batch.terminal) {
      base.waitCmd = buildWaitCmd(batch.stateFile, { status: batch.status, seq: batch.seq });
    }
    return base;
  }

  function persistBatch(batch, { bumpPermissionSeq = false } = {}) {
    // #187: a late persist (turn completion, permission callback, close) must
    // never recreate a deleted batch file.
    if (isDeletedBatch(batch)) return null;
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
      ...(batch.callerConversationId ? { callerConversationId: batch.callerConversationId } : {}),
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
      tasks: batch.tasks.map(serializeTask),
    };

    const tmp = path.join(dir, `.batch_${batch.batchId}.${pid}.${randomBytes(6).toString('hex')}.tmp`);
    writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(tmp, batch.stateFile);
    if (isDeletedBatch(batch)) {
      rmSync(batch.stateFile, { force: true });
      return null;
    }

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
    // #187: a turn finishing after its Run-Set was deleted must not persist,
    // drain queued tasks, or touch the (already removed) batch.
    if (batch.serverExited || isDeletedBatch(batch) || task.terminal) return;

    batch.runningCount = Math.max(0, batch.runningCount - 1);
    task.status = result?.status || 'error';
    task.terminal = true;
    task.model = result?.model ?? task.model;
    task.effort = result?.effort ?? task.effort;
    if (result?.modelWarning) task.modelWarning = result.modelWarning;
    if (result?.effortWarning) task.effortWarning = result.effortWarning;
    task.summary = result?.summary || null;
    if (result?.verification) task.verification = normalizeVerification(result.verification);
    if (result?.verificationWarning) task.verificationWarning = result.verificationWarning;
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
        verifyCmd: task.verifyCmd || undefined,
        maxRetries: task.maxRetries ?? 0,
        requireCleanGit: Boolean(task.requireCleanGit),
        callerConversationId: batch.callerConversationId || null,
      });

      if (isDeletedBatch(batch)) {
        if (res?.sessionId) {
          if (batch.deletedDeleteSessions === false) await ctx.cancelTurn(res.sessionId, res.turnId);
          else if (sessionStore.get(res.sessionId)) await deleteChildSession(res.sessionId);
        }
        return;
      }
      if (batch.serverExited) return;

      task.sessionId = res.sessionId || null;
      task.turnId = res.turnId || null;
      task.branch = res.branch || null;
      task.worktreePath = res.worktreePath || null;
      task.model = res.model ?? task.model;
      task.effort = res.effort ?? task.effort;
      if (res.verification) task.verification = normalizeVerification(res.verification);
      if (res.verificationWarning) task.verificationWarning = res.verificationWarning;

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
      if (batch.serverExited || isDeletedBatch(batch)) return;
      finishTask(batch, task, { status: 'error', error: err?.message || String(err) });
    }
  }

  async function drainBatch(batch, { persistAfter = false } = {}) {
    // #187: a deleted Run-Set must never launch queued tasks.
    if (isDeletedBatch(batch)) return;
    if (batch.draining) {
      batch.drainRequested = true;
      return;
    }
    batch.draining = true;
    try {
      while (!shared.closed && !batch.serverExited && !isDeletedBatch(batch) && batch.runningCount < batch.maxParallel) {
        const nextTask = batch.tasks.find((t) => !t.terminal && t.status === 'queued');
        if (!nextTask) break;
        nextTask.status = 'running';
        batch.runningCount += 1;
        await launchTask(batch, nextTask);
      }
      if (persistAfter && !batch.serverExited && !isDeletedBatch(batch)) {
        persistBatch(batch);
      }
    } finally {
      batch.draining = false;
      if (batch.drainRequested && !shared.closed && !batch.serverExited && !isDeletedBatch(batch)) {
        batch.drainRequested = false;
        await drainBatch(batch, { persistAfter: true });
      }
    }
  }

  async function startRunSet({
    tasks,
    baseRef = 'HEAD',
    maxParallel,
    cwd,
    waitSec = 0,
    callerConversationId = null,
    verifyCmd = null,
    maxRetries = 0,
    requireCleanGit = false,
  } = {}) {
    // #183: batch-level verification defaults (per-task values win below).
    const batchVerifyCmd = typeof verifyCmd === 'string' && verifyCmd.trim() ? verifyCmd.trim() : null;
    const batchMaxRetriesRaw = Number(maxRetries);
    const batchMaxRetries = Number.isFinite(batchMaxRetriesRaw)
      ? Math.min(3, Math.max(0, Math.floor(batchMaxRetriesRaw)))
      : 0;
    const batchRequireCleanGit = Boolean(requireCleanGit);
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
      // #183: per-task verification wins over batch-level defaults.
      const taskVerifyCmd =
        typeof raw.verifyCmd === 'string' && raw.verifyCmd.trim() ? raw.verifyCmd.trim() : batchVerifyCmd;
      const taskMaxRetriesRaw = raw.maxRetries !== undefined && raw.maxRetries !== null ? Number(raw.maxRetries) : batchMaxRetries;
      const taskMaxRetries = Number.isFinite(taskMaxRetriesRaw)
        ? Math.min(3, Math.max(0, Math.floor(taskMaxRetriesRaw)))
        : 0;
      const taskRequireCleanGit =
        raw.requireCleanGit !== undefined && raw.requireCleanGit !== null
          ? Boolean(raw.requireCleanGit)
          : batchRequireCleanGit;
      const explicitTaskMode = typeof raw.mode === 'string' && raw.mode.trim() ? raw.mode.trim() : null;
      // Worktree tasks with verification default to auto (writes are fenced);
      // otherwise preserve the existing prefs.mode inheritance for Run-Sets.
      const mode =
        explicitTaskMode ||
        (taskVerifyCmd || taskRequireCleanGit ? 'auto' : prefs.mode);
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
        verifyCmd: taskVerifyCmd,
        maxRetries: taskMaxRetries,
        requireCleanGit: taskRequireCleanGit,
        verification: null,
        verificationWarning: null,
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
    if (!validBatchId(id)) {
      return { status: 'error', error: 'Invalid batchId' };
    }
    if (isDeletedBatch(id)) {
      return { status: 'error', batchId: id, error: `Run-Set not found: ${id}` };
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

  function taskVerification(task) {
    if (!task?.sessionId || typeof sessionStore?.readTranscript !== 'function') return null;
    try {
      return deriveVerificationFromTranscript(sessionStore.readTranscript(task.sessionId));
    } catch {
      return null;
    }
  }

  function batchConversationId(batch) {
    const direct = normalized(batch?.callerConversationId);
    if (direct) return direct;
    for (const task of batch?.tasks || []) {
      const session = task?.sessionId && typeof sessionStore?.get === 'function'
        ? sessionStore.get(task.sessionId)
        : null;
      const inferred = normalized(session?.conversationId);
      if (inferred) return inferred;
    }
    return null;
  }

  function listFromDisk({ includeDeleted = false } = {}) {
    const root = path.join(path.resolve(dataDir || prefsStore?.dataDir || process.cwd()), 'turn-journal');
    if (!existsSync(root)) return [];
    const out = [];
    let dirs = [];
    try {
      dirs = readdirSync(root, { withFileTypes: true });
    } catch {
      return out;
    }
    for (const dirEntry of dirs) {
      if (!dirEntry.isDirectory() || !/^\d+$/.test(dirEntry.name)) continue;
      const dir = path.join(root, dirEntry.name);
      let files = [];
      try {
        files = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of files) {
        if (!name.startsWith('batch_') || !name.endsWith('.json')) continue;
        const file = path.join(dir, name);
        try {
          const parsed = JSON.parse(readFileSync(file, 'utf8'));
          if (!parsed || typeof parsed !== 'object' || typeof parsed.batchId !== 'string' || !Array.isArray(parsed.tasks)) continue;
          // #187: never surface a tombstoned batch, even if a stray file remains.
          if (!validBatchId(parsed.batchId) || name !== `batch_${parsed.batchId}.json`) continue;
          if (!includeDeleted && isDeletedBatch(parsed.batchId)) continue;
          out.push({ ...parsed, repoRoot: normalized(parsed.repoRoot) || normalized(parsed.cwd), stateFile: file });
        } catch {
          // Ignore a batch file another process is replacing.
        }
      }
    }
    return out;
  }

  function inWorkspace(batch, workspaceRoots) {
    const repoRoot = normalized(batch.repoRoot) || normalized(batch.cwd);
    if (!repoRoot || workspaceRoots.length === 0) return false;
    return workspaceRoots.some((root) => isSamePath(repoRoot, root) || isPathWithinRoots(repoRoot, [root]));
  }

  /**
   * #151: bounded read-only Run-Set inbox for the History popover.
   * Scoped by the resolved workspace and (when known) Antigravity conversation,
   * and includes isolated worktree sessions whose parent run-set belongs to this workspace.
   */
  function listRunSets({ workspace = null, conversationId = null } = {}) {
    const workspaceRoots = Array.from(
      new Set(
        [workspace?.cwd, ...(workspace?.workspacePaths || [])]
          .map(normalized)
          .filter(Boolean),
      ),
    );
    const scopeConversationId = normalized(conversationId);
    const seen = new Set();
    const candidates = [];
    for (const batch of batches.values()) {
      if (isDeletedBatch(batch)) continue;
      seen.add(batch.batchId);
      candidates.push({ batch, snapshot: buildBatchSnapshot(batch) });
    }
    for (const snapshot of listFromDisk()) {
      if (seen.has(snapshot.batchId)) continue;
      seen.add(snapshot.batchId);
      const terminal = Boolean(snapshot.terminal);
      candidates.push({
        batch: snapshot,
        snapshot: {
          ...snapshot,
          terminal,
          ...(!terminal ? { waitCmd: buildWaitCmd(snapshot.stateFile, { status: snapshot.status, seq: snapshot.seq }) } : {}),
        },
      });
    }

    let recent = 0;
    const runSets = candidates
      .filter(({ batch }) => inWorkspace(batch, workspaceRoots))
      .filter(({ batch }) => {
        if (!scopeConversationId) return true;
        const batchConversation = batchConversationId(batch);
        // Unscoped run-sets (CLI / global) are workspace activity, never another pane's conversation.
        return batchConversation === null || batchConversation === scopeConversationId;
      })
      .sort((a, b) => (b.snapshot.updatedAt || 0) - (a.snapshot.updatedAt || 0) ||
        String(a.snapshot.batchId).localeCompare(String(b.snapshot.batchId)))
      .filter(({ snapshot }) => !snapshot.terminal || recent++ < MAX_RECENT_RUN_SETS)
      .map(({ batch, snapshot }) => ({
        ...snapshot,
        repoRoot: normalized(batch.repoRoot) || normalized(batch.cwd),
        callerConversationId: batchConversationId(batch),
        tasks: (snapshot.tasks || []).map((task) => ({
          ...task,
          verification: normalizeVerification(task.verification) || taskVerification(task),
        })),
      }));

    return { runSets };
  }

  function onTurnPermissionRequested(turn, permission) {
    const entry = turn?.turnId ? turnToTask.get(turn.turnId) : null;
    if (!entry) return;
    const { batch, task } = entry;
    if (batch.terminal || batch.serverExited || isDeletedBatch(batch) || task.terminal) return;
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
    if (batch.terminal || batch.serverExited || isDeletedBatch(batch) || task.terminal) return;
    if (task.pendingPermission?.id === permissionId || task.status === 'needs_permission') {
      task.pendingPermission = null;
      task.status = 'running';
      persistBatch(batch);
    }
  }

  async function deleteChildSession(sessionId) {
    if (sessionStore.get(sessionId)?.worktreePath) ctx.preserveWorktree?.(sessionId);
    return ctx.deleteSession(sessionId);
  }

  async function deleteRunSet(batchId, { deleteSessions = true, finishedOnly = false } = {}) {
    const id = typeof batchId === 'string' ? batchId.trim() : '';
    if (!validBatchId(id)) {
      return { ok: false, status: 'error', batchId: id, error: 'Invalid batchId', deletedSessionIds: [] };
    }
    const alreadyDeleted = isDeletedBatch(id);
    const batch = batches.get(id);
    const diskSnapshots = listFromDisk({ includeDeleted: true }).filter((snapshot) => snapshot.batchId === id);
    const ownedSessions = sessionStore.list().filter((session) => session.batchId === id);
    const childSessionIds = new Set(ownedSessions.map((session) => session.sessionId));
    for (const { tasks } of [...diskSnapshots, ...(batch ? [batch] : [])]) {
      for (const task of tasks) {
        const sid = normalized(task?.sessionId);
        if (sid && !sessionStore.get(sid)) childSessionIds.add(sid);
      }
    }

    if (finishedOnly && !alreadyDeleted) {
      const snapshots = batch ? [batch] : diskSnapshots;
      const eligible = snapshots.length && snapshots.every((snapshot) =>
        snapshot.terminal === true &&
        snapshot.tasks.every((task) => task && !task.pendingPermission &&
          !['running', 'queued', 'pending', 'needs_permission', 'needs_approval', 'blocked'].includes(task.status)),
      ) && ownedSessions.every((session) => !ctx.isSessionBusy(session));
      if (!eligible) return { ok: false, batchId: id, reason: 'not_finished_run_set' };
    }

    const found = Boolean(batch || diskSnapshots.length > 0 || childSessionIds.size > 0);
    if (!found && !alreadyDeleted) {
      return { ok: false, status: 'error', batchId: id, error: `Run-Set not found: ${id}`, deletedSessionIds: [] };
    }

    // Publish the durable tombstone before cancelling work or unlinking snapshots.
    const marker = tombstonePath(id);
    mkdirSync(path.dirname(marker), { recursive: true, mode: 0o700 });
    writeFileSync(marker, '', { flag: 'a', mode: 0o600 });
    if (batch) {
      batch.deleted = true;
      batch.deletedDeleteSessions = deleteSessions !== false;
      for (const task of batch.tasks || []) {
        if (task.turnId) turnToTask.delete(task.turnId);
        if (!task.terminal) {
          task.status = 'cancelled';
          task.terminal = true;
          task.pendingPermission = null;
        }
      }
      batch.status = 'cancelled';
      batch.terminal = true;
      batch.runningCount = 0;
      batch.drainRequested = false;
    }
    const failedFiles = [];
    const stateFiles = new Set(diskSnapshots.map((snapshot) => snapshot.stateFile));
    stateFiles.add(batchFilePath(id));
    for (const file of stateFiles) {
      try {
        rmSync(file, { force: true });
      } catch {
        failedFiles.push(file);
      }
    }
    batches.delete(id);
    if (batch && !batch.resolved && typeof batch.resolveDone === 'function') {
      batch.resolved = true;
      try {
        batch.resolveDone(buildBatchSnapshot(batch));
      } catch {
        // A waiter resolving must never fail deletion.
      }
    }

    const childResults = await Promise.allSettled([...childSessionIds].map(async (sid) => {
      if (deleteSessions) {
        if (sessionStore.get(sid) || activeTurns.has(sid)) await deleteChildSession(sid);
        return sessionStore.get(sid) ? null : sid;
      }
      const turn = activeTurns.get(sid);
      if (turn) await ctx.cancelTurn(sid, turn.turnId);
      return null;
    }));
    const deletedSessionIds = childResults.flatMap((result) =>
      result.status === 'fulfilled' && result.value ? [result.value] : [],
    );
    const cleanupFailed = childResults.some((result) =>
      result.status === 'rejected' || (deleteSessions && !result.value),
    );

    try {
      ctx.eventBus?.push?.('runset/deleted', { batchId: id, deletedSessionIds });
    } catch {
      // Broadcasting is best-effort; the return value carries the result.
    }

    return {
      ok: true,
      batchId: id,
      deleted: true,
      deletedSessionIds,
      ...(failedFiles.length || cleanupFailed ? { warning: 'Some Run-Set files or child sessions could not be cleaned up.' } : {}),
      ...(deleteSessions === false ? { sessionsKept: true } : {}),
    };
  }

  function markServerExited() {
    for (const batch of batches.values()) {
      if (batch.terminal || isDeletedBatch(batch)) continue;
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
    listRunSets,
    deleteRunSet,
    onTurnPermissionRequested,
    onTurnPermissionResolved,
    markServerExited,
  };
}
