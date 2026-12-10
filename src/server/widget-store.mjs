import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

// #157: Generative UI widget records, pinned CDN library presets, standalone
// HTML export, and the sandboxed viewer document served by the loopback host.

export const ALLOWED_LIBRARIES = Object.freeze([
  'jsxgraph',
  'plotly',
  'three',
  'chartjs',
  'jstat',
  'mermaid',
  'd3',
  'katex',
  'tailwind',
]);

const ALLOWED_LIBRARY_SET = new Set(ALLOWED_LIBRARIES);

// Pinned classic <link>/<script> presets (Spec §5.3 verbatim). Every URL is
// on one of the five origins allowed by WIDGET_CSP_HEADER.
export const LIBRARY_PRESETS = Object.freeze({
  jsxgraph: Object.freeze({
    styles: Object.freeze(['https://cdn.jsdelivr.net/npm/jsxgraph/distrib/jsxgraph.css']),
    scripts: Object.freeze(['https://cdn.jsdelivr.net/npm/jsxgraph/distrib/jsxgraphcore.js']),
  }),
  plotly: Object.freeze({
    styles: Object.freeze([]),
    scripts: Object.freeze(['https://cdn.plot.ly/plotly-2.35.2.min.js']),
  }),
  three: Object.freeze({
    styles: Object.freeze([]),
    scripts: Object.freeze(['https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js']),
  }),
  chartjs: Object.freeze({
    styles: Object.freeze([]),
    scripts: Object.freeze(['https://cdn.jsdelivr.net/npm/chart.js']),
  }),
  jstat: Object.freeze({
    styles: Object.freeze([]),
    scripts: Object.freeze(['https://cdn.jsdelivr.net/npm/jstat@latest/dist/jstat.min.js']),
  }),
  mermaid: Object.freeze({
    styles: Object.freeze([]),
    scripts: Object.freeze(['https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js']),
  }),
  d3: Object.freeze({
    styles: Object.freeze([]),
    scripts: Object.freeze(['https://cdn.jsdelivr.net/npm/d3@7']),
  }),
  katex: Object.freeze({
    styles: Object.freeze(['https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.css']),
    scripts: Object.freeze([
      'https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.js',
      'https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/contrib/auto-render.min.js',
    ]),
  }),
  tailwind: Object.freeze({
    styles: Object.freeze([]),
    scripts: Object.freeze(['https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js']),
  }),
});

// Exact strict CSP for viewer responses (Spec §5.4): no network, no framing,
// no workers, no eval; scripts/styles only from the five preset CDN origins.
export const WIDGET_CSP_HEADER =
  "default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net https://cdn.plot.ly https://unpkg.com https://www.gstatic.com https://cdnjs.cloudflare.com; style-src 'unsafe-inline' https://cdn.jsdelivr.net https://cdn.plot.ly https://unpkg.com https://www.gstatic.com https://cdnjs.cloudflare.com; img-src 'self' data: blob: https:; font-src 'self' data: https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'";

const WIDGET_ID_RE = /^[a-zA-Z0-9_-]{4,80}$/;

export function sanitizeLibraries(raw) {
  const values = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const result = [];
  const seen = new Set();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const cleaned = value.trim().toLowerCase();
    if (!ALLOWED_LIBRARY_SET.has(cleaned) || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
  }
  return result;
}

export function clampHeight(raw) {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(value)) return undefined;
  return Math.min(780, Math.max(120, Math.round(value)));
}

export function safeWidgetId(raw) {
  return typeof raw === 'string' && WIDGET_ID_RE.test(raw) ? raw : null;
}

function sanitizeTitle(raw) {
  if (typeof raw !== 'string') return 'Widget';
  const cleaned = raw.trim();
  return cleaned || 'Widget';
}

function normalizeMode(raw) {
  return raw === 'pane' || raw === 'expanded' || raw === 'dashboard' ? 'pane' : 'inline';
}

function normalizeRecord(input, fallbackId, fallbackCreatedAt = Date.now()) {
  const source = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  return {
    id: safeWidgetId(source.id) || safeWidgetId(fallbackId) || 'widget',
    sessionId:
      typeof source.sessionId === 'string' && source.sessionId.trim()
        ? source.sessionId.trim()
        : null,
    mode: normalizeMode(source.mode),
    title: sanitizeTitle(source.title),
    html: typeof source.html === 'string' ? source.html : '',
    libraries: sanitizeLibraries(source.libraries),
    height: clampHeight(source.height) ?? null,
    createdAt:
      typeof source.createdAt === 'number' && Number.isFinite(source.createdAt)
        ? source.createdAt
        : fallbackCreatedAt,
  };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// For double-quoted attribute values: single quotes (common in CSP values)
// stay literal so the attribute remains human-readable verbatim.
function escapeAttribute(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Deterministic preload tags: every stylesheet (request order), then scripts.
function libraryTags(libraries) {
  const styles = [];
  const scripts = [];
  for (const library of sanitizeLibraries(libraries)) {
    const preset = LIBRARY_PRESETS[library];
    for (const url of preset.styles) {
      styles.push(`<link rel="stylesheet" href="${escapeHtml(url)}">`);
    }
    for (const url of preset.scripts) {
      scripts.push(`<script src="${escapeHtml(url)}"></script>`);
    }
  }
  return [...styles, ...scripts].join('\n');
}

export function buildStandaloneHtml(html, libraries, title) {
  const source = typeof html === 'string' ? html : String(html ?? '');
  const tags = libraryTags(libraries);
  const cleanTitle = sanitizeTitle(title);
  const isFullDocument = /<!doctype\s+html[\s>]/i.test(source) || /<html[\s>]/i.test(source);

  if (isFullDocument) {
    let out = /^<!doctype/i.test(source.trimStart())
      ? source
      : `<!DOCTYPE html>\n${source}`;
    const injectParts = [];
    if (tags) injectParts.push(tags);
    if (!/<title[\s>]/i.test(out)) {
      injectParts.push(`<title>${escapeHtml(cleanTitle)}</title>`);
    }
    if (injectParts.length > 0) {
      const inject = injectParts.join('\n');
      if (/<\/head\s*>/i.test(out)) {
        out = out.replace(/<\/head\s*>/i, () => `\n${inject}\n</head>`);
      } else if (/<html[^>]*>/i.test(out)) {
        out = out.replace(/<html[^>]*>/i, (match) => `${match}\n<head>\n${inject}\n</head>`);
      }
    }
    return out;
  }

  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(cleanTitle)}</title>`,
    tags,
    '</head>',
    '<body>',
    source,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

function isPathInside(parent, child) {
  const rel = path.relative(parent, child);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

// Resolve symlinks in the nearest existing ancestor so a symlinked path
// component cannot smuggle the final path outside the workspace roots.
function realPathFor(target) {
  let current = target;
  const remainder = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return remainder.length > 0 ? path.join(real, ...remainder.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return target;
      remainder.push(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Validate a standalone-mirror `savePath` against the workspace roots and
 * return the resolved absolute target. Pure validation only — nothing is
 * created on disk, so callers can validate before persisting the widget
 * record and write the file only after the store accepts the payload.
 */
export function resolveValidatedSavePath({ savePath, workspaceRoots } = {}) {
  if (typeof savePath !== 'string' || savePath.length === 0) {
    throw new Error('savePath must be a non-empty .html path');
  }
  if (savePath.includes('\0')) {
    throw new Error('savePath must not contain null bytes');
  }
  if (!/\.html$/i.test(savePath)) {
    throw new Error('savePath must end with .html');
  }
  const rawRoots = Array.isArray(workspaceRoots)
    ? workspaceRoots
    : workspaceRoots
      ? [workspaceRoots]
      : [];
  const resolvedRoots = rawRoots
    .filter((root) => typeof root === 'string' && root.trim() !== '')
    .map((root) => path.resolve(root));
  if (resolvedRoots.length === 0) {
    throw new Error('workspaceRoots is required to validate savePath');
  }

  // Relative savePaths resolve against the primary (first) workspace root.
  const lexicalTarget = path.isAbsolute(savePath)
    ? path.resolve(savePath)
    : path.resolve(resolvedRoots[0], savePath);
  const realRoots = resolvedRoots.map(realPathFor);
  const isInsideWorkspace = (candidate) =>
    realRoots.some((root) => isPathInside(root, realPathFor(candidate)));
  if (!isInsideWorkspace(lexicalTarget)) {
    throw new Error(`savePath is outside the workspace roots: ${savePath}`);
  }

  let stat = null;
  try {
    stat = statSync(lexicalTarget);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (stat?.isDirectory()) {
    throw new Error(`savePath is a directory: ${savePath}`);
  }
  return lexicalTarget;
}

export function writeStandaloneWidgetHtml({ savePath, workspaceRoots, html, libraries, title } = {}) {
  const lexicalTarget = resolveValidatedSavePath({ savePath, workspaceRoots });
  const rawRoots = Array.isArray(workspaceRoots)
    ? workspaceRoots
    : workspaceRoots
      ? [workspaceRoots]
      : [];
  const resolvedRoots = rawRoots
    .filter((root) => typeof root === 'string' && root.trim() !== '')
    .map((root) => path.resolve(root));
  const realRoots = resolvedRoots.map(realPathFor);
  const isInsideWorkspace = (candidate) =>
    realRoots.some((root) => isPathInside(root, realPathFor(candidate)));

  mkdirSync(path.dirname(lexicalTarget), { recursive: true });
  if (!isInsideWorkspace(lexicalTarget)) {
    throw new Error(`savePath is outside the workspace roots: ${savePath}`);
  }

  const content = buildStandaloneHtml(html, libraries, title);
  const tmp = `${lexicalTarget}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, lexicalTarget);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort temp cleanup; surface the original error.
    }
    throw err;
  }
  return lexicalTarget;
}

export function createWidgetStore(
  dataDir,
  { maxWidgets = 100, maxBytes = 1_572_864 } = {},
) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new TypeError('dataDir is required');
  }
  const widgetsDir = path.join(path.resolve(dataDir), 'widgets');
  const maxWidgetsSafe =
    Number.isFinite(maxWidgets) && maxWidgets >= 1 ? Math.floor(maxWidgets) : 100;
  const maxBytesSafe =
    Number.isFinite(maxBytes) && maxBytes >= 1 ? Math.floor(maxBytes) : 1_572_864;
  let lastCreatedAt = 0;

  function widgetFile(id) {
    return path.join(widgetsDir, `${id}.json`);
  }

  function readRecordFile(filePath, fallbackId) {
    try {
      const stat = statSync(filePath);
      if (!stat.isFile()) return null;
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return normalizeRecord(parsed, fallbackId, stat.mtimeMs);
    } catch {
      return null;
    }
  }

  function listWidgetFiles() {
    let names;
    try {
      names = readdirSync(widgetsDir);
    } catch {
      return [];
    }
    const files = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = safeWidgetId(name.slice(0, -'.json'.length));
      if (!id) continue;
      const filePath = path.join(widgetsDir, name);
      let mtimeMs = 0;
      let createdAt = null;
      try {
        const stat = statSync(filePath);
        if (!stat.isFile()) continue;
        mtimeMs = stat.mtimeMs;
        try {
          const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
          if (parsed && typeof parsed.createdAt === 'number' && Number.isFinite(parsed.createdAt)) {
            createdAt = parsed.createdAt;
          }
        } catch {
          // Corrupt files still count toward the bound; prune by mtime.
        }
      } catch {
        continue;
      }
      files.push({ id, filePath, mtimeMs, sortTime: createdAt ?? mtimeMs });
    }
    return files;
  }

  function prune() {
    const files = listWidgetFiles();
    if (files.length <= maxWidgetsSafe) return;
    files.sort(
      (a, b) =>
        a.sortTime - b.sortTime || a.mtimeMs - b.mtimeMs || a.id.localeCompare(b.id),
    );
    const excess = files.length - maxWidgetsSafe;
    for (let i = 0; i < excess; i += 1) {
      try {
        rmSync(files[i].filePath, { force: true });
      } catch {
        // Best-effort pruning; a stuck file must not fail the save.
      }
    }
  }

  function save(input = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new TypeError('widget record is required');
    }
    if (typeof input.html !== 'string') {
      throw new TypeError('widget html is required');
    }
    let id;
    if (input.id !== undefined && input.id !== null && input.id !== '') {
      id = safeWidgetId(input.id);
      if (!id) throw new Error(`invalid widget id: ${String(input.id)}`);
    } else {
      id = `widget_${randomBytes(9).toString('hex')}`;
    }

    let createdAt;
    if (typeof input.createdAt === 'number' && Number.isFinite(input.createdAt)) {
      createdAt = Math.floor(input.createdAt);
      lastCreatedAt = Math.max(lastCreatedAt, createdAt);
    } else {
      // Monotonic timestamps keep same-millisecond saves deterministically ordered.
      createdAt = Math.max(Date.now(), lastCreatedAt + 1);
      lastCreatedAt = createdAt;
    }

    const record = normalizeRecord({ ...input, id, createdAt }, id);
    const serialized = JSON.stringify(record, null, 2);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > maxBytesSafe) {
      throw new Error(
        `widget payload too large: exceeds maxBytes (${bytes} > ${maxBytesSafe} bytes)`,
      );
    }

    mkdirSync(widgetsDir, { recursive: true });
    const filePath = widgetFile(id);
    const tmp = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      writeFileSync(tmp, serialized, 'utf8');
      renameSync(tmp, filePath);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Best-effort temp cleanup; surface the original error.
      }
      throw err;
    }
    prune();
    return { ...record, libraries: [...record.libraries] };
  }

  function get(rawId) {
    const id = safeWidgetId(rawId);
    if (!id) return null;
    return readRecordFile(widgetFile(id), id);
  }

  function listForSession(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return [];
    const entries = [];
    for (const file of listWidgetFiles()) {
      const record = readRecordFile(file.filePath, file.id);
      if (!record || record.sessionId !== sid) continue;
      entries.push({ record, mtimeMs: file.mtimeMs });
    }
    entries.sort(
      (a, b) =>
        b.record.createdAt - a.record.createdAt ||
        b.mtimeMs - a.mtimeMs ||
        b.record.id.localeCompare(a.record.id),
    );
    return entries.map((entry) => ({
      ...entry.record,
      libraries: [...entry.record.libraries],
    }));
  }

  function latestForSession(sessionId) {
    return listForSession(sessionId)[0] || null;
  }

  function deleteForSession(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return 0;
    let removed = 0;
    for (const file of listWidgetFiles()) {
      const record = readRecordFile(file.filePath, file.id);
      if (!record || record.sessionId !== sid) continue;
      try {
        rmSync(file.filePath, { force: true });
        removed += 1;
      } catch {
        // Best-effort per file; a stuck file must not fail session deletion.
      }
    }
    return removed;
  }

  return { save, get, latestForSession, listForSession, deleteForSession };
}

// Keep markup out of the JSON script element while preserving payload text.
function escapeJsonForScriptTag(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

const VIEWER_CSS = `
:root {
  color-scheme: light;
  --background: var(--color-background-primary, #ffffff);
  --content: var(--color-background-primary, #ffffff);
  --card: var(--color-background-secondary, #f6f7f9);
  --sidebar: var(--color-background-secondary, #f6f7f9);
  --secondary: var(--color-background-tertiary, rgba(15, 23, 42, 0.06));
  --border: var(--color-border-primary, rgba(15, 23, 42, 0.12));
  --card-border: var(--color-border-primary, rgba(15, 23, 42, 0.12));
  --foreground: var(--color-text-primary, #111827);
  --code-foreground: var(--color-text-primary, #111827);
  --secondary-foreground: var(--color-text-primary, #111827);
  --muted-foreground: var(--color-text-secondary, #4b5563);
  --placeholder: var(--color-text-tertiary, #5b6472);
  --primary: var(--color-ring-primary, #2563eb);
  --primary-foreground: var(--color-text-inverse, #ffffff);
  --accent: var(--color-ring-primary, #7c3aed);
  --link: var(--color-text-info, #2563eb);
  --success: var(--color-text-success, #15803d);
  --warning: var(--color-text-warning, #b45309);
  --error: var(--color-text-danger, #dc2626);
  --chart-1: #38bdf8;
  --chart-2: #a855f7;
  --chart-3: #10b981;
  --chart-4: #f59e0b;
  --chart-5: #f43f5e;
  --chart-6: #6366f1;
}
html.dark {
  color-scheme: dark;
  --background: var(--color-background-primary, #141518);
  --content: var(--color-background-primary, #141518);
  --card: var(--color-background-secondary, #1b1d22);
  --sidebar: var(--color-background-secondary, #1b1d22);
  --secondary: var(--color-background-tertiary, rgba(255, 255, 255, 0.06));
  --border: var(--color-border-primary, rgba(255, 255, 255, 0.1));
  --card-border: var(--color-border-primary, rgba(255, 255, 255, 0.1));
  --foreground: var(--color-text-primary, #e8eaed);
  --code-foreground: var(--color-text-primary, #e8eaed);
  --secondary-foreground: var(--color-text-primary, #e8eaed);
  --muted-foreground: var(--color-text-secondary, #a0a8b5);
  --placeholder: var(--color-text-tertiary, #8b94a5);
  --primary: var(--color-ring-primary, #60a5fa);
  --primary-foreground: var(--color-text-inverse, #ffffff);
  --accent: var(--color-ring-primary, #a78bfa);
  --link: var(--color-text-info, #93c5fd);
  --success: var(--color-text-success, #34d399);
  --warning: var(--color-text-warning, #fbbf24);
  --error: var(--color-text-danger, #f87171);
}
:root {
  --color-background: var(--background);
  --color-card: var(--card);
  --color-secondary: var(--secondary);
  --color-border: var(--border);
  --color-card-border: var(--card-border);
  --color-foreground: var(--foreground);
  --color-muted-foreground: var(--muted-foreground);
  --color-primary: var(--primary);
  --color-primary-foreground: var(--primary-foreground);
  --color-accent: var(--accent);
  --color-success: var(--success);
  --color-warning: var(--warning);
  --color-error: var(--error);
}
html, body {
  margin: 0;
  padding: 0;
  background: var(--background);
  color: var(--foreground);
  font-family: var(--font-sans, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif);
  font-size: 14px;
  -webkit-font-smoothing: antialiased;
}
/* #172: keep the content width fixed whether or not a scrollbar shows, so
   width-scaled widgets settle instead of keeping an empty scrollbar. */
html { scrollbar-gutter: stable; }
#widget-root { padding: 8px; box-sizing: border-box; min-height: 160px; }
html[data-mode="expanded"] #widget-root { min-height: 100vh; }
#acp-widget-loading {
  padding: 10px 2px;
  font-size: 12px;
  color: var(--muted-foreground);
}
#acp-widget-loading::before {
  content: "";
  display: inline-block;
  box-sizing: border-box;
  width: 12px;
  height: 12px;
  margin-right: 6px;
  vertical-align: -2px;
  border: 2px solid var(--border);
  border-top-color: var(--primary);
  border-radius: 50%;
  animation: acp-widget-spin 1s linear infinite;
}
@keyframes acp-widget-spin { to { transform: rotate(360deg); } }
#acp-widget-error {
  margin: 8px 0;
  padding: 8px 10px;
  border-radius: 6px;
  background: color-mix(in srgb, var(--error) 12%, transparent);
  color: var(--error);
  border: 1px solid color-mix(in srgb, var(--error) 35%, transparent);
  font-size: 12px;
  line-height: 1.4;
  white-space: pre-wrap;
  word-break: break-word;
}
`;

// Viewer runtime: parses the JSON payload, mounts the widget (full document
// or fragment), executes its scripts sequentially, bridges theme updates and
// agent actions to the parent, and reports size via ResizeObserver.
const VIEWER_RUNTIME = String.raw`
(function () {
  'use strict';
  var payloadElement = document.getElementById('acp-widget-payload');
  var root = document.getElementById('widget-root');
  var banner = document.getElementById('acp-widget-error');
  var loading = document.getElementById('acp-widget-loading');
  var payload = {};
  var resizeObserver = null;
  var cleanupDone = false;

  function showError(message) {
    if (loading) loading.hidden = true;
    if (!banner) return;
    var text = String(message == null ? 'Widget error' : message);
    if (!text) text = 'Widget error';
    banner.textContent = banner.hidden || !banner.textContent
      ? text
      : banner.textContent + '\n' + text;
    banner.hidden = false;
  }

  try {
    payload = JSON.parse(payloadElement && payloadElement.textContent ? payloadElement.textContent : '{}');
  } catch (err) {
    showError('Failed to parse widget payload: ' + (err && err.message ? err.message : err));
  }
  var widgetId = typeof payload.id === 'string' ? payload.id : '';

  function postToParent(message) {
    try { window.parent.postMessage(message, '*'); } catch (err) { /* parent unavailable */ }
  }

  window.askAgent = function (prompt) {
    postToParent({ type: 'acp-widget:ask', widgetId: widgetId, prompt: prompt == null ? '' : String(prompt) });
  };
  window.updateModelContext = function (text) {
    postToParent({ type: 'acp-widget:context', widgetId: widgetId, text: text == null ? '' : String(text) });
  };
  window.openExternalLink = function (url) {
    postToParent({ type: 'acp-widget:open-link', widgetId: widgetId, url: url == null ? '' : String(url) });
  };
  window.openFileInSidePane = function (uri) {
    postToParent({ type: 'acp-widget:open-file', widgetId: widgetId, uri: uri == null ? '' : String(uri) });
  };

  // Expanded mode: Escape pressed while focus is inside this iframe never
  // reaches the parent's keydown handler, so ask the parent to close.
  if (document.documentElement.getAttribute('data-mode') === 'expanded') {
    window.addEventListener('keydown', function (event) {
      if (event.key === 'Escape') {
        postToParent({ type: 'acp-widget:close', widgetId: widgetId });
      }
    });
  }

  function applyTheme(theme, variables) {
    var isDark = theme === 'dark';
    var element = document.documentElement;
    element.classList.toggle('dark', isDark);
    element.classList.toggle('light', !isDark);
    element.setAttribute('data-theme', isDark ? 'dark' : 'light');
    if (variables && typeof variables === 'object') {
      Object.keys(variables).forEach(function (key) {
        var value = variables[key];
        if (value == null) return;
        var name = key.indexOf('--') === 0 ? key : '--' + key;
        if (!/^[a-zA-Z0-9_-]+$/.test(name)) return;
        element.style.setProperty(name, String(value));
      });
    }
    window.dispatchEvent(new CustomEvent('themechange', { detail: { theme: isDark ? 'dark' : 'light', isDark: isDark } }));
  }

  window.addEventListener('message', function (event) {
    if (!event.source || event.source !== window.parent) return;
    var data = event.data;
    if (!data || typeof data !== 'object' || data.type !== 'acp-widget:theme') return;
    var theme = typeof data.theme === 'string'
      ? data.theme
      : document.documentElement.getAttribute('data-theme');
    applyTheme(theme === 'dark' ? 'dark' : 'light', data.variables);
  });

  window.addEventListener('error', function (event) {
    if (event.target && event.target !== window) return;
    var message = event.message || '';
    if (/ResizeObserver loop (?:limit exceeded|completed with undelivered notifications)/i.test(message)) return;
    if (message) showError(message);
  });
  window.addEventListener('unhandledrejection', function (event) {
    var reason = event.reason;
    showError(reason && reason.message ? reason.message : String(reason));
  });
  document.addEventListener('securitypolicyviolation', function (event) {
    if (event.blockedURI === 'eval') return;
    showError(
      'Blocked by Content Security Policy: ' +
      (event.violatedDirective || 'policy') +
      (event.blockedURI ? ' ' + event.blockedURI : '')
    );
  });

  function runCleanup() {
    if (cleanupDone) return;
    cleanupDone = true;
    if (resizeObserver) {
      resizeObserver.disconnect();
      resizeObserver = null;
    }
    try {
      if (typeof window.__GENUI_CLEANUP__ === 'function') window.__GENUI_CLEANUP__();
    } catch (err) {
      showError(err && err.message ? err.message : err);
    }
  }
  window.addEventListener('pagehide', runCleanup);

  function isExecutableScript(script) {
    var type = (script.getAttribute('type') || '').trim().toLowerCase();
    return (
      type === '' ||
      type === 'text/javascript' ||
      type === 'application/javascript' ||
      type === 'text/ecmascript' ||
      type === 'module'
    );
  }

  function loadExternalScript(src) {
    return new Promise(function (resolve) {
      var script = document.createElement('script');
      script.src = src;
      script.async = false;
      script.onload = function () { resolve(false); };
      script.onerror = function () {
        showError('Failed to load script: ' + src);
        resolve(false);
      };
      document.head.appendChild(script);
    });
  }

  function executeInlineScript(code, type) {
    var script = document.createElement('script');
    if (type) script.type = type;
    script.textContent = code;
    document.body.appendChild(script);
  }

  var lastReportedHeight = 0;
  function reportHeight() {
    if (!root) return;
    // documentElement.scrollHeight includes the iframe viewport when widget
    // CSS uses 100vh/100%, making the reported height feed back into itself.
    // Measure the content root and prefer its scroll extent so later reflows
    // can report a smaller value as well as growth.
    var height = Math.max(root.scrollHeight || 0, root.getBoundingClientRect().height || 0);
    height = Math.ceil(height);
    if (!height || height === lastReportedHeight) return;
    lastReportedHeight = height;
    postToParent({ type: 'acp-widget:resize', widgetId: widgetId, height: height });
  }

  function neutralizeOuterFrame() {
    // #170: the host already draws the card; strip a lone wrapper's own frame.
    try {
      if (!root) return;
      var only = null;
      for (var i = 0; i < root.children.length; i++) {
        var child = root.children[i];
        if (/^(STYLE|SCRIPT|LINK)$/.test(child.tagName)) continue;
        if (only) return;
        only = child;
      }
      // Only plain wrapper containers; a lone bordered canvas or table keeps its frame.
      if (!only || !/^(DIV|SECTION|MAIN|ARTICLE)$/.test(only.tagName)) return;
      var cs = getComputedStyle(only);
      var bordered = ['top', 'right', 'bottom', 'left'].some(function (side) {
        return parseFloat(cs.getPropertyValue('border-' + side + '-width')) > 0 &&
          cs.getPropertyValue('border-' + side + '-style') !== 'none';
      });
      if (!bordered && cs.getPropertyValue('box-shadow') === 'none') return;
      var rootWidth = root.getBoundingClientRect().width;
      var narrower = only.getBoundingClientRect().width < rootWidth - 1;
      var pageBg = getComputedStyle(document.body).getPropertyValue('background-color');
      var ownBg = cs.getPropertyValue('background-color');
      var st = only.style;
      st.setProperty('border', '0');
      st.setProperty('box-shadow', 'none');
      st.setProperty('border-radius', '0');
      st.setProperty('max-width', 'none');
      st.setProperty('margin-left', '0');
      st.setProperty('margin-right', '0');
      if (narrower) st.setProperty('width', '100%');
      // A wrapper painted with the theme's own surface colors is just another card.
      var probe = document.createElement('div');
      probe.style.cssText = 'position:absolute;visibility:hidden;background:var(--card)';
      document.body.appendChild(probe);
      var cardBg = getComputedStyle(probe).getPropertyValue('background-color');
      probe.remove();
      if (ownBg === pageBg || ownBg === cardBg) st.setProperty('background', 'transparent');
    } catch (err) { /* best effort */ }
  }

  function establishViewportFallback() {
    // A percentage-height/flex chain has no containing height in an intrinsic
    // iframe. Only add a definite fallback when a zero-height percentage or
    // flex child demonstrably becomes measurable under the widget's hint.
    if (!root || document.documentElement.getAttribute('data-mode') !== 'inline') return;
    var candidates = Array.prototype.slice.call(root.querySelectorAll('*')).filter(function (element) {
      var style = window.getComputedStyle(element);
      return style.height === '0px' && (style.flexGrow !== '0' || /%$/.test(element.style.height || ''));
    });
    if (!candidates.length) return;
    var hint = payload.height;
    var fallback = Number.isFinite(hint) ? Math.min(560, Math.max(160, hint)) : 380;
    root.style.setProperty('height', fallback + 'px', 'important');
    var repaired = candidates.some(function (element) {
      return element.getBoundingClientRect().height > 0;
    });
    if (!repaired) root.style.removeProperty('height');
  }

  function mountAndRun() {
    var scripts = [];
    try {
      var html = typeof payload.html === 'string' ? payload.html : '';
      var parsed = new DOMParser().parseFromString(html, 'text/html');
      parsed.querySelectorAll('style, link[rel="stylesheet"]').forEach(function (node) {
        document.head.appendChild(document.importNode(node, true));
      });
      if (parsed.body && parsed.body.className && root) {
        root.className = (root.className + ' ' + parsed.body.className).trim();
      }
      scripts = Array.prototype.slice.call(parsed.querySelectorAll('script'));
      var fragment = document.createDocumentFragment();
      var children = parsed.body ? Array.prototype.slice.call(parsed.body.childNodes) : [];
      children.forEach(function (node) {
        if (node.nodeType === 1 && node.tagName === 'SCRIPT') return;
        var clone = document.importNode(node, true);
        if (clone.nodeType === 1 && clone.querySelectorAll) {
          clone.querySelectorAll('script').forEach(function (script) { script.remove(); });
        }
        fragment.appendChild(clone);
      });
      if (root) root.appendChild(fragment);
      neutralizeOuterFrame();
      establishViewportFallback();
    } catch (err) {
      showError(err && err.message ? err.message : err);
      return Promise.resolve();
    }

    if (root && 'ResizeObserver' in window) {
      resizeObserver = new ResizeObserver(reportHeight);
      resizeObserver.observe(root);
    }

    var chain = Promise.resolve();
    scripts.forEach(function (script) {
      if (!isExecutableScript(script)) return;
      var src = script.getAttribute('src');
      var code = script.textContent || '';
      var type = script.getAttribute('type');
      chain = chain.then(function () {
        if (src) return loadExternalScript(src);
        try {
          executeInlineScript(code, type);
        } catch (err) {
          showError(err && err.message ? err.message : err);
        }
        return undefined;
      });
    });

    return chain.then(function () {
      // If the natural lifecycle events already fired while external widget
      // scripts were loading, replay them for late-registered handlers. When
      // still parsing, the natural events will reach handlers registered now.
      if (document.readyState === 'interactive' || document.readyState === 'complete') {
        document.dispatchEvent(new Event('DOMContentLoaded'));
      }
      if (document.readyState === 'complete') {
        window.dispatchEvent(new Event('load'));
      }
    });
  }

  mountAndRun()
    .then(function () {
      if (loading) loading.hidden = true;
      applyTheme(
        document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light',
        null
      );
      postToParent({ type: 'acp-widget:ready', widgetId: widgetId });
      reportHeight();
    })
    .catch(function (err) {
      showError(err && err.message ? err.message : err);
      postToParent({ type: 'acp-widget:ready', widgetId: widgetId });
    });
})();
`;

export function buildWidgetViewerHtml(record, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const normalized = normalizeRecord(record, safeWidgetId(record?.id) || 'widget');
  const isDark = opts.theme === 'dark';
  const viewerMode =
    opts.mode === 'expanded' || opts.mode === 'pane'
      ? 'expanded'
      : opts.mode === 'inline'
        ? 'inline'
        : normalized.mode === 'pane'
          ? 'expanded'
          : 'inline';
  const tags = libraryTags(normalized.libraries);
  const payloadJson = escapeJsonForScriptTag(normalized);

  return `<!DOCTYPE html>
<html lang="en" class="${isDark ? 'dark' : 'light'}" data-theme="${isDark ? 'dark' : 'light'}" data-mode="${viewerMode}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(WIDGET_CSP_HEADER)}">
<title>${escapeHtml(normalized.title)}</title>
<style>${VIEWER_CSS}</style>
${tags}
</head>
<body>
<div id="acp-widget-error" role="alert" hidden></div>
<div id="acp-widget-loading" role="status">Preparing ${escapeHtml(normalized.title)}…</div>
<main id="widget-root"></main>
<script id="acp-widget-payload" type="application/json">${payloadJson}</script>
<script>${VIEWER_RUNTIME}</script>
</body>
</html>`;
}
