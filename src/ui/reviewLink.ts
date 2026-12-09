// #151: provenance for a second-opinion tab opened from the Changes drawer.
// The snapshot id is derived from the diff the user actually reviewed, so a
// later re-fetch with different contents yields a different identity.
import type { GitChangeset, ReviewSourceLink } from './types';

function fnv1a(text: string, seed = 0x811c9dc5): string {
  let hash = seed >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** Stable, short identity for the captured change set (branch + files + patch). */
export function reviewSnapshotId(changeset: GitChangeset): string {
  const files = (changeset.files || [])
    .map((f) => `${f.status}:${f.oldPath || ''}:${f.path}:${f.added}:${f.removed}:${f.binary ? 'bin' : ''}`)
    .join('|');
  const body = `${changeset.branch || ''}\n${files}\n${changeset.truncated ? 'truncated' : ''}\n${changeset.patch || ''}`;
  return `${fnv1a(body)}${fnv1a(body, 0x9e3779b9)}`.slice(0, 12);
}

export function captureReviewSource(
  changeset: GitChangeset,
  sourceSessionId: string,
  sourceTitle?: string | null,
  now = Date.now(),
): ReviewSourceLink {
  return {
    sourceSessionId,
    sourceTitle: sourceTitle || null,
    snapshotId: reviewSnapshotId(changeset),
    capturedAt: now,
    branch: changeset.branch || null,
    files: changeset.files.length,
    added: changeset.totalAdded,
    removed: changeset.totalRemoved,
    truncated: Boolean(changeset.truncated),
  };
}

/** Compact one-line description used by the review-link strip. */
export function reviewSourceSummary(link: ReviewSourceLink): string {
  const parts: string[] = [];
  if (link.branch) parts.push(link.branch);
  if (typeof link.files === 'number') parts.push(`${link.files} file${link.files === 1 ? '' : 's'}`);
  if (link.added || link.removed) parts.push(`+${link.added || 0} -${link.removed || 0}`);
  parts.push(`snapshot ${link.snapshotId}`);
  return parts.join(' · ');
}
