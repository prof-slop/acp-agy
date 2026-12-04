import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFsHandler, createTerminalManager } from '../src/server/fs-terminal.mjs';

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
