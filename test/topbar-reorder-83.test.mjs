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

test('drag helpers: clamp, sibling shift and drop settle offset (#86)', async () => {
  const mod = await loadTopBarModule();
  const slots = [
    { left: 0, right: 80 },
    { left: 84, right: 164 },
    { left: 168, right: 248 },
  ];
  // The dragged tab cannot leave the row of tabs.
  assert.equal(mod.clampDragOffset(500, slots, 0), 168);
  assert.equal(mod.clampDragOffset(-500, slots, 2), -168);
  assert.equal(mod.clampDragOffset(30, slots, 1), 30);

  // Moving tab 0 to slot 2: tabs 1 and 2 slide left by width + gap; nothing else moves.
  const right = { fromIndex: 0, targetIndex: 2, shift: 84 };
  assert.deepEqual([0, 1, 2].map((i) => mod.siblingShift(i, right)), [0, -84, -84]);
  // Moving tab 2 to slot 1: only tab 1 slides right.
  const left = { fromIndex: 2, targetIndex: 1, shift: 84 };
  assert.deepEqual([0, 1, 2].map((i) => mod.siblingShift(i, left)), [0, 84, 0]);

  // Dropped 160px right into slot 2 (new left 168): drawn 8px short, then glides home.
  assert.equal(mod.dropSettleOffset(slots, 0, 2, 160), -8);
  assert.equal(mod.dropSettleOffset(slots, 2, 0, -168), 0);
  assert.equal(mod.dropSettleOffset(slots, 1, 1, 12), 12, 'no move: glide back from where it was');
});

function mountTopBar(mod, props) {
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
  return () => {
    cursor = { ref: 0, state: 0 };
    return mod.TopBar(props);
  };
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const c of node) findAll(c, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  if (node.props?.children !== undefined) findAll(node.props.children, pred, out);
  return out;
}

function threeTabFixture(mod) {
  const mk = (id, n) => ({ sessionId: id, conversationId: 'c1', createdAt: n, updatedAt: n, agentId: 'claude', modelId: `m${n}`, title: `Tab ${n}` });
  const tabs = [mk('a', 1), mk('b', 2), mk('c', 3)];
  const render = mountTopBar(mod, {
    sessions: tabs,
    activeSession: tabs[0],
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'c1', pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });
  const rects = { a: [0, 80], b: [84, 164], c: [168, 248] };
  const fakeWraps = ['a', 'b', 'c'].map((id) => ({
    getAttribute: (k) => (k === 'data-session-id' ? id : null),
    getBoundingClientRect: () => ({ left: rects[id][0], right: rects[id][1] }),
  }));
  const stripEl = {
    scrollLeft: 0,
    scrollWidth: 248,
    clientWidth: 400,
    setPointerCapture() {},
    getBoundingClientRect: () => ({ left: 0, right: 400 }),
    querySelectorAll: () => fakeWraps,
  };
  const strip = () => findAll(render(), (n) => n.props?.role === 'tablist')[0];
  const wraps = () => findAll(render(), (n) => String(n.props?.className || '').includes('tab-pill-wrap'));
  return { render, strip, wraps, stripEl, fakeWraps };
}

test('dragged tab follows the pointer and siblings slide aside; order commits only on drop (#86)', async () => {
  const mod = await loadTopBarModule();
  const fx = threeTabFixture(mod);
  const s = fx.strip();
  s.props.onPointerDown({
    button: 0,
    isPrimary: true,
    clientX: 40,
    target: { closest: (sel) => (sel === '.tab-pill-wrap' ? fx.fakeWraps[0] : null) },
    currentTarget: fx.stripEl,
  });
  s.props.onPointerMove({ buttons: 1, pointerId: 1, clientX: 140, currentTarget: fx.stripEl });

  // Mid-drag: order unchanged, dragged tab translated by the pointer delta, tab b shifted left.
  let wraps = fx.wraps();
  assert.deepEqual(wraps.map((w) => w.props['data-session-id']), ['a', 'b', 'c']);
  assert.match(wraps[0].props.className, /\bdragging\b/);
  assert.equal(wraps[0].props.style?.transform, 'translateX(100px)');
  assert.equal(wraps[1].props.style?.transform, 'translateX(-84px)');
  assert.equal(wraps[2].props.style, undefined);
  assert.match(fx.strip().props.className, /\bis-dragging\b/);

  // Drop: order commits, and the strip enters the one-frame settle state.
  fx.strip().props.onPointerUp();
  wraps = fx.wraps();
  assert.deepEqual(wraps.map((w) => w.props['data-session-id']), ['b', 'a', 'c']);
  assert.match(fx.strip().props.className, /\bis-settling\b/);
  assert.doesNotMatch(fx.strip().props.className, /\bis-dragging\b/);
  // Dropped 100px right into slot 1 (new left 84): drawn 16px right of its slot, then glides home.
  assert.equal(wraps[1].props.style?.transform, 'translateX(16px)');
  assert.equal(wraps[0].props.style, undefined, 'siblings carry no leftover shift after drop');

  // The settle frame clears itself.
  await new Promise((r) => setTimeout(r, 60));
  assert.doesNotMatch(fx.strip().props.className, /\bis-settling\b/);
  assert.equal(fx.wraps()[1].props.style, undefined);
});

test('pointer cancel mid-drag snaps back without reordering (#86)', async () => {
  const mod = await loadTopBarModule();
  const fx = threeTabFixture(mod);
  const s = fx.strip();
  s.props.onPointerDown({
    button: 0,
    isPrimary: true,
    clientX: 200,
    target: { closest: (sel) => (sel === '.tab-pill-wrap' ? fx.fakeWraps[2] : null) },
    currentTarget: fx.stripEl,
  });
  s.props.onPointerMove({ buttons: 1, pointerId: 1, clientX: 20, currentTarget: fx.stripEl });
  assert.equal(fx.wraps()[0].props.style?.transform, 'translateX(84px)', 'tab a slides right to make room');

  fx.strip().props.onPointerCancel();
  const wraps = fx.wraps();
  assert.deepEqual(wraps.map((w) => w.props['data-session-id']), ['a', 'b', 'c']);
  assert.ok(wraps.every((w) => w.props.style === undefined));
  assert.doesNotMatch(fx.strip().props.className, /\bis-dragging\b|\bis-settling\b/);
});
