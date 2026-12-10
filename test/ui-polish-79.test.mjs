import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function bundleCjs(contents) {
  const { build } = await import('esbuild');
  const out = await build({
    stdin: { contents, resolveDir: path.resolve('src/ui'), loader: 'tsx' },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    write: false,
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  return mod.exports;
}

// Small React hook harness: renders a component directly so popovers can be opened
// and debounced effects flushed without a browser (same shape as the older UI tests).
async function mountComponent(contents, initialProps) {
  const { build } = await import('esbuild');
  const plugin = {
    name: 'ui-79-hook-harness',
    setup(b) {
      b.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, (args) => ({ path: args.path, namespace: 'react-79' }));
      b.onLoad({ filter: /.*/, namespace: 'react-79' }, (args) => {
        if (args.path === 'react/jsx-runtime') {
          return {
            loader: 'js',
            contents: `
              export const Fragment = Symbol.for('react.fragment');
              export function jsx(type, props, key) { return { type, props: props || {}, key }; }
              export const jsxs = jsx;
            `,
          };
        }
        return {
          loader: 'js',
          contents: `
            let H = null;
            export function __setHarness(h) { H = h; }
            export const memo = (fn) => fn;
            export function useRef(init) { return H.useRef(init); }
            export function useState(init) { return H.useState(init); }
            export function useCallback(fn) { return fn; }
            export function useMemo(fn) { return fn(); }
            export function useEffect(fn, deps) { return H.useEffect(fn, deps); }
            export default { memo, useRef, useState, useCallback, useMemo, useEffect };
          `,
        };
      });
    },
  };
  const out = await build({
    stdin: { contents: `${contents}\nexport { __setHarness } from 'react';`, resolveDir: path.resolve('src/ui'), loader: 'tsx' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    write: false,
    plugins: [plugin],
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);

  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const listeners = new Map();
  class FakeHTMLElement {}
  globalThis.HTMLElement = FakeHTMLElement;
  globalThis.document = {
    activeElement: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    querySelector: () => null,
  };

  const refs = [];
  const states = [];
  const effects = [];
  const cleanups = [];
  const prevDeps = [];
  let cursor = { ref: 0, state: 0, effect: 0 };
  let props = { ...initialProps };
  let tree = null;
  mod.__setHarness({
    useRef(init) {
      const i = cursor.ref++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useState(init) {
      const i = cursor.state++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      return [states[i], (val) => { states[i] = typeof val === 'function' ? val(states[i]) : val; }];
    },
    useEffect(fn, deps) {
      effects[cursor.effect++] = { fn, deps };
    },
  });

  function renderOnce(nextProps) {
    if (nextProps) props = { ...props, ...nextProps };
    cursor = { ref: 0, state: 0, effect: 0 };
    effects.length = 0;
    tree = mod[Object.keys(mod).find((k) => k !== '__setHarness' && k !== 'default')](props);
    return tree;
  }
  function flushEffects() {
    for (let i = 0; i < effects.length; i += 1) {
      const { fn, deps } = effects[i];
      const changed =
        !deps || !prevDeps[i] || deps.length !== prevDeps[i].length || deps.some((d, j) => !Object.is(d, prevDeps[i][j]));
      if (changed) {
        if (typeof cleanups[i] === 'function') cleanups[i]();
        cleanups[i] = fn();
        prevDeps[i] = deps;
      }
    }
  }
  function render(nextProps) {
    renderOnce(nextProps);
    flushEffects();
    return renderOnce();
  }
  function findAll(node, pred, out = []) {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const child of node) findAll(child, pred, out);
      return out;
    }
    if (pred(node)) out.push(node);
    findAll(node.props?.children, pred, out);
    return out;
  }
  function textOf(node) {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    return textOf(node.props?.children);
  }
  render();
  return {
    mod,
    render,
    renderWithoutEffects: renderOnce,
    flushEffects,
    findAll,
    textOf,
    getRefs: () => refs,
    cleanup() {
      for (const fn of cleanups) if (typeof fn === 'function') fn();
      globalThis.document = prevDocument;
      globalThis.HTMLElement = prevHTMLElement;
    },
  };
}

const session = (id, overrides = {}) => ({
  sessionId: id,
  acpSessionId: null,
  agentId: 'claude',
  cwd: '/repo',
  title: id,
  modelId: 'anthropic/claude-sonnet-4-5',
  modeId: 'ask',
  createdAt: 1,
  updatedAt: 2,
  lastSource: 'user',
  ...overrides,
});

// 1 — reading width -----------------------------------------------------------
test('#79 caps transcript reading width without shrinking the scroll viewport', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const transcript = css.match(/\.transcript \{[^}]*\}/)?.[0] || '';
  assert.doesNotMatch(transcript, /max-width/, 'the scroll container stays full width');
  const child = css.match(/\.transcript > \* \{[^}]*\}/)?.[0] || '';
  assert.match(child, /flex-shrink:\s*0/);
  assert.match(child, /width:\s*100%/);
  assert.match(child, /max-width:\s*var\(--reading-max-width\)/, '#165: text uses the reading column');
  assert.match(child, /margin-inline:\s*auto/);
});

// 2 — history affordance + metadata ------------------------------------------
test('#79 history trigger has a visible label and rows show agent/model metadata', async () => {
  const h = await mountComponent("export * from './components/TopBar';", {
    sessions: [session('Fix the login flow', { updatedAt: 1000 }), session('Other', { agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash' })],
    activeSession: session('Fix the login flow', { updatedAt: 1000 }),
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: 1 },
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });
  try {
    let tree = h.render();
    const trigger = h.findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === 'All workspace sessions')[0];
    assert.ok(trigger, 'aria-label from older tests is preserved');
    assert.ok(h.findAll(trigger, (n) => n.props?.className === 'history-label').length === 1, 'trigger shows a visible History label');
    trigger.props.onClick();
    tree = h.render();
    const rows = h.findAll(tree, (n) => String(n.props?.className || '').includes('popover-item-hit'));
    assert.equal(rows.length, 2);
    assert.ok(h.textOf(rows[0]).includes('Claude · Sonnet'), 'history row shows agent and short model name');
    assert.ok(h.textOf(rows[1]).includes('OpenCode · DeepSeek'));
  } finally {
    h.cleanup();
  }
});

test('#79 sessionMetaLabel stays compact and tolerates missing metadata', async () => {
  const { sessionMetaLabel } = await bundleCjs("export * from './toolFormat';");
  assert.equal(sessionMetaLabel({ agentId: 'claude', modelId: 'anthropic/claude-sonnet-4-5' }), 'Claude · Sonnet');
  assert.equal(sessionMetaLabel({ agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash' }), 'OpenCode · DeepSeek');
  assert.equal(sessionMetaLabel({ agentId: 'codex', modelId: null }), 'Codex');
});

// 3 — live streaming timer ----------------------------------------------------
test('#79 liveTurnAttribution counts elapsed time while streaming', async () => {
  const { liveTurnAttribution, turnAttribution } = await bundleCjs("export * from './toolFormat';");
  assert.equal(liveTurnAttribution('Mock Sonnet', 4200), 'Mock Sonnet · 4.2s');
  assert.equal(liveTurnAttribution('Mock Sonnet', 0), 'Mock Sonnet · 0.0s');
  assert.equal(liveTurnAttribution('Mock Sonnet', 65_000), 'Mock Sonnet · 1m 5s');
  // Finished turns keep the original contract.
  assert.equal(turnAttribution('Mock Sonnet', 4000, true), 'Mock Sonnet');
  assert.equal(turnAttribution('Mock Sonnet', 4000), 'Mock Sonnet · 4.0s');
});

test('#79 streaming assistant header shows model name and live timer from the turn start', async () => {
  const { render } = await bundleCjs(`
    import { createElement } from 'react';
    import { renderToStaticMarkup } from 'react-dom/server';
    import { Transcript } from './components/Transcript';
    export const render = (props) => renderToStaticMarkup(createElement(Transcript, props));
  `);
  const base = {
    activeAgentName: 'Mock Agent',
    workspaceName: 'repo',
    canSendToHost: false,
    canAttachToHost: false,
    canOpenFiles: false,
    models: [{ id: 'm1', name: 'Mock Sonnet' }],
    activeModelId: 'm1',
    onSendToGemini: () => {},
    onAttachToGemini: () => {},
    onCopyText: () => {},
    onOpenFile: () => {},
    onOpenLink: () => {},
  };
  const realNow = Date.now;
  Date.now = () => 10_000;
  try {
    const html = render({
      ...base,
      items: [{ id: 'a1', turnId: 't1', kind: 'assistant', text: 'hi', streaming: true, startedAt: 5_000 }],
      activeTurnStartedAt: 5_000,
    });
    assert.match(html, /class="turn-attribution">Mock Sonnet · 5\.0s/);
    assert.doesNotMatch(html, /class="turn-attribution">Mock Agent</);

    const fallback = render({
      ...base,
      activeModelId: null,
      items: [{ id: 'a2', turnId: 't2', kind: 'assistant', text: 'x', streaming: true }],
    });
    assert.match(fallback, /class="turn-attribution">Mock Agent · 0\.0s/);
  } finally {
    Date.now = realNow;
  }
});

// 4 — empty-tab recents -------------------------------------------------------
test('#79 empty state lists the last three sessions under starter chips and switches on click', async () => {
  const { render } = await bundleCjs(`
    import { createElement } from 'react';
    import { renderToStaticMarkup } from 'react-dom/server';
    import { Transcript } from './components/Transcript';
    export const render = (props) => renderToStaticMarkup(createElement(Transcript, props));
  `);
  const html = render({
    items: [],
    activeAgentName: 'Claude',
    workspaceName: 'repo',
    canSendToHost: false,
    canAttachToHost: false,
    canOpenFiles: false,
    starterChips: [{ label: '/review', text: '/review ' }],
    onPickStarter: () => {},
    recentSessions: [
      session(' newest ', { sessionId: 's1', title: 'Newest', updatedAt: 300 }),
      session('s2', { title: 'Second', updatedAt: 200 }),
      session('s3', { title: 'Third', updatedAt: 100 }),
      session('s4', { title: 'Fourth', updatedAt: 50 }),
    ],
    onSelectSession: () => {},
  });
  assert.ok(html.indexOf('starter-chips') < html.indexOf('recent-sessions'), 'recents sit under the chips');
  assert.match(html, /Recent sessions/);
  assert.match(html, /aria-label="Open session Newest"/);
  assert.match(html, /Newest/);
  assert.match(html, /Third/);
  assert.doesNotMatch(html, /Fourth/, 'only the three most recent sessions are listed');
  assert.match(html, /class="recent-session-meta">Claude · Sonnet/);
});

test('#79 App passes sorted recent sessions and the switch handler into the empty state', () => {
  const src = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(src, /recentSessions=\{recentSessions\}/);
  assert.match(src, /onSelectSession=\{handleSelectSession\}/);
  assert.match(src, /activeTurnStartedAt=\{activeTurnStartedAt\}/);
});

// 5 — @ picker ---------------------------------------------------------------
test('#79 fuzzy ranking prefers prefix, segment, then subsequence matches', async () => {
  const { fuzzyScore, rankFiles } = await bundleCjs("export * from './fileRank';");
  const candidates = [
    'README.md',
    'src/ui/components/Transcript.tsx',
    'src/ui/components/TopBar.tsx',
    'src/ui/styles.css',
    'src/ui/toolFormat.ts',
  ];
  assert.equal(rankFiles(candidates, 'trns')[0], 'src/ui/components/Transcript.tsx');
  assert.equal(rankFiles(candidates, 'tb')[0], 'src/ui/components/TopBar.tsx');
  assert.equal(rankFiles(candidates, 'topbar')[0], 'src/ui/components/TopBar.tsx');
  assert.equal(rankFiles(candidates, 'readme')[0], 'README.md');
  assert.ok(fuzzyScore('src/ui/components/TopBar.tsx', 'tb') < fuzzyScore('src/ui/components/TopBar.tsx', 'zzz'));
  assert.deepEqual(rankFiles(candidates, ''), candidates, 'empty query keeps server order');
  // Directories are distinguishable by their trailing slash and never outrank a file with the same score.
  assert.deepEqual(rankFiles(['src/', 'src.ts'], 'src'), ['src.ts', 'src/']);
});

test('#79 @ picker renders minimal file/directory glyphs, badges, and ranked options', async () => {
  const h = await mountComponent("export * from './components/Composer';", {
    agents: [{ id: 'claude', name: 'Claude', status: 'available' }],
    selectedAgentId: 'claude',
    models: [],
    selectedModelId: null,
    modes: [],
    selectedMode: 'ask',
    commands: [],
    isStreaming: false,
    onSend: () => {},
    onStop: () => {},
    onSelectAgent: () => {},
    onSelectModel: () => {},
    onSelectMode: () => {},
    onSearchFiles: async () => ['README.md', 'src/ui/components/Transcript.tsx', 'src/ui/components/TopBar.tsx', 'src/ui/'],
  });
  try {
    const textarea = h.findAll(h.render(), (n) => n.type === 'textarea')[0];
    textarea.props.onChange({ target: { value: '@tb' } });
    h.render();
    await new Promise((r) => setTimeout(r, 150));
    h.renderWithoutEffects();
    const options = h.findAll(h.renderWithoutEffects(), (n) => n.props?.role === 'option');
    assert.ok(options.length >= 3);
    assert.match(h.textOf(options[0]), /TopBar\.tsx/, 'fuzzy match ranks TopBar.tsx first');
    const glyphs = h.findAll(options[0], (n) => n.props?.className === 'ac-file-icon');
    assert.equal(glyphs.length, 1, 'each row carries a minimal glyph');
    const dir = options.find((n) => {
      const title = h.findAll(n, (m) => m.props?.className === 'popover-item-title')[0];
      return title && h.textOf(title) === 'src/ui/';
    });
    assert.ok(dir, 'directory rows are present');
    assert.equal(h.findAll(dir, (n) => n.props?.className === 'ac-file-badge').length, 1);
    assert.equal(h.findAll(options[0], (n) => n.props?.className === 'ac-file-badge').length, 0, 'files need no badge');
  } finally {
    h.cleanup();
  }

  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  assert.match(css, /\.ac-file-icon \{[^}]*color:\s*var\(--fg-3\)/);
  assert.match(css, /\.ac-file-badge \{[^}]*color:\s*var\(--fg-3\)/);
});

test('#79 workspace file search returns fuzzy candidates and directory entries', async () => {
  const { createPrefsStore, createWorkspaceStore } = await import('../src/server/stores.mjs');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-79-files-'));
  const repo = path.join(dir, 'repo');
  try {
    mkdirSync(path.join(repo, 'src', 'ui'), { recursive: true });
    writeFileSync(path.join(repo, 'src', 'ui', 'Transcript.tsx'), 'export {};');
    writeFileSync(path.join(repo, 'src', 'ui', 'TopBar.tsx'), 'export {};');
    writeFileSync(path.join(repo, 'README.md'), 'hi');
    const ws = createWorkspaceStore(dir, createPrefsStore(dir), repo);
    const fuzzy = await ws.searchFiles(repo, 'trns', 25);
    assert.ok(fuzzy.includes('src/ui/Transcript.tsx'), 'subsequence query finds Transcript.tsx');
    const dirs = await ws.searchFiles(repo, 'ui', 25);
    assert.ok(dirs.includes('src/ui/'), 'directory entries carry a trailing slash');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Guardrails re-checked here so this bundle cannot silently reintroduce them.
test('#79 no new motion in the #45 region and no bright tokens in permission rules', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const block = css.slice(css.indexOf('/* #45 reading hierarchy'));
  assert.doesNotMatch(block, /animation|transition/);
  const permRules = css.match(/\.perm-[^{]*\{[^}]*\}/g) || [];
  for (const rule of permRules) {
    for (const banned of ['--warning-bg', '--warning-border', '--warning', '--accent']) {
      assert.ok(!rule.includes(`var(${banned})`), `permission rule must not use ${banned}`);
    }
  }
});
