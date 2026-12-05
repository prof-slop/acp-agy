import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

async function mountTopBarHarness(initialProps) {
  const { build } = await import('esbuild');

  const harnessPlugin = {
    name: 'topbar-hook-harness',
    setup(b) {
      b.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, (args) => ({
        path: args.path,
        namespace: 'react-harness',
      }));
      b.onLoad({ filter: /.*/, namespace: 'react-harness' }, (args) => {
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
    stdin: {
      contents: `
        export * from './components/TopBar';
        export { __setHarness } from 'react';
      `,
      resolveDir: path.resolve('src/ui'),
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    write: false,
    plugins: [harnessPlugin],
  });

  const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);

  const prevDocument = globalThis.document;
  const prevHTMLElement = globalThis.HTMLElement;
  const docListeners = new Map();
  class FakeHTMLElement {}
  globalThis.HTMLElement = FakeHTMLElement;
  globalThis.document = {
    activeElement: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      docListeners.get(type)?.delete(fn);
    },
  };

  const refs = [];
  const states = [];
  const effects = [];
  const cleanups = [];
  const prevDeps = [];
  let cursor = { ref: 0, state: 0, effect: 0 };
  let props = { ...initialProps };
  let tree = null;

  const harness = {
    useRef(init) {
      const i = cursor.ref++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useState(init) {
      const i = cursor.state++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      const setState = (val) => {
        states[i] = typeof val === 'function' ? val(states[i]) : val;
      };
      return [states[i], setState];
    },
    useEffect(fn, deps) {
      const i = cursor.effect++;
      effects[i] = { fn, deps };
    },
  };
  mod.__setHarness(harness);

  function renderWithoutEffects(nextProps) {
    if (nextProps) props = { ...props, ...nextProps };
    cursor = { ref: 0, state: 0, effect: 0 };
    effects.length = 0;
    tree = mod.TopBar(props);
    return tree;
  }

  function flushEffects() {
    for (let i = 0; i < effects.length; i += 1) {
      const { fn, deps } = effects[i];
      const changed =
        !deps ||
        !prevDeps[i] ||
        deps.length !== prevDeps[i].length ||
        deps.some((d, j) => !Object.is(d, prevDeps[i][j]));
      if (changed) {
        if (typeof cleanups[i] === 'function') cleanups[i]();
        cleanups[i] = fn();
        prevDeps[i] = deps;
      }
    }
  }

  function render(nextProps) {
    renderWithoutEffects(nextProps);
    flushEffects();
    return renderWithoutEffects();
  }

  function findAll(node, pred, outList = []) {
    if (!node || typeof node !== 'object') return outList;
    if (Array.isArray(node)) {
      for (const child of node) findAll(child, pred, outList);
      return outList;
    }
    if (pred(node)) outList.push(node);
    const children = node.props?.children;
    if (children !== undefined) findAll(children, pred, outList);
    return outList;
  }

  function textOf(node) {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (typeof node === 'object' && node.props?.children !== undefined) return textOf(node.props.children);
    return '';
  }

  function cleanup() {
    for (const fn of cleanups) {
      if (typeof fn === 'function') fn();
    }
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
  }

  function dispatchDocument(type, event) {
    for (const fn of [...(docListeners.get(type) || [])]) fn(event);
  }

  return { mod, render, findAll, textOf, dispatchDocument, cleanup };
}

test('selectVisibleTabs filters by conversationId, sorts by createdAt asc, and falls back when conversationId is null (#43)', async () => {
  const h = await mountTopBarHarness({
    sessions: [],
    activeSession: null,
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });
  try {
    assert.equal(typeof h.mod.selectVisibleTabs, 'function');
    const s1 = { sessionId: 's1', conversationId: 'conv_1', createdAt: 100, updatedAt: 500, agentId: 'claude', modelId: 'opus', title: 'First' };
    const s2 = { sessionId: 's2', conversationId: 'conv_1', createdAt: 200, updatedAt: 300, agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: 'Second' };
    const sOther = { sessionId: 's3', conversationId: 'conv_2', createdAt: 150, updatedAt: 900, agentId: 'codex', modelId: 'gpt-6-luna', title: 'Other' };
    const sLegacy = { sessionId: 's4', conversationId: null, createdAt: 50, updatedAt: 600, agentId: 'claude', modelId: 'sonnet', title: 'Legacy' };

    // 1. Filters to conv_1 and sorts by createdAt asc (ignoring updatedAt order)
    const tabs1 = h.mod.selectVisibleTabs([sOther, s2, s1, sLegacy], s1, 'conv_1');
    assert.deepEqual(tabs1.map((s) => s.sessionId), ['s1', 's2']);

    // 2. Active session from another/legacy convo appears temporarily at end without mutating its conversationId
    const tabsWithLegacy = h.mod.selectVisibleTabs([sOther, s2, s1, sLegacy], sLegacy, 'conv_1');
    assert.deepEqual(tabsWithLegacy.map((s) => s.sessionId), ['s1', 's2', 's4']);
    assert.equal(sLegacy.conversationId, null);

    // 3. When conversationId is null (pinned/standalone), all workspace sessions appear sorted by createdAt asc
    const tabsNull = h.mod.selectVisibleTabs([sOther, s2, s1, sLegacy], s1, null);
    assert.deepEqual(tabsNull.map((s) => s.sessionId), ['s4', 's1', 's3', 's2']);
  } finally {
    h.cleanup();
  }
});

test('formatTabLabel derives concise model/agent labels and disambiguates duplicates (#43)', async () => {
  const h = await mountTopBarHarness({
    sessions: [],
    activeSession: null,
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });
  try {
    assert.equal(typeof h.mod.formatTabLabel, 'function');
    const opus = { sessionId: 's1', agentId: 'claude', modelId: 'anthropic/claude-opus-5-5', title: 'A' };
    const ds1 = { sessionId: 's2', agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: 'B' };
    const ds2 = { sessionId: 's3', agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: 'C' };
    const fallback = { sessionId: 's4', agentId: 'codex', modelId: null, title: 'D' };
    const all = [opus, ds1, ds2, fallback];

    assert.equal(h.mod.formatTabLabel(opus, all), 'Opus');
    assert.equal(h.mod.formatTabLabel(ds1, all), 'DeepSeek');
    assert.equal(h.mod.formatTabLabel(ds2, all), 'DeepSeek · 2');
    assert.equal(h.mod.formatTabLabel(fallback, all), 'Codex');
  } finally {
    h.cleanup();
  }
});

test('TopBar renders role="tablist" with tabs, busy dots, + button, and preserves history popover with 2-step delete (#43)', async () => {
  const selected = [];
  let createdCount = 0;
  const deleted = [];
  const s1 = { sessionId: 's1', conversationId: 'conv_1', createdAt: 100, updatedAt: 500, agentId: 'claude', modelId: 'opus', title: 'First task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const s2 = { sessionId: 's2', conversationId: 'conv_1', createdAt: 200, updatedAt: 400, agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: 'Second task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const sOther = { sessionId: 's3', conversationId: 'conv_2', createdAt: 150, updatedAt: 900, agentId: 'codex', modelId: 'gpt-6-luna', title: 'Other convo', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };

  const h = await mountTopBarHarness({
    sessions: [sOther, s1, s2],
    activeSession: s1,
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv_1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 },
    backgroundRuns: [{ sessionId: 's2', turnId: 't1', agentId: 'opencode', source: 'user', title: 'Second task', startedAt: 1 }],
    onSelectSession: (id) => selected.push(id),
    onNewSession: () => { createdCount += 1; },
    onDeleteSession: (id) => deleted.push(id),
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });

  try {
    let tree = h.render();
    const tablists = h.findAll(tree, (n) => n.props?.role === 'tablist');
    assert.equal(tablists.length, 1, 'TopBar must render a role="tablist"');

    const tabs = h.findAll(tree, (n) => n.props?.role === 'tab');
    assert.equal(tabs.length, 2, 'Only conv_1 sessions should appear as tabs');
    assert.equal(tabs[0].props['aria-selected'], true);
    assert.equal(tabs[1].props['aria-selected'], false);

    // Tab 2 (s2) is in backgroundRuns -> must show pulsing .dot.busy
    const busyDots = h.findAll(tabs[1], (n) => typeof n.props?.className === 'string' && n.props.className.includes('busy'));
    assert.equal(busyDots.length, 1);

    // Click inactive tab -> calls onSelectSession('s2')
    tabs[1].props.onClick();
    assert.deepEqual(selected, ['s2']);

    // Click + button -> calls onNewSession
    const addBtn = h.findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === 'New session')[0];
    assert.ok(addBtn, '+ new session button must exist');
    addBtn.props.onClick();
    assert.equal(createdCount, 1);

    // Open history popover -> lists all 3 workspace sessions including conv_2
    const histTrigger = h.findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === 'All workspace sessions')[0];
    assert.ok(histTrigger, 'compact history trigger must exist');
    histTrigger.props.onClick();
    tree = h.render();

    const rows = h.findAll(tree, (n) => n.type === 'button' && n.props?.className === 'popover-item-hit');
    assert.equal(rows.length, 3, 'history popover must show all 3 workspace sessions');
    assert.ok(rows.some((r) => h.textOf(r).includes('Other convo')));

    // Two-step delete confirmation still works
    const delBtn = h.findAll(tree, (n) => n.type === 'button' && n.props?.className === 'popover-delete')[0];
    delBtn.props.onClick();
    tree = h.render();
    const confirmBtn = h.findAll(tree, (n) => n.type === 'button' && n.props?.className === 'popover-delete-confirm')[0];
    assert.ok(confirmBtn, 'Delete? confirm button must appear');
    confirmBtn.props.onClick();
    assert.equal(deleted.length, 1);
  } finally {
    h.cleanup();
  }
});

test('tabs expose a sibling close button with two-step confirmation, Escape cancel, and no nested buttons (#56)', async () => {
  const deleted = [];
  const s1 = { sessionId: 's1', conversationId: 'conv_1', createdAt: 100, updatedAt: 500, agentId: 'claude', modelId: 'opus', title: 'First task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const s2 = { sessionId: 's2', conversationId: 'conv_1', createdAt: 200, updatedAt: 400, agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: 'Second task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const h = await mountTopBarHarness({
    sessions: [s1, s2],
    activeSession: s1,
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv_1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 },
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: (id) => deleted.push(id),
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });

  try {
    let tree = h.render();
    let wraps = h.findAll(tree, (n) => String(n.props?.className || '').includes('tab-pill-wrap'));
    assert.equal(wraps.length, 2, 'each tab is wrapped in .tab-pill-wrap');

    // Sibling buttons only: no button may contain another button.
    for (const wrap of wraps) {
      const buttons = h.findAll(wrap, (n) => n.type === 'button');
      assert.ok(buttons.length >= 2, 'tab wrap has the tab button plus close/confirm controls');
      for (const button of buttons) {
        assert.equal(
          h.findAll(button.props?.children, (n) => n.type === 'button').length,
          0,
          'buttons must never be nested inside other buttons',
        );
      }
    }

    let closeBtns = h.findAll(tree, (n) => n.type === 'button' && n.props?.className === 'tab-close-btn');
    assert.equal(closeBtns.length, 2, 'every tab gets a close button');
    assert.equal(closeBtns[0].props.title, 'Delete session');
    assert.equal(closeBtns[0].props['aria-label'], 'Delete session First task');
    assert.equal(h.textOf(closeBtns[0]), '×');

    closeBtns[0].props.onClick();
    tree = h.render();
    const confirm = h.findAll(tree, (n) => n.type === 'button' && n.props?.className === 'tab-delete-confirm');
    const cancel = h.findAll(tree, (n) => n.type === 'button' && n.props?.className === 'tab-delete-cancel');
    assert.equal(confirm.length, 1);
    assert.equal(cancel.length, 1);
    assert.equal(h.textOf(confirm[0]), 'Delete?');
    assert.equal(h.textOf(cancel[0]), '×');
    assert.equal(h.findAll(tree, (n) => n.props?.className === 'tab-confirm-group').length, 1);
    assert.equal(
      h.findAll(tree, (n) => n.props?.className === 'tab-close-btn').length,
      1,
      'the tab being confirmed shows inline controls instead of its × button',
    );

    // Cancel returns to the plain close affordance without deleting.
    cancel[0].props.onClick();
    tree = h.render();
    assert.equal(h.findAll(tree, (n) => n.props?.className === 'tab-delete-confirm').length, 0);
    assert.equal(h.findAll(tree, (n) => n.props?.className === 'tab-close-btn').length, 2);
    assert.deepEqual(deleted, []);

    // Escape cancels an open tab confirmation.
    h.findAll(tree, (n) => n.props?.className === 'tab-close-btn')[0].props.onClick();
    tree = h.render();
    assert.equal(h.findAll(tree, (n) => n.props?.className === 'tab-delete-confirm').length, 1);
    h.dispatchDocument('keydown', { key: 'Escape' });
    tree = h.render();
    assert.equal(h.findAll(tree, (n) => n.props?.className === 'tab-delete-confirm').length, 0);
    assert.deepEqual(deleted, []);

    // Delete? confirms the actual deletion.
    h.findAll(tree, (n) => n.props?.className === 'tab-close-btn')[0].props.onClick();
    tree = h.render();
    h.findAll(tree, (n) => n.props?.className === 'tab-delete-confirm')[0].props.onClick();
    assert.deepEqual(deleted, ['s1']);
  } finally {
    h.cleanup();
  }

  const src = readFileSync(path.resolve('src/ui/components/TopBar.tsx'), 'utf8');
  assert.match(src, /confirmTabDeleteId/);
  assert.match(src, /className="tab-close-btn"/);
  assert.match(src, /className="tab-delete-confirm"/);
  assert.match(src, /className="tab-delete-cancel"/);
  assert.match(src, /tab-pill-wrap/);
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  assert.match(css, /\.tab-close-btn\s*\{[^}]*opacity:\s*0;/);
  assert.match(css, /\.tab-pill-wrap:hover \.tab-close-btn[^{]*\{[^}]*opacity:\s*1;/);
  assert.match(css, /\.tab-pill\.active \{[^}]*background: var\(--surface-subtle\);[^}]*border-color: var\(--border-card\);[^}]*\}/);
});

test('history popover uses a dedicated delete action slot and full-row confirmation bar (#56)', async () => {
  const deleted = [];
  const s1 = { sessionId: 's1', conversationId: 'conv_1', createdAt: 100, updatedAt: 500, agentId: 'claude', modelId: 'opus', title: 'First task with a very long title', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const s2 = { sessionId: 's2', conversationId: 'conv_1', createdAt: 200, updatedAt: 400, agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: 'Second task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const h = await mountTopBarHarness({
    sessions: [s1, s2],
    activeSession: s1,
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv_1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 },
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: (id) => deleted.push(id),
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });

  try {
    let tree = h.render();
    h.findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === 'All workspace sessions')[0].props.onClick();
    tree = h.render();
    assert.equal(h.findAll(tree, (n) => n.props?.className === 'popover-delete').length, 2);

    h.findAll(tree, (n) => n.props?.className === 'popover-delete')[0].props.onClick();
    tree = h.render();

    const bars = h.findAll(tree, (n) => n.props?.className === 'popover-confirm-bar');
    assert.equal(bars.length, 1, 'confirmation renders as one full-row bar');
    assert.match(h.textOf(bars[0]), /First task with a very long title/);
    assert.equal(h.findAll(bars[0], (n) => n.props?.className === 'popover-confirm-title').length, 1);

    const confirm = h.findAll(bars[0], (n) => n.type === 'button' && n.props?.className === 'popover-delete-confirm')[0];
    const cancel = h.findAll(bars[0], (n) => n.type === 'button' && n.props?.className === 'popover-delete-cancel')[0];
    assert.ok(confirm && cancel, 'full-row bar has Delete? and Cancel controls');
    assert.equal(h.textOf(confirm), 'Delete?');
    assert.equal(h.textOf(cancel), 'Cancel');
    assert.equal(confirm.props.role, 'menuitem', 'keeps menu semantics');
    assert.equal(cancel.props.role, 'menuitem');

    cancel.props.onClick();
    tree = h.render();
    assert.equal(h.findAll(tree, (n) => n.props?.className === 'popover-confirm-bar').length, 0);
    assert.equal(h.findAll(tree, (n) => n.props?.className === 'popover-delete').length, 2);

    h.findAll(tree, (n) => n.props?.className === 'popover-delete')[0].props.onClick();
    tree = h.render();
    h.findAll(tree, (n) => n.props?.className === 'popover-delete-confirm')[0].props.onClick();
    assert.deepEqual(deleted, ['s1']);
  } finally {
    h.cleanup();
  }

  const src = readFileSync(path.resolve('src/ui/components/TopBar.tsx'), 'utf8');
  const row = src.match(/<button[^>]*popover-item-hit[\s\S]*?<\/button>/);
  assert.ok(row, 'session row activation button exists');
  assert.doesNotMatch(row[0], /popover-delete/, '#22: delete controls stay outside the row hit button');
  assert.match(src, /className="popover-confirm-bar"/);

  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const slot = css.match(/\.popover-delete\s*\{[^}]*\}/)?.[0] || '';
  assert.match(slot, /width:\s*22px;/);
  assert.match(slot, /flex:\s*0 0 22px;/);
  assert.match(slot, /opacity:\s*0\.45;/);
  assert.match(css, /\.popover-delete:hover[^{]*\{[^}]*var\(--danger\)/);
  assert.match(css, /\.popover-confirm-bar\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*gap:/s);
});
