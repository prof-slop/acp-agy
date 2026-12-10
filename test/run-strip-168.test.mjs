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

const { runStatus } = await bundleCjs("export { runStatus } from './toolFormat'");

test('a finished turn has no run status', () => {
  assert.equal(runStatus([{ kind: 'tool', status: 'running' }], false), null);
});

test('shows the latest running tool display title and counts this turn’s tools', () => {
  const items = [
    { kind: 'tool', title: 'Previous turn', status: 'running' },
    { kind: 'user', text: 'Check files' },
    { kind: 'tool', title: 'List files', status: 'running' },
    { kind: 'tool', title: 'grep', rawInput: { pattern: 'TODO' }, status: 'in_progress' },
    { kind: 'tool', title: 'Read notes', status: 'completed' },
  ];
  assert.deepEqual(runStatus(items, true), { step: 'grep "TODO"', steps: 3 });
});

test('shows Thinking for a streaming thought', () => {
  assert.deepEqual(runStatus([{ kind: 'thought', streaming: true }], true), { step: 'Thinking', steps: 0 });
});

test('shows Writing reply for text alone in the current turn', () => {
  const items = [{ kind: 'tool', status: 'running' }, { kind: 'user' }, { kind: 'assistant', text: 'Hello' }];
  assert.deepEqual(runStatus(items, true), { step: 'Writing reply', steps: 0 });
});
