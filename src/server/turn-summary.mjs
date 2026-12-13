// #98: one bounded completion summary shared by delegation.buildTurnResult (acp_delegate /
// acp_wait return values) and turn-journal (state files read by scripts/acp-wait.mjs).
// Answers "what changed, did anything fail, what was the final message?" without a
// 120K-char acp_read_session round trip.
export const MAX_EXCERPT_CHARS = 1500;
const MAX_FILES = 50;
const MAX_FAILURE_LABELS = 10;
const MAX_LABEL_CHARS = 120;
const MAX_PATH_CHARS = 1000;

function clip(value, max) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** #182: compact verification evidence, only when the turn recorded any. */
export function compactVerification(verification) {
  if (!verification) return undefined;
  if (verification === true) return { reported: true };
  if (typeof verification === 'string') return { reported: true, command: clip(verification, 200) };
  if (typeof verification === 'object') {
    const out = {};
    if (verification.reported !== undefined) out.reported = Boolean(verification.reported);
    const command = verification.command || verification.cmd;
    if (command) out.command = clip(command, 200);
    if (verification.status) out.status = clip(verification.status, 80);
    else if (verification.passed !== undefined) out.status = verification.passed ? 'passed' : 'failed';
    if (verification.passed !== undefined) out.passed = Boolean(verification.passed);
    if (Number.isInteger(verification.attempts)) out.attempts = verification.attempts;
    if (typeof verification.cleanGit === 'boolean' || verification.cleanGit === null) out.cleanGit = verification.cleanGit;
    if (typeof verification.durationMs === 'number') out.durationMs = verification.durationMs;
    if (typeof verification.exitCode === 'number') out.exitCode = verification.exitCode;
    if (typeof verification.at === 'number') out.at = verification.at;
    if (verification.error) out.error = clip(verification.error, 200);
    if (Object.keys(out).length === 0) out.reported = true;
    return out;
  }
  return { reported: Boolean(verification) };
}

/** Tail of the response (the conclusion lives at the end), hard-capped at maxChars. */
export function excerptTail(text, maxChars = MAX_EXCERPT_CHARS) {
  const s = String(text ?? '').trim();
  if (s.length <= maxChars) return s;
  return `…${s.slice(s.length - (maxChars - 1))}`;
}

export function buildTurnSummary(turn, { gitChangeset } = {}) {
  const files = Array.from(turn.touchedFiles?.values?.() || []);
  const filesTouched = files.slice(0, MAX_FILES).map((f) => ({
    path: String(f.path || '').slice(0, MAX_PATH_CHARS),
    added: Number(f.additions) || 0,
    removed: Number(f.deletions) || 0,
  }));
  const failed = Array.from(turn.tools?.values?.() || []).filter((t) => t?.status === 'failed');
  const summary = {
    filesTouched,
    ...(files.length > MAX_FILES ? { filesTouchedTruncated: files.length - MAX_FILES } : {}),
    ...(gitChangeset?.isGitRepo
      ? {
          gitChangeset: {
            branch: gitChangeset.branch ?? null,
            files: (gitChangeset.files || []).slice(0, MAX_FILES).map((f) => ({
              path: String(f.path || '').slice(0, MAX_PATH_CHARS),
              status: f.status || 'modified',
              added: Number(f.added) || 0,
              removed: Number(f.removed) || 0,
              untracked: Boolean(f.untracked),
              ...(f.binary ? { binary: true } : {}),
              ...(f.oldPath ? { oldPath: String(f.oldPath).slice(0, MAX_PATH_CHARS) } : {}),
            })),
            ...(gitChangeset.filesTruncated ? { filesTruncated: gitChangeset.filesTruncated } : {}),
            totalAdded: Number(gitChangeset.totalAdded) || 0,
            totalRemoved: Number(gitChangeset.totalRemoved) || 0,
          },
        }
      : {}),
    lastAssistantExcerpt: excerptTail(turn.responseText),
    toolFailures: {
      count: failed.length,
      labels: failed.slice(0, MAX_FAILURE_LABELS).map((t) => clip(t.title || t.toolKind || 'Tool call', MAX_LABEL_CHARS)),
    },
  };
  // #182: keep verification + transcript pointer compact when present; absent
  // values stay absent so the summary shape/length is unchanged for older turns.
  const verification = compactVerification(turn.verification);
  if (verification) summary.verification = verification;
  const transcriptFile = typeof turn.transcriptFile === 'string' && turn.transcriptFile
    ? turn.transcriptFile
    : typeof turn.transcriptPath === 'string' && turn.transcriptPath
      ? turn.transcriptPath
      : null;
  if (transcriptFile) summary.transcriptFile = transcriptFile.slice(0, MAX_PATH_CHARS);
  if (turn.status === 'needs_permission') {
    const p = turn.pendingPermission;
    if (p) {
      summary.pendingPermission = {
        id: String(p.id ?? ''),
        title: clip(p.title, 200),
        kind: clip(p.kind || 'other', 80),
        ...(p.detail ? { detail: clip(p.detail, 300) } : {}),
      };
    } else if (turn.headlessBlockedReason) {
      summary.pendingPermission = { blocked: clip(turn.headlessBlockedReason, 300) };
    }
  }
  return summary;
}
