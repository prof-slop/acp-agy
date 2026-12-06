// Shared React harness for the transcript UI tests.
//
// The harness bundles `src/ui/components/Transcript.tsx` with a stubbed `react`
// module so a single exported component can be rendered in isolation, with a
// controllable hook implementation (refs, state, effects).
import assert from 'node:assert/strict';
import path from 'node:path';

export async function mountTranscriptExportHarness(exportName) {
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
