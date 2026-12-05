import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { waitForTurnState } from '../scripts/acp-wait.mjs';

const cli = fileURLToPath(new URL('../scripts/acp-wait.mjs', import.meta.url));
const temp = () => mkdtempSync(path.join(os.tmpdir(), 'acp-wait-'));

test('acp-wait returns already terminal states with expected exit codes', async () => {
  const dir = temp();
  try {
    for (const [status, code] of [['completed', 0], ['cancelled', 1], ['error', 1], ['server_exited', 1]]) {
      const file = path.join(dir, `${status}.json`);
      writeFileSync(file, JSON.stringify({ pid: process.pid, status, seq: 4, result: { status, responseText: 'ok' } }));
      const out = await waitForTurnState({ file });
      assert.equal(out.code, code);
      assert.equal(out.state.status, status);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('acp-wait watches the directory before its initial read and wakes on atomic rename', async () => {
  const dir = temp();
  try {
    const file = path.join(dir, 'turn.json');
    writeFileSync(file, JSON.stringify({ pid: process.pid, status: 'running', seq: 1 }));
    let watched = false;
    const result = waitForTurnState({
      file, pollMs: 500, watchFn: (...args) => { watched = true; return (awaitWatch)(...args); },
      read: (...args) => { assert.equal(watched, true); return requireRead(...args); },
    });
    const tempFile = path.join(dir, 'turn.tmp');
    writeFileSync(tempFile, JSON.stringify({ pid: process.pid, status: 'completed', seq: 2, result: { responseText: 'finished' } }));
    renameSync(tempFile, file);
    const out = await result;
    assert.equal(out.code, 0);
    assert.equal(out.state.status, 'completed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// Keep native fs functions referenced outside callbacks for the watcher ordering assertion.
import { watch as awaitWatch, readFileSync as requireRead } from 'node:fs';

test('acp-wait permission cursor does not re-trigger until seq advances', async () => {
  const dir = temp();
  try {
    const file = path.join(dir, 'permission.json');
    writeFileSync(file, JSON.stringify({ pid: process.pid, status: 'needs_permission', seq: 2, permission: { id: 'p' } }));
    const child = spawn(process.execPath, [cli, '--file', file, '--after-seq', '2', '--poll-ms', '25', '--timeout', '3'], { stdio: ['ignore', 'pipe', 'pipe'] });
    setTimeout(() => {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ pid: process.pid, status: 'running', seq: 3 }));
      renameSync(tmp, file);
      setTimeout(() => {
        writeFileSync(`${file}.tmp`, JSON.stringify({ pid: process.pid, status: 'needs_permission', seq: 4, permission: { id: 'p2', title: 'Approve', kind: 'execute' } }));
        renameSync(`${file}.tmp`, file);
      }, 100);
    }, 100);
    const stdout = await new Promise((resolve) => { let s = ''; child.stdout.on('data', (d) => s += d); child.on('close', (code) => resolve({ code, s })); });
    assert.equal(stdout.code, 2);
    const state = JSON.parse(stdout.s);
    assert.equal(state.seq, 4);
    assert.equal(state.permission.id, 'p2');
    assert.match(state.waitCmd, /--after-seq 4/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('acp-wait detects dead PID after final re-read and exits 1', async () => {
  const dir = temp();
  try {
    const file = path.join(dir, 'dead.json');
    writeFileSync(file, JSON.stringify({ pid: 2147483647, instanceId: 'dead', status: 'running', seq: 1 }));
    const child = spawn(process.execPath, [cli, '--file', file, '--poll-ms', '25'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = await new Promise((resolve) => { let s = ''; child.stdout.on('data', (d) => s += d); child.on('close', (code) => resolve({ code, s })); });
    assert.equal(stdout.code, 1);
    assert.equal(JSON.parse(stdout.s).reason, 'process_exited');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('acp-wait timeout prints the latest non-terminal state and exits 124', async () => {
  const dir = temp();
  try {
    const file = path.join(dir, 'timeout.json');
    writeFileSync(file, JSON.stringify({ pid: process.pid, status: 'running', seq: 3 }));
    const child = spawn(process.execPath, [cli, '--file', file, '--poll-ms', '20', '--timeout', '0.1'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout = await new Promise((resolve) => { let s = ''; child.stdout.on('data', (d) => s += d); child.on('close', (code) => resolve({ code, s })); });
    assert.equal(stdout.code, 124);
    const state = JSON.parse(stdout.s);
    assert.equal(state.status, 'timeout');
    assert.equal(state.currentStatus, 'running');
    assert.equal(state.seq, 3);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
