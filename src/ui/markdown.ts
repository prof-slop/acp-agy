import { Marked, Renderer } from 'marked';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const marked = new Marked({
  gfm: true,
  breaks: true,
});

marked.use({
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
      const safeTitle = title ? ` title="${escapeHtml(title)}"` : '';
      return `<a href="${safeHref}" data-external-link="${safeHref}"${safeTitle}>${label}</a>`;
    },
    // #64: wrap GFM tables in a scroll container. Native `display: table` layout
    // must be preserved — a `display: block` table crushes column min-widths to
    // ~1 character and slices words/inline code mid-token in narrow panes.
    table(token) {
      const html = Renderer.prototype.table.call(this, token);
      return `<div class="table-wrap">${html}</div>`;
    },
  },
});

export function renderSafeMarkdown(markdown: string): string {
  if (!markdown) return '';
  return String(marked.parse(markdown));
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
  const html = renderSafeMarkdown(markdown);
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
