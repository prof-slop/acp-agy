import { Marked, Renderer } from 'marked';
import type KatexModule from 'katex';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/* ------------------------------------------------------------------ *
 * #157: LaTeX math rendering (KaTeX).
 *
 * `marked` has no math support, so math is added as two tokenizer/renderer
 * extensions:
 *   - block:  `$$ ... $$` and `\[ ... \]` -> display math in a scroll box
 *   - inline: `$ ... $` and `\( ... \)`     -> inline math
 *
 * The delimiter rules follow Pandoc/KaTeX so prose currency ("$5 to $10"),
 * escaped dollars ("\$x\$") and code (`$x+y$`) stay literal text.
 * ------------------------------------------------------------------ */

const KATEX_OPTIONS = {
  // Broken TeX must never break the transcript: KaTeX renders the offending
  // source in an error span instead of throwing.
  throwOnError: false,
  strict: false,
  // No `\includegraphics`/`\href`/`\htmlClass`: agent output is untrusted.
  trust: false,
} as const;

/* #202: KaTeX is ~1/3 of the UI bundle but most transcripts never show math,
 * so it is loaded with a dynamic import on the first math token. The build has
 * no code splitting, so esbuild keeps KaTeX inside the single app.html behind a
 * lazy initializer: its module body only runs when `loadKatex()` is called.
 * Until then math renders as an escaped placeholder, renders that contain one
 * are not cached, and subscribers re-render once KaTeX is ready. */
let katexRef: typeof KatexModule | null = null;
let katexPromise: Promise<void> | null = null;
const katexListeners = new Set<() => void>();
/** Set while a render emitted a math placeholder (that HTML must not be cached). */
let renderedMathPlaceholder = false;

export function isKatexLoaded(): boolean {
  return katexRef !== null;
}

/** Subscribe to the one-time "KaTeX is ready" signal (useSyncExternalStore-compatible). */
export function subscribeKatex(listener: () => void): () => void {
  katexListeners.add(listener);
  return () => {
    katexListeners.delete(listener);
  };
}

/** Load and evaluate KaTeX once; resolves when math can be typeset. */
export function loadKatex(): Promise<void> {
  if (!katexPromise) {
    katexPromise = import('katex').then(
      (mod) => {
        katexRef = ((mod as { default?: typeof KatexModule }).default ?? mod) as typeof KatexModule;
        for (const listener of Array.from(katexListeners)) {
          try {
            listener();
          } catch {
            // A failing subscriber must not block the others.
          }
        }
      },
      (err) => {
        // Allow a later math token to retry the load.
        katexPromise = null;
        throw err;
      },
    );
  }
  return katexPromise;
}

/** Render one expression with KaTeX; never throws. */
function renderMath(expression: string, displayMode: boolean): string {
  const katex = katexRef;
  if (!katex) {
    renderedMathPlaceholder = true;
    loadKatex().catch(() => {});
    return `<span class="math-pending">${escapeHtml(expression)}</span>`;
  }
  try {
    return katex.renderToString(expression, { ...KATEX_OPTIONS, displayMode });
  } catch {
    return `<span class="math-error">${escapeHtml(expression)}</span>`;
  }
}

interface MathMatch {
  /** Raw source consumed from the markdown, delimiters included. */
  raw: string;
  /** Expression without the delimiters. */
  text: string;
  /** Single-line `$$...$$` matched inline: render in display mode. */
  display?: boolean;
}

/** True when the character at `index` is escaped by an odd number of backslashes. */
function isEscaped(src: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && src[i] === '\\'; i -= 1) backslashes += 1;
  return backslashes % 2 === 1;
}

/**
 * Skip the code span starting at `index` (a backtick run). Returns the index
 * just after the closing run, or -1 when the span is never closed.
 */
function skipCodeSpan(src: string, index: number): number {
  let open = index;
  while (src[open] === '`') open += 1;
  const runLength = open - index;
  let i = open;
  while (i < src.length) {
    if (src[i] !== '`') {
      i += 1;
      continue;
    }
    let end = i;
    while (src[end] === '`') end += 1;
    if (end - i === runLength) return end;
    i = end;
  }
  return -1;
}

/**
 * Find the delimiter that closes a math span. Code spans and escaped
 * delimiters are skipped so `` `$x$` `` and `\$` never close a span.
 * Inline math may not span a line break, so the scan stops there.
 * Returns the index of the delimiter or -1.
 */
function findCloser(src: string, from: number, closer: string): number {
  let i = from;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\n') return -1;
    if (ch === '`') {
      const end = skipCodeSpan(src, i);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (src.startsWith(closer, i)) {
      if (!isEscaped(src, i)) return i;
      i += closer.length;
      continue;
    }
    i += 1;
  }
  return -1;
}

/**
 * Match an inline math span starting at `at`:
 *   - the opening delimiter must not be followed by whitespace,
 *   - the closing delimiter must not be preceded by whitespace,
 *   - the closing delimiter must not be followed by a digit (currency),
 *   - a single `$...$` may not span a line break.
 */
function matchInlineMath(src: string, at: number): MathMatch | undefined {
  // Marked tries tokenizers at every position, so only an actual opener at
  // `at` may match — otherwise `N...$` could spuriously match from `N`.
  if (src[at] !== '$' && !src.startsWith('\\(', at)) return undefined;
  // Single-line `$$...$$` mid-paragraph renders in display mode. The closer
  // search stops at a line break, so an unclosed streaming `$$` stays literal;
  // escaped dollars and code spans are skipped by findCloser.
  if (src.startsWith('$$', at)) {
    if (at > 0 && src[at - 1] === '$') return undefined;
    const open = at + 2;
    if (open >= src.length) return undefined;
    if (/\s/.test(src[open])) return undefined;
    const close = findCloser(src, open, '$$');
    if (close < 0) return undefined;
    const text = src.slice(open, close);
    if (!text) return undefined;
    if (/\s/.test(text[text.length - 1])) return undefined;
    const after = src[close + 2];
    if (after !== undefined && /[0-9]/.test(after)) return undefined;
    return { raw: src.slice(at, close + 2), text: text.trim(), display: true };
  }
  // `\[` is a display form and belongs to the block extension.
  if (src.startsWith('\\[', at)) return undefined;
  if (at > 0 && src[at - 1] === '$') return undefined;

  const paren = src.startsWith('\\(', at);
  const open = paren ? at + 2 : at + 1;
  if (open >= src.length) return undefined;
  if (/\s/.test(src[open])) return undefined;

  const closer = paren ? '\\)' : '$';
  const close = findCloser(src, open, closer);
  if (close < 0) return undefined;

  const text = src.slice(open, close);
  if (!text) return undefined;
  if (/\s/.test(text[text.length - 1])) return undefined;

  const after = src[close + closer.length];
  if (after !== undefined && /[0-9]/.test(after)) return undefined;

  return { raw: src.slice(at, close + closer.length), text };
}

/**
 * Match a display math span at the start of a block: `$$ ... $$` or `\[ ... \]`.
 * The closing delimiter must not be followed by a digit and the body may not
 * contain a blank line (that would be two paragraphs, not one equation).
 */
function matchBlockMath(src: string, at: number): MathMatch | undefined {
  let open = -1;
  let closer = '';
  if (src.startsWith('$$', at)) {
    open = at + 2;
    closer = '$$';
  } else if (src.startsWith('\\[', at)) {
    open = at + 2;
    closer = '\\]';
  }
  if (open < 0) return undefined;

  let i = open;
  let braceDepth = 0;
  while (i < src.length) {
    // A closer inside a TeX group (`\text{\]}`) or escaped (`\$$`) must not
    // terminate the block early.
    if (braceDepth === 0 && src.startsWith(closer, i) && !isEscaped(src, i)) {
      const after = src[i + closer.length];
      if (after !== undefined && /[0-9]/.test(after)) {
        i += closer.length;
        continue;
      }
      const text = src.slice(open, i).trim();
      if (text && !/\n[ \t]*\n/.test(text)) {
        return { raw: src.slice(at, i + closer.length), text };
      }
      i += closer.length;
      continue;
    }
    if (src[i] === '{' && !isEscaped(src, i)) braceDepth += 1;
    else if (src[i] === '}' && !isEscaped(src, i) && braceDepth > 0) braceDepth -= 1;
    i += 1;
  }
  return undefined;
}

/**
 * Locate the next line that starts a display-math block (`$$` or `\[`) so
 * `marked` ends a preceding paragraph there even without a blank line in
 * between. Lines inside fenced code blocks are skipped.
 */
function findBlockMathStart(src: string): number | undefined {
  let i = 0;
  let fenceChar: string | null = null;
  while (i < src.length) {
    const lineEnd = src.indexOf('\n', i);
    const end = lineEnd < 0 ? src.length : lineEnd;
    const line = src.slice(i, end);
    if (fenceChar) {
      if (line.trimStart().startsWith(fenceChar)) fenceChar = null;
    } else {
      const fence = line.match(/^\s{0,3}(`{3,}|~{3,})/);
      if (fence) {
        fenceChar = fence[1][0];
      } else {
        const leading = line.length - line.trimStart().length;
        if (leading <= 3 && (src.startsWith('$$', i + leading) || src.startsWith('\\[', i + leading))) {
          return i + leading;
        }
      }
    }
    if (lineEnd < 0) break;
    i = lineEnd + 1;
  }
  return undefined;
}

/**
 * Locate the next inline math opener so `marked` ends the current text run
 * there and the math tokenizer can take over. Code spans and escaped dollars
 * are skipped. Only the current line is scanned: an inline formula never spans
 * a line break and `marked` ends the text run at every line break anyway.
 */
function findMathStart(src: string): number | undefined {
  const lineEnd = src.indexOf('\n');
  const limit = lineEnd < 0 ? src.length : lineEnd;
  let i = 0;
  while (i < limit) {
    const ch = src[i];
    if (ch === '`') {
      const end = skipCodeSpan(src, i);
      if (end < 0) return undefined;
      i = end;
      continue;
    }
    if (ch === '\\') {
      if (src[i + 1] === '(' && !isEscaped(src, i) && matchInlineMath(src, i)) return i;
      // `\$$` escapes the whole display opener: skip both dollars so the
      // second one cannot be mistaken for a single-$ inline opener.
      if (src.startsWith('$$', i + 1) && !isEscaped(src, i)) {
        i += 3;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '$') {
      if (!isEscaped(src, i) && matchInlineMath(src, i)) return i;
      i += 1;
      continue;
    }
    i += 1;
  }
  return undefined;
}

const blockMathExtension = {
  name: 'mathBlock',
  level: 'block' as const,
  start(src: string) {
    return findBlockMathStart(src);
  },
  tokenizer(src: string) {
    const match = matchBlockMath(src, 0);
    if (!match) return undefined;
    return { type: 'mathBlock', raw: match.raw, text: match.text };
  },
  renderer(token: { raw: string; text: string }) {
    return `<div class="math-display">${renderMath(token.text, true)}</div>`;
  },
};

const inlineMathExtension = {
  name: 'mathInline',
  level: 'inline' as const,
  start(src: string) {
    return findMathStart(src);
  },
  tokenizer(src: string) {
    const match = matchInlineMath(src, 0);
    if (!match) return undefined;
    return { type: 'mathInline', raw: match.raw, text: match.text, display: match.display };
  },
  renderer(token: { raw: string; text: string; display?: boolean }) {
    return renderMath(token.text, Boolean(token.display));
  },
};

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * #177: the workspace path a markdown link points at, or null when it is not a
 * file link. Agents link files as `src/a.ts`, `src/a.ts:42`, `./out.png` or
 * `file:///...`, but they also copy site-relative web links out of docs
 * (`/console/billing#x`), so a bare path only counts as a file when it starts
 * with `./`/`../` or its last segment has an extension. Line suffixes
 * (`:42`, `:42:7`, `#L42`) are dropped because the side pane opens whole files.
 */
export function fileLinkTarget(href: string | null | undefined): string | null {
  let target = (href || '').trim();
  if (!target) return null;
  const isFileUri = /^file:\/\//i.test(target);
  if (isFileUri) target = target.replace(/^file:\/\/(localhost)?/i, '');
  target = target.replace(/#L\d+(?:-L?\d+)?$/, '').replace(/:\d+(?::\d+)?$/, '');
  if (!target || /[?#]/.test(target)) return null;
  if (!isFileUri && /^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  const path = safeDecode(target);
  if (isFileUri) return path.startsWith('/') ? path : null;
  if (/^\.\.?\//.test(path)) return path;
  const last = path.replace(/\/+$/, '').split('/').pop() || '';
  return /[^.]\.[A-Za-z0-9]{1,10}$/.test(last) ? path : null;
}

const marked = new Marked({
  gfm: true,
  breaks: true,
});

marked.use({
  // #157: LaTeX math. The extensions are registered before the renderer
  // overrides so `marked` keeps its native code-fence/inline-code precedence.
  extensions: [blockMathExtension, inlineMathExtension],
  renderer: {
    html({ text }) {
      return escapeHtml(text);
    },
    code({ text, lang }) {
      const safeLang = escapeHtml((lang || '').trim());
      const safeCode = escapeHtml(text);
      const header = safeLang
        ? `<div class="code-head"><span class="code-lang">${safeLang}</span><button type="button" class="code-copy-btn" data-copy-code="1">Copy</button></div>`
        : `<div class="code-head"><span class="code-lang">code</span><button type="button" class="code-copy-btn" data-copy-code="1">Copy</button></div>`;
      return `<div class="code-block">${header}<pre><code>${safeCode}</code></pre></div>`;
    },
    link({ href, title, tokens }) {
      const safeHref = href && /^https?:\/\//i.test(href) ? escapeHtml(href) : '#';
      const label = this.parser.parseInline(tokens);
      const filePath = safeHref === '#' ? fileLinkTarget(href) : null;
      if (filePath) {
        const safePath = escapeHtml(filePath);
        return `<a href="#" class="file-link" data-file-link="${safePath}" title="${title ? escapeHtml(title) : safePath}">${label}</a>`;
      }
      const safeTitle = title ? ` title="${escapeHtml(title)}"` : '';
      return `<a href="${safeHref}" data-external-link="${safeHref}"${safeTitle}>${label}</a>`;
    },
    // #64: wrap GFM tables in a scroll container. Native `display: table` layout
    // must be preserved — a `display: block` table crushes column min-widths to
    // ~1 character and slices words/inline code mid-token in narrow panes.
    table(token) {
      const html = Renderer.prototype.table.call(this, token);
      return `<div class="table-navigation" hidden><span>Scroll columns</span><button type="button" data-columns="-1" aria-label="Scroll columns left">←</button><button type="button" data-columns="1" aria-label="Scroll columns right">→</button></div><div class="table-wrap">${html}</div>`;
    },
  },
});

/** Words at least this long get soft break points; shorter ones wrap fine already. */
const SOFT_WRAP_MIN_WORD = 24;

/**
 * #94: browsers only break an unspaced word like a long path at an arbitrary
 * letter (`director` / `y`). Insert `<wbr>` after `/`, `_` and `-` inside long
 * words so they wrap at separators first. Only text nodes are touched: tags and
 * attributes (hrefs) are skipped, and `<pre>` blocks keep their exact text.
 *
 * #157: KaTeX markup is skipped as well — a `<wbr>` inside a `<span class="katex">`
 * subtree would break the equation layout. The whole subtree is tracked by
 * counting `<span>`/`</span>` pairs and remembering the depth at which the
 * KaTeX span was opened.
 */
export function softWrapLongWords(html: string): string {
  let preDepth = 0;
  let spanDepth = 0;
  // Span depth at which the current KaTeX subtree was opened (-1 = none).
  let katexDepth = -1;
  return html.replace(/(<[^>]*>)|([^<]+)/g, (_match, tag: string | undefined, text: string | undefined) => {
    if (tag) {
      if (/^<pre[\s>]/i.test(tag)) preDepth += 1;
      else if (/^<\/pre>/i.test(tag)) preDepth = Math.max(0, preDepth - 1);
      if (/^<span[\s>]/i.test(tag)) {
        if (katexDepth < 0 && /<span[^>]*class="katex/i.test(tag)) katexDepth = spanDepth;
        spanDepth += 1;
      } else if (/^<\/span>/i.test(tag)) {
        spanDepth = Math.max(0, spanDepth - 1);
        if (katexDepth >= 0 && spanDepth <= katexDepth) katexDepth = -1;
      }
      return tag;
    }
    if (preDepth > 0 || !text) return text || '';
    if (katexDepth >= 0) return text;
    return text.replace(new RegExp(`\\S{${SOFT_WRAP_MIN_WORD},}`, 'g'), (word) =>
      word.replace(/([/_-])(?=[^\s/_-])/g, '$1<wbr>'),
    );
  });
}

export function renderSafeMarkdown(markdown: string): string {
  if (!markdown) return '';
  return softWrapLongWords(String(marked.parse(markdown)));
}

export interface DiffLine {
  kind: 'meta' | 'hunk' | 'add' | 'del' | 'ctx';
  text: string;
}

export function parseDiffLines(diffText: string): DiffLine[] {
  if (!diffText) return [];
  return diffText.split('\n').map((line) => {
    if (line.startsWith('+++') || line.startsWith('---')) return { kind: 'meta', text: line };
    if (line.startsWith('@@')) return { kind: 'hunk', text: line };
    if (line.startsWith('+')) return { kind: 'add', text: line };
    if (line.startsWith('-')) return { kind: 'del', text: line };
    return { kind: 'ctx', text: line };
  });
}

const MARKDOWN_CACHE_MAX = 200;
const markdownCache = new Map<string, string>();

/**
 * Memoized renderSafeMarkdown: identical input returns the cached HTML (small LRU).
 * Pass `{ cache: false }` for streaming partials: every intermediate text is unique,
 * so caching them would only evict finished messages and hold large strings in memory.
 */
export function renderSafeMarkdownCached(markdown: string, { cache = true }: { cache?: boolean } = {}): string {
  if (!cache) return renderSafeMarkdown(markdown);
  const hit = markdownCache.get(markdown);
  if (hit !== undefined) {
    markdownCache.delete(markdown);
    markdownCache.set(markdown, hit);
    return hit;
  }
  renderedMathPlaceholder = false;
  const html = renderSafeMarkdown(markdown);
  // #202: a placeholder render is temporary; re-render once KaTeX is ready.
  if (renderedMathPlaceholder) return html;
  markdownCache.set(markdown, html);
  if (markdownCache.size > MARKDOWN_CACHE_MAX) {
    const oldest = markdownCache.keys().next().value;
    if (oldest !== undefined) markdownCache.delete(oldest);
  }
  return html;
}

/** Number of entries in the shared markdown cache (for tests). */
export function markdownCacheSize(): number {
  return markdownCache.size;
}
