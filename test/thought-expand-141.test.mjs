import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mountTranscriptExportHarness } from './helpers/transcript-harness.mjs';

// #141: an open thought always offered "Expand", even when its text already fit and
// expanding revealed nothing. Expand now appears only when the viewport overflows.
// The live thought viewport schedules scroll pinning with rAF; run it synchronously here.
globalThis.requestAnimationFrame ??= (fn) => { fn(); return 0; };
globalThis.cancelAnimationFrame ??= () => {};

const isExpandBtn = (n) => String(n.props?.className || '').includes('thought-expand-btn');

test('Expand is hidden when the thought already fits (#141)', async () => {
  const h = await mountTranscriptExportHarness('ThoughtRow');
  try {
    const fits = { scrollTop: 0, scrollHeight: 20, clientHeight: 82 };
    h.render({ item: { id: 't1', kind: 'thought', text: 'Analyzing request...\nThen weighing options.', streaming: true, durationMs: 500 } }, fits);
    let tree = h.render({ item: { id: 't1', kind: 'thought', text: 'Analyzing request...\nThen weighing options.', streaming: false, durationMs: 900 } }, fits);
    assert.equal(h.findAll(tree, isExpandBtn).length, 0, 'nothing hidden -> no Expand');
    assert.match(h.textOf(tree), /Thought for/);
  } finally {
    h.cleanup();
  }
});

test('Expand is offered when the thought overflows its viewport (#141)', async () => {
  const h = await mountTranscriptExportHarness('ThoughtRow');
  try {
    const overflows = { scrollTop: 0, scrollHeight: 300, clientHeight: 82 };
    const tree = h.render({ item: { id: 't2', kind: 'thought', text: 'long\n'.repeat(30), streaming: false, durationMs: 4000 } }, overflows);
    // Finished thoughts start collapsed; opening one shows the live viewport.
    h.findAll(tree, (n) => n.props?.className === 'thought-head')[0].props.onClick();
    const open = h.render({ item: { id: 't2', kind: 'thought', text: 'long\n'.repeat(30), streaming: false, durationMs: 4000 } }, overflows);
    assert.equal(h.findAll(open, isExpandBtn).length, 1);
  } finally {
    h.cleanup();
  }
});

test('collapsed thought preview is separated from its label (#141)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  assert.match(css, /\n\.thought-preview::before \{[^}]*content: '·';[^}]*margin-right: 6px;/);
});
