import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

// #81: slidable conversation tabs. Pure helpers are unit-tested directly; the
// component's keyboard and global shortcut handlers run through a small React hook harness.
async function mountTopBarHarness(initialProps) {
  const { build } = await import('esbuild');
  const harnessPlugin = {
    name: 'topbar-81-harness',
    setup(b) {
      b.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, (args) => ({ path: args.path, namespace: 'react-81' }));
      b.onLoad({ filter: /.*/, namespace: 'react-81' }, (args) => {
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
    stdin: { contents: `export * from './components/TopBar';\nexport { __setHarness } from 'react';`, resolveDir: path.resolve('src/ui'), loader: 'tsx' },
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
  globalThis.HTMLElement = class {};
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

  mod.__setHarness({
    useRef(init) {
      const i = cursor.ref++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useState(init) {
      const i = cursor.state++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      const set = (val) => { states[i] = typeof val === 'function' ? val(states[i]) : val; };
      return [states[i], set];
    },
    useEffect(fn, deps) {
      effects[cursor.effect++] = { fn, deps };
    },
  });

  function renderOnce(nextProps) {
    if (nextProps) props = { ...props, ...nextProps };
    cursor = { ref: 0, state: 0, effect: 0 };
    effects.length = 0;
    tree = mod.TopBar(props);
    return tree;
  }
  function flushEffects() {
    for (let i = 0; i < effects.length; i += 1) {
      const { fn, deps } = effects[i];
      const changed = !deps || !prevDeps[i] || deps.length !== prevDeps[i].length || deps.some((d, j) => !Object.is(d, prevDeps[i][j]));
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
      for (const c of node) findAll(c, pred, out);
      return out;
    }
    if (pred(node)) out.push(node);
    if (node.props?.children !== undefined) findAll(node.props.children, pred, out);
    return out;
  }
  function cleanup() {
    for (const fn of cleanups) if (typeof fn === 'function') fn();
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
  }
  function dispatchDocument(type, event) {
    for (const fn of [...(docListeners.get(type) || [])]) fn(event);
  }
  return { mod, render, renderOnce, findAll, dispatchDocument, cleanup };
}

const WORKSPACE = { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv_1', pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null };
const SESSIONS = [
  { sessionId: 's1', conversationId: 'conv_1', createdAt: 1, updatedAt: 1, agentId: 'claude', modelId: 'claude-opus-5-5', title: 'One' },
  { sessionId: 's2', conversationId: 'conv_1', createdAt: 2, updatedAt: 2, agentId: 'claude', modelId: 'claude-sonnet-5-5', title: 'Two' },
  { sessionId: 's3', conversationId: 'conv_1', createdAt: 3, updatedAt: 3, agentId: 'claude', modelId: 'claude-haiku-5-5', title: 'Three' },
];

async function mountWith(overrides = {}) {
  const selected = [];
  const props = {
    sessions: SESSIONS,
    activeSession: SESSIONS[0],
    workspace: WORKSPACE,
    backgroundRuns: [],
    onSelectSession: (id) => selected.push(id),
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
    ...overrides,
  };
  const h = await mountTopBarHarness(props);
  h.render();
  return { h, selected };
}

const key = (k, extra = {}) => ({ key: k, altKey: false, target: { tagName: 'DIV' }, preventDefault() { this.prevented = true; }, ...extra });

test('stripOverflowState reports a side only when content is hidden on that side (#81)', async () => {
  const { h } = await mountWith();
  try {
    const { stripOverflowState } = h.mod;
    // Fits entirely: no arrows.
    assert.deepEqual(stripOverflowState({ scrollLeft: 0, scrollWidth: 300, clientWidth: 300 }), { canScrollLeft: false, canScrollRight: false });
    // At the start of an overflowing strip: only the right arrow.
    assert.deepEqual(stripOverflowState({ scrollLeft: 0, scrollWidth: 500, clientWidth: 300 }), { canScrollLeft: false, canScrollRight: true });
    // In the middle: both.
    assert.deepEqual(stripOverflowState({ scrollLeft: 100, scrollWidth: 500, clientWidth: 300 }), { canScrollLeft: true, canScrollRight: true });
    // At the end: only the left arrow.
    assert.deepEqual(stripOverflowState({ scrollLeft: 200, scrollWidth: 500, clientWidth: 300 }), { canScrollLeft: true, canScrollRight: false });
    // Sub-pixel rounding at the boundary must not show an arrow.
    assert.deepEqual(stripOverflowState({ scrollLeft: 199.6, scrollWidth: 500, clientWidth: 300 }), { canScrollLeft: true, canScrollRight: false });
  } finally {
    h.cleanup();
  }
});

test('slide distance is ~70% of the visible strip and smooth scrolling honours reduced motion (#81)', async () => {
  const { h } = await mountWith();
  try {
    assert.equal(h.mod.slideDistance(200), 140);
    assert.equal(h.mod.stripScrollBehavior(false), 'smooth');
    assert.equal(h.mod.stripScrollBehavior(true), 'auto');
  } finally {
    h.cleanup();
  }
});

test('vertical wheel over an overflowing strip scrolls it horizontally (#81)', async () => {
  const { h } = await mountWith();
  try {
    const { applyWheelToStrip, shouldSlideOnWheel } = h.mod;
    const strip = { scrollLeft: 10, scrollWidth: 500, clientWidth: 300 };
    const e = { deltaX: 0, deltaY: 40, prevented: false, preventDefault() { this.prevented = true; } };
    assert.equal(applyWheelToStrip(strip, e), true);
    assert.equal(e.prevented, true);
    assert.equal(strip.scrollLeft, 50);

    // Horizontal-dominant gestures (trackpad swipe) are left to the browser.
    const swipe = { deltaX: 30, deltaY: 5, prevented: false, preventDefault() { this.prevented = true; } };
    assert.equal(applyWheelToStrip(strip, swipe), false);
    assert.equal(swipe.prevented, false);
    assert.equal(strip.scrollLeft, 50);

    // A strip that fits never hijacks the wheel.
    const fits = { scrollLeft: 0, scrollWidth: 300, clientWidth: 300 };
    assert.equal(shouldSlideOnWheel(0, 40, false), false);
    assert.equal(applyWheelToStrip(fits, { deltaX: 0, deltaY: 40, preventDefault() {} }), false);
    assert.equal(fits.scrollLeft, 0);
  } finally {
    h.cleanup();
  }
});

test('click-drag slides the strip only after the 6px threshold (#81)', async () => {
  const { h } = await mountWith();
  try {
    const { stripDragScroll } = h.mod;
    const drag = { startX: 100, startScrollLeft: 50, dragging: false };
    // Jitter inside the threshold is still a click.
    assert.equal(stripDragScroll(drag, 106), null);
    assert.equal(stripDragScroll(drag, 94), null);
    // Exactly 6px is still a click; 7px is a drag.
    assert.equal(stripDragScroll(drag, 106), null);
    assert.equal(stripDragScroll(drag, 107), 43);
    // Past the threshold the strip follows the pointer (drag left reveals tabs on the right).
    assert.equal(stripDragScroll(drag, 80), 70);
    // Once dragging, it keeps tracking even when the pointer returns inside the threshold.
    drag.dragging = true;
    assert.equal(stripDragScroll(drag, 98), 52);
  } finally {
    h.cleanup();
  }
});

test('tablist ArrowLeft/ArrowRight wrap across visible tabs and Home/End jump to the ends (#81)', async () => {
  const { h, selected } = await mountWith();
  try {
    const strip = h.findAll(h.renderOnce(), (n) => n.props?.role === 'tablist')[0];
    assert.ok(strip?.props.onKeyDown, 'tablist must handle keydown');

    const press = (k) => strip.props.onKeyDown(key(k));
    press('ArrowRight'); // s1 -> s2
    assert.deepEqual(selected, ['s2']);
    press('ArrowLeft'); // active is still s1, so left wraps to s3
    assert.deepEqual(selected, ['s2', 's3']);
    press('End');
    assert.equal(selected.at(-1), 's3');
    press('Home');
    assert.equal(selected.at(-1), 's1');
    // Other keys are not claimed by the tablist.
    const before = selected.length;
    const e = key('a');
    strip.props.onKeyDown(e);
    assert.equal(selected.length, before);
    assert.equal(e.prevented, undefined);
  } finally {
    h.cleanup();
  }
});

test('Alt+ArrowLeft/ArrowRight switch to adjacent visible tabs with wrap (#81)', async () => {
  const { h, selected } = await mountWith({ activeSession: SESSIONS[2] });
  try {
    h.dispatchDocument('keydown', key('ArrowLeft', { altKey: true }));
    assert.deepEqual(selected, ['s2']);
    h.dispatchDocument('keydown', key('ArrowRight', { altKey: true }));
    assert.deepEqual(selected, ['s2', 's1']); // active s3 -> wraps to s1
  } finally {
    h.cleanup();
  }
});

test('Alt+Arrow shortcut ignores plain arrows, text fields, contenteditable, and open menus (#81)', async () => {
  const { h, selected } = await mountWith();
  try {
    // Plain arrow without Alt is not a shortcut.
    h.dispatchDocument('keydown', key('ArrowRight'));
    // Typing in text fields keeps the arrows for the caret.
    for (const tagName of ['INPUT', 'TEXTAREA', 'SELECT']) {
      h.dispatchDocument('keydown', key('ArrowRight', { altKey: true, target: { tagName } }));
    }
    h.dispatchDocument('keydown', key('ArrowRight', { altKey: true, target: { tagName: 'DIV', isContentEditable: true } }));
    assert.deepEqual(selected, []);

    // With the History menu open, Alt+Arrow must not switch tabs underneath it.
    const history = h.findAll(h.renderOnce(), (n) => n.props?.className === 'icon-btn history-trigger')[0];
    history.props.onClick();
    h.render();
    h.dispatchDocument('keydown', key('ArrowRight', { altKey: true }));
    assert.deepEqual(selected, []);
  } finally {
    h.cleanup();
  }
});

test('no slide arrows render while the strip is not overflowing (#81)', async () => {
  const { h } = await mountWith();
  try {
    const tree = h.renderOnce();
    assert.equal(h.findAll(tree, (n) => n.props?.className?.includes?.('tab-slide-btn')).length, 0);
  } finally {
    h.cleanup();
  }
});
