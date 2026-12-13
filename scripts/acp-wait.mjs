#!/usr/bin/env node
import { watch, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shellQuote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;

const TERMINAL_STATUSES = new Set(['completed', 'cancelled', 'error', 'server_exited']);
const BATCH_TERMINAL_STATUSES = new Set(['completed', 'partial_error', 'cancelled', 'error', 'server_exited']);
const isBatchState = (s) => Boolean(s && typeof s.batchId === 'string' && s.batchId.length > 0);
// #69: a forced-terminal state (e.g. headless-blocked needs_permission) carries
// `terminal: true` and must be treated as final even though its status is not
// one of the terminal statuses.
const isTerminalState = (s) =>
  s?.terminal === true || (isBatchState(s) ? BATCH_TERMINAL_STATUSES.has(s?.status) : TERMINAL_STATUSES.has(s?.status));

/** #182: strip raw response text (any nesting/task) for compact printed output. */
export function compactWaitState(state) {
  if (!state || typeof state !== 'object') return state;
  const clone = (value) => {
    if (Array.isArray(value)) return value.map(clone);
    if (value && typeof value === 'object') {
      const out = {};
      for (const [key, val] of Object.entries(value)) {
        if (key === 'responseText' || key === 'partialOutput' || key === 'outputTail') continue;
        out[key] = clone(val);
      }
      return out;
    }
    return value;
  };
  const out = clone(state);
  if (out.verification === undefined) {
    const verification = out.summary?.verification ?? out.result?.verification;
    if (verification !== undefined) out.verification = verification;
  }
  return out;
}

export function parseWaitArgs(argv) {
  const out = { file: null, afterSeq: 0, timeoutSec: 0, pollMs: 2000, compact: false, waitThroughPermissions: false };
  const valueOptions = ['--file', '--state-file', '--batch-file', '--after-seq', '--timeout', '--poll-ms'];
  const flagOptions = ['--compact', '--wait-through-permissions', '--wait-through-permission'];
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (flagOptions.includes(key)) {
      if (key === '--compact') out.compact = true;
      else out.waitThroughPermissions = true;
      continue;
    }
    if (!valueOptions.includes(key)) {
      throw new Error(`Unknown option: ${key}`);
    }
    const value = argv[++i];
    if (value === undefined) throw new Error(`Missing value for ${key}`);
    if (key === '--file' || key === '--state-file' || key === '--batch-file') out.file = value;
    else if (key === '--after-seq') out.afterSeq = Number(value);
    else if (key === '--timeout') out.timeoutSec = Number(value);
    else out.pollMs = Number(value);
  }
  if (!out.file) throw new Error('--file is required');
  if (!Number.isFinite(out.afterSeq) || out.afterSeq < 0) throw new Error('--after-seq must be a non-negative number');
  if (!Number.isFinite(out.timeoutSec) || out.timeoutSec < 0) throw new Error('--timeout must be a non-negative number');
  if (!Number.isFinite(out.pollMs) || out.pollMs < 10) throw new Error('--poll-ms must be at least 10');
  out.file = path.resolve(out.file);
  return out;
}

export function waitForTurnState({ file, afterSeq = 0, timeoutSec = 0, pollMs = 2000, compact = false, waitThroughPermissions = false, waitThroughPermission = false, read = readFileSync, watchFn = watch, kill = process.kill, now = Date.now } = {}) {
  const waitThrough = Boolean(waitThroughPermissions || waitThroughPermission);
  return new Promise((resolve) => {
    const started = now();
    let watcher;
    let timer;
    let timeoutTimer;
    let done = false;
    let lastState = null;
    const finish = (state, code) => {
      if (done) return;
      done = true;
      watcher?.close();
      clearInterval(timer);
      if (timeoutTimer) clearTimeout(timeoutTimer);
      resolve({ state: compact ? compactWaitState(state) : state, code });
    };
    const finishTerminal = (s) => {
      if (isBatchState(s)) {
        const code = s.status === 'completed' || s.status === 'partial_error' ? 0 : 1;
        finish({ ...s, stateFile: file }, code);
        return;
      }
      finish(
        { ...(s.result || s), pid: s.pid, instanceId: s.instanceId, sessionId: s.sessionId, turnId: s.turnId, seq: s.seq, status: s.status },
        s.status === 'completed' ? 0 : 1,
      );
    };
    const finishDeadPid = (s) => {
      if (isBatchState(s)) {
        finish({ batchId: s.batchId, status: 'server_exited', reason: 'process_exited', pid: Number(s.pid), instanceId: s.instanceId, seq: s.seq, tasks: s.tasks || [] }, 1);
        return;
      }
      finish({ status: 'server_exited', reason: 'process_exited', pid: Number(s.pid), instanceId: s.instanceId, sessionId: s.sessionId, turnId: s.turnId, seq: s.seq }, 1);
    };
    const timeoutCode = () => (isBatchState(lastState) ? 1 : 124);
    const check = (checkLiveness = false) => {
      try {
        lastState = JSON.parse(read(file, 'utf8'));
      } catch {
        if (timeoutSec > 0 && now() - started >= timeoutSec * 1000) {
          finish({ status: 'timeout', currentStatus: lastState?.status || 'unknown' }, timeoutCode());
        }
        return;
      }
      const s = lastState;
      // Terminal check must come first so a forced-terminal needs_permission state
      // exits 1 instead of re-emitting a dead waitCmd (#69).
      if (isTerminalState(s)) {
        finishTerminal(s);
        return;
      }
      const permissionSeq = Number(s.lastPermissionSeq ?? s.seq);
      // #182: --wait-through-permissions keeps waiting silently through a
      // non-terminal needs_permission (terminal check above already ran, so
      // !isTerminalState(s) holds here) until resolution, timeout, or exit.
      // Without the flag the exit-2 behaviour below is unchanged.
      if (s.status === 'needs_permission' && permissionSeq > afterSeq && !waitThrough) {
        const script = fileURLToPath(import.meta.url);
        const waitCmd = `node ${shellQuote(script)} --file ${shellQuote(file)} --after-seq ${s.seq}`;
        if (isBatchState(s)) {
          const pendingPermissions = (s.tasks || [])
            .filter((t) => t.status === 'needs_permission' && t.pendingPermission)
            .map((t) => ({
              index: t.index,
              taskId: t.taskId,
              sessionId: t.sessionId,
              turnId: t.turnId,
              permission: t.pendingPermission,
            }));
          finish({ ...s, afterSeq: s.seq, stateFile: file, waitCmd, pendingPermissions }, 2);
          return;
        }
        finish({ status: s.status, seq: s.seq, pid: s.pid, instanceId: s.instanceId, sessionId: s.sessionId, turnId: s.turnId, stateFile: file, waitCmd, permission: s.permission, summary: s.summary }, 2);
        return;
      }
      if (checkLiveness && Number.isInteger(Number(s.pid))) {
        try { kill(Number(s.pid), 0); } catch (err) {
          if (err?.code === 'ESRCH') {
            // One final read closes the race with a terminal rename immediately before exit.
            try { lastState = JSON.parse(read(file, 'utf8')); } catch {
              // The PID is confirmed dead: an unreadable vanished state file must
              // finish the waiter instead of hanging it forever (#69).
              finishDeadPid(s);
              return;
            }
            if (isTerminalState(lastState)) {
              finishTerminal(lastState);
              return;
            }
            finishDeadPid(lastState);
          }
        }
      }
      if (timeoutSec > 0 && now() - started >= timeoutSec * 1000) {
        finish({ ...(lastState || {}), status: 'timeout', currentStatus: lastState?.status || 'unknown' }, timeoutCode());
      }
    };
    try {
      // Must attach to the directory before the first read to catch atomic rename swaps.
      watcher = watchFn(path.dirname(file), () => check(false));
      watcher.on?.('error', () => {});
    } catch { /* polling still handles file creation */ }
    check(false);
    if (done) return;
    timer = setInterval(() => check(true), pollMs);
    if (timeoutSec > 0) timeoutTimer = setTimeout(() => check(false), timeoutSec * 1000);
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  try {
    const args = parseWaitArgs(process.argv.slice(2));
    const { state, code } = await waitForTurnState({
      file: args.file, afterSeq: args.afterSeq, timeoutSec: args.timeoutSec, pollMs: args.pollMs,
      compact: args.compact, waitThroughPermissions: args.waitThroughPermissions,
    });
    process.stdout.write(`${JSON.stringify(state)}\n`);
    process.exitCode = code;
  } catch (err) {
    process.stderr.write(`${err?.message || String(err)}\n`);
    // 64 (EX_USAGE): CLI argument errors must not collide with exit code 2,
    // which is reserved for needs_permission (#69).
    process.exitCode = 64;
  }
}
