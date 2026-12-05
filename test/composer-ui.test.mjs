import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

async function mountComposerHarness(initialProps) {
  const { build } = await import('esbuild');

  const harnessPlugin = {
    name: 'composer-hook-harness',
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
        export * from './components/Composer';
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
    tree = mod.Composer(props);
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
    const ch = node.props?.children;
    if (ch) findAll(ch, pred, outList);
    return outList;
  }

  function findOne(pred) {
    return findAll(tree, pred)[0] || null;
  }

  function dispatchDocument(type, event) {
    for (const fn of [...(docListeners.get(type) || [])]) fn(event);
  }

  function cleanup() {
    for (const fn of cleanups) {
      if (typeof fn === 'function') fn();
    }
    globalThis.document = prevDocument;
    globalThis.HTMLElement = prevHTMLElement;
  }

  render();

  return {
    render,
    renderWithoutEffects,
    flushEffects,
    findAll: (pred) => findAll(tree, pred),
    findOne,
    getTree: () => tree,
    getRefs: () => refs,
    dispatchDocument,
    cleanup,
  };
}

test('autocomplete clears stale items immediately when switching modes or closing (#38)', async () => {
  const sent = [];
  const searchCalls = [];
  const h = await mountComposerHarness({
    agents: [{ id: 'claude', name: 'Claude Code', status: 'available' }],
    selectedAgentId: 'claude',
    models: [],
    selectedModelId: null,
    modes: [],
    selectedMode: 'ask',
    commands: [
      { name: 'help', description: 'Show help' },
      { name: 'compact', description: 'Compact context' },
    ],
    isStreaming: false,
    onSend: (text, files) => sent.push({ text, files }),
    onStop: () => {},
    onSelectAgent: () => {},
    onSelectModel: () => {},
    onSelectMode: () => {},
    onSearchFiles: async (q) => {
      searchCalls.push(q);
      return ['src/app.ts', 'src/util.ts'];
    },
  });

  try {
    // 1. Type "/he" -> slash command listbox appears with option roles.
    let textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onChange({ target: { value: '/he' } });
    h.render();

    let listbox = h.findOne((n) => n.props?.role === 'listbox');
    assert.ok(listbox, 'slash command listbox should be rendered');
    assert.equal(listbox.props['aria-label'], 'Slash commands');
    let options = h.findAll((n) => n.props?.role === 'option');
    assert.equal(options.length, 1);
    assert.equal(options[0].props['aria-selected'], true);

    // 2. Switch immediately to "@src" -> BEFORE the 120ms debounce resolves,
    // stale slash commands must vanish so they cannot flash or attach as @/help.
    textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onChange({ target: { value: '@src' } });
    h.render();

    assert.equal(
      h.findOne((n) => n.props?.role === 'listbox'),
      null,
      'stale command items must not remain visible while file search debounce is pending',
    );

    // Pressing Enter while debounce is pending submits "@src" without attaching stale "/help " chip.
    textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onKeyDown({ key: 'Enter', shiftKey: false, preventDefault() {} });
    h.render();
    assert.deepEqual(sent, [{ text: '@src', files: [] }]);

    // 3. Trigger "@src" again and wait for the 120ms debounce to resolve -> file listbox appears.
    textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onChange({ target: { value: '@src' } });
    h.render();
    await new Promise((r) => setTimeout(r, 150));
    h.renderWithoutEffects();

    assert.deepEqual(searchCalls, ['src']);
    listbox = h.findOne((n) => n.props?.role === 'listbox');
    assert.ok(listbox, 'workspace files listbox should be rendered after debounce');
    assert.equal(listbox.props['aria-label'], 'Workspace files');
    options = h.findAll((n) => n.props?.role === 'option');
    assert.equal(options.length, 2);
    assert.equal(options[0].props['aria-selected'], true);
    assert.equal(options[1].props['aria-selected'], false);

    // 4. Switch directly from "@src" to "/co" -> stale file items are cleared before command items populate.
    textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onChange({ target: { value: '/co' } });
    h.renderWithoutEffects();
    assert.equal(
      h.findOne((n) => n.props?.role === 'listbox'),
      null,
      'stale file items must be cleared immediately on switch to command mode',
    );
    h.flushEffects();
    h.renderWithoutEffects();
    listbox = h.findOne((n) => n.props?.role === 'listbox');
    assert.equal(listbox?.props['aria-label'], 'Slash commands');
    options = h.findAll((n) => n.props?.role === 'option');
    assert.equal(options.length, 1);

    // 5. Escape closes autocomplete and clears items.
    textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onKeyDown({ key: 'Escape', preventDefault() {} });
    h.render();
    assert.equal(h.findOne((n) => n.props?.role === 'listbox'), null);

    // 6. Outside mousedown closes autocomplete and clears items.
    textarea = h.findOne((n) => n.type === 'textarea');
    textarea.props.onChange({ target: { value: '/help' } });
    h.render();
    assert.ok(h.findOne((n) => n.props?.role === 'listbox'));
    const wrapRef = h.getRefs().find((r) => r && r.current === null);
    // Simulate outside click when wrapRef.current does not contain target.
    const rootNode = h.getTree();
    assert.ok(rootNode.props.className.includes('composer-wrap'));
    // Assign a non-containing element to the wrapRef (last ref created before effects).
    for (const r of h.getRefs()) {
      if (r && r.current === null) r.current = { contains: () => false };
    }
    h.dispatchDocument('mousedown', { target: {} });
    h.render();
    assert.equal(h.findOne((n) => n.props?.role === 'listbox'), null);
  } finally {
    h.cleanup();
  }
});

test('Composer.tsx clears acItems on mode transitions and exposes listbox/option ARIA roles (#38)', () => {
  const src = readFileSync(path.resolve('src/ui/components/Composer.tsx'), 'utf8');
  assert.match(src, /role="listbox"/);
  assert.match(src, /aria-label=\{acKind === 'file' \? 'Workspace files' : 'Slash commands'\}/);
  assert.match(src, /role="option"/);
  assert.match(src, /aria-selected=\{idx === acIndex\}/);
  assert.match(src, /if \(acKind === 'file'\) \{\s*setAcItems\(\[\]\);\s*setAcIndex\(0\);/);
});
