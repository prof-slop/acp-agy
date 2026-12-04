import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

function extractCssRuleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return match ? match[1] : null;
}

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
