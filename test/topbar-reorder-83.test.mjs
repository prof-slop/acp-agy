import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

// #83: drag-to-reorder conversation tabs in the top tab strip.
async function loadTopBarModule() {
  const { build } = await import('esbuild');
  const stubPlugin = {
    name: 'topbar-83-stub',
    setup(b) {
      b.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, (args) => ({ path: args.path, namespace: 'react-83' }));
      b.onLoad({ filter: /.*/, namespace: 'react-83' }, (args) => {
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
      contents: `export * from './components/TopBar';\nexport { __setHarness } from 'react';`,
      resolveDir: path.resolve('src/ui'),
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    write: false,
    plugins: [stubPlugin],
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('reorderTabIds moves a tab to the target index and clamps bounds (#83)', async () => {
  const mod = await loadTopBarModule();
  assert.equal(typeof mod.reorderTabIds, 'function');

  // 2 tabs: [model1, model2] -> drag model1 right -> [model2, model1]
  assert.deepEqual(mod.reorderTabIds(['m1', 'm2'], 'm1', 1), ['m2', 'm1']);
  // 2 tabs: [model1, model2] -> drag model2 left -> [model2, model1]
  assert.deepEqual(mod.reorderTabIds(['m1', 'm2'], 'm2', 0), ['m2', 'm1']);
  // 3 tabs: move first to end, last to start, middle unchanged
  assert.deepEqual(mod.reorderTabIds(['a', 'b', 'c'], 'a', 2), ['b', 'c', 'a']);
  assert.deepEqual(mod.reorderTabIds(['a', 'b', 'c'], 'c', 0), ['c', 'a', 'b']);
  const same = ['a', 'b', 'c'];
  assert.equal(mod.reorderTabIds(same, 'b', 1), same, 'no-op move returns same reference');
  assert.equal(mod.reorderTabIds(same, 'missing', 0), same, 'unknown id is a no-op');
  assert.deepEqual(mod.reorderTabIds(['a', 'b', 'c'], 'a', 99), ['b', 'c', 'a'], 'clamps upper bound');
  assert.deepEqual(mod.reorderTabIds(['a', 'b', 'c'], 'c', -5), ['c', 'a', 'b'], 'clamps lower bound');
});

test('tabDropIndex switches slot only after crossing a neighbor tab midpoint (#83)', async () => {
  const mod = await loadTopBarModule();
  assert.equal(typeof mod.tabDropIndex, 'function');

  const two = [
    { left: 0, right: 80 },   // mid 40
    { left: 84, right: 164 }, // mid 124
  ];
  // Dragging tab 0 right: stays 0 until past tab 1 midpoint (124)
  assert.equal(mod.tabDropIndex(two, 60, 0), 0);
  assert.equal(mod.tabDropIndex(two, 120, 0), 0);
  assert.equal(mod.tabDropIndex(two, 125, 0), 1);

  // Dragging tab 1 left: stays 1 until past tab 0 midpoint (40)
  assert.equal(mod.tabDropIndex(two, 100, 1), 1);
  assert.equal(mod.tabDropIndex(two, 42, 1), 1);
  assert.equal(mod.tabDropIndex(two, 39, 1), 0);

  const three = [
    { left: 0, right: 80 },    // mid 40
    { left: 84, right: 164 },  // mid 124
    { left: 168, right: 248 }, // mid 208
  ];
  assert.equal(mod.tabDropIndex(three, 140, 0), 1);
  assert.equal(mod.tabDropIndex(three, 220, 0), 2);
  assert.equal(mod.tabDropIndex(three, 100, 2), 1);
  assert.equal(mod.tabDropIndex(three, 20, 2), 0);
});

test('selectVisibleTabs respects custom tabOrder and appends newly created tabs at the end (#83)', async () => {
  const mod = await loadTopBarModule();
  const s1 = { sessionId: 's1', conversationId: 'c1', createdAt: 100, updatedAt: 100, agentId: 'claude', modelId: 'opus', title: 'New session' };
  const s2 = { sessionId: 's2', conversationId: 'c1', createdAt: 200, updatedAt: 200, agentId: 'claude', modelId: 'sonnet', title: 'New session' };
  const s3 = { sessionId: 's3', conversationId: 'c1', createdAt: 300, updatedAt: 300, agentId: 'opencode', modelId: 'deepseek', title: 'New session' };

  // Default order without tabOrder: chronological [s1, s2, s3]
  assert.deepEqual(mod.selectVisibleTabs([s3, s1, s2], s1, 'c1').map((s) => s.sessionId), ['s1', 's2', 's3']);

  // Custom order [s2, s1] puts s2 before s1, and brand-new s3 appends at end
  assert.deepEqual(
    mod.selectVisibleTabs([s3, s1, s2], s1, 'c1', ['s2', 's1']).map((s) => s.sessionId),
    ['s2', 's1', 's3'],
  );

  // Full custom order [s3, s2, s1]
  assert.deepEqual(
    mod.selectVisibleTabs([s1, s2, s3], s2, 'c1', ['s3', 's2', 's1']).map((s) => s.sessionId),
    ['s3', 's2', 's1'],
  );
});

test('TopBar pointer drag on a 2-tab strip swaps [Model 1, Model 2] -> [Model 2, Model 1] without switching tabs (#83)', async () => {
  const mod = await loadTopBarModule();
  const refs = [];
  const states = [];
  let cursor = { ref: 0, state: 0 };
  mod.__setHarness({
    useRef(init) {
      const i = cursor.ref++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useState(init) {
      const i = cursor.state++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      const set = (val) => {
        states[i] = typeof val === 'function' ? val(states[i]) : val;
      };
      return [states[i], set];
    },
    useEffect() {},
  });

  const s1 = { sessionId: 's1', conversationId: 'c1', createdAt: 1, updatedAt: 1, agentId: 'claude', modelId: 'opus', title: 'New session' };
  const s2 = { sessionId: 's2', conversationId: 'c1', createdAt: 2, updatedAt: 2, agentId: 'claude', modelId: 'sonnet', title: 'New session' };
  const selected = [];
  const props = {
    sessions: [s1, s2],
    activeSession: s1,
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'c1', pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
    backgroundRuns: [],
    onSelectSession: (id) => selected.push(id),
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  };

  const renderOnce = () => {
    cursor = { ref: 0, state: 0 };
    return mod.TopBar(props);
  };
  const findAll = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (Array.isArray(node)) {
      for (const c of node) findAll(c, pred, out);
      return out;
    }
    if (pred(node)) out.push(node);
    if (node.props?.children !== undefined) findAll(node.props.children, pred, out);
    return out;
  };

  let tree = renderOnce();
  let wraps = findAll(tree, (n) => String(n.props?.className || '').includes('tab-pill-wrap'));
  assert.deepEqual(wraps.map((w) => w.props['data-session-id']), ['s1', 's2']);

  const strip = findAll(tree, (n) => n.props?.role === 'tablist')[0];
  const fakeWrap0 = {
    getAttribute: (k) => (k === 'data-session-id' ? 's1' : null),
    getBoundingClientRect: () => ({ left: 0, right: 80 }),
  };
  const fakeWrap1 = {
    getAttribute: (k) => (k === 'data-session-id' ? 's2' : null),
    getBoundingClientRect: () => ({ left: 84, right: 164 }),
  };
  const fakeStripEl = {
    scrollLeft: 0,
    scrollWidth: 164,
    clientWidth: 300,
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, right: 300 }),
    querySelectorAll: () => [fakeWrap0, fakeWrap1],
  };

  // Pointer down on tab 0 (s1), drag past tab 1 (s2) midpoint (124) -> live reorder!
  strip.props.onPointerDown({
    button: 0,
    isPrimary: true,
    clientX: 40,
    target: { closest: (sel) => (sel === '.tab-pill-wrap' ? fakeWrap0 : null) },
    currentTarget: fakeStripEl,
  });
  strip.props.onPointerMove({
    buttons: 1,
    pointerId: 1,
    clientX: 135,
    currentTarget: fakeStripEl,
  });

  // Trailing click must be suppressed so drag never switches the selected tab.
  let prevented = false;
  let stopped = false;
  strip.props.onClickCapture({
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; },
  });
  strip.props.onPointerUp();

  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.deepEqual(selected, []);

  tree = renderOnce();
  wraps = findAll(tree, (n) => String(n.props?.className || '').includes('tab-pill-wrap'));
  assert.deepEqual(wraps.map((w) => w.props['data-session-id']), ['s2', 's1']);
});

test('dragging two tabs of the same model preserves their stable labels so [DeepSeek, DeepSeek · 2] becomes [DeepSeek · 2, DeepSeek] (#84)', async () => {
  const mod = await loadTopBarModule();
  const ds1 = { sessionId: 's1', conversationId: 'c1', createdAt: 100, updatedAt: 100, agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: 'New session' };
  const ds2 = { sessionId: 's2', conversationId: 'c1', createdAt: 200, updatedAt: 200, agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: 'New session' };

  // Before reorder: [ds1, ds2] -> ['DeepSeek', 'DeepSeek · 2']
  const before = [ds1, ds2];
  assert.deepEqual(before.map((s) => mod.formatTabLabel(s, before)), ['DeepSeek', 'DeepSeek · 2']);

  // After drag-reorder: [ds2, ds1] -> labels must follow each session: ['DeepSeek · 2', 'DeepSeek']
  const after = [ds2, ds1];
  assert.deepEqual(after.map((s) => mod.formatTabLabel(s, after)), ['DeepSeek · 2', 'DeepSeek']);
});
