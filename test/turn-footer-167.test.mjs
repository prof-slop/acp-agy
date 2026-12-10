import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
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

const { turnSummary, render } = await bundleCjs(
  `import { createElement } from 'react';
   import { renderToStaticMarkup } from 'react-dom/server';
   import { Transcript } from './components/Transcript';
   export { turnSummary } from './toolFormat';
   export const render = (items, isStreaming = false) => renderToStaticMarkup(
     createElement(Transcript, { items, isStreaming, activeAgentName: 'Mock Agent' })
   );`,
);

const withTools = [
  { id: 'u1', kind: 'user', text: 'Update the files' },
  { id: 'edit', kind: 'tool', toolKind: 'edit', status: 'completed', files: ['a', 'b'] },
  { id: 'move', kind: 'tool', toolKind: 'move', status: 'completed', files: ['b', 'c'] },
  { id: 'read', kind: 'tool', toolKind: 'read', status: 'failed', files: ['d'] },
  { id: 'a1', kind: 'assistant', text: 'Finished editing' },
];
const noTools = [{ id: 'u2', kind: 'user', text: 'Next prompt' }];

test('turnSummary counts tools, failures, and distinct paths from normalized edits', () => {
  assert.deepEqual(turnSummary(withTools), { tools: 3, failed: 1, filesEdited: 3 });
  assert.deepEqual(turnSummary(noTools), { tools: 0, failed: 0, filesEdited: 0 });
});

test('only finished turns with tools get a footer after their final row', () => {
  const footer = '<div class="turn-footer">3 tools · 1 failed · 3 files edited</div>';
  for (const streaming of [false, true]) {
    const html = render([...withTools, ...noTools], streaming);
    assert.equal(html.match(/class="turn-footer"/g)?.length, 1);
    assert.ok(html.includes(footer + '<div class="user-row"'));
    assert.ok(html.indexOf('Finished editing') < html.indexOf(footer));
  }
  assert.doesNotMatch(render(withTools, true), /turn-footer/);
  assert.match(render([noTools[0], { ...withTools[1], files: ['a'] }]),
    /<div class="turn-footer">1 tool · 1 file edited<\/div><\/main>/);
});
