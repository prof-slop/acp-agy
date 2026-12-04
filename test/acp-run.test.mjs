import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildResumeCommand,
  parseRunArgs,
  runHeadlessTurn,
} from '../scripts/acp-run.mjs';

const MOCK_AGENT_PATH = path.resolve('test/mock-acp-agent.mjs');

function makeTempEnv() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-run-test-'));
  const workDir = path.join(dir, 'repo');
  const dataDir = path.join(dir, 'data');
  const outsideFile = path.join(dir, 'outside.txt');
  return { dir, workDir, dataDir, outsideFile };
}

function writeMockAgentsJson(dataDir) {
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [
        {
          id: 'mock',
          name: 'Mock Agent',
          command: process.execPath,
          args: [MOCK_AGENT_PATH],
        },
      ],
    }),
    'utf8',
  );
}

test('parseRunArgs parses subcommands, repeatable --file flags, and shorthand prompt', () => {
  const a = parseRunArgs([
    '--agent', 'claude',
    '--model', 'sonnet',
    '--mode', 'plan',
    '--cwd', '/tmp/proj',
    '--file', 'a.ts',
    '--file=b.ts',
    '--timeout', '30',
    '--json',
    'review', 'this', 'diff',
  ]);
  assert.equal(a.command, 'run');
  assert.equal(a.agent, 'claude');
  assert.equal(a.model, 'sonnet');
  assert.equal(a.mode, 'plan');
  assert.equal(a.cwd, '/tmp/proj');
  assert.deepEqual(a.files, ['a.ts', 'b.ts']);
  assert.equal(a.timeoutSec, 30);
  assert.equal(a.format, 'json');
  assert.equal(a.prompt, 'review this diff');

  const b = parseRunArgs(['agents', '--probe', 'claude', '--json']);
  assert.equal(b.command, 'agents');
  assert.equal(b.probe, 'claude');
  assert.equal(b.format, 'json');

  const c = parseRunArgs(['run', '--text', '--quiet', '--session', 'sess-123', 'continue work']);
  assert.equal(c.command, 'run');
  assert.equal(c.format, 'text');
  assert.equal(c.quiet, true);
  assert.equal(c.sessionId, 'sess-123');
  assert.equal(c.prompt, 'continue work');
});

test('buildResumeCommand returns native TUI resume commands for built-in agents', () => {
  assert.equal(buildResumeCommand('claude', 'uuid-1'), 'claude --resume uuid-1');
  assert.equal(buildResumeCommand('codex', 'thread-2'), 'codex resume thread-2');
  assert.equal(buildResumeCommand('opencode', 'oc-3'), 'opencode -s oc-3');
  assert.equal(buildResumeCommand('custom-bot', 'x'), null);
  assert.equal(buildResumeCommand('claude', ''), null);
});

test('runHeadlessTurn streams progress, writes in-workspace files, enforces sandbox, warns on bad model, and ignores loadSession replay', async () => {
  const { dir, workDir, dataDir, outsideFile } = makeTempEnv();
  const fs = await import('node:fs');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  writeMockAgentsJson(dataDir);

  try {
    // 1. Happy path + in-workspace write + live progress
    const targetInRepo = path.join(workDir, 'hello.txt');
    const logs = [];
    const res = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      mode: 'auto',
      modelId: 'mock-opus',
      prompt: `[write:${targetInRepo}]`,
      dataDir,
      onLog: (line) => logs.push(line),
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.model, 'mock-opus');
    assert.equal(res.modelWarning, undefined);
    assert.ok(res.sessionId);
    assert.equal(readFileSync(targetInRepo, 'utf8'), 'written by mock agent\n');
    assert.ok(res.touchedFiles.some((f) => f.path === targetInRepo && f.additions > 0));
    assert.ok(logs.some((l) => l.includes('[acp-run]')));
    assert.ok(logs.some((l) => l.includes('[edit]')));

    // 2. Write outside cwd is denied fast in headless mode
    const escapeRes = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      mode: 'auto',
      prompt: `[write:${outsideFile}]`,
      dataDir,
    });
    assert.equal(escapeRes.status, 'needs_permission');
    assert.equal(fs.existsSync(outsideFile), false);

    // 3. Unsupported model reports actual model + modelWarning
    const badModelRes = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      mode: 'auto',
      modelId: 'nonexistent-model',
      prompt: 'ping',
      dataDir,
    });
    assert.equal(badModelRes.status, 'completed');
    assert.equal(badModelRes.model, 'mock-sonnet');
    assert.match(badModelRes.modelWarning || '', /nonexistent-model/);

    // 4. Resume session ignores session/load historical tool_call replay
    const resumeLogs = [];
    const resumeRes = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      mode: 'auto',
      sessionId: 'acp_sess_prev',
      prompt: 'after resume',
      dataDir,
      onLog: (line) => resumeLogs.push(line),
    });
    assert.equal(resumeRes.status, 'completed');
    assert.ok(!resumeLogs.some((l) => l.includes('Historical Read README.md')), 'must ignore loadSession replay');
    assert.match(resumeRes.responseText, /after resume/);

    // 5. Timeout cancels slow turn cleanly
    const timeoutRes = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      mode: 'auto',
      timeoutSec: 0.25,
      prompt: '[slow:4000]',
      dataDir,
    });
    assert.equal(timeoutRes.status, 'timeout');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acp-run CLI executes agents list, JSON prompt output on stdout only, and exit code 2 on needs_permission', () => {
  const { dir, workDir, dataDir } = makeTempEnv();
  spawnSync('mkdir', ['-p', workDir, dataDir]);
  writeMockAgentsJson(dataDir);

  try {
    const env = { ...process.env, ACP_AGY_DATA_DIR: dataDir };
    const listRes = spawnSync(process.execPath, [path.resolve('scripts/acp-run.mjs'), 'agents', '--json'], {
      cwd: workDir,
      env,
      encoding: 'utf8',
    });
    assert.equal(listRes.status, 0, listRes.stderr);
    const listed = JSON.parse(listRes.stdout);
    assert.ok(listed.agents.some((a) => a.id === 'mock' && a.status === 'available'));

    const runRes = spawnSync(
      process.execPath,
      [path.resolve('scripts/acp-run.mjs'), '--agent', 'mock', '--cwd', workDir, '--json', 'hello headless'],
      { cwd: workDir, env, encoding: 'utf8' },
    );
    assert.equal(runRes.status, 0, runRes.stderr);
    const out = JSON.parse(runRes.stdout);
    assert.equal(out.status, 'completed');
    assert.match(out.responseText, /hello headless/);
    assert.match(runRes.stderr, /\[acp-run\]/);

    const askRes = spawnSync(
      process.execPath,
      [path.resolve('scripts/acp-run.mjs'), '--agent', 'mock', '--cwd', workDir, '--mode', 'ask', '--json', '[ask]'],
      { cwd: workDir, env, encoding: 'utf8' },
    );
    assert.equal(askRes.status, 2, askRes.stderr);
    const askOut = JSON.parse(askRes.stdout);
    assert.equal(askOut.status, 'needs_permission');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
