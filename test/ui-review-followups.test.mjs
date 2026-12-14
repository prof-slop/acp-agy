import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const read = (p) => readFileSync(path.resolve(p), 'utf8');

async function bundleCjs(contents, plugins = []) {
  const { build } = await import('esbuild');
  const out = await build({
    stdin: { contents, resolveDir: path.resolve('src/ui'), loader: 'tsx' },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    write: false,
    plugins,
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(
    createRequire(import.meta.url),
    mod,
    mod.exports,
  );
  return mod.exports;
}

// Replaces the parsing/capping helpers with counters so the test observes real render work.
const countingStubs = {
  name: 'counting-stubs',
  setup(b) {
    b.onResolve({ filter: /^\.\.\/(markdown|truncate)$/ }, (a) => ({ path: a.path.slice(3), namespace: 'stub' }));
    b.onLoad({ filter: /.*/, namespace: 'stub' }, (a) => ({
      loader: 'js',
      contents:
        a.path === 'markdown'
          ? `export const parseDiffLines = () => { globalThis.__toolWork.push('parse'); return []; };
             export const renderSafeMarkdownCached = () => '';
             export const isKatexLoaded = () => true;
             export const subscribeKatex = () => () => {};`
          : `export const MAX_DIFF_LINES = 200; export const MAX_OUTPUT_CHARS = 20000;
             export const moreLines = () => '';
             export const capLines = () => { globalThis.__toolWork.push('capLines'); return { shown: [], hidden: 0 }; };
             export const capText = () => { globalThis.__toolWork.push('capText'); return { shown: '', hiddenLines: 0, truncated: false }; };`,
    }));
  },
};

test('collapsed tool rows do no diff or output parsing work (#26)', async () => {
  const { render } = await bundleCjs(
    `import { createElement } from 'react';
     import { renderToStaticMarkup } from 'react-dom/server';
     import { Transcript } from './components/Transcript';
     export const render = (items) => renderToStaticMarkup(createElement(Transcript, { items }));`,
    [countingStubs],
  );
  globalThis.__toolWork = [];
  const html = render([
    { id: 't1', kind: 'tool', title: 'Edit', status: 'completed', diff: '+a\n-b', output: 'x\n'.repeat(30_000) },
  ]);
  assert.match(html, /tool-item/);
  assert.deepEqual(globalThis.__toolWork, []);
  delete globalThis.__toolWork;

  const src = read('src/ui/components/Transcript.tsx');
  assert.match(src, /isOpen && \(tool\.output \|\| Boolean\(tool\.diff\)/, 'render guard checks the raw diff');
});

test('auto-opened failed tools mount their detail in the same update (#26)', () => {
  const src = read('src/ui/components/Transcript.tsx');
  assert.match(src, /detailsRef\.current\.open = true;\s*setIsOpen\(true\);/);
});

test('truncation labels use singular and plural correctly (#26)', async () => {
  const { moreLines } = await bundleCjs(`export { moreLines } from './truncate';`);
  assert.equal(moreLines(1), '1 more line');
  assert.equal(moreLines(0), '0 more lines');
  assert.equal(moreLines(2), '2 more lines');
  const src = read('src/ui/components/Transcript.tsx');
  assert.match(src, /Show \$\{moreLines\(diffCap\.hidden\)\}/);
  assert.match(src, /Show full output \(\$\{moreLines\(outputCap\.hiddenLines\)\}\)/);
});

test('popovers keep focus inside on open and return it to the trigger on selection (#26)', () => {
  const hook = read('src/ui/hooks/useMenuKeyboard.ts');
  assert.match(hook, /querySelector<HTMLElement>\('input:not\(\[disabled\]\)'\)/, 'falls back to the form input');
  assert.match(hook, /\|\|\s*menuRef\.current;/, 'falls back to the popover itself');

  const comp = read('src/ui/components/Composer.tsx');
  assert.match(comp, /onSelectModel\(m\.id\);\s*modelMenu\.triggerRef\.current\?\.focus\(\);/);
  assert.match(comp, /onSelectMode\(m\.id\);\s*modeMenu\.triggerRef\.current\?\.focus\(\);/);

  const top = read('src/ui/components/TopBar.tsx');
  assert.match(top, /const closeWorkspaceAfterSelect = \(\) => \{\s*workspaceMenu\.triggerRef\.current\?\.focus\(\);\s*setOpenMenu\(null\);/);
  assert.equal(top.match(/closeWorkspaceAfterSelect\(\);/g)?.length, 6, 'Enter, Pin, Follow, widgets toggle, recent and preset entries');
  // Without preventDefault, Enter's default action would click the newly focused trigger and reopen.
  assert.match(top, /e\.key === 'Enter' && manualPath\.trim\(\)\) \{\s*e\.preventDefault\(\);/);
});

test('workspace path input and composer textarea have accessible names (#26)', async () => {
  assert.match(read('src/ui/components/TopBar.tsx'), /className="ws-input"\s*aria-label="Workspace path"/);
  const { render } = await bundleCjs(
    `import { createElement } from 'react';
     import { renderToStaticMarkup } from 'react-dom/server';
     import { Composer } from './components/Composer';
     export const render = (props) => renderToStaticMarkup(createElement(Composer, props));`,
  );
  const html = render({
    agents: [{ id: 'claude', name: 'Claude Code', status: 'available' }],
    selectedAgentId: 'claude',
    models: [],
    modes: [],
    commands: [],
    selectedMode: 'ask',
  });
  assert.match(html, /<textarea[^>]*aria-label="Message Claude Code"/);
});
