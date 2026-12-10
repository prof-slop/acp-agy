// Shared React harness for the App-level UI tests.
//
// The harness bundles `src/ui/App.tsx` with a stubbed `react` module and stubbed
// child components so the App can be rendered in isolation with a controllable
// hook implementation (refs, state, effects) and a fake MCP server.
//
// `realComponents` lets a test opt a child component back in (rendered for real
// instead of stubbed) so its output can be asserted on directly.
import path from 'node:path';

export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

export async function mountAppHarness(callServerToolImpl, { realComponents = [] } = {}) {
  const { build } = await import('esbuild');
  const harnessPlugin = {
    name: 'app-test-harness',
    setup(b) {
      b.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, (args) => ({
        path: args.path,
        namespace: 'react-harness',
      }));
      b.onResolve({ filter: /^@modelcontextprotocol\// }, (args) => ({
        path: args.path,
        namespace: 'mcp-stub',
      }));
      b.onResolve({ filter: /^\.\/components\// }, (args) => {
        const name = args.path.replace('./components/', '');
        if (realComponents.includes(name)) {
          // Render this component for real so the test can inspect its output.
          return { path: path.resolve('src/ui/components', `${name}.tsx`) };
        }
        return { path: name, namespace: 'comp-stub' };
      });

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
            export function useRef(init) { return H.useRef(init); }
            export function useState(init) { return H.useState(init); }
            export function useCallback(fn, deps) { return H.useCallback(fn, deps); }
            export function useMemo(fn, deps) { return H.useMemo(fn, deps); }
            export function useEffect(fn, deps) { return H.useEffect(fn, deps); }
            export function memo(fn) { return fn; }
            export default { memo, useRef, useState, useCallback, useMemo, useEffect };
          `,
        };
      });

      b.onLoad({ filter: /.*/, namespace: 'mcp-stub' }, (args) => {
        if (args.path === '@modelcontextprotocol/sdk/types.js') {
          return { loader: 'js', contents: `export const ResultSchema = {};` };
        }
        return {
          loader: 'js',
          contents: `
            let appRef = null;
            export function __setMockApp(app) { appRef = app; }
            export function useApp() { return { app: appRef, isConnected: true, error: null }; }
            export function useHostStyles() {}
          `,
        };
      });

      b.onLoad({ filter: /.*/, namespace: 'comp-stub' }, (args) => {
        const name = args.path;
        const extra =
          name === 'WidgetRow'
            ? `
              export function WidgetOverlay(props) {
                return { type: 'WidgetOverlay', props };
              }
              export function buildWidgetIframeUrl() { return null; }
              export function parseWidgetBridgeMessage() { return null; }
              export function clampWidgetHeight() { return 380; }
            `
            : name === 'TopBar'
            ? `
              export function selectVisibleTabs(sessions, activeSession, conversationId, _tabOrder, keepIds) {
                const list = Array.isArray(sessions) ? sessions : [];
                const keep = new Set(Array.isArray(keepIds) ? keepIds : []);
                const filtered = conversationId
                  ? list.filter((s) => s.conversationId === conversationId || keep.has(s.sessionId))
                  : list.slice();
                filtered.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.sessionId.localeCompare(b.sessionId));
                if (activeSession && !filtered.some((s) => s.sessionId === activeSession.sessionId)) {
                  filtered.push(activeSession);
                }
                return filtered;
              }
            `
            : '';
        return {
          loader: 'js',
          contents: `
            export function ${name}(props) {
              return { type: '${name}', props };
            }
            ${extra}
          `,
        };
      });
    },
  };

  const out = await build({
    stdin: {
      contents: `
        export { App } from './App';
        export { __setHarness } from 'react';
        export { __setMockApp } from '@modelcontextprotocol/ext-apps/react';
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
  const callbacks = [];
  const memos = [];
  const effects = [];
  const prevEffectDeps = [];
  const cleanups = [];
  let cursor = { ref: 0, state: 0, callback: 0, memo: 0, effect: 0 };
  let lastTree = null;

  const depsChanged = (prev, next) => {
    if (!prev || !next || prev.length !== next.length) return true;
    return next.some((d, idx) => !Object.is(d, prev[idx]));
  };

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
    useCallback(fn, deps) {
      const i = cursor.callback++;
      const entry = callbacks[i];
      if (!entry || depsChanged(entry.deps, deps)) {
        callbacks[i] = { fn, deps };
      }
      return callbacks[i].fn;
    },
    useMemo(fn, deps) {
      const i = cursor.memo++;
      const entry = memos[i];
      if (!entry || depsChanged(entry.deps, deps)) {
        memos[i] = { value: fn(), deps };
      }
      return memos[i].value;
    },
    useEffect(fn, deps) {
      const i = cursor.effect++;
      effects[i] = { fn, deps };
    },
  };

  mod.__setHarness(harness);
  mod.__setMockApp({
    getHostContext: () => ({}),
    getHostCapabilities: () => ({}),
    callServerTool: callServerToolImpl,
  });

  function render() {
    cursor = { ref: 0, state: 0, callback: 0, memo: 0, effect: 0 };
    lastTree = mod.App();
    for (let i = 0; i < effects.length; i += 1) {
      const eff = effects[i];
      if (!eff) continue;
      if (!prevEffectDeps[i] || depsChanged(prevEffectDeps[i], eff.deps)) {
        if (typeof cleanups[i] === 'function') cleanups[i]();
        prevEffectDeps[i] = eff.deps;
        cleanups[i] = eff.fn();
      }
    }
    return lastTree;
  }

  function findNode(node, predicate) {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = findNode(child, predicate);
        if (hit) return hit;
      }
      return null;
    }
    if (predicate(node)) return node;
    const children = node.props?.children;
    if (children !== undefined) {
      return findNode(children, predicate);
    }
    return null;
  }

  function getComposerProps() {
    const comp = findNode(lastTree, (n) => n.type === 'Composer' || (typeof n.type === 'function' && n.type.name === 'Composer'));
    return comp?.props || null;
  }

  function getErrorBannerText() {
    const banner = findNode(lastTree, (n) => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes('error-banner'));
    if (!banner) return null;
    const children = Array.isArray(banner.props?.children) ? banner.props.children : [banner.props?.children];
    const span = children.find((c) => c && typeof c === 'object' && c.type === 'span');
    return span ? span.props?.children ?? null : null;
  }

  function getComponentProps(name) {
    const node = findNode(
      lastTree,
      (n) => n.type === name || (typeof n.type === 'function' && n.type.name === name),
    );
    return node?.props || null;
  }

  function findAllNodes(node, pred, outList = []) {
    if (!node || typeof node !== 'object') return outList;
    if (Array.isArray(node)) {
      for (const child of node) findAllNodes(child, pred, outList);
      return outList;
    }
    if (pred(node)) outList.push(node);
    const children = node.props?.children;
    if (children !== undefined) findAllNodes(children, pred, outList);
    return outList;
  }

  function unmount() {
    for (const c of cleanups) {
      if (typeof c === 'function') c();
    }
  }

  return {
    render,
    getComposerProps,
    getErrorBannerText,
    getComponentProps,
    getTree: () => lastTree,
    findAll: (pred) => findAllNodes(lastTree, pred),
    unmount,
  };
}
