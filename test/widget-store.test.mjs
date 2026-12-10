import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ALLOWED_LIBRARIES,
  LIBRARY_PRESETS,
  WIDGET_CSP_HEADER,
  buildStandaloneHtml,
  buildWidgetViewerHtml,
  clampHeight,
  createWidgetStore,
  safeWidgetId,
  sanitizeLibraries,
  writeStandaloneWidgetHtml,
} from '../src/server/widget-store.mjs';

const ALLOWED_URL_ORIGINS = new Set([
  'https://cdn.jsdelivr.net',
  'https://cdn.plot.ly',
  'https://unpkg.com',
  'https://www.gstatic.com',
  'https://cdnjs.cloudflare.com',
]);

function presetUrls(library) {
  const preset = LIBRARY_PRESETS[library];
  assert.ok(preset, `missing LIBRARY_PRESETS entry for ${library}`);
  return [...(preset.styles || []), ...(preset.scripts || [])];
}

test('#157 sanitizeLibraries / clampHeight / safeWidgetId normalize widget inputs', () => {
  assert.deepEqual(ALLOWED_LIBRARIES, [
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

  // Lowercases, trims, deduplicates (keeping first-seen order), drops unknowns/non-strings.
  assert.deepEqual(
    sanitizeLibraries(['JSXGraph', 'jsxgraph', ' KATEX ', 'bogus', 123, null, 'plotly', '']),
    ['jsxgraph', 'katex', 'plotly'],
  );
  assert.deepEqual(sanitizeLibraries(undefined), []);
  assert.deepEqual(sanitizeLibraries(null), []);
  assert.deepEqual(sanitizeLibraries('jsxgraph'), ['jsxgraph']);
  assert.deepEqual(sanitizeLibraries({ jsxgraph: true }), []);

  assert.equal(clampHeight(80), 120);
  assert.equal(clampHeight(120), 120);
  assert.equal(clampHeight(300), 300);
  assert.equal(clampHeight(780), 780);
  assert.equal(clampHeight(9999), 780);
  assert.equal(clampHeight('250'), 250);
  assert.equal(clampHeight(undefined), undefined);
  assert.equal(clampHeight(null), undefined);
  assert.equal(clampHeight('abc'), undefined);
  assert.equal(clampHeight(Number.NaN), undefined);
  assert.equal(clampHeight(Number.POSITIVE_INFINITY), undefined);

  assert.equal(safeWidgetId('abc_1-XYZ'), 'abc_1-XYZ');
  assert.equal(safeWidgetId('abcd'), 'abcd');
  assert.equal(safeWidgetId('a'.repeat(80)), 'a'.repeat(80));
  assert.equal(safeWidgetId('../bad'), null);
  assert.equal(safeWidgetId(''), null);
  assert.equal(safeWidgetId('abc'), null, 'shorter than 4 chars must be rejected');
  assert.equal(safeWidgetId('a'.repeat(81)), null, 'longer than 80 chars must be rejected');
  assert.equal(safeWidgetId('bad id'), null);
  assert.equal(safeWidgetId('bad/id'), null);
  assert.equal(safeWidgetId(null), null);
  assert.equal(safeWidgetId(1234), null);
});

test('#157 LIBRARY_PRESETS pins the 9 CDN presets on the 5 allowlisted origins and CSP is exact', () => {
  assert.deepEqual(LIBRARY_PRESETS, {
    jsxgraph: {
      styles: ['https://cdn.jsdelivr.net/npm/jsxgraph/distrib/jsxgraph.css'],
      scripts: ['https://cdn.jsdelivr.net/npm/jsxgraph/distrib/jsxgraphcore.js'],
    },
    plotly: {
      styles: [],
      scripts: ['https://cdn.plot.ly/plotly-2.35.2.min.js'],
    },
    three: {
      styles: [],
      scripts: ['https://cdn.jsdelivr.net/npm/three@0.160.0/build/three.min.js'],
    },
    chartjs: {
      styles: [],
      scripts: ['https://cdn.jsdelivr.net/npm/chart.js'],
    },
    jstat: {
      styles: [],
      scripts: ['https://cdn.jsdelivr.net/npm/jstat@latest/dist/jstat.min.js'],
    },
    mermaid: {
      styles: [],
      scripts: ['https://cdn.jsdelivr.net/npm/mermaid@10/dist/mermaid.min.js'],
    },
    d3: {
      styles: [],
      scripts: ['https://cdn.jsdelivr.net/npm/d3@7'],
    },
    katex: {
      styles: ['https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.css'],
      scripts: [
        'https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.js',
        'https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/contrib/auto-render.min.js',
      ],
    },
    tailwind: {
      styles: [],
      scripts: ['https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js'],
    },
  });

  for (const library of ALLOWED_LIBRARIES) {
    for (const url of presetUrls(library)) {
      assert.ok(
        ALLOWED_URL_ORIGINS.has(new URL(url).origin),
        `${library} URL ${url} must stay on an allowlisted origin`,
      );
    }
  }

  assert.equal(
    WIDGET_CSP_HEADER,
    "default-src 'none'; script-src 'unsafe-inline' https://cdn.jsdelivr.net https://cdn.plot.ly https://unpkg.com https://www.gstatic.com https://cdnjs.cloudflare.com; style-src 'unsafe-inline' https://cdn.jsdelivr.net https://cdn.plot.ly https://unpkg.com https://www.gstatic.com https://cdnjs.cloudflare.com; img-src 'self' data: blob: https:; font-src 'self' data: https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com; connect-src 'none'; frame-src 'none'; worker-src 'none'; object-src 'none'; base-uri 'none'",
  );
  assert.ok(!WIDGET_CSP_HEADER.includes("'unsafe-eval'"), 'widget CSP must never allow eval');
});

test('#157 widget store saves, retrieves, scopes by session, and rejects oversize payloads', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-widget-store-'));
  try {
    const store = createWidgetStore(dir);
    const first = store.save({
      sessionId: 'sess-1',
      mode: 'pane',
      title: 'Parabola',
      html: '<div>one</div>',
      libraries: ['JSXGraph', 'bogus'],
      height: 9999,
      createdAt: 1000,
    });
    assert.equal(safeWidgetId(first.id), first.id, 'generated id must be a safe widget id');
    assert.deepEqual(first.libraries, ['jsxgraph']);
    assert.equal(first.height, 780, 'height is clamped into [120, 780]');
    assert.equal(first.mode, 'pane');
    assert.equal(first.sessionId, 'sess-1');

    const firstFile = path.join(dir, 'widgets', `${first.id}.json`);
    assert.ok(existsSync(firstFile), 'save must persist under ${dataDir}/widgets/<id>.json');
    assert.deepEqual(JSON.parse(readFileSync(firstFile, 'utf8')), first);
    assert.deepEqual(store.get(first.id), first, 'get retrieves the persisted record');

    const second = store.save({
      id: 'my-widget_1',
      sessionId: 'sess-1',
      title: 'Second',
      html: '<div>two</div>',
      createdAt: 2000,
    });
    assert.equal(second.id, 'my-widget_1');
    assert.deepEqual(store.get('my-widget_1'), second);

    const otherSession = store.save({
      sessionId: 'sess-2',
      title: 'Other session',
      html: '<div>other</div>',
      createdAt: 3000,
    });

    assert.equal(store.latestForSession('sess-1')?.id, second.id, 'latest is the newest for that session');
    assert.equal(store.latestForSession('sess-2')?.id, otherSession.id);
    assert.equal(store.latestForSession('sess-missing'), null);
    assert.deepEqual(
      store.listForSession('sess-1').map((record) => record.id),
      [second.id, first.id],
      'listForSession returns only that session, newest first',
    );
    assert.deepEqual(store.listForSession('sess-2').map((record) => record.id), [otherSession.id]);

    assert.equal(store.get('../bad'), null);
    assert.equal(store.get('missing-id'), null);
    assert.equal(store.get(''), null);

    assert.throws(
      () => store.save({ id: '../bad', sessionId: 'sess-1', html: '<div>x</div>' }),
      /invalid widget id/i,
    );
    assert.throws(() => store.save({ sessionId: 'sess-1' }), /html/i);

    const smallStore = createWidgetStore(dir, { maxBytes: 200 });
    assert.throws(
      () => smallStore.save({ sessionId: 'sess-1', html: `<div>${'x'.repeat(400)}</div>` }),
      /too large|maxBytes/i,
    );
    assert.equal(
      readdirSync(path.join(dir, 'widgets')).filter((name) => name.endsWith('.json')).length,
      3,
      'an oversize payload must not be persisted',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#157 widget store prunes oldest records beyond maxWidgets', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-widget-prune-'));
  try {
    const store = createWidgetStore(dir, { maxWidgets: 2 });
    store.save({ id: 'alpha-1', sessionId: 'sess-1', html: '<div>a</div>', createdAt: 1000 });
    store.save({ id: 'bravo-2', sessionId: 'sess-1', html: '<div>b</div>', createdAt: 2000 });
    store.save({ id: 'charlie-3', sessionId: 'sess-1', html: '<div>c</div>', createdAt: 3000 });

    assert.equal(store.get('alpha-1'), null, 'oldest widget is pruned beyond maxWidgets');
    assert.ok(store.get('bravo-2'));
    assert.ok(store.get('charlie-3'));
    assert.equal(readdirSync(path.join(dir, 'widgets')).filter((name) => name.endsWith('.json')).length, 2);
    assert.equal(store.latestForSession('sess-1')?.id, 'charlie-3');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#163 widget store deleteForSession removes only that session widgets and returns count', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-widget-delete-'));
  try {
    const store = createWidgetStore(dir);
    store.save({ id: 'widget-a1', sessionId: 'sess-a', html: '<div>a1</div>', createdAt: 1000 });
    store.save({ id: 'widget-a2', sessionId: 'sess-a', html: '<div>a2</div>', createdAt: 2000 });
    store.save({ id: 'widget-b1', sessionId: 'sess-b', html: '<div>b1</div>', createdAt: 3000 });

    assert.equal(store.deleteForSession(''), 0, 'blank id removes nothing');
    assert.equal(store.deleteForSession('   '), 0, 'whitespace id removes nothing');
    assert.equal(store.deleteForSession(null), 0, 'non-string id removes nothing');
    assert.equal(store.deleteForSession('sess-a'), 2, 'returns number of files removed for session A');
    assert.equal(store.get('widget-a1'), null, 'session A widget a1 is gone');
    assert.equal(store.get('widget-a2'), null, 'session A widget a2 is gone');
    assert.deepEqual(store.listForSession('sess-a'), [], 'listForSession for deleted session is empty');
    assert.ok(store.get('widget-b1'), 'session B widget remains');
    assert.deepEqual(
      store.listForSession('sess-b').map((record) => record.id),
      ['widget-b1'],
      'other session widgets are left alone',
    );
    assert.equal(store.deleteForSession('sess-a'), 0, 'deleting again removes nothing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#157 buildStandaloneHtml wraps fragments and injects tags into full documents', () => {
  const fragment = buildStandaloneHtml('<p>hello</p>', ['jsxgraph', 'katex'], 'My <Widget>');
  assert.match(fragment, /^<!DOCTYPE html>/i);
  assert.ok(fragment.includes('<title>My &lt;Widget&gt;</title>'), 'title must be HTML-escaped');
  assert.ok(fragment.includes('<p>hello</p>'));
  for (const url of [...presetUrls('jsxgraph'), ...presetUrls('katex')]) {
    assert.ok(fragment.includes(url), `standalone HTML must preload ${url}`);
  }
  assert.ok(fragment.includes('<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/jsxgraph/distrib/jsxgraph.css">'));
  assert.ok(fragment.includes('<script src="https://cdn.jsdelivr.net/npm/jsxgraph/distrib/jsxgraphcore.js"></script>'));
  assert.ok(fragment.includes('<script src="https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.js"></script>'));

  const fullDoc =
    '<!DOCTYPE html>\n<html><head><title>Existing</title></head><body><p>full</p></body></html>';
  const injected = buildStandaloneHtml(fullDoc, ['plotly'], 'Ignored');
  assert.equal((injected.match(/<!DOCTYPE html>/gi) || []).length, 1);
  assert.ok(injected.includes('<title>Existing</title>'), 'existing document title is preserved');
  const plotlyTag = injected.indexOf('<script src="https://cdn.plot.ly/plotly-2.35.2.min.js"></script>');
  assert.ok(plotlyTag > injected.indexOf('<head>'), 'library tags are injected into <head>');
  assert.ok(plotlyTag < injected.indexOf('</head>'), 'library tags are injected into <head>');
  assert.ok(injected.includes('<p>full</p>'));
});

test('#157 writeStandaloneWidgetHtml writes workspace-confined .html files only', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-widget-write-'));
  const workspace = path.join(dir, 'workspace');
  const outside = path.join(dir, 'outside');
  const linkPath = path.join(workspace, 'link-out');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  try {
    const nested = path.join(workspace, 'reports', 'widget.html');
    const written = writeStandaloneWidgetHtml({
      savePath: nested,
      workspaceRoots: [workspace],
      html: '<p>fragment</p>',
      libraries: ['jsxgraph', 'katex'],
      title: 'Exported',
    });
    assert.equal(written, nested);
    const content = readFileSync(nested, 'utf8');
    assert.match(content, /^<!DOCTYPE html>/i);
    assert.ok(content.includes('<p>fragment</p>'));
    assert.ok(content.includes('https://cdn.jsdelivr.net/npm/jsxgraph/distrib/jsxgraphcore.js'));
    assert.ok(content.includes('https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.css'));

    const relativeWritten = writeStandaloneWidgetHtml({
      savePath: 'relative.html',
      workspaceRoots: [workspace],
      html: '<p>relative</p>',
      libraries: [],
      title: 'Relative',
    });
    assert.equal(relativeWritten, path.join(workspace, 'relative.html'));
    assert.ok(existsSync(path.join(workspace, 'relative.html')));

    assert.throws(
      () =>
        writeStandaloneWidgetHtml({
          savePath: path.join(workspace, '..', 'escape.html'),
          workspaceRoots: [workspace],
          html: '<p>x</p>',
        }),
      /outside/i,
    );
    assert.throws(
      () =>
        writeStandaloneWidgetHtml({
          savePath: '/etc/passwd.html',
          workspaceRoots: [workspace],
          html: '<p>x</p>',
        }),
      /outside/i,
    );
    assert.throws(
      () =>
        writeStandaloneWidgetHtml({
          savePath: path.join(workspace, 'notes.txt'),
          workspaceRoots: [workspace],
          html: '<p>x</p>',
        }),
      /\.html/i,
    );
    assert.throws(
      () =>
        writeStandaloneWidgetHtml({
          savePath: `${path.join(workspace, 'bad')}\0.html`,
          workspaceRoots: [workspace],
          html: '<p>x</p>',
        }),
      /null/i,
    );

    // A symlinked directory component must not let the write escape the workspace.
    symlinkSync(outside, linkPath, 'dir');
    assert.throws(
      () =>
        writeStandaloneWidgetHtml({
          savePath: path.join(linkPath, 'evil.html'),
          workspaceRoots: [workspace],
          html: '<p>x</p>',
        }),
      /outside/i,
    );
    assert.ok(!existsSync(path.join(outside, 'evil.html')));
    assert.ok(!existsSync(path.join(dir, 'escape.html')));
  } finally {
    try {
      unlinkSync(linkPath);
    } catch {
      // Symlink may not have been created if an earlier assertion failed.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#157 buildWidgetViewerHtml embeds a safe JSON payload, presets, theme, and bridge runtime', () => {
  const record = {
    id: 'viewer-1',
    sessionId: 'sess-1',
    mode: 'inline',
    title: 'Chart',
    html: '<div>hi</div><script>window.__mini = 1;</script>',
    libraries: ['jsxgraph', 'katex', 'jsxgraph', 'bogus'],
    height: 360,
    createdAt: 123,
  };
  const viewer = buildWidgetViewerHtml(record, { theme: 'dark', mode: 'expanded' });

  assert.match(viewer, /^<!DOCTYPE html>/i);
  assert.ok(viewer.includes('<script id="acp-widget-payload" type="application/json">'));
  assert.equal((viewer.match(/id="acp-widget-payload"/g) || []).length, 1);
  assert.ok(viewer.includes(`content="${WIDGET_CSP_HEADER}"`), 'viewer carries the strict CSP');
  assert.ok(viewer.includes('data-theme="dark"'));
  assert.ok(viewer.includes('data-mode="expanded"'));

  const payloadMatch = viewer.match(
    /<script id="acp-widget-payload" type="application\/json">([\s\S]*?)<\/script>/,
  );
  assert.ok(payloadMatch, 'payload script tag must be present');
  const payload = JSON.parse(payloadMatch[1]);
  assert.equal(payload.id, 'viewer-1');
  assert.equal(payload.html, record.html);
  assert.deepEqual(payload.libraries, ['jsxgraph', 'katex'], 'payload libraries are sanitized/deduped');

  for (const url of [...presetUrls('jsxgraph'), ...presetUrls('katex')]) {
    assert.ok(viewer.includes(url), `viewer must preload ${url}`);
  }
  assert.ok(!viewer.includes('https://cdn.plot.ly/plotly-2.35.2.min.js'), 'unrequested presets are not preloaded');

  // Deterministic preload order: all styles (in request order), then all scripts.
  const order = [
    'https://cdn.jsdelivr.net/npm/jsxgraph/distrib/jsxgraph.css',
    'https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.css',
    'https://cdn.jsdelivr.net/npm/jsxgraph/distrib/jsxgraphcore.js',
    'https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/katex.min.js',
    'https://cdn.jsdelivr.net/npm/katex@0.16.9/dist/contrib/auto-render.min.js',
  ].map((url) => viewer.indexOf(url));
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(order[i] > order[i - 1], 'library tags load in deterministic order');
  }

  for (const needle of [
    'window.askAgent',
    'window.updateModelContext',
    'window.openExternalLink',
    'window.openFileInSidePane',
    'window.__GENUI_CLEANUP__',
    'themechange',
    'acp-widget:ready',
    'acp-widget:resize',
    'acp-widget:ask',
    'acp-widget:context',
    'acp-widget:open-link',
    'acp-widget:open-file',
    'acp-widget:theme',
    'acp-widget:close',
    'ResizeObserver',
  ]) {
    assert.ok(viewer.includes(needle), `viewer runtime must include ${needle}`);
  }
  assert.match(viewer, /function establishViewportFallback\(\)[\s\S]*root\.style\.setProperty\('height', fallback \+ 'px', 'important'\)/, 'inline percentage/flex layouts must receive a definite height only when a zero-sized child recovers');
  assert.match(viewer, /ResizeObserver loop \(\?:limit exceeded\|completed with undelivered notifications\)/, 'benign ResizeObserver loop notifications must not become widget errors');
  assert.match(viewer, /root\.scrollHeight[\s\S]*root\.getBoundingClientRect\(\)\.height/, 'height reports must use content-root dimensions');
  assert.match(viewer, /height === lastReportedHeight/, 'duplicate height reports must be suppressed');
  assert.doesNotMatch(viewer, /document\.documentElement\.scrollHeight/, 'viewport scroll height must not feed back into inline sizing');
  assert.ok(
    viewer.includes("if (!event.source || event.source !== window.parent) return;"),
    'viewer runtime must reject messages from any source that is not window.parent',
  );
  assert.match(viewer, /keydown/, 'expanded viewer must listen for Escape keydown');
  assert.match(viewer, /event\.key === 'Escape'/, 'Escape inside the iframe must post acp-widget:close');
  assert.match(viewer, /blockedURI\s*===\s*'eval'/, 'benign eval CSP probes are ignored');
  for (const variable of ['--background', '--card', '--foreground', '--primary', '--chart-1', '--chart-6', '--color-primary']) {
    assert.ok(viewer.includes(variable), `viewer theme CSS must define ${variable}`);
  }

  const allLibrariesViewer = buildWidgetViewerHtml(
    { ...record, libraries: [...ALLOWED_LIBRARIES] },
    { theme: 'light', mode: 'inline' },
  );
  for (const library of ALLOWED_LIBRARIES) {
    for (const url of presetUrls(library)) {
      assert.ok(allLibrariesViewer.includes(url), `viewer with all libraries must include ${url}`);
      assert.ok(ALLOWED_URL_ORIGINS.has(new URL(url).origin));
    }
  }

  const defaults = buildWidgetViewerHtml(record);
  assert.ok(defaults.includes('data-theme="light"'));
  assert.ok(defaults.includes('data-mode="inline"'));

  // No explicit mode: pane records default to expanded, inline stays inline.
  const paneDefaults = buildWidgetViewerHtml({ ...record, mode: 'pane' });
  assert.ok(paneDefaults.includes('data-mode="expanded"'), 'pane records default to expanded viewer mode');
});

test('#157 buildWidgetViewerHtml escapes </script> so widget HTML cannot break out of the JSON payload', () => {
  const evilHtml = '</script><script>alert(1)</script><p>ok</p></SCRIPT ><p>still ok</p>';
  const viewer = buildWidgetViewerHtml(
    {
      id: 'evil-1',
      sessionId: 'sess-1',
      mode: 'inline',
      title: 'Evil',
      html: evilHtml,
      libraries: [],
      height: 300,
      createdAt: 456,
    },
    { theme: 'light', mode: 'inline' },
  );

  const payloadMatch = viewer.match(
    /<script id="acp-widget-payload" type="application\/json">([\s\S]*?)<\/script>/,
  );
  assert.ok(payloadMatch, 'payload extraction must stop at the real closing tag');
  assert.ok(!/<\/script/i.test(payloadMatch[1]), 'no literal </script may appear inside the payload');
  assert.ok(payloadMatch[1].includes('\\u003c/script>'), 'closing script tags are escaped in the JSON text');
  assert.ok(payloadMatch[1].includes('\\u003c/SCRIPT'), 'escaping is case-insensitive and preserves case');
  assert.equal(JSON.parse(payloadMatch[1]).html, evilHtml, 'escaped payload still round-trips exactly');
  assert.equal((viewer.match(/id="acp-widget-payload"/g) || []).length, 1);
});

test('#169 viewer uses host theme tokens and shows an escaped loading title before the widget', () => {
  const title = '<b>Forecast</b>';
  const viewer = buildWidgetViewerHtml({ id: 'forecast', title, html: '<p>Ready</p>' });
  const css = viewer.match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.match(css, /--background: var\(--color-background-primary, #ffffff\)/);
  assert.match(css, /html\.dark\s*\{[^}]*--background: var\(--color-background-primary, #141518\)/);
  assert.match(css, /--link: var\(--color-text-info,/);
  assert.match(css, /--placeholder: var\(--color-text-tertiary,/);
  assert.match(css, /--chart-6: #6366f1;/);
  assert.match(css, /html, body\s*\{[^}]*font-size: 14px;/);
  assert.match(css, /#widget-root\s*\{[^}]*padding: 8px;/, "the bordered card needs inner padding");
  assert.doesNotMatch(css, /(--[\w-]+)\s*:[^;{}]*var\(\s*\1\s*[,)]/);
  assert.match(viewer, /<div id="acp-widget-loading"[^>]*>Preparing &lt;b&gt;Forecast&lt;\/b&gt;…<\/div>\s*<main id="widget-root">/);
  assert.ok(!viewer.includes(title));
  const payload = viewer.match(/<script id="acp-widget-payload" type="application\/json">([\s\S]*?)<\/script>/)[1];
  assert.equal(JSON.parse(payload).title, title);
});
