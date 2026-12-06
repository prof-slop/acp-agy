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

  // #79: streaming turns now keep the agent/model label AND a live elapsed timer.
  const fallback = render([{ id: 'a', turnId: 't', kind: 'assistant', text: 'x', streaming: true }]);
  assert.match(fallback, /class="turn-attribution">Mock Agent · 0\.0s</);
});

test('reading hierarchy CSS tokens and no new motion (#45)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const block = css.slice(css.indexOf('/* #45 reading hierarchy'));
  assert.match(block, /\.assistant-prose \{[^}]*font-size: 13\.5px;[^}]*line-height: 1\.55;[^}]*var\(--fg\)/);
  assert.match(block, /\.tool-item\.failed > \.tool-summary \{ background: var\(--danger-bg\)/);
  assert.doesNotMatch(block, /animation|transition/);
});

test('ToolTitle wraps pre/path/post in one .tool-title-body beside the kind glyph (#57)', async () => {
  const { render } = await bundleCjs(
    `import { createElement } from 'react';
     import { renderToStaticMarkup } from 'react-dom/server';
     import { Transcript } from './components/Transcript';
     export const render = (items) => renderToStaticMarkup(createElement(Transcript, { items, activeAgentName: 'Mock Agent' }));`,
  );
  const tool = (title, files) => [{ id: 'tool', turnId: 't', kind: 'tool', title, toolKind: 'execute', status: 'completed', files }];

  const split = render(tool('cat src/ui/styles.css | tail', ['/r/src/ui/styles.css']));
  assert.match(
    split,
    /class="tool-kind-glyph[^"]*"[^>]*>[^<]*<\/span><span class="tool-title-body"><span class="tool-title-text tool-title-prefix">cat <\/span><span class="tool-path"><span class="tool-path-dir">src\/ui\/<\/span><span class="tool-path-base">styles\.css<\/span><\/span><span class="tool-title-text"> \| tail<\/span><\/span>/,
  );

  const plain = render(tool('Run npm test', []));
  assert.match(plain, /class="tool-title-body"><span class="tool-title-text">Run npm test<\/span><\/span>/);

  // white-space: pre preserves token spacing, so multi-line commands must be flattened to stay one row.
  const multi = render(tool("cat >> notes.txt << 'EOF'\nhello\r\nEOF", []));
  const body = multi.match(/class="tool-title-body">(.*?)<\/span><\/span>/s)?.[1] || '';
  assert.ok(body.includes('hello EOF'), 'visible title keeps its content');
  assert.doesNotMatch(body, /[\r\n]/, 'visible title must not contain line breaks');
});

test('tool title CSS clips every segment so path text never paints over siblings (#57)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const block = css.slice(css.indexOf('/* #45 tool row polish'));
  const rule = (selector) => {
    const body = block.match(new RegExp(`\\n\\.${selector} \\{([^}]*)\\}`))?.[1];
    assert.ok(body, `.${selector} rule must exist`);
    return body.split(';').map((d) => d.trim()).filter(Boolean);
  };
  const has = (selector, ...decls) => {
    const actual = rule(selector);
    for (const decl of decls) assert.ok(actual.includes(decl), `.${selector} must declare "${decl}"`);
  };

  has('tool-title', 'display: flex', 'gap: 6px', 'min-width: 0', 'flex: 1 1 auto', 'overflow: hidden');
  has('tool-title-body', 'display: flex', 'align-items: baseline', 'min-width: 0', 'flex: 1 1 auto', 'overflow: hidden');
  assert.ok(!rule('tool-title-body').some((d) => d.startsWith('gap')), 'title segments flow without gaps');
  has('tool-title-text', 'flex: 0 1 auto', 'min-width: 0', 'overflow: hidden', 'text-overflow: ellipsis', 'white-space: pre');
  has('tool-path', 'display: inline-flex', 'align-items: baseline', 'flex: 0 1 auto', 'min-width: 0', 'overflow: hidden', 'white-space: nowrap');
  has('tool-path-dir', 'flex: 0 10 auto', 'min-width: 0', 'overflow: hidden', 'text-overflow: ellipsis', 'color: var(--fg-3)');
  has('tool-path-base', 'flex: 0 1 auto', 'min-width: 0', 'overflow: hidden', 'text-overflow: ellipsis', 'color: var(--fg)');
});

test('short tool-title prefixes stay intact while paths shrink (#62)', async () => {
  const { render } = await bundleCjs(
    `import { createElement } from 'react';
     import { renderToStaticMarkup } from 'react-dom/server';
     import { Transcript } from './components/Transcript';
     export const render = (items) => renderToStaticMarkup(createElement(Transcript, { items, activeAgentName: 'Mock Agent' }));`,
  );
  const tool = (title, files) => [{ id: 'tool', turnId: 't', kind: 'tool', title, toolKind: 'edit', status: 'completed', files }];

  const edit = render(tool('Edit src/ui/components/Transcript.tsx', ['/r/src/ui/components/Transcript.tsx']));
  assert.match(edit, /class="tool-title-text tool-title-prefix">Edit <\/span>/, 'short `Edit ` prefix gets .tool-title-prefix');

  const read = render(tool('Read README.md', ['/r/README.md']));
  assert.match(read, /class="tool-title-text tool-title-prefix">Read <\/span>/, 'short `Read ` prefix gets .tool-title-prefix');

  // Long prefixes keep only .tool-title-text (flex: 0 1 auto) so they still shrink and ellipsize (#57).
  const long = render(tool('node --test --test-name-pattern="foo" test/composer-ui.test.mjs', ['/r/test/composer-ui.test.mjs']));
  assert.doesNotMatch(long, /tool-title-prefix/, 'long prefix must stay shrinkable (#57)');
  assert.match(long, /class="tool-title-text">node --test/, 'long prefix renders as plain .tool-title-text');

  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const rule = css.match(/\n\.tool-title-prefix \{([^}]*)\}/)?.[1];
  assert.ok(rule, '.tool-title-prefix rule must exist');
  assert.ok(/flex-shrink: 0\b/.test(rule) || /flex: 0 0 auto/.test(rule), '.tool-title-prefix must not shrink');
});
