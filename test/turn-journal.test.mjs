import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTurnJournal } from '../src/server/turn-journal.mjs';

test('turn journal uses private dirs/files, monotonic atomic snapshots and locks terminal states', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'turn-journal-'));
  try {
    const journal = createTurnJournal(root);
    const turn = { sessionId: 'session-a', turnId: 'turn-a', responseText: '', touchedFiles: new Map(), status: 'running' };
    journal.writeRunning(turn);
    const file = journal.stateFile(turn.turnId);
    assert.equal(statSync(path.dirname(file)).mode & 0o777, 0o700);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    journal.writePermission(turn, { id: 'perm-1', title: 'Allow tool', kind: 'execute' });
    journal.writeRunning(turn);
    turn.responseText = 'done';
    turn.status = 'completed';
    journal.writeTerminal(turn, 'completed');
    journal.writeRunning(turn);
    const state = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual([state.status, state.seq], ['completed', 4]);
    assert.equal(state.result.responseText, 'done');
    assert.deepEqual(state.result.touchedFiles, []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('turn journal garbage collects only dead old PID directories', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'turn-gc-'));
  try {
    const turns = path.join(root, 'turns');
    const oldDead = path.join(turns, '2147483647-dead');
    const oldLive = path.join(turns, `${process.pid}-live`);
    const freshDead = path.join(turns, '2147483646-fresh');
    for (const dir of [oldDead, oldLive, freshDead]) mkdirSync(dir, { recursive: true });
    const old = new Date(Date.now() - 60_000);
    utimesSync(oldDead, old, old);
    utimesSync(oldLive, old, old);
    const journal = createTurnJournal(root, { gcGraceMs: 30_000 });
    assert.equal(existsSync(oldDead), false);
    assert.equal(statSync(oldLive).isDirectory(), true);
    assert.equal(statSync(freshDead).isDirectory(), true);
    assert.ok(journal.instanceId.startsWith(`${process.pid}-`));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('turn journal marks active turns server_exited with bounded result summary', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'turn-exit-'));
  try {
    const journal = createTurnJournal(root);
    const turn = { sessionId: 's', turnId: 't', status: 'running', responseText: 'x'.repeat(9000), touchedFiles: new Map() };
    journal.writeRunning(turn);
    journal.markServerExited();
    const state = JSON.parse(readFileSync(journal.stateFile('t'), 'utf8'));
    assert.equal(state.status, 'server_exited');
    assert.equal(state.result.responseText.length, 8000);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('turn journal writes cancelled and error terminal states', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'turn-status-'));
  try {
    const journal = createTurnJournal(root);
    for (const status of ['cancelled', 'error']) {
      const turn = { sessionId: `s-${status}`, turnId: `t-${status}`, status: 'running', responseText: '', error: status === 'error' ? 'failed' : null, touchedFiles: new Map() };
      journal.writeRunning(turn);
      journal.writeTerminal(turn, status);
      const state = JSON.parse(readFileSync(journal.stateFile(turn.turnId), 'utf8'));
      assert.equal(state.status, status);
      assert.equal(state.result.status, status);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('turn journal writeTerminal can force needs_permission terminal so markServerExited never overwrites it (#69)', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'turn-blocked-'));
  try {
    const journal = createTurnJournal(root);
    const turn = { sessionId: 's', turnId: 't-blocked', status: 'needs_permission', responseText: '', error: 'Action requires approval in ACP pane (write).', touchedFiles: new Map() };
    journal.writePermission(turn, { id: 'blocked_t-blocked', title: 'write', kind: 'other' });
    const file = journal.stateFile(turn.turnId);
    // The live paused snapshot is not terminal.
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).terminal, undefined);
    journal.writeTerminal(turn, 'needs_permission');
    let state = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(state.status, 'needs_permission');
    assert.equal(state.terminal, true);
    assert.equal(state.result.status, 'needs_permission');
    // The dead turn must leave the active set so markServerExited() cannot clobber it.
    journal.markServerExited();
    state = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(state.status, 'needs_permission');
    assert.equal(state.terminal, true);
    assert.equal(state.result.status, 'needs_permission');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
