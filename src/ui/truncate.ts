// Rendering caps for large tool diffs/output (#19).
export const MAX_DIFF_LINES = 200;
export const MAX_OUTPUT_CHARS = 20_000;

export function capLines<T>(lines: T[], max: number = MAX_DIFF_LINES): { shown: T[]; hidden: number } {
  if (lines.length <= max) return { shown: lines, hidden: 0 };
  return { shown: lines.slice(0, max), hidden: lines.length - max };
}

export function capText(
  text: string,
  maxChars: number = MAX_OUTPUT_CHARS,
): { shown: string; hiddenLines: number; truncated: boolean } {
  if (text.length <= maxChars) return { shown: text, hiddenLines: 0, truncated: false };
  const nl = text.lastIndexOf('\n', maxChars);
  const cut = nl > 0 ? nl : maxChars;
  const rest = text.slice(cut);
  const restLines = rest.split('\n').length;
  return { shown: text.slice(0, cut), hiddenLines: nl > 0 ? restLines - 1 : restLines, truncated: true };
}

export function moreLines(n: number): string {
  return `${n} more ${n === 1 ? 'line' : 'lines'}`;
}

/** #140: split a long chip label so CSS can ellipsize the head and keep the tail. */
export function splitChipName(name: string, tailLen = 6): { head: string; tail: string } {
  const s = String(name || '');
  if (s.length <= tailLen * 2) return { head: s, tail: '' };
  return { head: s.slice(0, -tailLen), tail: s.slice(-tailLen) };
}
