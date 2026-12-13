import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { computeUnifiedDiff, createFsHandler, createTerminalManager } from '../src/server/fs-terminal.mjs';

test('FsHandler allows broad reads, writes in-workspace with diff tracking, and escalates symlink escapes', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'acp-fs-'));
  const ws = path.join(root, 'ws');
  const outside = path.join(root, 'outside');
  mkdirSync(ws);
  mkdirSync(outside);
  writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  writeFileSync(path.join(ws, 'app.txt'), 'line1\nline2\n');
  symlinkSync(outside, path.join(ws, 'escape-link'));

  const written = [];
  const approvals = [];
  const fsHandler = createFsHandler({
    getAllowedRoots: () => [ws],
    requestApproval: async (info) => {
      approvals.push(info);
      return false;
    },
    onFileWritten: (evt) => written.push(evt),
  });

  try {
    const readOut = await fsHandler.readTextFile({ path: path.join(outside, 'secret.txt') });
    assert.equal(readOut.content, 'secret');

    await fsHandler.writeTextFile({ path: path.join(ws, 'app.txt'), content: 'line1\nline2-edited\nline3\n' });
    assert.equal(written.length, 1);
    assert.equal(written[0].additions, 2);
    assert.equal(written[0].deletions, 1);
    assert.equal(approvals.length, 0);

    await assert.rejects(
      () => fsHandler.writeTextFile({ path: path.join(ws, 'escape-link', 'pwn.txt'), content: 'x' }),
      /denied|outside workspace/i,
    );
    assert.equal(approvals.length, 1);
    assert.equal(readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'secret');

    // Dangling symlink pointing to non-existent file/dir outside workspace must ALSO be caught
    symlinkSync(path.join(outside, 'dangling-secret.txt'), path.join(ws, 'dangling-file.txt'));
    symlinkSync(path.join(outside, 'dangling-dir'), path.join(ws, 'dangling-dir-link'));
    await assert.rejects(
      () => fsHandler.writeTextFile({ path: path.join(ws, 'dangling-file.txt'), content: 'pwn' }),
      /denied|outside workspace/i,
    );
    await assert.rejects(
      () => fsHandler.writeTextFile({ path: path.join(ws, 'dangling-dir-link', 'nested.txt'), content: 'pwn' }),
      /denied|outside workspace/i,
    );
    assert.equal(approvals.length, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('TerminalManager captures output, enforces output cap, waits for exit, and cleans up on closeAll', async () => {
  const tm = createTerminalManager({ maxOutputBytes: 1024 });
  const { terminalId } = tm.createTerminal({
    sessionId: 's1',
    command: process.execPath,
    args: ['-e', 'console.log("ok-123")'],
    cwd: os.tmpdir(),
  });
  const exit = await tm.waitForTerminalExit({ terminalId });
  assert.equal(exit.exitCode, 0);
  const out = tm.terminalOutput({ terminalId });
  assert.match(out.output, /ok-123/);
  tm.releaseTerminal({ terminalId });
  tm.closeAll();
});

test('TerminalManager strips ANTIGRAVITY_* host env vars and requires explicit shell:true (#8)', async () => {
  const prevCsrf = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const prevScope = process.env.ANTIGRAVITY_CREDENTIAL_SCOPE;
  const prevMeta = process.env.ANTIGRAVITY_SOURCE_METADATA;
  const prevTraj = process.env.ANTIGRAVITY_TRAJECTORY_ID;
  const prevExe = process.env.ANTIGRAVITY_AGENTAPI_EXE;
  process.env.ANTIGRAVITY_CSRF_TOKEN = 'secret-csrf';
  process.env.ANTIGRAVITY_CREDENTIAL_SCOPE = 'secret-scope';
  process.env.ANTIGRAVITY_SOURCE_METADATA = 'secret-meta';
  process.env.ANTIGRAVITY_TRAJECTORY_ID = 'secret-traj';
  process.env.ANTIGRAVITY_AGENTAPI_EXE = '/secret/exe';

  const tm = createTerminalManager({ maxOutputBytes: 4096 });
  try {
    // 1. Inherited ANTIGRAVITY_* vars must be stripped
    const { terminalId: envTerm } = tm.createTerminal({
      sessionId: 's-env',
      command: process.execPath,
      args: ['-e', 'console.log(JSON.stringify({ csrf: process.env.ANTIGRAVITY_CSRF_TOKEN ?? null, scope: process.env.ANTIGRAVITY_CREDENTIAL_SCOPE ?? null, meta: process.env.ANTIGRAVITY_SOURCE_METADATA ?? null, traj: process.env.ANTIGRAVITY_TRAJECTORY_ID ?? null, exe: process.env.ANTIGRAVITY_AGENTAPI_EXE ?? null }))'],
      cwd: os.tmpdir(),
    });
    await tm.waitForTerminalExit({ terminalId: envTerm });
    const envOut = JSON.parse(tm.terminalOutput({ terminalId: envTerm }).output.trim());
    assert.deepEqual(envOut, { csrf: null, scope: null, meta: null, traj: null, exe: null });

    // 2. Explicit params.env overrides are still honored
    const { terminalId: overrideTerm } = tm.createTerminal({
      sessionId: 's-env-override',
      command: process.execPath,
      args: ['-e', 'console.log(process.env.ANTIGRAVITY_CSRF_TOKEN)'],
      env: { ANTIGRAVITY_CSRF_TOKEN: 'explicit-ok' },
      cwd: os.tmpdir(),
    });
    await tm.waitForTerminalExit({ terminalId: overrideTerm });
    assert.equal(tm.terminalOutput({ terminalId: overrideTerm }).output.trim(), 'explicit-ok');

    // 3. Whitespace in command without params.shell === true must NOT invoke a shell
    const { terminalId: noShellTerm } = tm.createTerminal({
      sessionId: 's-noshell',
      command: 'echo should-not-run-via-shell',
      cwd: os.tmpdir(),
    });
    const noShellExit = await tm.waitForTerminalExit({ terminalId: noShellTerm });
    assert.notEqual(noShellExit.exitCode, 0, 'Command with whitespace must fail spawn without shell: true');
    assert.match(tm.terminalOutput({ terminalId: noShellTerm }).output, /spawn error/i);

    // 4. Explicit shell: true works
    const { terminalId: shellTerm } = tm.createTerminal({
      sessionId: 's-shell',
      command: 'echo explicit-shell-ok',
      shell: true,
      cwd: os.tmpdir(),
    });
    const shellExit = await tm.waitForTerminalExit({ terminalId: shellTerm });
    assert.equal(shellExit.exitCode, 0);
    assert.match(tm.terminalOutput({ terminalId: shellTerm }).output, /explicit-shell-ok/);
  } finally {
    tm.closeAll();
    if (prevCsrf === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN; else process.env.ANTIGRAVITY_CSRF_TOKEN = prevCsrf;
    if (prevScope === undefined) delete process.env.ANTIGRAVITY_CREDENTIAL_SCOPE; else process.env.ANTIGRAVITY_CREDENTIAL_SCOPE = prevScope;
    if (prevMeta === undefined) delete process.env.ANTIGRAVITY_SOURCE_METADATA; else process.env.ANTIGRAVITY_SOURCE_METADATA = prevMeta;
    if (prevTraj === undefined) delete process.env.ANTIGRAVITY_TRAJECTORY_ID; else process.env.ANTIGRAVITY_TRAJECTORY_ID = prevTraj;
    if (prevExe === undefined) delete process.env.ANTIGRAVITY_AGENTAPI_EXE; else process.env.ANTIGRAVITY_AGENTAPI_EXE = prevExe;
  }
});

test('FsHandler.readTextFile caps output at maxReadBytes with a truncation notice (#8)', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'acp-readcap-'));
  const bigFile = path.join(root, 'big.txt');
  writeFileSync(bigFile, 'A'.repeat(2000));
  const fsHandler = createFsHandler({ maxReadBytes: 512 });
  try {
    const res = await fsHandler.readTextFile({ path: bigFile });
    assert.ok(res.content.length < 700, 'readTextFile output should be capped near maxReadBytes');
    assert.match(res.content, /Truncated/i);

    const sliced = await fsHandler.readTextFile({ path: bigFile, line: 1, limit: 1 });
    assert.ok(sliced.content.length < 700);
    assert.match(sliced.content, /Truncated/i);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const numbered = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`);
const asText = (lines) => `${lines.join('\n')}\n`;

test('computeUnifiedDiff reports exact counts and compact context hunks for a small edit in a 1,500-line file (#58)', () => {
  const before = numbered(1500);
  const after = before.slice();
  after.splice(699, 5, 'new 700', 'new 701', 'new 702', 'new 703', 'new 704');
  const res = computeUnifiedDiff('big.txt', asText(before), asText(after));
  assert.equal(res.additions, 5);
  assert.equal(res.deletions, 5);
  assert.deepEqual(res.diff.split('\n'), [
    '--- a/big.txt',
    '+++ b/big.txt',
    '@@ -697,11 +697,11 @@',
    ' line 697',
    ' line 698',
    ' line 699',
    ...[700, 701, 702, 703, 704].map((i) => `-line ${i}`),
    ...[700, 701, 702, 703, 704].map((i) => `+new ${i}`),
    ' line 705',
    ' line 706',
    ' line 707',
  ]);
});

test('computeUnifiedDiff splits distant edits into separate hunks and merges nearby ones (#58)', () => {
  const before = numbered(100);
  const after = before.slice();
  after[9] = 'edit 10';
  after[16] = 'edit 17'; // 6 unchanged lines apart: shared context, one hunk
  after.splice(60, 0, 'inserted'); // far away: its own hunk
  const res = computeUnifiedDiff('f.txt', asText(before), asText(after));
  assert.equal(res.additions, 3);
  assert.equal(res.deletions, 2);
  assert.deepEqual(res.diff.split('\n').filter((l) => l.startsWith('@@')), ['@@ -7,14 +7,14 @@', '@@ -58,6 +58,7 @@']);
  assert.ok(!res.diff.includes(' line 40'), 'unchanged lines outside the context window are omitted');
});

test('computeUnifiedDiff fallback only counts the changed middle of a massive rewrite (#58)', () => {
  const before = numbered(3000);
  const after = before.slice();
  for (let i = 500; i < 1600; i += 1) after[i] = `rewritten ${i + 1}`;
  const res = computeUnifiedDiff('huge.txt', asText(before), asText(after));
  assert.equal(res.additions, 1100);
  assert.equal(res.deletions, 1100);
  const lines = res.diff.split('\n');
  assert.equal(lines[2], '@@ -501,1100 +501,1100 @@');
  assert.equal(lines[3], '-line 501');
  assert.ok(lines.includes('+rewritten 501'));
  assert.ok(lines.length <= 163, 'fallback output stays capped');
});

test('computeUnifiedDiff preserves identical, created, and deleted file behavior (#58)', () => {
  const big = asText(numbered(1500));
  assert.deepEqual(computeUnifiedDiff('a', big, big), { diff: '', additions: 0, deletions: 0 });
  assert.deepEqual(computeUnifiedDiff('a', '', ''), { diff: '', additions: 0, deletions: 0 });
  assert.deepEqual(computeUnifiedDiff('a', '', 'x\ny\n'), {
    diff: '--- a/a\n+++ b/a\n@@ -1,0 +1,2 @@\n+x\n+y',
    additions: 2,
    deletions: 0,
  });
  assert.deepEqual(computeUnifiedDiff('a', 'x\ny\n', ''), {
    diff: '--- a/a\n+++ b/a\n@@ -1,2 +1,0 @@\n-x\n-y',
    additions: 0,
    deletions: 2,
  });
});


test('FsHandler resolves relative readTextFile and writeTextFile paths against session cwd (#188)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-agy-rel-cwd-'));
  const worktree = path.join(dir, 'worktree-a');
  mkdirSync(worktree, { recursive: true });
  let approvalRequests = 0;

  try {
    const fsHandler = createFsHandler({
      getSessionCwd: () => worktree,
      getAllowedRoots: () => [worktree],
      requestApproval: async () => {
        approvalRequests += 1;
        return false;
      },
    });

    await fsHandler.writeTextFile({ path: 'nested/hello.txt', content: 'from-worktree\n', sessionId: 's1' });
    assert.equal(approvalRequests, 0, 'relative write inside session worktree should not prompt for approval');
    assert.equal(readFileSync(path.join(worktree, 'nested', 'hello.txt'), 'utf8'), 'from-worktree\n');

    const readOut = await fsHandler.readTextFile({ path: 'nested/hello.txt', sessionId: 's1' });
    assert.equal(readOut.content, 'from-worktree\n');

    await assert.rejects(
      () => fsHandler.writeTextFile({ path: '../outside.txt', content: 'nope\n', sessionId: 's1' }),
      /denied|outside|approval/i,
      'relative path traversal escaping session worktree must still require approval',
    );
    assert.equal(approvalRequests, 1, 'path traversal outside worktree should trigger approval prompt');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('waitForTerminalExit resolves only after stdout is drained, not on early exit (#198)', { skip: process.platform === 'win32' }, async () => {
  const tm = createTerminalManager();
  try {
    // The shell exits right away, but a background subshell keeps stdout open
    // and writes after the exit. 'exit' fires before that data; 'close' does not.
    const { terminalId } = tm.createTerminal({
      sessionId: 's-drain',
      command: 'sh',
      args: ['-c', '(sleep 0.2; echo late-output) &'],
      cwd: os.tmpdir(),
    });
    const exit = await tm.waitForTerminalExit({ terminalId });
    assert.equal(exit.exitCode, 0);
    assert.match(tm.terminalOutput({ terminalId }).output, /late-output/);
  } finally {
    tm.closeAll();
  }
});

test('waitForTerminalExit does not hang when a background process keeps stdout open (#198)', { skip: process.platform === 'win32' }, async () => {
  const tm = createTerminalManager({ exitDrainMs: 100 });
  try {
    const { terminalId } = tm.createTerminal({
      sessionId: 's-bg',
      command: 'sh',
      args: ['-c', 'sleep 1 & echo started'],
      cwd: os.tmpdir(),
    });
    const t0 = Date.now();
    const exit = await tm.waitForTerminalExit({ terminalId });
    assert.ok(Date.now() - t0 < 800, 'exit must resolve after the drain grace period, not when the background process ends');
    assert.equal(exit.exitCode, 0);
    assert.match(tm.terminalOutput({ terminalId }).output, /started/);
  } finally {
    tm.closeAll();
  }
});

test('spawn error and the trailing close event settle the terminal exactly once (#198)', async () => {
  const tm = createTerminalManager();
  try {
    const { terminalId } = tm.createTerminal({ sessionId: 's-err', command: 'definitely-not-a-real-binary-198', cwd: os.tmpdir() });
    const first = await tm.waitForTerminalExit({ terminalId });
    await new Promise((r) => setTimeout(r, 50)); // let any trailing 'close' arrive
    const after = tm.terminalOutput({ terminalId });
    assert.deepEqual(first, { exitCode: 1, signal: null });
    assert.deepEqual(after.exitStatus, first, 'later close must not overwrite the spawn-error status');
    assert.equal(after.output.match(/spawn error/g)?.length, 1);
  } finally {
    tm.closeAll();
  }
});

test('killTerminal still settles a long-running terminal with its signal (#198)', { skip: process.platform === 'win32' }, async () => {
  const tm = createTerminalManager();
  try {
    const { terminalId } = tm.createTerminal({ sessionId: 's-kill', command: 'sleep', args: ['30'], cwd: os.tmpdir() });
    tm.killTerminal({ terminalId });
    const exit = await tm.waitForTerminalExit({ terminalId });
    assert.equal(exit.signal, 'SIGTERM');
  } finally {
    tm.closeAll();
  }
});
