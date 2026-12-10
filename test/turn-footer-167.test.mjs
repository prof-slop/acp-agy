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

test('a single tools-only group gets no duplicate footer (#174)', () => {
  const readsOnly = [
    { id: 'u3', kind: 'user', text: 'Read it' },
    { id: 'r1', kind: 'tool', toolKind: 'read', status: 'completed' },
    { id: 'r2', kind: 'tool', toolKind: 'read', status: 'completed' },
    { id: 'a3', kind: 'assistant', text: 'Read it all' },
  ];
  const html = render(readsOnly);
  assert.doesNotMatch(html, /turn-footer/, 'the group header already summarizes one group');
  assert.match(html, /tool-group/, 'the group itself still renders with its summary header');

  const twoGroups = [
    { id: 'u4', kind: 'user', text: 'Do both' },
    { id: 'e1', kind: 'tool', toolKind: 'edit', status: 'completed' },
    { id: 'a4', kind: 'assistant', text: 'Halfway' },
    { id: 's1', kind: 'tool', toolKind: 'execute', status: 'completed' },
    { id: 'a5', kind: 'assistant', text: 'Done both' },
  ];
  assert.match(render(twoGroups), /<div class="turn-footer">2 tools<\/div>/,
    'several groups still aggregate into one footer');
});
