import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// #165: agent work between two pieces of prose renders as one step timeline.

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

const tool = (id, status, title = 'Read a.txt') => ({ id, turnId: 't1', kind: 'tool', title, toolKind: 'read', status });
const thought = (id, text) => ({ id, turnId: 't1', kind: 'thought', text, streaming: false, durationMs: 0 });

test('thoughts, tools and permission decisions between replies form one timeline (#165)', async () => {
  const render = await renderTranscript();
  const html = render([
    { id: 'u1', turnId: 't1', kind: 'user', text: 'look around' },
    thought('th1', 'Three files. Read them all.'),
    tool('tc1', 'completed'),
    tool('tc2', 'completed'),
    thought('th2', 'First line of a longer plan.\nSecond line with more detail.'),
    tool('tc3', 'failed', 'Edit App.tsx'),
    { id: 'p1', turnId: 't1', kind: 'permission', text: 'Run npm test', decision: 'denied' },
    { id: 'a1', turnId: 't1', kind: 'assistant', text: 'Done.' },
    tool('tc4', 'in_progress', 'Run npm test'),
  ]);

  const runs = html.match(/class="work-run"/g) || [];
  assert.equal(runs.length, 2, 'the reply splits the work into two runs');

  const steps = [...html.matchAll(/class="(work-step[^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(steps, [
    'work-step is-thought is-brief',
    'work-step is-tools is-done',
    'work-step is-thought is-card',
    'work-step is-tools is-failed',
    'work-step is-permission is-failed',
    'work-step is-tools is-running',
  ]);
  assert.equal((html.match(/class="tool-group-toggle"/g) || []).length, 1, 'consecutive tools still share one group');
});

test('timeline CSS: reading column, one failure signal, no new motion (#165)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const block = css.slice(css.indexOf('/* #165: step timeline'));
  assert.ok(block.length > 0, 'timeline block exists');
  assert.doesNotMatch(block, /animation|transition/, 'the timeline adds no motion');
  assert.match(block, /\.work-run \.tool-item\.failed > \.tool-summary \{ background: transparent; \}/);
  assert.match(block, /\.work-run \.tool-group,\n\.work-run \.tool-group\.has-failed \{[^}]*border: 0;/);
  assert.match(block, /\.perm-card \{[^}]*max-width: var\(--reading-max-width\);/);
});
