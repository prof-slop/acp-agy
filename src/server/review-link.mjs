// #151: persisted provenance for a review tab. Keep the record small: ids,
// the captured snapshot identity, and a few counters used by the UI strip.
const MAX_ID = 160;
const MAX_TITLE = 120;
const MAX_BRANCH = 120;

function clean(value, max) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function count(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.min(Math.floor(n), 1_000_000_000) : 0;
}

/** Returns a bounded review-source record, or null when it lacks identity. */
export function sanitizeReviewSource(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const sourceSessionId = clean(raw.sourceSessionId, MAX_ID);
  const snapshotId = clean(raw.snapshotId, MAX_ID);
  if (!sourceSessionId || !snapshotId) return null;
  const capturedRaw = Number(raw.capturedAt);
  const capturedAt = Number.isFinite(capturedRaw) && capturedRaw > 0 ? Math.floor(capturedRaw) : Date.now();
  return {
    sourceSessionId,
    sourceTitle: clean(raw.sourceTitle, MAX_TITLE),
    snapshotId,
    capturedAt,
    branch: clean(raw.branch, MAX_BRANCH),
    files: count(raw.files),
    added: count(raw.added),
    removed: count(raw.removed),
    truncated: Boolean(raw.truncated),
  };
}
