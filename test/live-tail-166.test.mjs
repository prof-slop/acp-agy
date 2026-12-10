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

const renderTranscript = async () => {
  const { render } = await bundleCjs(
    `import { createElement } from 'react';
     import { renderToStaticMarkup } from 'react-dom/server';
     import { Transcript } from './components/Transcript';
     export const render = (items) => renderToStaticMarkup(createElement(Transcript, { items, activeAgentName: 'Mock Agent' }));`,
  );
  return render;
};

test('liveTailLines keeps the last non-empty lines and their indentation', async () => {
  const { liveTailLines } = await bundleCjs("export { liveTailLines } from './toolFormat';");
  const output = 'old\n  second  \r\n \t\nthird\t\nfourth \n';
  assert.deepEqual(liveTailLines(output), ['  second', 'third', 'fourth']);
  assert.deepEqual(liveTailLines(output, 1), ['fourth']);
  assert.deepEqual(liveTailLines(''), []);
});

test('a collapsed tool shows a plain-text tail only while running', async () => {
  const render = await renderTranscript();
  const tool = { id: 'tc1', turnId: 't1', kind: 'tool', toolKind: 'execute', title: 'Run tests',
    output: 'discarded line\nsecond\n\n<third>\nfourth\n' };
  const html = render([{ ...tool, status: 'in_progress' }]);
  assert.match(html, /<pre class="tool-live-tail">second\n&lt;third&gt;\nfourth<\/pre>/);
  assert.doesNotMatch(html, /discarded line/);
  assert.doesNotMatch(render([{ ...tool, status: 'completed' }]), /tool-live-tail/);
});
