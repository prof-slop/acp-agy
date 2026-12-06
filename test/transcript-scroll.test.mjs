import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

function extractCssRuleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return match ? match[1] : null;
}

test('Transcript keeps a pinned scroll at the bottom across a pane resize and preserves an unpinned position (#70)', async () => {
  const prevResizeObserver = globalThis.ResizeObserver;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  const observers = [];
  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) { this.targets.push(target); }
    unobserve(target) { this.targets = this.targets.filter((t) => t !== target); }
    disconnect() { this.disconnected = true; this.targets = []; }
    trigger() { if (!this.disconnected) this.callback([], this); }
  }

  let nextRafId = 1;
  const rafQueue = new Map();
  globalThis.ResizeObserver = FakeResizeObserver;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };
  const flushRaf = () => {
    const entries = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of entries) cb();
  };

  // A scroll container that clamps scrollTop like a browser does.
  function makeScrollEl({ scrollHeight, clientHeight, clientWidth }) {
    let top = 0;
    return {
      get scrollTop() { return top; },
      set scrollTop(value) {
        const max = Math.max(0, this.scrollHeight - this.clientHeight);
        top = Math.max(0, Math.min(value, max));
      },
      scrollHeight,
      clientHeight,
      clientWidth,
    };
  }

  try {
    const { render } = await mountTranscriptHarness();
    const props = {
      activeAgentName: 'Claude Code',
      workspaceName: 'repo',
      canSendToHost: false,
      canAttachToHost: false,
      canOpenFiles: false,
      onSendToGemini: () => {},
      onAttachToGemini: () => {},
      onCopyText: () => {},
      onOpenFile: () => {},
      onOpenLink: () => {},
      sessionKey: 's1',
      items: [{ id: 'a1', kind: 'assistant', text: 'hello', streaming: false }],
    };

    const scrollEl = makeScrollEl({ scrollHeight: 1000, clientHeight: 200, clientWidth: 400 });
    let view = render(props, scrollEl);
    flushRaf();
    flushRaf();
    assert.equal(scrollEl.scrollTop, 800, 'transcript starts pinned at the bottom');
    assert.equal(observers.length, 1, 'exactly one ResizeObserver is attached to the transcript');
    assert.equal(observers[0].targets[0], scrollEl, 'the observer watches the transcript viewport');

    // --- Pinned: dragging the pane narrower must not unpin or move the view ---
    scrollEl.clientWidth = 320;
    scrollEl.scrollHeight = 1400; // content re-wraps and grows
    // The browser emits a scroll event while it re-clamps scrollTop, before
    // the ResizeObserver callback runs.
    view.main.props.onScroll();
    view = render(props, scrollEl);
    assert.ok(!view.pill, 'a resize must not show the Jump to latest pill');
    observers[0].trigger();
    flushRaf();
    assert.equal(scrollEl.scrollTop, 1200, 'a pinned transcript stays pinned to the bottom after the resize');
    // A late scroll event (delivered after the observer) must not unpin either.
    view.main.props.onScroll();
    view = render(props, scrollEl);
    assert.ok(!view.pill, 'still no Jump to latest pill after the resize');
    // Stickiness survived: the next streaming chunk still auto-scrolls.
    render({ ...props, items: [{ id: 'a1', kind: 'assistant', text: 'hello', streaming: true }] }, scrollEl);
    flushRaf();
    flushRaf();
    assert.equal(scrollEl.scrollTop, 1200, 'sticky auto-scroll still works after the resize');

    // --- Unpinned: a resize must preserve the user's position ---
    scrollEl.scrollTop = 400;
    view.main.props.onScroll();
    view = render(props, scrollEl);
    assert.ok(view.pill, 'scrolling up shows the Jump to latest pill');

    scrollEl.clientWidth = 280;
    scrollEl.scrollHeight = 1600; // content re-wraps and grows again
    scrollEl.scrollTop = 400;
    view.main.props.onScroll(); // resize-induced scroll event
    observers[0].trigger();
    flushRaf();
    assert.equal(scrollEl.scrollTop, 400, 'an unpinned transcript keeps the user position across a resize');
    assert.notEqual(scrollEl.scrollTop, 0, 'an unpinned transcript must not snap to the top');
    assert.notEqual(scrollEl.scrollTop, 1400, 'an unpinned transcript must not snap to the bottom');
    view = render(props, scrollEl);
    assert.ok(view.pill, 'the Jump to latest pill stays visible while unpinned');
  } finally {
    globalThis.ResizeObserver = prevResizeObserver;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

test('Transcript re-attaches the resize observer when the empty-state <main> is swapped (#70)', async () => {
  const prevResizeObserver = globalThis.ResizeObserver;
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  const observers = [];
  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.targets = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) { this.targets.push(target); }
    unobserve(target) { this.targets = this.targets.filter((t) => t !== target); }
    disconnect() { this.disconnected = true; this.targets = []; }
    trigger() { if (!this.disconnected) this.callback([], this); }
  }
  globalThis.ResizeObserver = FakeResizeObserver;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};

  try {
    const { render } = await mountTranscriptHarness();
    const props = {
      activeAgentName: 'Claude Code',
      workspaceName: 'repo',
      canSendToHost: false,
      canAttachToHost: false,
      canOpenFiles: false,
      onSendToGemini: () => {},
      onAttachToGemini: () => {},
      onCopyText: () => {},
      onOpenFile: () => {},
      onOpenLink: () => {},
      sessionKey: 's1',
    };

    // Empty state first, then the populated transcript.
    const emptyEl = { scrollTop: 0, scrollHeight: 100, clientHeight: 100, clientWidth: 400 };
    render({ ...props, items: [] }, emptyEl);
    assert.equal(observers.length, 1, 'the observer is attached in the empty state');
    assert.equal(observers[0].targets[0], emptyEl, 'the observer watches the empty-state viewport');

    const populatedEl = { scrollTop: 0, scrollHeight: 500, clientHeight: 100, clientWidth: 400 };
    render({ ...props, items: [{ id: 'a1', kind: 'assistant', text: 'hi', streaming: false }] }, populatedEl);
    assert.equal(observers.length, 2, 'the observer is re-attached when the viewport node changes');
    assert.equal(observers[0].disconnected, true, 'the stale observer is disconnected');
    assert.equal(observers[1].targets[0], populatedEl, 'the new observer watches the populated viewport');
  } finally {
    globalThis.ResizeObserver = prevResizeObserver;
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

test('styles.css prevents flex collapse of .transcript children and .code-block (#27)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

  const transcriptRule = extractCssRuleBody(css, '.transcript');
  assert.ok(transcriptRule, '.transcript rule must exist');
  assert.match(transcriptRule, /min-height:\s*0\s*;/, '.transcript must have min-height: 0');

  const transcriptChildrenRule = extractCssRuleBody(css, '.transcript > *');
  assert.ok(transcriptChildrenRule, '.transcript > * rule must exist');
  assert.match(transcriptChildrenRule, /flex-shrink:\s*0\s*;/, '.transcript > * must have flex-shrink: 0');

  const codeBlockRule = extractCssRuleBody(css, '.code-block');
  assert.ok(codeBlockRule, '.code-block rule must exist');
  assert.match(codeBlockRule, /flex-shrink:\s*0\s*;/, '.code-block must have flex-shrink: 0');
});

test('styles.css gives the transcript bottom clearance so the Jump to latest pill never covers the bottom-most tool row (#74)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

  const transcriptRule = extractCssRuleBody(css, '.transcript');
  assert.ok(transcriptRule, '.transcript rule must exist');
  const paddingMatch = transcriptRule.match(/padding-bottom:\s*([\d.]+)px\s*;/);
  assert.ok(paddingMatch, '.transcript must declare an explicit padding-bottom clearance');
  const clearancePx = Number.parseFloat(paddingMatch[1]);

  const pillRule = extractCssRuleBody(css, '.jump-latest-pill');
  assert.ok(pillRule, '.jump-latest-pill rule must exist');
  assert.match(pillRule, /position:\s*absolute\s*;/, 'the pill must float over the transcript viewport');
  const pillBottomMatch = pillRule.match(/bottom:\s*([\d.]+)px\s*;/);
  assert.ok(pillBottomMatch, 'the pill must declare its bottom offset');
  const pillBottomPx = Number.parseFloat(pillBottomMatch[1]);

  // The pill is ~25px tall (4px vertical padding, ~11.5px text, 1px border),
  // so it reaches ~35px up from its bottom offset. The transcript clearance
  // must exceed the pill's full vertical footprint plus breathing room, or the
  // bottom-most tool row stays hidden underneath the pill when pinned or
  // scrolled only slightly up.
  assert.ok(
    clearancePx >= pillBottomPx + 25 + 4,
    `transcript padding-bottom (${clearancePx}px) must clear the pill footprint (bottom ${pillBottomPx}px + ~25px height + 4px margin)`,
  );

  // The clearance must hold at the narrowest supported pane widths too: tool
  // rows span the full transcript width, so no horizontal pill placement can
  // avoid them — only the vertical clearance guarantees visibility.
  const pillHorizontal = /left:\s*50%/.test(pillRule) || /right:\s*[\d.]+px/.test(pillRule);
  assert.ok(pillHorizontal, 'the pill must be horizontally anchored (centered or right) for narrow 360-420px panes');
});

async function mountTranscriptHarness() {
  const { build } = await import('esbuild');
  // Provide a minimal React + jsx-runtime harness so we can drive Transcript's real
  // hooks, refs, effects, and event handlers across multiple renders in Node.
  const harnessPlugin = {
    name: 'transcript-hook-harness',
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
        export * from './components/Transcript';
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

  const refs = [];
  const states = [];
  const effects = [];
  const cleanups = [];
  let cursor = { ref: 0, state: 0, effect: 0 };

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

  const prevDeps = [];
  let lastTree = null;

  function findByClass(node, cls) {
    if (!node || typeof node !== 'object') return null;
    if (typeof node.props?.className === 'string' && node.props.className.split(/\s+/).includes(cls)) {
      return node;
    }
    const children = Array.isArray(node.props?.children) ? node.props.children : [node.props?.children];
    for (const child of children) {
      if (Array.isArray(child)) {
        for (const c of child) {
          const hit = findByClass(c, cls);
          if (hit) return hit;
        }
      } else {
        const hit = findByClass(child, cls);
        if (hit) return hit;
      }
    }
    return null;
  }

  function render(props, scrollEl) {
    cursor = { ref: 0, state: 0, effect: 0 };
    effects.length = 0;
    lastTree = mod.Transcript(props);
    const main = findByClass(lastTree, 'transcript');
    if (main && typeof main.props.ref === 'object' && main.props.ref !== null) {
      main.props.ref.current = scrollEl;
    }
    for (let i = 0; i < effects.length; i += 1) {
      const e = effects[i];
      const prev = prevDeps[i];
      const changed = !prev || !e.deps || e.deps.length !== prev.length || e.deps.some((d, idx) => !Object.is(d, prev[idx]));
      if (changed) {
        if (typeof cleanups[i] === 'function') cleanups[i]();
        cleanups[i] = e.fn();
        prevDeps[i] = e.deps;
      }
    }
    return {
      tree: lastTree,
      main,
      pill: findByClass(lastTree, 'jump-latest-pill'),
    };
  }

  return { render };
}

test('Transcript unpins auto-scroll immediately on wheel up or touchStart mid-stream (#27)', async () => {
  let nextRafId = 1;
  const rafQueue = new Map();
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;

  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };

  const flushRaf = () => {
    const entries = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of entries) cb();
  };

  try {
    const { render } = await mountTranscriptHarness();
    const scrollEl = { scrollTop: 900, scrollHeight: 1000, clientHeight: 100 };
    const baseProps = {
      activeAgentName: 'Claude Code',
      workspaceName: 'repo',
      canSendToHost: false,
      canAttachToHost: false,
      canOpenFiles: false,
      onSendToGemini: () => {},
      onAttachToGemini: () => {},
      onCopyText: () => {},
      onOpenFile: () => {},
      onOpenLink: () => {},
      sessionKey: 's1',
    };

    // Initial render at bottom, flush rAF frames so auto-scroll finishes normally
    let view = render({
      ...baseProps,
      items: [{ id: 'a1', kind: 'assistant', text: 'chunk 1', streaming: true }],
    }, scrollEl);
    flushRaf();
    flushRaf();
    assert.equal(scrollEl.scrollTop, 1000);

    // Next streaming chunk schedules rAF #1, and suppose inner programmaticScroll rAF is active
    scrollEl.scrollHeight = 1100;
    view = render({
      ...baseProps,
      items: [{ id: 'a1', kind: 'assistant', text: 'chunk 1 chunk 2', streaming: true }],
    }, scrollEl);
    // Run outer rAF (sets programmaticScrollRef = true, scrollTop = 1100, schedules inner rAF to clear)
    flushRaf();
    assert.equal(scrollEl.scrollTop, 1100);
    assert.equal(rafQueue.size, 1, 'inner programmaticScroll clear rAF is pending');

    // User scrolls wheel UP while programmaticScrollRef is STILL true!
    assert.equal(typeof view.main.props.onWheel, 'function', 'main must attach onWheel');
    assert.equal(typeof view.main.props.onTouchStart, 'function', 'main must attach onTouchStart');
    view.main.props.onWheel({ deltaY: -40 });
    scrollEl.scrollTop = 800; // user moved 200px above bottom (distance = 1100 - 800 - 100 = 200 > 36)
    view.main.props.onScroll();

    // Flush inner rAF and arrive another streaming chunk: scrollTop must NOT snap back to bottom!
    flushRaf();
    scrollEl.scrollHeight = 1250;
    view = render({
      ...baseProps,
      items: [{ id: 'a1', kind: 'assistant', text: 'chunk 1 chunk 2 chunk 3', streaming: true }],
    }, scrollEl);
    flushRaf();
    assert.equal(scrollEl.scrollTop, 800, 'scrollTop must remain unpinned after wheel-up mid-stream');
    assert.ok(view.pill, 'Jump to latest pill must be visible when unpinned above bottom');

    // Wheel down alone when already at bottom should NOT unpin
    view.pill.props.onClick(); // Jump to latest re-pins
    flushRaf();
    assert.equal(scrollEl.scrollTop, 1250);
    view.main.props.onWheel({ deltaY: 40 });
    scrollEl.scrollHeight = 1350;
    view = render({
      ...baseProps,
      items: [{ id: 'a1', kind: 'assistant', text: 'chunk 1..4', streaming: true }],
    }, scrollEl);
    flushRaf();
    flushRaf();
    assert.equal(scrollEl.scrollTop, 1350, 'scrolling down keeps auto-scroll active');

    // TouchStart while an outer rAF is pending cancels it and unpins
    scrollEl.scrollHeight = 1450;
    view = render({
      ...baseProps,
      items: [{ id: 'a1', kind: 'assistant', text: 'chunk 1..5', streaming: true }],
    }, scrollEl);
    assert.equal(rafQueue.size, 1, 'auto-scroll rAF is pending');
    view.main.props.onTouchStart();
    assert.equal(rafQueue.size, 0, 'onTouchStart must cancel pending auto-scroll rAF');
    scrollEl.scrollTop = 900;
    view.main.props.onScroll();
    flushRaf();
    assert.equal(scrollEl.scrollTop, 900, 'scrollTop must stay at user touch position');
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

async function mountTranscriptExportHarness(exportName) {
  const { build } = await import('esbuild');
  const harnessPlugin = {
    name: `transcript-sub-harness-${exportName}`,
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
        export * from './components/Transcript';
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
  const refs = [];
  const states = [];
  const effects = [];
  const cleanups = [];
  const prevDeps = [];
  let cursor = { ref: 0, state: 0, effect: 0 };

  mod.__setHarness({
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
  });

  function findAll(node, pred, outList = []) {
    if (!node || typeof node !== 'object') return outList;
    if (Array.isArray(node)) {
      for (const c of node) findAll(c, pred, outList);
      return outList;
    }
    if (pred(node)) outList.push(node);
    if (node.props?.children !== undefined) findAll(node.props.children, pred, outList);
    return outList;
  }

  function textOf(node) {
    if (node == null || typeof node === 'boolean') return '';
    if (typeof node === 'string' || typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(textOf).join('');
    if (typeof node === 'object' && node.props?.children !== undefined) return textOf(node.props.children);
    return '';
  }

  function renderOnce(props, scrollEl) {
    cursor = { ref: 0, state: 0, effect: 0 };
    effects.length = 0;
    const fn = mod[exportName];
    assert.equal(typeof fn, 'function', `${exportName} must be exported from Transcript.tsx`);
    const tree = fn(props);
    if (scrollEl) {
      const scrollNode = findAll(tree, (n) => typeof n.props?.className === 'string' && n.props.className.includes('thought-scroll'))[0];
      if (scrollNode && scrollNode.props?.ref && typeof scrollNode.props.ref === 'object') {
        scrollNode.props.ref.current = scrollEl;
      }
    }
    for (let i = 0; i < effects.length; i += 1) {
      const e = effects[i];
      const prev = prevDeps[i];
      const changed = !prev || !e.deps || e.deps.length !== prev.length || e.deps.some((d, idx) => !Object.is(d, prev[idx]));
      if (changed) {
        if (typeof cleanups[i] === 'function') cleanups[i]();
        cleanups[i] = e.fn();
        prevDeps[i] = e.deps;
      }
    }
    return tree;
  }

  function render(props, scrollEl) {
    renderOnce(props, scrollEl);
    return renderOnce(props, scrollEl);
  }

  function cleanup() {
    for (const fn of cleanups) {
      if (typeof fn === 'function') fn();
    }
  }

  return { mod, render, findAll, textOf, cleanup };
}

test('multi-tool groups start collapsed, single tools stay ungrouped, and failed groups auto-expand once (#43)', async () => {
  // 1. Single tool renders directly without .tool-group-toggle
  const tHarness = await mountTranscriptExportHarness('Transcript');
  try {
    const singleTree = tHarness.render({
      items: [{ id: 't1', kind: 'tool', title: 'Read', status: 'completed' }],
      activeAgentName: 'Claude',
      workspaceName: 'repo',
      canSendToHost: false,
      canAttachToHost: false,
      canOpenFiles: false,
      onSendToGemini: () => {},
      onAttachToGemini: () => {},
      onCopyText: () => {},
      onOpenFile: () => {},
      onOpenLink: () => {},
      sessionKey: 's1',
    });
    assert.equal(
      tHarness.findAll(singleTree, (n) => String(n.props?.className || '').includes('tool-group-toggle')).length,
      0,
      'single tool must not render an outer tool-group toggle',
    );
  } finally {
    tHarness.cleanup();
  }

  // 2-4. Multi-tool ToolGroupBlock starts collapsed, toggles on click, auto-expands once on failure
  const gHarness = await mountTranscriptExportHarness('ToolGroupBlock');
  try {
    const completedTools = [
      { id: 't1', kind: 'tool', title: 'read a', status: 'completed' },
      { id: 't2', kind: 'tool', title: 'read b', status: 'completed' },
      { id: 't3', kind: 'tool', title: 'read c', status: 'completed' },
    ];
    let tree = gHarness.render({ items: completedTools, canOpenFiles: false, onOpenFile: () => {} });
    let toggle = gHarness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.ok(toggle, 'multi-tool group must render .tool-group-toggle');
    assert.equal(toggle.props['aria-expanded'], false);
    assert.equal(gHarness.findAll(tree, (n) => n.props?.className === 'tool-group-list').length, 0, 'collapsed group must not mount children');

    // Click to open
    toggle.props.onClick();
    tree = gHarness.render({ items: completedTools, canOpenFiles: false, onOpenFile: () => {} });
    toggle = gHarness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.equal(toggle.props['aria-expanded'], true);
    const list = gHarness.findAll(tree, (n) => n.props?.className === 'tool-group-list')[0];
    assert.ok(list, 'expanded group mounts .tool-group-list');
    assert.equal(list.props.children.length, 3);

    // Click to collapse again
    toggle.props.onClick();
    tree = gHarness.render({ items: completedTools, canOpenFiles: false, onOpenFile: () => {} });
    toggle = gHarness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.equal(toggle.props['aria-expanded'], false);
  } finally {
    gHarness.cleanup();
  }

  // Auto-expand once on failure, and stay collapsed if user manually closes it afterward
  const fHarness = await mountTranscriptExportHarness('ToolGroupBlock');
  try {
    const running = [
      { id: 't1', kind: 'tool', title: 'step 1', status: 'completed' },
      { id: 't2', kind: 'tool', title: 'step 2', status: 'in_progress' },
    ];
    let tree = fHarness.render({ items: running, canOpenFiles: false, onOpenFile: () => {} });
    let toggle = fHarness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.equal(toggle.props['aria-expanded'], false, 'running group starts collapsed');

    const failed = [
      { id: 't1', kind: 'tool', title: 'step 1', status: 'completed' },
      { id: 't2', kind: 'tool', title: 'step 2', status: 'failed' },
    ];
    tree = fHarness.render({ items: failed, canOpenFiles: false, onOpenFile: () => {} });
    toggle = fHarness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.equal(toggle.props['aria-expanded'], true, 'group must auto-expand once when a tool fails');

    // User manually collapses it -> subsequent render must NOT re-open it
    toggle.props.onClick();
    tree = fHarness.render({ items: [...failed], canOpenFiles: false, onOpenFile: () => {} });
    toggle = fHarness.findAll(tree, (n) => String(n.props?.className || '').includes('tool-group-toggle'))[0];
    assert.equal(toggle.props['aria-expanded'], false, 'manually collapsed failed group must stay collapsed');
  } finally {
    fHarness.cleanup();
  }
});

test('A1 ThoughtRow auto-scrolls while live, unpins with Follow pill on scroll-up, respects manual expand/collapse, and auto-collapses on finish (#43)', async () => {
  let nextRafId = 1;
  const rafQueue = new Map();
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    rafQueue.delete(id);
  };
  const flushRaf = () => {
    const entries = Array.from(rafQueue.entries());
    rafQueue.clear();
    for (const [, cb] of entries) cb();
  };

  try {
    // 1-3: Live auto-scroll -> scroll-up unpins w/ Follow pill -> Follow re-pins -> streaming false auto-collapses
    const h1 = await mountTranscriptExportHarness('ThoughtRow');
    try {
      const scrollEl = { scrollTop: 0, scrollHeight: 240, clientHeight: 82 };
      let tree = h1.render({ item: { id: 'th1', kind: 'thought', text: 'line 1\nline 2', streaming: true, durationMs: 2000 } }, scrollEl);
      flushRaf();
      flushRaf();
      let scrollNode = h1.findAll(tree, (n) => String(n.props?.className || '').includes('thought-scroll'))[0];
      assert.ok(scrollNode, 'streaming ThoughtRow must render .thought-scroll');
      assert.ok(scrollNode.props.className.includes('live'), 'streaming ThoughtRow starts in live mode');
      assert.equal(scrollEl.scrollTop, 240, 'live ThoughtRow auto-scrolls to scrollHeight');

      // User scrolls up inside thought viewport
      scrollNode.props.onWheel({ deltaY: -20 });
      scrollEl.scrollTop = 40;
      scrollNode.props.onScroll();
      scrollEl.scrollHeight = 320;
      tree = h1.render({ item: { id: 'th1', kind: 'thought', text: 'line 1\nline 2\nline 3', streaming: true, durationMs: 3000 } }, scrollEl);
      flushRaf();
      assert.equal(scrollEl.scrollTop, 40, 'unpinned ThoughtRow must not yank scrollTop back to bottom');
      const followBtn = h1.findAll(tree, (n) => String(n.props?.className || '').includes('thought-follow-pill'))[0];
      assert.ok(followBtn, 'Follow pill must appear when unpinned while streaming');

      // Click Follow -> re-pins and jumps to bottom
      followBtn.props.onClick({ stopPropagation() {} });
      flushRaf();
      assert.equal(scrollEl.scrollTop, 320, 'Follow button must jump to bottom');

      // Finish streaming while in live mode -> auto-collapses to Thought for Ns
      tree = h1.render({ item: { id: 'th1', kind: 'thought', text: 'line 1\nline 2\nline 3', streaming: false, durationMs: 5000 } }, scrollEl);
      assert.equal(
        h1.findAll(tree, (n) => String(n.props?.className || '').includes('thought-scroll')).length,
        0,
        'live ThoughtRow must auto-collapse when streaming finishes',
      );
      assert.match(h1.textOf(tree), /Thought for 5s/);
    } finally {
      h1.cleanup();
    }

    // 4: Manual Expand while streaming stays expanded after streaming finishes
    const h2 = await mountTranscriptExportHarness('ThoughtRow');
    try {
      const scrollEl = { scrollTop: 0, scrollHeight: 200, clientHeight: 82 };
      let tree = h2.render({ item: { id: 'th2', kind: 'thought', text: 'thinking…', streaming: true, durationMs: 1000 } }, scrollEl);
      const expBtn = h2.findAll(tree, (n) => String(n.props?.className || '').includes('thought-expand-btn'))[0];
      assert.ok(expBtn, 'Expand button must be rendered while live');
      expBtn.props.onClick({ stopPropagation() {} });
      tree = h2.render({ item: { id: 'th2', kind: 'thought', text: 'thinking… done', streaming: false, durationMs: 4000 } }, scrollEl);
      const scrollNode = h2.findAll(tree, (n) => String(n.props?.className || '').includes('thought-scroll'))[0];
      assert.ok(scrollNode && scrollNode.props.className.includes('expanded'), 'manually expanded ThoughtRow must stay expanded after streaming ends');
    } finally {
      h2.cleanup();
    }

    // 5: Manual Collapse while streaming survives further deltas
    const h3 = await mountTranscriptExportHarness('ThoughtRow');
    try {
      const scrollEl = { scrollTop: 0, scrollHeight: 200, clientHeight: 82 };
      let tree = h3.render({ item: { id: 'th3', kind: 'thought', text: 'chunk 1', streaming: true, durationMs: 1000 } }, scrollEl);
      const head = h3.findAll(tree, (n) => n.type === 'button' && n.props?.className === 'thought-head')[0];
      assert.ok(head, 'ThoughtRow header must exist');
      head.props.onClick();
      tree = h3.render({ item: { id: 'th3', kind: 'thought', text: 'chunk 1 chunk 2', streaming: true, durationMs: 2000 } }, scrollEl);
      assert.equal(
        h3.findAll(tree, (n) => String(n.props?.className || '').includes('thought-scroll')).length,
        0,
        'manually collapsed ThoughtRow must stay collapsed across subsequent deltas',
      );
    } finally {
      h3.cleanup();
    }
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});

test('styles.css hides live thought scrollbar with top fade, styles expanded 4px rail, and adds hover-reveal transcript scrollbar (#43)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const liveRule = extractCssRuleBody(css, '.thought-scroll.live');
  assert.ok(liveRule, '.thought-scroll.live rule must exist');
  assert.match(liveRule, /scrollbar-width:\s*none\s*;/);
  assert.match(liveRule, /mask-image:/);

  const expRule = extractCssRuleBody(css, '.thought-scroll.expanded');
  assert.ok(expRule, '.thought-scroll.expanded rule must exist');
  assert.match(expRule, /mask-image:\s*none\s*;/);

  assert.match(css, /\.transcript::-webkit-scrollbar\s*\{/, '.transcript must define custom thin scrollbar');
});

test('ThoughtRow wheel handler ignores non-overflowing thoughts and stops propagation while scrolling inside (#43 review)', async () => {
  const prevRaf = globalThis.requestAnimationFrame;
  const prevCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
  const h = await mountTranscriptExportHarness('ThoughtRow');
  try {
    // 1. Short non-overflowing thought (scrollHeight <= clientHeight): wheel-up must NOT unpin or show Follow pill
    const shortEl = { scrollTop: 0, scrollHeight: 50, clientHeight: 82 };
    let tree = h.render({ item: { id: 'th_short', kind: 'thought', text: 'short line', streaming: true, durationMs: 1000 } }, shortEl);
    let scrollNode = h.findAll(tree, (n) => String(n.props?.className || '').includes('thought-scroll'))[0];
    let stoppedShort = false;
    scrollNode.props.onWheel({ deltaY: -30, stopPropagation() { stoppedShort = true; } });
    tree = h.render({ item: { id: 'th_short', kind: 'thought', text: 'short line', streaming: true, durationMs: 1000 } }, shortEl);
    assert.equal(
      h.findAll(tree, (n) => String(n.props?.className || '').includes('thought-follow-pill')).length,
      0,
      'wheel-up on non-overflowing thought must not show Follow pill',
    );
    assert.equal(stoppedShort, false, 'non-overflowing thought must let wheel bubble to outer transcript');

    // 2. Overflowing thought scrolled down (scrollTop > 0): wheel-up unpins thought AND stops propagation so outer transcript stays pinned
    const tallEl = { scrollTop: 120, scrollHeight: 300, clientHeight: 82 };
    tree = h.render({ item: { id: 'th_short', kind: 'thought', text: 'line\n'.repeat(20), streaming: true, durationMs: 2000 } }, tallEl);
    scrollNode = h.findAll(tree, (n) => String(n.props?.className || '').includes('thought-scroll'))[0];
    let stoppedTall = false;
    scrollNode.props.onWheel({ deltaY: -30, stopPropagation() { stoppedTall = true; } });
    tree = h.render({ item: { id: 'th_short', kind: 'thought', text: 'line\n'.repeat(20), streaming: true, durationMs: 2000 } }, tallEl);
    assert.equal(stoppedTall, true, 'scrolling up inside an overflowing thought must stopPropagation to protect outer transcript auto-scroll');
    assert.equal(
      h.findAll(tree, (n) => String(n.props?.className || '').includes('thought-follow-pill')).length,
      1,
      'scrolling up inside an overflowing thought shows Follow pill',
    );
  } finally {
    h.cleanup();
    globalThis.requestAnimationFrame = prevRaf;
    globalThis.cancelAnimationFrame = prevCancelRaf;
  }
});
