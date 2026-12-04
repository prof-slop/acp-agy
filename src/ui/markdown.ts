import { Marked } from 'marked';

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
