import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

async function bundleCjs(contents) {
  const { build } = await import('esbuild');
  const out = await build({
    stdin: { contents, resolveDir: path.resolve('src/ui'), loader: 'tsx' },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    write: false,
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  return mod.exports;
}

test('tool kind glyph mapping covers known kinds and falls back to other (#45)', async () => {
  const { toolKindGlyph, normalizeToolKind } = await bundleCjs(`export * from './toolFormat';`);
  const glyphs = ['read', 'edit', 'execute', 'search', 'fetch', 'other'].map(toolKindGlyph);
  assert.equal(new Set(glyphs).size, 6, 'each kind has a distinct glyph');
  assert.equal(toolKindGlyph('think'), toolKindGlyph('other'));
  assert.equal(toolKindGlyph(undefined), toolKindGlyph('other'));
  assert.equal(normalizeToolKind('DELETE'), 'edit');
  assert.equal(normalizeToolKind('Read'), 'read');
});

test('path helpers middle-ellipsize and split basename from directory (#45)', async () => {
  const { middleEllipsize, splitPath, splitToolTitle } = await bundleCjs(`export * from './toolFormat';`);
  assert.equal(middleEllipsize('short', 10), 'short');
  const m = middleEllipsize('abcdefghijklmnopqrstuvwxyz', 11);
  assert.equal(m.length, 11);
  assert.ok(m.startsWith('abcde') && m.includes('…') && m.endsWith('vwxyz'));
  assert.deepEqual(splitPath('README.md'), { dir: '', base: 'README.md' });
  const sp = splitPath('/Users/me/very/long/nested/directory/structure/for/tests/file.ts');
  assert.equal(sp.base, 'file.ts');
  assert.ok(sp.dir.includes('…') && sp.dir.endsWith('/') && sp.dir.length <= 30);

  const t = splitToolTitle('Read src/ui/App.tsx', ['/repo/src/ui/App.tsx']);
  assert.equal(t.pre, 'Read ');
  assert.deepEqual(t.path, { dir: 'src/ui/', base: 'App.tsx' });
  assert.equal(splitToolTitle('Edited App.tsx', ['/repo/src/ui/App.tsx']).path.base, 'App.tsx');
  assert.equal(splitToolTitle('Run npm test', []).path, null);
  assert.equal(splitToolTitle('Fetch https://example.com/a/b', []).path, null);
});

test('search titles keep quoted patterns intact and directory tokens are not duplicated (#48)', async () => {
  const { splitPath, splitToolTitle } = await bundleCjs(`export * from './toolFormat';`);
  assert.deepEqual(splitPath('src/'), { dir: '', base: 'src/' });
  assert.deepEqual(splitPath('src/ui/'), { dir: 'src/', base: 'ui/' });

  const s = splitToolTitle('Search "turn.acceptingUpdates" in src/', []);
  assert.equal(s.pre, 'Search "turn.acceptingUpdates" in ');
  assert.deepEqual(s.path, { dir: '', base: 'src/' });
  assert.equal(s.post, '');

  const q = splitToolTitle('Search "src/ui fallback" in test/fixtures/', []);
  assert.equal(q.pre, 'Search "src/ui fallback" in ');
  assert.deepEqual(q.path, { dir: 'test/', base: 'fixtures/' });

  assert.equal(splitToolTitle('Search "a/b"', []).path, null);
  assert.equal(splitToolTitle('Read `src/ui/App.tsx`', []).path.base, 'App.tsx');
});

test('durations and attribution text (#45)', async () => {
  const { formatToolDuration, turnAttribution } = await bundleCjs(`export * from './toolFormat';`);
  assert.equal(formatToolDuration(300), '0.3s');
  assert.equal(formatToolDuration(4200), '4.2s');
  assert.equal(formatToolDuration(12_400), '12s');
  assert.equal(formatToolDuration(65_000), '1m 5s');
  assert.equal(formatToolDuration(undefined), '');
  assert.equal(turnAttribution('Mock Sonnet', 4000), 'Mock Sonnet · 4.0s');
  assert.equal(turnAttribution('Mock Sonnet', undefined), 'Mock Sonnet');
  assert.equal(turnAttribution('Mock Sonnet', 4000, true), 'Mock Sonnet');
});

test('Transcript renders attribution once per turn and polished tool rows (#45)', async () => {
  const { render } = await bundleCjs(
    `import { createElement } from 'react';
     import { renderToStaticMarkup } from 'react-dom/server';
     import { Transcript } from './components/Transcript';
     export const render = (items, extra) => renderToStaticMarkup(createElement(Transcript, { items, activeAgentName: 'Mock Agent', ...extra }));`,
  );
  const items = [
    { id: 'u1', turnId: 't1', kind: 'user', text: 'hi' },
    { id: 'a1', turnId: 't1', kind: 'assistant', text: 'one', modelId: 'm1', turnDurationMs: 1000 },
    {
      id: 'tool1',
      turnId: 't1',
      kind: 'tool',
      title: 'Read src/ui/App.tsx',
      toolKind: 'read',
      status: 'completed',
      durationMs: 300,
      files: ['/r/src/ui/App.tsx'],
    },
    { id: 'a2', turnId: 't1', kind: 'assistant', text: 'two', modelId: 'm1', turnDurationMs: 4000 },
    { id: 'tool2', turnId: 't1', kind: 'tool', title: 'Run x', toolKind: 'execute', status: 'failed' },
  ];
  const html = render(items, { models: [{ id: 'm1', name: 'Mock Sonnet' }] });
  assert.equal(html.match(/class="turn-attribution"/g).length, 1);
  assert.match(html, /class="turn-attribution">Mock Sonnet · 4\.0s</);
  assert.match(html, /class="tool-path-dir">src\/ui\/<\/span><span class="tool-path-base">App\.tsx/);
  assert.match(html, /class="tool-elapsed">0\.3s</);
  assert.match(html, /tool-item failed/);

  const fallback = render([{ id: 'a', turnId: 't', kind: 'assistant', text: 'x', streaming: true }]);
  assert.match(fallback, /class="turn-attribution">Mock Agent</);
});

test('reading hierarchy CSS tokens and no new motion (#45)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const block = css.slice(css.indexOf('/* #45 reading hierarchy'));
  assert.match(block, /\.assistant-prose \{[^}]*font-size: 13\.5px;[^}]*line-height: 1\.55;[^}]*var\(--fg\)/);
  assert.match(block, /\.tool-item\.failed > \.tool-summary \{ background: var\(--danger-bg\)/);
  assert.doesNotMatch(block, /animation|transition/);
});
