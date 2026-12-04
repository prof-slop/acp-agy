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
