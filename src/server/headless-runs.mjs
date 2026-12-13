/**
 * #101: Atomic drop-directory bridge for headless `acp-run` sessions.
 *
 * `scripts/acp-run.mjs` runs as an independent process and MUST NOT write
 * directly to `sessions.json` (#15). Instead it atomically writes a per-run
 * JSON file under `<dataDir>/headless-runs/<runId>.json` (mode 0600).
 * The single-writer hub (`sessionStore.ingestHeadlessRuns`) ingests and
 * deletes those files on startup and before read/open/bootstrap operations.
 */
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';

export function headlessRunsDir(dataDir) {
  return path.join(dataDir, 'headless-runs');
}

export function makeHeadlessTitle(text) {
  const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return 'Headless run';
  return cleaned.length > 56 ? `${cleaned.slice(0, 55)}…` : cleaned;
}

/**
 * Atomically write a per-run drop record into `<dataDir>/headless-runs/`
 * with mode 0600. Returns the written file path and runId.
 */
export function writeHeadlessRunDrop(dataDir, record) {
  const dir = headlessRunsDir(dataDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const runId = record.runId || `run_${Date.now()}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;
  const payload = {
    version: 1,
    ...record,
    runId,
    source: 'headless',
  };
  const finalPath = path.join(dir, `${runId}.json`);
  const tmpPath = path.join(dir, `.${runId}.${process.pid}.tmp`);
  writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, finalPath);
  return { runId, filePath: finalPath, record: payload };
}

/**
 * Read-only lookup of a local `sess_*` session ID from `sessions.json` and
 * any uningested files in `<dataDir>/headless-runs/`.
 * Returns `{ localSessionId, acpSessionId, agentId, cwd, modelId }` or `null`.
 */
export function resolveLocalSessionReadOnly(dataDir, localSessionId) {
  const target = typeof localSessionId === 'string' ? localSessionId.trim() : '';
  if (!target || !dataDir) return null;

  let match = null;

  // 1. Check sessions.json (read-only)
  const indexPath = path.join(dataDir, 'sessions.json');
  try {
    if (existsSync(indexPath)) {
      const parsed = JSON.parse(readFileSync(indexPath, 'utf8'));
      const sessions = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
      const found = sessions.find((s) => s && s.sessionId === target);
      if (found) {
        match = {
          localSessionId: found.sessionId,
          acpSessionId: found.acpSessionId || null,
          agentId: found.agentId || null,
          cwd: found.cwd || null,
          modelId: found.modelId || null,
          updatedAt: Number(found.updatedAt) || 0,
        };
      }
    }
  } catch {
    // Ignore unreadable sessions.json
  }

  // 2. Check uningested headless-runs drop files (latest updatedAt wins)
  const dir = headlessRunsDir(dataDir);
  try {
    if (existsSync(dir)) {
      const files = readdirSync(dir)
        .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
        .sort();
      for (const name of files) {
        try {
          const rec = JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
          if (rec && rec.sessionId === target) {
            const ts = Number(rec.updatedAt) || 0;
            if (!match || ts >= match.updatedAt) {
              match = {
                localSessionId: rec.sessionId,
                acpSessionId: rec.acpSessionId || match?.acpSessionId || null,
                agentId: rec.agentId || match?.agentId || null,
                cwd: rec.cwd || match?.cwd || null,
                modelId: rec.modelId || match?.modelId || null,
                updatedAt: ts,
              };
            }
          }
        } catch {
          // Ignore malformed drop file
        }
      }
    }
  } catch {
    // Ignore unreadable drop dir
  }

  return match;
}

/**
 * #187: remove pending (not-yet-ingested) drops for one local session id.
 * Deleting a session must not leave a drop behind that a later ingest would
 * resurrect; returns how many files were removed.
 */
export function removeHeadlessDropsForSession(dataDir, sessionId) {
  const target = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!target || !dataDir) return 0;
  const dir = headlessRunsDir(dataDir);
  if (!existsSync(dir)) return 0;
  let removed = 0;
  let names = [];
  try {
    names = readdirSync(dir).filter((f) => f.endsWith('.json') && !f.startsWith('.'));
  } catch {
    return 0;
  }
  for (const name of names) {
    const filePath = path.join(dir, name);
    try {
      const rec = JSON.parse(readFileSync(filePath, 'utf8'));
      if (rec && rec.sessionId === target) {
        rmSync(filePath, { force: true });
        removed += 1;
      }
    } catch {
      // Ignore malformed drops here; ingest still cleans those up.
    }
  }
  return removed;
}

/**
 * List and read pending drop files from `<dataDir>/headless-runs/`.
 * Used exclusively by the single-writer `sessionStore.ingestHeadlessRuns()`.
 */
export function readPendingHeadlessDrops(dataDir) {
  const dir = headlessRunsDir(dataDir);
  if (!existsSync(dir)) return [];
  let entries;
  try {
    entries = readdirSync(dir)
      .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
      .sort();
  } catch {
    return [];
  }
  const results = [];
  for (const name of entries) {
    const filePath = path.join(dir, name);
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && typeof parsed.sessionId === 'string') {
        results.push({ filePath, record: parsed });
      } else {
        rmSync(filePath, { force: true });
      }
    } catch {
      // Remove corrupt/unreadable drop file so it doesn't stall future ingestion
      try {
        rmSync(filePath, { force: true });
      } catch {
        // Ignore
      }
    }
  }
  return results;
}
