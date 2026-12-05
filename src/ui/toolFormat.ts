// Presentation helpers for tool rows and per-turn attribution (#45).

export type ToolKindName = 'read' | 'edit' | 'execute' | 'search' | 'fetch' | 'other';

const GLYPHS: Record<ToolKindName, string> = {
  read: '▤',
  edit: '✎',
  execute: '›_',
  search: '⌕',
  fetch: '⇣',
  other: '◇',
};

/** Normalizes an ACP tool kind to one of the glyph buckets. */
export function normalizeToolKind(kind?: string | null): ToolKindName {
  const k = String(kind || '').toLowerCase();
  if (k === 'read' || k === 'edit' || k === 'execute' || k === 'search' || k === 'fetch') return k;
  if (k === 'delete' || k === 'move') return 'edit';
  return 'other';
}

export function toolKindGlyph(kind?: string | null): string {
  return GLYPHS[normalizeToolKind(kind)];
}

/** Collapses the middle of a string so both ends stay visible: `src/…/deep/dir`. */
export function middleEllipsize(text: string, max = 32): string {
  if (max < 5 || text.length <= max) return text;
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  const tail = Math.floor(keep / 2);
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

export interface SplitPath {
  dir: string; // includes trailing slash, may be ''
  base: string;
}

export function splitPath(filePath: string, maxDir = 28): SplitPath {
  // A trailing slash marks a directory token (`src/ui/`): keep it on the basename (#48).
  const trailing = filePath.length > 1 && filePath.endsWith('/') ? '/' : '';
  const body = trailing ? filePath.slice(0, -1) : filePath;
  const idx = body.lastIndexOf('/');
  if (idx < 0) return { dir: '', base: filePath };
  const base = `${body.slice(idx + 1)}${trailing}`;
  const dir = body.slice(0, idx);
  if (!dir) return { dir: '/', base };
  return { dir: `${middleEllipsize(dir, maxDir)}/`, base };
}

/** Character ranges covered by double-quoted spans (search patterns, commands). */
function quotedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const re = /"[^"]*"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) ranges.push([m.index, m.index + m[0].length]);
  return ranges;
}

export interface TitleParts {
  pre: string;
  path: SplitPath | null;
  post: string;
}

/**
 * Finds the file path inside a tool title (e.g. `Read src/ui/App.tsx`) so it can be styled.
 * A token qualifies when it matches a known file (full path or basename) or looks like a path.
 */
export function splitToolTitle(title: string, files: string[] = []): TitleParts {
  const tokens = title.split(/(\s+)/);
  const bases = new Set(files.map((f) => f.slice(f.lastIndexOf('/') + 1)));
  const quoted = quotedRanges(title);
  let offset = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    const raw = tokens[i];
    const start = offset;
    offset += raw.length;
    if (!raw || /^\s+$/.test(raw)) continue;
    // Tokens inside a quoted pattern (`Search "src/ui x"`) are never paths (#48).
    if (quoted.some(([a, b]) => start >= a && start < b)) continue;
    const token = raw.replace(/^[`'"(]+|[`'"),:;]+$/g, '');
    if (!token) continue;
    const base = token.slice(token.lastIndexOf('/') + 1);
    const known = files.includes(token) || (bases.has(base) && /\.[A-Za-z0-9]+$/.test(base));
    const looksLikePath = token.includes('/') && !/^https?:/.test(token) && token.length > 2;
    if (known || looksLikePath) {
      return {
        pre: tokens.slice(0, i).join(''),
        path: splitPath(token),
        post: raw.slice(raw.indexOf(token) + token.length) + tokens.slice(i + 1).join(''),
      };
    }
  }
  return { pre: title, path: null, post: '' };
}

/** `0.3s`, `4.2s`, `12s`, `1m 5s`. Returns '' when unknown. */
export function formatToolDuration(ms?: number | null): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 10_000) return `${(Math.max(ms, 100) / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** Faint line above an agent reply: `Model · 4s`. Duration is omitted while streaming or unknown. */
export function turnAttribution(label: string, durationMs?: number | null, streaming?: boolean): string {
  const dur = streaming ? '' : formatToolDuration(durationMs);
  return dur ? `${label} · ${dur}` : label;
}
