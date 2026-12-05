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

const stubWatch = () => ({ close() {}, on() {} });
const esrchKill = () => {
  throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
};
const enoentRead = () => {
  throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
};

test('acp-wait treats terminal needs_permission as terminal and exits 1 without waitCmd (#69)', async () => {
  const dir = temp();
  try {
    const file = path.join(dir, 'blocked.json');
    writeFileSync(file, JSON.stringify({
      pid: process.pid, instanceId: 'inst', status: 'needs_permission', terminal: true, seq: 3,
      result: { status: 'needs_permission', error: 'Action requires approval in ACP pane (write). Open the ACP pane or switch mode to Auto.' },
    }));
    const out = await waitForTurnState({ file, watchFn: stubWatch });
    assert.equal(out.code, 1);
    assert.equal(out.state.status, 'needs_permission');
    assert.match(out.state.error, /ACP pane/);
    assert.equal(out.state.waitCmd, undefined);
    assert.equal(out.state.stateFile, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('acp-wait dead-PID final re-read catching a terminal completed state exits 0 immediately (#69)', async () => {
  const dir = temp();
  try {
    const file = path.join(dir, 'race.json');
    writeFileSync(file, JSON.stringify({ pid: 2147483647, instanceId: 'dead', status: 'running', seq: 1 }));
    let reads = 0;
    const read = () => {
      reads += 1;
      // reads #1 and #2 are the initial check and the tick's top-of-check read;
      // only read #3 is the dead-PID final re-read, which must see the terminal
      // rename that raced in right before the process exited.
      if (reads <= 2) {
        return Buffer.from(JSON.stringify({ pid: 2147483647, instanceId: 'dead', status: 'running', seq: 1 }));
      }
      return Buffer.from(JSON.stringify({
        pid: 2147483647, instanceId: 'dead', status: 'completed', terminal: true, seq: 2,
        result: { status: 'completed', responseText: 'raced finish' },
      }));
    };
    const started = Date.now();
    const out = await waitForTurnState({ file, pollMs: 50, watchFn: stubWatch, kill: esrchKill, read });
    // Must finish on the final re-read itself (read #3), not one extra pollMs tick
    // later (pre-fix the wasted tick resolved only at read #4).
    assert.ok(Date.now() - started < 5000, 'expected immediate finish on the dead-PID final re-read');
    assert.equal(reads, 3);
    assert.equal(out.code, 0);
    assert.equal(out.state.status, 'completed');
    assert.equal(out.state.responseText, 'raced finish');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('acp-wait dead-PID final re-read throwing ENOENT exits 1 as server_exited immediately (#69)', async () => {
  const dir = temp();
  try {
    const file = path.join(dir, 'gone.json');
    writeFileSync(file, JSON.stringify({ pid: 2147483647, instanceId: 'gone', status: 'running', seq: 1 }));
    let reads = 0;
    const read = () => {
      reads += 1;
      // reads #1 and #2 are the initial check and the tick's top-of-check read;
      // read #3 is the dead-PID final re-read, which must not swallow an error.
      if (reads <= 2) return Buffer.from(JSON.stringify({ pid: 2147483647, instanceId: 'gone', status: 'running', seq: 1 }));
      throw enoentRead();
    };
    const started = Date.now();
    const out = await waitForTurnState({ file, pollMs: 50, timeoutSec: 30, watchFn: stubWatch, kill: esrchKill, read });
    // PID is confirmed dead: an unreadable vanished state file must finish the
    // waiter at the first liveness tick, not hang it until --timeout (#69).
    assert.ok(Date.now() - started < 5000, 'expected immediate finish when the final re-read fails');
    assert.equal(reads, 3);
    assert.equal(out.code, 1);
    assert.equal(out.state.status, 'server_exited');
    assert.equal(out.state.reason, 'process_exited');
    assert.equal(out.state.pid, 2147483647);
    assert.equal(out.state.instanceId, 'gone');
    assert.equal(out.state.turnId, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('acp-wait CLI usage errors exit 64 (EX_USAGE), not the needs_permission code 2 (#69)', async () => {
  const dir = temp();
  try {
    const file = path.join(dir, 'x.json');
    writeFileSync(file, JSON.stringify({ pid: process.pid, status: 'running', seq: 1 }));
    for (const argv of [['--bogus'], ['--file'], ['--after-seq', '-1', '--file', file]]) {
      const child = spawn(process.execPath, [cli, ...argv, '--timeout', '1'], { stdio: ['ignore', 'pipe', 'pipe'] });
      const res = await new Promise((resolve) => {
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => { out += d; });
        child.stderr.on('data', (d) => { err += d; });
        child.on('close', (code) => resolve({ code, out, err }));
      });
      assert.equal(res.code, 64, `expected exit 64 for ${argv.join(' ')}`);
      assert.equal(res.out, '', 'no state JSON may be printed for usage errors');
      assert.match(res.err, /--file is required|Unknown option|after-seq/);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
