import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildTurnSummary, MAX_EXCERPT_CHARS } from '../src/server/turn-summary.mjs';
import { createTurnJournal } from '../src/server/turn-journal.mjs';
import { waitForTurnState } from '../scripts/acp-wait.mjs';

const mkTurn = (over = {}) => ({
  sessionId: 's1', turnId: 't1', status: 'completed', responseText: 'All done.',
  touchedFiles: new Map([['/a/x.ts', { path: '/a/x.ts', additions: 3, deletions: 1, diff: 'BIG' }]]),
  tools: new Map(), ...over,
});

test('summary: completed turn lists files with +/- stats and a bounded excerpt (#98)', () => {
  const s = buildTurnSummary(mkTurn());
  assert.deepEqual(s.filesTouched, [{ path: '/a/x.ts', added: 3, removed: 1 }]);
  assert.equal(s.lastAssistantExcerpt, 'All done.');
  assert.deepEqual(s.toolFailures, { count: 0, labels: [] });
  assert.equal(s.pendingPermission, undefined);
  assert.ok(!JSON.stringify(s).includes('BIG'), 'diffs must never leak into the summary');
});

test('summary: excerpt keeps the tail of long output within 1500 chars (#98)', () => {
  const s = buildTurnSummary(mkTurn({ responseText: `${'a'.repeat(9000)}THE END` }));
  assert.ok(s.lastAssistantExcerpt.length <= MAX_EXCERPT_CHARS);
  assert.ok(s.lastAssistantExcerpt.endsWith('THE END'));
  assert.ok(s.lastAssistantExcerpt.startsWith('…'));
});

test('summary: failed tools are counted with short labels (#98)', () => {
  const tools = new Map([
    ['1', { title: 'Run npm test', status: 'failed' }],
    ['2', { title: 'Read file', status: 'completed' }],
    ['3', { title: `Edit ${'z'.repeat(400)}`, status: 'failed' }],
  ]);
  const s = buildTurnSummary(mkTurn({ tools }));
  assert.equal(s.toolFailures.count, 2);
  assert.equal(s.toolFailures.labels[0], 'Run npm test');
  assert.ok(s.toolFailures.labels[1].length <= 120);
});

test('summary: needs_permission carries compact pendingPermission details (#98)', () => {
  const s = buildTurnSummary(mkTurn({
    status: 'needs_permission',
    pendingPermission: { id: 'p1', title: 'Run rm -rf build', kind: 'execute', detail: 'x'.repeat(2000), options: [1, 2, 3] },
  }));
  assert.equal(s.pendingPermission.id, 'p1');
  assert.equal(s.pendingPermission.kind, 'execute');
  assert.ok(s.pendingPermission.detail.length <= 300);
  assert.equal(s.pendingPermission.options, undefined);
  const blocked = buildTurnSummary(mkTurn({ status: 'needs_permission', headlessBlockedReason: 'headless mode' }));
  assert.equal(blocked.pendingPermission.blocked, 'headless mode');
});

test('journal state files and acp-wait.mjs output carry the same summary (#98)', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'summary-journal-'));
  try {
    const journal = createTurnJournal(root);
    const turn = mkTurn({ status: 'running', tools: new Map([['1', { title: 'Run tests', status: 'failed' }]]) });
    journal.writeRunning(turn);
    turn.status = 'needs_permission';
    turn.pendingPermission = { id: 'p9', title: 'Allow write', kind: 'edit' };
    journal.writePermission(turn, turn.pendingPermission);
    const file = journal.stateFile('t1');
    const paused = await waitForTurnState({ file, afterSeq: 0 });
    assert.equal(paused.code, 2);
    assert.equal(paused.state.summary.pendingPermission.id, 'p9');
    assert.equal(paused.state.summary.toolFailures.count, 1);

    turn.status = 'completed';
    turn.pendingPermission = null;
    journal.writeTerminal(turn, 'completed');
    const state = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual(state.result.summary, buildTurnSummary(turn));
    const done = await waitForTurnState({ file });
    assert.equal(done.code, 0);
    assert.deepEqual(done.state.summary.filesTouched, [{ path: '/a/x.ts', added: 3, removed: 1 }]);
    // Backward compatible fields remain.
    assert.equal(done.state.responseText, 'All done.');
    assert.equal(done.state.touchedFiles[0].additions, 3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
