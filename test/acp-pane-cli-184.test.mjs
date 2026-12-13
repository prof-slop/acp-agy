import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSseServer } from '../src/server/sse-server.mjs';
import { createTurnJournal } from '../src/server/turn-journal.mjs';
import {
  buildDelegateBody,
  compactState,
  parsePaneArgs,
  readLoopbackInfo,
  runPaneTurn,
} from '../scripts/acp-pane.mjs';
import { waitForTurnState } from '../scripts/acp-wait.mjs';

const PANE_SCRIPT = path.resolve('scripts/acp-pane.mjs');

function tmpDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Async spawn (not spawnSync): the loopback server lives in THIS test
// process, so blocking the event loop would deadlock the HTTP delegate call.
function runPaneCli(args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [PANE_SCRIPT, ...args], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`acp-pane timed out: ${args.join(' ')}\nstdout=${stdout}\nstderr=${stderr}`));
    }, 20_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
    child.stdin.end(input ?? '');
  });
}

// Mock hub whose delegatePrompt journals a real turn state file, mirroring
// acp-hub/delegation: running -> completed / needs_permission / (hangs).
function makeJournalHub(dataDir) {
  const journal = createTurnJournal(dataDir);
  const calls = [];
  let n = 0;
  const hub = {
    calls,
    journal,
    async delegatePrompt(body) {
      calls.push(body);
      n += 1;
      const turnId = `turn_${n}`;
      const longText = `Response for: ${body.prompt}\n${'detail '.repeat(50)}`;
      const turn = {
        sessionId: 'sess_pane_1',
        turnId,
        status: 'running',
        responseText: longText,
        touchedFiles: new Map(),
        tools: new Map(),
      };
      journal.writeRunning(turn);
      if (body.prompt.includes('PERM')) {
        turn.status = 'needs_permission';
        journal.writePermission(turn, { id: 'perm1', title: 'Allow write', kind: 'edit' });
      } else if (body.prompt.includes('HANG')) {
        // Leave running forever; the pane --timeout must cut it off.
      } else {
        turn.status = 'completed';
        journal.writeTerminal(turn, 'completed');
      }
      return { status: turn.status, sessionId: turn.sessionId, turnId, responseText: '' };
    },
    getTurnWaitInfo(sessionId, turnId) {
      return {
        stateFile: journal.stateFile(turnId),
        seq: journal.currentSeq(turnId),
        waitCmd: `node scripts/acp-wait.mjs --file ${journal.stateFile(turnId)}`,
      };
    },
    async poll() {
      return { events: [], seq: 0 };
    },
  };
  return hub;
}

test('POST /delegate requires bearer auth, validates JSON body, forces waitSec 0, merges waitInfo (#184)', async () => {
  const dir = tmpDir('pane-delegate-');
  const calls = [];
  const hub = {
    async delegatePrompt(body) {
      calls.push(body);
      return { status: 'running', sessionId: 'sess_1', turnId: 'turn_1', responseText: '' };
    },
    getTurnWaitInfo(sessionId, turnId) {
      assert.equal(sessionId, 'sess_1');
      assert.equal(turnId, 'turn_1');
      return { stateFile: '/tmp/fake-state.json', seq: 3, waitCmd: 'node acp-wait --file /tmp/fake-state.json' };
    },
    async poll() { return { events: [], seq: 0 }; },
  };
  const server = createSseServer({ hub, dataDir: dir, heartbeatMs: 100 });
  try {
    const { origin, token: eventToken } = await server.start();
    const { token } = readLoopbackInfo(dir);
    const url = `${origin}/delegate`;

    // No auth -> 401 (query-secret style auth is not accepted here).
    let res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi' }),
    });
    assert.equal(res.status, 401);
    assert.deepEqual(await res.json(), { error: 'Unauthorized' });

    assert.equal((await fetch(url, {
      method: 'POST', headers: { Authorization: `Bearer ${eventToken}` }, body: '{"prompt":"hi"}',
    })).status, 401);

    // Wrong bearer -> 401.
    res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${'0'.repeat(48)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'hi' }),
    });
    assert.equal(res.status, 401);

    // Invalid JSON -> 400.
    res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: '{not json',
    });
    assert.equal(res.status, 400);

    // Non-object body -> 400.
    res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['prompt']),
    });
    assert.equal(res.status, 400);

    // Missing prompt -> 400.
    res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: 'claude' }),
    });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, /prompt/);
    assert.equal(calls.length, 0, 'delegatePrompt must not run for invalid bodies');

    // Happy path: waitSec is forced to 0 and waitInfo is merged into the result.
    res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'do it', agent: 'codex', waitSec: 99, verifyCmd: 'npm test', maxRetries: 2 }),
    });
    assert.equal(res.status, 200);
    const payload = await res.json();
    assert.equal(payload.status, 'running');
    assert.equal(payload.stateFile, '/tmp/fake-state.json');
    assert.equal(payload.seq, 3);
    assert.match(payload.waitCmd, /acp-wait/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].waitSec, 0, 'server must force waitSec: 0');
    assert.equal(calls[0].prompt, 'do it');
    assert.equal(calls[0].agent, 'codex');
    assert.equal(calls[0].verifyCmd, 'npm test');
    assert.equal(calls[0].maxRetries, 2);

    // GET /delegate is not a route.
    res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 404);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loopback.json is atomically written (0600) on start and removed on close only when owned (#184)', async () => {
  const dir = tmpDir('pane-loopback-');
  const hub = makeJournalHub(dir);
  const server = createSseServer({ hub, dataDir: dir, heartbeatMs: 100 });
  try {
    const { origin, token } = await server.start();
    const file = path.join(dir, 'loopback.json');
    assert.ok(existsSync(file), 'loopback.json written on start');
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(parsed.pid, process.pid);
    assert.equal(parsed.origin, origin);
    assert.notEqual(parsed.token, token);
    assert.ok(typeof parsed.updatedAt === 'string' && parsed.updatedAt.length > 0);
    if (process.platform !== 'win32') {
      assert.equal(statSync(file).mode & 0o777, 0o600, 'loopback.json must be mode 0600');
    }
    // A file owned by another pid must survive close().
    writeFileSync(file, JSON.stringify({ pid: process.pid + 424242, origin, token: 'x', updatedAt: parsed.updatedAt }));
    await server.close();
    assert.ok(existsSync(file), 'foreign-owned loopback.json must not be removed');
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loopback.json is removed on clean close (#184)', async () => {
  const dir = tmpDir('pane-loopback-clean-');
  const hub = makeJournalHub(dir);
  const server = createSseServer({ hub, dataDir: dir, heartbeatMs: 100 });
  try {
    await server.start();
    const file = path.join(dir, 'loopback.json');
    assert.ok(existsSync(file));
    await server.close();
    assert.equal(existsSync(file), false);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parsePaneArgs parses flags, =values, booleans and prompt (#184)', () => {
  const a = parsePaneArgs([
    '--agent=codex', '--model', 'gpt-x', '--effort', 'high', '--mode', 'plan',
    '--cwd', '/tmp/somewhere', '--session', 'sess_9', '--worktree', '--base-ref', 'main',
    '--verify', 'npm test', '--max-retries', '3', '--require-clean-git',
    '--compact', '--timeout', '30', '--json', '--data-dir', '/tmp/acpdata',
    'hello', 'world',
  ]);
  assert.equal(a.agent, 'codex');
  assert.equal(a.model, 'gpt-x');
  assert.equal(a.effort, 'high');
  assert.equal(a.mode, 'plan');
  assert.equal(a.cwd, path.resolve('/tmp/somewhere'));
  assert.equal(a.sessionId, 'sess_9');
  assert.equal(a.worktree, true);
  assert.equal(a.baseRef, 'main');
  assert.equal(a.verify, 'npm test');
  assert.equal(a.maxRetries, 3);
  assert.equal(a.requireCleanGit, true);
  assert.equal(a.compact, true);
  assert.equal(a.timeoutSec, 30);
  assert.equal(a.format, 'json');
  assert.equal(a.prompt, 'hello world');

  assert.throws(() => parsePaneArgs(['--nope']), /Unknown flag/);
  assert.throws(() => parsePaneArgs(['--max-retries', 'x', 'hi']), /non-negative/);

  const body = buildDelegateBody(a);
  assert.deepEqual(body, {
    prompt: 'hello world',
    agent: 'codex',
    model: 'gpt-x',
    effort: 'high',
    mode: 'plan',
    cwd: path.resolve('/tmp/somewhere'),
    sessionId: 'sess_9',
    worktree: true,
    isolate: 'worktree',
    baseRef: 'main',
    verifyCmd: 'npm test',
    maxRetries: 3,
    requireCleanGit: true,
  });

  // --compact strips responseText but keeps summary.
  const compacted = compactState({
    status: 'completed',
    responseText: 'RAW',
    summary: { lastAssistantExcerpt: 'RAW' },
    result: { responseText: 'RAW', summary: { lastAssistantExcerpt: 'RAW' } },
  });
  assert.equal(compacted.responseText, undefined);
  assert.equal(compacted.result.responseText, undefined);
  assert.ok(compacted.summary);
  assert.equal(compacted.result.summary.lastAssistantExcerpt, 'RAW');
});

test('acp-pane CLI delegates through the loopback server and awaits in-process: completed exit 0 (#184)', async () => {
  const dir = tmpDir('pane-cli-done-');
  const hub = makeJournalHub(dir);
  const server = createSseServer({ hub, dataDir: dir, heartbeatMs: 100 });
  try {
    await server.start();
    const res = await runPaneCli([
      '--data-dir', dir, '--json',
      '--agent', 'codex', '--model', 'gpt-x', '--effort', 'low', '--mode', 'auto',
      '--cwd', dir, '--verify', 'npm test', '--max-retries', '2', '--require-clean-git',
      'please finish the task',
    ]);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.status, 'completed');
    assert.match(out.responseText, /Response for: please finish the task/);
    assert.ok(out.summary, 'waiter state carries summary');
    // Flags were forwarded to delegatePrompt.
    assert.equal(hub.calls.length, 1);
    const sent = hub.calls[0];
    assert.equal(sent.waitSec, 0);
    assert.equal(sent.agent, 'codex');
    assert.equal(sent.model, 'gpt-x');
    assert.equal(sent.effort, 'low');
    assert.equal(sent.verifyCmd, 'npm test');
    assert.equal(sent.maxRetries, 2);
    assert.equal(sent.requireCleanGit, true);

    // --text prints the raw response text.
    const text = await runPaneCli(['--data-dir', dir, '--text', 'plain please']);
    assert.equal(text.status, 0, text.stderr);
    assert.match(text.stdout, /Response for: plain please/);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acp-pane CLI --compact strips responseText from printed JSON but keeps summary (#184)', async () => {
  const dir = tmpDir('pane-cli-compact-');
  const hub = makeJournalHub(dir);
  const server = createSseServer({ hub, dataDir: dir, heartbeatMs: 100 });
  try {
    await server.start();
    const res = await runPaneCli(['--data-dir', dir, '--json', '--compact', 'compact me']);
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.status, 'completed');
    assert.equal(out.responseText, undefined, 'raw responseText stripped');
    assert.ok(out.summary, 'summary kept');
    assert.match(out.summary.lastAssistantExcerpt, /compact me/);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acp-pane CLI exits 2 on needs_permission and 124 on --timeout (#184)', async () => {
  const dir = tmpDir('pane-cli-codes-');
  const hub = makeJournalHub(dir);
  const server = createSseServer({ hub, dataDir: dir, heartbeatMs: 100 });
  try {
    await server.start();
    const perm = await runPaneCli(['--data-dir', dir, '--json', 'PERM please write']);
    assert.equal(perm.status, 2, perm.stderr);
    const permOut = JSON.parse(perm.stdout);
    assert.equal(permOut.status, 'needs_permission');
    assert.ok(permOut.waitCmd, 'permission state carries a re-wait command');

    const hung = await runPaneCli(['--data-dir', dir, '--json', '--timeout', '1', 'HANG forever']);
    assert.equal(hung.status, 124, hung.stderr);
    const hungOut = JSON.parse(hung.stdout);
    assert.equal(hungOut.status, 'timeout');
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acp-pane fails cleanly (exit 1) when loopback.json is missing or its PID is dead (#184)', async () => {
  const dir = tmpDir('pane-cli-dead-');
  try {
    const missing = await runPaneCli(['--data-dir', dir, '--json', 'hello']);
    assert.equal(missing.status, 1);
    assert.match(JSON.parse(missing.stdout).error, /loopback/i);

    writeFileSync(path.join(dir, 'loopback.json'), JSON.stringify({
      pid: 2147483646,
      origin: 'http://127.0.0.1:59999',
      token: 'deadbeef',
      updatedAt: new Date().toISOString(),
    }));
    const dead = await runPaneCli(['--data-dir', dir, '--json', 'hello']);
    assert.equal(dead.status, 1);
    const deadOut = JSON.parse(dead.stdout);
    assert.equal(deadOut.status, 'error');
    assert.ok(!dead.stdout.includes('deadbeef'));
    assert.match(deadOut.error, /not alive/i);

    // Missing prompt with an open stdin pipe must not hang the CLI.
    const noPrompt = await runPaneCli(['--data-dir', dir, '--json'], { input: '' });
    assert.equal(noPrompt.status, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runPaneTurn (in-process) awaits the journal state file via waitForTurnState (#184)', async () => {
  const dir = tmpDir('pane-inprocess-');
  const hub = makeJournalHub(dir);
  const server = createSseServer({ hub, dataDir: dir, heartbeatMs: 100 });
  try {
    await server.start();
    const info = readLoopbackInfo(dir);
    assert.equal(info.origin, server.getClientConfig().origin);

    const { state, code } = await runPaneTurn(
      { prompt: 'in-process please', dataDir: dir, timeoutSec: 0 },
      { waitFn: (w) => waitForTurnState({ file: w.file, timeoutSec: w.timeoutSec }) },
    );
    assert.equal(code, 0);
    assert.equal(state.status, 'completed');
    assert.match(state.responseText, /in-process please/);
    assert.equal(hub.calls[0].waitSec, 0);
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acp-pane --help exits 0 and documents exit codes (#184)', async () => {
  const res = await runPaneCli(['--help']);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /--compact/);
  assert.match(res.stdout, /124/);
});

test('pane passes compact and permission waiting to the shared waiter', async () => {
  const opts = parsePaneArgs(['--compact', '--wait-through-permissions', 'go']);
  const result = await runPaneTurn(opts, {
    readLoopbackFn: () => ({ pid: process.pid, origin: 'http://127.0.0.1:1', token: 'private' }),
    fetchFn: async () => ({ ok: true, text: async () => '{"stateFile":"journal"}' }),
    waitFn: async (args) => {
      assert.equal(args.compact, true);
      assert.equal(args.waitThroughPermissions, true);
      return { state: { status: 'completed', verification: { passed: false } }, code: 0 };
    },
  });
  assert.equal(result.code, 3);
});
