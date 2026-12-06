// #79: client-side fuzzy ranking for the @ workspace file picker.

/** Gap count when `query` is a subsequence of `text`, or -1 when it is not. */
function gapScore(query: string, text: string): number {
  let at = 0;
  let first = -1;
  let last = -1;
  for (const ch of query) {
    const idx = text.indexOf(ch, at);
    if (idx < 0) return -1;
    if (first < 0) first = idx;
    last = idx;
    at = idx + 1;
  }
  return last - first + 1 - query.length;
}

/** Lower is better: exact, prefix, segment, substring, then subsequence (with a gap penalty). */
export function fuzzyScore(path: string, query: string): number {
  if (!query) return 0;
  const q = query.toLowerCase();
  const isDir = /\/$/.test(path);
  const text = isDir ? path.slice(0, -1) : path;
  const lower = text.toLowerCase();
  const base = lower.slice(lower.lastIndexOf('/') + 1);
  const penalty = isDir ? 1 : 0;
  if (base === q) return penalty;
  if (base.startsWith(q)) return 1 + penalty;
  if (lower.split('/').slice(0, -1).some((seg) => seg.startsWith(q))) return 2 + penalty;
  if (base.includes(q)) return 3 + penalty;
  if (lower.includes(q)) return 4 + penalty;
  const baseGap = gapScore(q, base);
  if (baseGap >= 0) return 5 + baseGap / 100 + penalty;
  const pathGap = gapScore(q, lower);
  if (pathGap >= 0) return 6 + pathGap / 100 + penalty;
  return Number.MAX_SAFE_INTEGER;
}

/** Re-ranks server candidates without mutating them; empty queries keep server order. */
export function rankFiles(files: string[], query: string): string[] {
  if (!query) return files.slice();
  return files
    .map((file, index) => ({ file, index, score: fuzzyScore(file, query) }))
    .sort(
      (a, b) =>
        a.score - b.score ||
        Number(/\/$/.test(a.file)) - Number(/\/$/.test(b.file)) ||
        a.file.length - b.file.length ||
        a.index - b.index,
    )
    .map((entry) => entry.file);
}
