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

const { toolGroupSummary, render } = await bundleCjs(
  `import { createElement } from 'react';
   import { renderToStaticMarkup } from 'react-dom/server';
   import { Transcript } from './components/Transcript';
   export { toolGroupSummary } from './toolFormat';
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
const readsOnly = [
  { id: 'u3', kind: 'user', text: 'Read it' },
  { id: 'r1', kind: 'tool', toolKind: 'read', status: 'completed', title: 'Read README.md' },
  { id: 'a3', kind: 'assistant', text: 'Read it all' },
];
const twoGroups = [
  { id: 'u4', kind: 'user', text: 'Do both' },
  { id: 'e1', kind: 'tool', toolKind: 'edit', status: 'completed', files: ['x'] },
  { id: 'a4', kind: 'assistant', text: 'Halfway' },
  { id: 's1', kind: 'tool', toolKind: 'execute', status: 'completed', title: 'Run shell command: npm test' },
  { id: 'a5', kind: 'assistant', text: 'Done both' },
];

test('toolGroupSummary folds the edited-file count into a failed group header (#174)', () => {
  const summary = toolGroupSummary(withTools.filter((i) => i.kind === 'tool'));
  assert.match(summary, /^3 tools · 1 failed:/);
  assert.match(summary, /3 files edited/, 'distinct edit paths a, b, c fold into the header');
  assert.doesNotMatch(
    toolGroupSummary([{ toolKind: 'read', status: 'completed', title: 'Read README.md' }]),
    /edited/,
    'no edited suffix without edits',
  );
});

test('transcripts render no detached turn footer (#174)', () => {
  for (const items of [withTools, readsOnly, twoGroups]) {
    const html = render(items);
    assert.doesNotMatch(html, /turn-footer/, 'no orphan summary line under the reply');
    assert.match(html, /tool-group/, 'tool groups still render with their own summaries');
  }
  for (const streaming of [false, true]) {
    assert.doesNotMatch(render(twoGroups, streaming), /turn-footer/);
  }
});
