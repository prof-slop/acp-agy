import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildTurnSummary } from './turn-summary.mjs';

const TERMINAL = new Set(['completed', 'cancelled', 'error', 'server_exited']);
const MAX_RESPONSE = 8000;

export function createTurnJournal(dataDir, { pid = process.pid, gcGraceMs = 10 * 60_000, now = Date.now } = {}) {
  const instanceId = `${pid}-${randomBytes(4).toString('hex')}`;
  const turnsDir = path.resolve(dataDir, 'turns');
  const instanceDir = path.join(turnsDir, instanceId);
  const sequences = new Map();
  const active = new Map();
  const terminalStates = new Map();

  function gc() {
    try {
      if (!existsSync(turnsDir)) return;
      for (const name of readdirSync(turnsDir)) {
        const dir = path.join(turnsDir, name);
        let st;
        try { st = statSync(dir); } catch { continue; }
        if (!st.isDirectory() || now() - st.mtimeMs < gcGraceMs) continue;
        const owner = Number(name.split('-')[0]);
        if (!Number.isInteger(owner) || owner <= 0 || owner === pid) continue;
        try { process.kill(owner, 0); continue; } catch (err) {
          if (err?.code !== 'ESRCH') continue;
        }
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
      }
    } catch { /* best effort */ }
  }
  gc();

  function write(turn, status, extra = {}, { forceTerminal = false } = {}) {
    if (terminalStates.has(turn.turnId)) return terminalStates.get(turn.turnId);
    mkdirSync(instanceDir, { recursive: true, mode: 0o700 });
    try { chmod(instanceDir, 0o700); } catch { /* permissions may be unsupported */ }
    const seq = (sequences.get(turn.turnId) || 0) + 1;
    sequences.set(turn.turnId, seq);
    const isTerminal = TERMINAL.has(status) || forceTerminal;
    const state = {
      pid, instanceId, sessionId: turn.sessionId, turnId: turn.turnId,
      seq, status, updatedAt: now(), ...(isTerminal ? { terminal: true } : {}), ...extra,
    };
    const file = path.join(instanceDir, `${turn.turnId}.json`);
    const temp = path.join(instanceDir, `.${turn.turnId}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
    writeFileSync(temp, `${JSON.stringify(state)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    renameSync(temp, file);
    if (isTerminal) {
      active.delete(turn.turnId);
      terminalStates.set(turn.turnId, state);
    }
    else active.set(turn.turnId, turn);
    turn.journalSeq = seq;
    turn.stateFile = file;
    return state;
  }

  function resultFor(turn, status = turn.status) {
    const touchedFiles = Array.from(turn.touchedFiles?.values?.() || []).map((f) => ({
      path: String(f.path || '').slice(0, 1000), additions: f.additions || 0, deletions: f.deletions || 0,
    }));
    const summary = buildTurnSummary({ ...turn, status });
    const transcriptFile = summary.transcriptFile
      || (typeof turn.transcriptFile === 'string' && turn.transcriptFile ? turn.transcriptFile.slice(0, 1000) : null)
      || (typeof turn.transcriptPath === 'string' && turn.transcriptPath ? turn.transcriptPath.slice(0, 1000) : null);
    return {
      status, sessionId: turn.sessionId, turnId: turn.turnId, touchedFiles,
      responseText: String(turn.responseText || '').slice(0, MAX_RESPONSE),
      summary,
      // #182: surface compact verification / transcript pointer at the top level
      // too so compact waiters can keep them without the raw responseText.
      ...(summary.verification ? { verification: summary.verification } : {}),
      ...(transcriptFile ? { transcriptFile } : {}),
      ...(turn.worktreePath ? { worktreePath: String(turn.worktreePath).slice(0, 1000) } : {}),
      ...(turn.worktreeBranch || turn.branch ? { branch: String(turn.worktreeBranch || turn.branch).slice(0, 200) } : {}),
      // #128: keep the resolved model/effort selection (and any warnings) in journaled results.
      ...(turn.modelId ? { model: String(turn.modelId).slice(0, 200) } : {}),
      ...(turn.effort ? { effort: String(turn.effort).slice(0, 80) } : {}),
      ...(turn.modelWarning ? { modelWarning: String(turn.modelWarning).slice(0, 500) } : {}),
      ...(turn.effortWarning ? { effortWarning: String(turn.effortWarning).slice(0, 500) } : {}),
      ...(turn.error ? { error: String(turn.error).slice(0, 2000) } : {}),
    };
  }

  function markServerExited() {
    for (const turn of Array.from(active.values())) write(turn, 'server_exited', { result: resultFor(turn, 'server_exited') });
  }

  return {
    instanceId,
    writeRunning: (turn) => write(turn, 'running'),
    writePermission: (turn, permission) => write(turn, 'needs_permission', {
      permission: { id: String(permission.id), title: String(permission.title || '').slice(0, 200), kind: String(permission.kind || 'other').slice(0, 80) },
      summary: buildTurnSummary({ ...turn, status: 'needs_permission', pendingPermission: permission }),
    }),
    writeTerminal: (turn, status) => write(turn, status, { result: resultFor(turn, status) }, { forceTerminal: true }),
    markServerExited,
    stateFile: (turnId) => path.join(instanceDir, `${turnId}.json`),
    currentSeq: (turnId) => sequences.get(turnId) || 0,
  };
}

function chmod(file, mode) { chmodSync(file, mode); }
