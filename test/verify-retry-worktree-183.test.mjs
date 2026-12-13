import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import {
  createSessionWorktree,
  removeSessionWorktree,
} from '../src/server/worktrees.mjs';
import { parseRunArgs, runHeadlessTurn } from '../scripts/acp-run.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(repoDir, { withNodeModules = false } = {}) {
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules\n', 'utf8');
  writeFileSync(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
  git(repoDir, ['add', '.gitignore', 'README.md']);
  git(repoDir, ['commit', '-m', 'initial commit']);
  if (withNodeModules) {
    mkdirSync(path.join(repoDir, 'node_modules', 'some-dep'), { recursive: true });
    writeFileSync(path.join(repoDir, 'node_modules', 'some-dep', 'marker.txt'), 'dep marker\n', 'utf8');
  }
  return git(repoDir, ['rev-parse', 'HEAD']);
}

function writeMockAgentsJson(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [
        {
          id: 'mock',
          name: 'Mock Agent',
          command: process.execPath,
          args: [path.resolve('test/mock-acp-agent.mjs')],
        },
      ],
    }),
    'utf8',
  );
}

// Controlled (non-spawning) ACP factory, modelled on test/run-sets-25.test.mjs.
function makeControlledFactory({ onPrompt } = {}) {
  let connSeq = 0;
  let acpSeq = 0;
  let sessionCreations = 0;
  const created = [];
  const prompts = [];
  const meta = () => ({
    currentModeId: 'default',
    currentModelId: 'mock-sonnet',
    modes: [
      { id: 'default', name: 'Ask' },
      { id: 'bypassPermissions', name: 'Auto' },
    ],
    models: [{ id: 'mock-sonnet', name: 'Mock Sonnet' }],
    configOptions: [],
  });

  const factory = (opts) => {
    const id = ++connSeq;
    const acpToLocal = new Map();
    const record = { id, connectionKey: opts.connectionKey, closed: false };
    const conn = {
      _state: 'ready',
      sessionMeta: new Map(),
      acpToLocalSession: acpToLocal,
      getStatus: () => ({ agentId: opts.agent.id, state: conn._state, pid: 20000 + id, lastError: null }),
      getCapabilities: () => ({ loadSession: true, sessionCapabilities: {} }),
      ensureStarted: async () => ({ agentInfo: { name: 'Mock' }, agentCapabilities: { loadSession: true } }),
      createSession: async ({ localSessionId } = {}) => {
        sessionCreations += 1;
        const acpSessionId = `acp_${id}_${++acpSeq}`;
        if (localSessionId) acpToLocal.set(acpSessionId, localSessionId);
        conn.sessionMeta.set(acpSessionId, meta());
        return { acpSessionId, ...meta() };
      },
      setMode: async () => ({ ok: true }),
      setModel: async () => ({ ok: true }),
      cancel: async () => ({ ok: true }),
      sendPrompt: async ({ acpSessionId, promptBlocks }) => {
        const localSessionId = acpToLocal.get(acpSessionId);
        const text = promptBlocks?.[0]?.text || '';
        const sessCtx = opts.resolveSessionContext?.({ acpSessionId, localSessionId, agentId: opts.agent.id }) || {};
        prompts.push({ acpSessionId, text, cwd: sessCtx.cwd });
        if (typeof onPrompt === 'function') {
          const customReply = await onPrompt({
            id,
            connectionKey: opts.connectionKey,
            localSessionId,
            cwd: sessCtx.cwd,
            text,
            opts,
          });
          if (customReply !== undefined) {
            opts.onSessionUpdate?.({
              acpSessionId,
              localSessionId,
              agentId: opts.agent.id,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: String(customReply) },
              },
            });
            return { stopReason: 'end_turn' };
          }
        }
        opts.onSessionUpdate?.({
          acpSessionId,
          localSessionId,
          agentId: opts.agent.id,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Done: ${text}` },
          },
        });
        return { stopReason: 'end_turn' };
      },
      close: () => {
        record.closed = true;
        conn._state = 'idle';
      },
    };
    created.push(record);
    return conn;
  };

  return {
    factory,
    created,
    prompts,
    get sessionCreations() {
      return sessionCreations;
    },
  };
}

async function setupHub({ onPrompt, withNodeModules = false } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-183-'));
  const repo = path.join(dir, 'repo');
  initGitRepo(repo, { withNodeModules });
  writeMockAgentsJson(dir);

  const controlled = makeControlledFactory({ onPrompt });
  const prefsStore = createPrefsStore(dir);
  prefsStore.save({ agent: 'mock', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dir, prefsStore, repo);
  const sessionStore = createSessionStore(dir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: dir });
  const eventBus = createEventBus();
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    dataDir: dir,
    connectionFactory: controlled.factory,
  });
  return {
    dir,
    repo,
    hub,
    sessionStore,
    controlled,
    async cleanup() {
      await hub.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('#183 worktree bootstrap: node_modules symlink is created, can be disabled, and removal never touches the main repo', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-183-wt-'));
  const repo = path.join(dir, 'repo');
  try {
    initGitRepo(repo, { withNodeModules: true });
    const marker = path.join(repo, 'node_modules', 'some-dep', 'marker.txt');
    assert.equal(readFileSync(marker, 'utf8'), 'dep marker\n');

    const wt = createSessionWorktree({ repoCwd: repo, dataDir: dir, sessionId: 'sess_boot_1' });
    assert.equal(wt.bootstrappedDeps, true);
    const linked = path.join(wt.worktreePath, 'node_modules');
    assert.ok(lstatSync(linked).isSymbolicLink(), 'worktree node_modules must be a symlink');
    assert.equal(realpathSync(linked), realpathSync(path.join(repo, 'node_modules')));
    assert.equal(readFileSync(path.join(linked, 'some-dep', 'marker.txt'), 'utf8'), 'dep marker\n');

    const wtOff = createSessionWorktree({
      repoCwd: repo,
      dataDir: dir,
      sessionId: 'sess_boot_2',
      bootstrapDeps: false,
    });
    assert.equal(wtOff.bootstrappedDeps, false);
    assert.equal(existsSync(path.join(wtOff.worktreePath, 'node_modules')), false);

    const removed = removeSessionWorktree(wt.worktreePath, wt.repoRoot, {
      dataDir: dir,
      sessionId: 'sess_boot_1',
    });
    assert.equal(removed.ok, true);
    assert.equal(removed.removed, true);
    assert.equal(existsSync(wt.worktreePath), false, 'worktree directory must be gone');
    // The critical safety property: the real node_modules in the main repo survives.
    assert.equal(readFileSync(marker, 'utf8'), 'dep marker\n', 'main repo node_modules must be untouched');

    const removedOff = removeSessionWorktree(wtOff.worktreePath, wtOff.repoRoot, {
      dataDir: dir,
      sessionId: 'sess_boot_2',
    });
    assert.equal(removedOff.ok, true);
    assert.equal(readFileSync(marker, 'utf8'), 'dep marker\n');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#183 delegatePrompt: verifyCmd passes on the first try', async () => {
  const env = await setupHub({
    onPrompt: async ({ cwd }) => {
      writeFileSync(path.join(cwd, 'fixed.txt'), 'fixed\n', 'utf8');
      return 'did the work';
    },
  });
  try {
    const res = await env.hub.delegatePrompt({
      prompt: 'create fixed.txt',
      cwd: env.repo,
      verifyCmd: 'test -f fixed.txt',
      waitSec: 10,
    });
    assert.equal(res.status, 'completed');
    assert.ok(res.verification);
    assert.equal(res.verification.passed, true);
    assert.equal(res.verification.command, 'test -f fixed.txt');
    assert.equal(res.verification.exitCode, 0);
    assert.equal(res.verification.attempts, 1);
    assert.equal(env.controlled.prompts.length, 1);
  } finally {
    await env.cleanup();
  }
});

test('#183 delegatePrompt: verifyCmd failure retries on the same bound ACP session, then passes', async () => {
  const env = await setupHub({
    onPrompt: async ({ cwd, text }) => {
      if (text.includes('Verification failed')) {
        writeFileSync(path.join(cwd, 'fixed.txt'), 'fixed on retry\n', 'utf8');
        return 'fixed it on retry';
      }
      return 'first attempt, no file yet';
    },
  });
  try {
    const res = await env.hub.delegatePrompt({
      prompt: 'create fixed.txt',
      cwd: env.repo,
      verifyCmd: 'test -f fixed.txt',
      maxRetries: 2,
      waitSec: 10,
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.verification.passed, true);
    assert.equal(res.summary.verification.attempts, 2);
    assert.equal(res.summary.verification.cleanGit, false);
    assert.equal(res.verification.attempts, 2);
    assert.equal(res.verification.exitCode, 0);
    assert.equal(env.controlled.prompts.length, 2);
    assert.equal(env.controlled.sessionCreations, 1, 'retry must reuse the same bound ACP session');
    assert.equal(
      env.controlled.prompts[0].acpSessionId,
      env.controlled.prompts[1].acpSessionId,
      'retry prompt must go to the same ACP session id',
    );
    assert.match(env.controlled.prompts[1].text, /Verification failed/);
    assert.match(env.controlled.prompts[1].text, /test -f fixed\.txt/);
    assert.match(env.controlled.prompts[1].text, /Exit code: 1/);
    assert.ok(existsSync(path.join(env.repo, 'fixed.txt')));
  } finally {
    await env.cleanup();
  }
});

test('#183 delegatePrompt: verification exhausted keeps status completed, clamps maxRetries to 3, and warns', async () => {
  const env = await setupHub({
    onPrompt: async ({ text }) => (text.includes('Verification failed') ? 'retrying but not fixing' : 'first try'),
  });
  try {
    const res = await env.hub.delegatePrompt({
      prompt: 'doomed task',
      cwd: env.repo,
      verifyCmd: 'node -e "process.exit(7)"',
      maxRetries: 99,
      waitSec: 10,
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.verification.passed, false);
    assert.equal(res.verification.exitCode, 7);
    assert.equal(res.verification.attempts, 4, 'maxRetries 99 must clamp to 3 retries (4 verification runs)');
    assert.equal(env.controlled.prompts.length, 4);
    assert.match(res.verificationWarning || '', /Verification failed/);
    assert.equal(typeof res.verification.outputTail, 'string');
    assert.ok(res.verification.outputTail.length <= 1500);
  } finally {
    await env.cleanup();
  }
});

test('#183 delegatePrompt: requireCleanGit passes when clean and retries until the tree is cleaned', async () => {
  // Clean pass: agent changes nothing.
  const clean = await setupHub({ onPrompt: async () => 'no changes' });
  try {
    const res = await clean.hub.delegatePrompt({
      prompt: 'look only',
      cwd: clean.repo,
      requireCleanGit: true,
      waitSec: 10,
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.verification.passed, true);
    assert.equal(res.verification.cleanGit, true);
    assert.equal(res.verification.command, null);
    assert.equal(res.verification.attempts, 1);
    assert.equal(clean.controlled.prompts.length, 1);
  } finally {
    await clean.cleanup();
  }

  // Dirty first, cleaned on retry.
  const dirty = await setupHub({
    onPrompt: async ({ cwd, text }) => {
      const target = path.join(cwd, 'dirty.txt');
      if (text.includes('Verification failed')) {
        rmSync(target, { force: true });
        return 'cleaned up';
      }
      writeFileSync(target, 'junk\n', 'utf8');
      return 'left a mess';
    },
  });
  try {
    const res = await dirty.hub.delegatePrompt({
      prompt: 'try and clean up',
      cwd: dirty.repo,
      requireCleanGit: true,
      maxRetries: 1,
      waitSec: 10,
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.verification.passed, true);
    assert.equal(res.verification.cleanGit, true);
    assert.equal(res.verification.attempts, 2);
    assert.equal(dirty.controlled.prompts.length, 2);
    assert.match(dirty.controlled.prompts[1].text, /Git working tree clean: no/);
    assert.equal(existsSync(path.join(dirty.repo, 'dirty.txt')), false);
  } finally {
    await dirty.cleanup();
  }
});

test('#183 delegatePrompt: isolated worktree without an explicit mode defaults to auto, explicit mode is honoured', async () => {
  const env = await setupHub({ onPrompt: async () => 'ok' });
  try {
    // prefs.mode is 'ask' in this env; worktree + no mode must default to auto.
    const autoRes = await env.hub.delegatePrompt({
      prompt: 'isolated auto task',
      isolate: 'worktree',
      verifyCmd: 'node -e "process.stdout.write(\'123\')"',
      waitSec: 10,
    });
    assert.equal(autoRes.status, 'completed');
    assert.equal(autoRes.mode, 'auto');
    assert.equal(autoRes.verification.passed, true);
    assert.match(autoRes.verification.outputTail, /123/);
    assert.ok(autoRes.worktreePath && existsSync(autoRes.worktreePath));
    const autoSession = env.sessionStore.get(autoRes.sessionId);
    assert.equal(autoSession.modeId, 'auto');

    const askRes = await env.hub.delegatePrompt({
      prompt: 'isolated ask task',
      isolate: 'worktree',
      mode: 'ask',
      verifyCmd: 'true',
      waitSec: 10,
    });
    assert.equal(askRes.status, 'completed');
    assert.equal(askRes.mode, 'ask');
    assert.equal(askRes.verification.passed, true);
  } finally {
    await env.cleanup();
  }
});

test('#183 run-sets: batch and per-task verification forward to delegatePrompt and land on task snapshots', async () => {
  const env = await setupHub({
    onPrompt: async ({ cwd, text }) => {
      if (text.includes('Verification failed')) {
        writeFileSync(path.join(cwd, 'fixed.txt'), 'fixed\n', 'utf8');
        return 'fixed on retry';
      }
      return `first attempt: ${text}`;
    },
  });
  try {
    const started = await env.hub.startRunSet({
      tasks: [
        { prompt: 'TASK_A needs the file' },
        { prompt: 'TASK_B always passes', verifyCmd: 'true', maxRetries: 0 },
      ],
      verifyCmd: 'test -f fixed.txt',
      maxRetries: 1,
      maxParallel: 2,
      waitSec: 15,
    });
    assert.equal(started.status, 'completed', JSON.stringify(started.tasks));
    const [taskA, taskB] = started.tasks;

    // Batch-level verify inherited by task A: failed once, fixed on retry.
    assert.equal(taskA.verification.passed, true);
    assert.equal(taskA.verification.attempts, 2);
    assert.equal(taskA.verification.command, 'test -f fixed.txt');
    assert.equal(taskA.mode, 'auto');

    // Per-task verify overrides the batch command and passes first try.
    assert.equal(taskB.verification.passed, true);
    assert.equal(taskB.verification.attempts, 1);
    assert.equal(taskB.verification.command, 'true');
    assert.equal(taskB.mode, 'auto');

    // Persisted batch file carries verification too.
    const onDisk = JSON.parse(readFileSync(started.stateFile, 'utf8'));
    assert.equal(onDisk.tasks[0].verification.passed, true);
    assert.equal(onDisk.tasks[0].verification.attempts, 2);
    assert.equal(onDisk.tasks[1].verification.passed, true);

    // Task A really got two prompts on one ACP session in its worktree.
    const aPrompts = env.controlled.prompts.filter((p) => p.cwd === taskA.worktreePath);
    assert.equal(aPrompts.length, 2);
    assert.equal(aPrompts[0].acpSessionId, aPrompts[1].acpSessionId);
  } finally {
    await env.cleanup();
  }
});

// --- scripts/acp-run.mjs ---------------------------------------------------

function makeHeadlessEnv({ gitRepo = false, withNodeModules = false } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-183-run-'));
  const workDir = path.join(dir, 'repo');
  const dataDir = path.join(dir, 'data');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeMockAgentsJson(dataDir);
  if (gitRepo) initGitRepo(workDir, { withNodeModules });
  return { dir, workDir, dataDir };
}

test('#183 acp-run parseRunArgs: verify/worktree/compact/telemetry flags parse and clamp', () => {
  const parsed = parseRunArgs([
    '--agent', 'mock',
    '--verify', 'npm test',
    '--max-retries', '99',
    '--require-clean-git',
    '--worktree',
    '--base-ref', 'HEAD~1',
    '--compact',
    '--max-response-chars', '250',
    '--telemetry-log', 'telemetry-out.jsonl',
    '--telemetry',
    'hello',
  ]);
  assert.equal(parsed.verifyCmd, 'npm test');
  assert.equal(parsed.maxRetries, 3, 'maxRetries must clamp to 3');
  assert.equal(parsed.requireCleanGit, true);
  assert.equal(parsed.worktree, true);
  assert.equal(parsed.baseRef, 'HEAD~1');
  assert.equal(parsed.compact, true);
  assert.equal(parsed.maxResponseChars, 250);
  assert.equal(parsed.telemetryLog, 'telemetry-out.jsonl');
  assert.equal(parsed.telemetry, true);
  assert.equal(parsed.prompt, 'hello');
  assert.equal(parseRunArgs(['--max-retries=-2', 'x']).maxRetries, 0);
  assert.equal(parseRunArgs(['x']).maxRetries, 0);
  assert.equal(parseRunArgs(['x']).compact, false);
});

test('#183 acp-run runHeadlessTurn: verify passes first try and after a same-session retry', async () => {
  const { dir, workDir, dataDir } = makeHeadlessEnv();
  try {
    const target = path.join(workDir, 'hello.txt');
    const passed = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      prompt: `[write:${target}]`,
      dataDir,
      verifyCmd: 'test -f hello.txt',
      maxRetries: 1,
    });
    assert.equal(passed.status, 'completed');
    assert.equal(passed.verification.passed, true);
    assert.equal(passed.verification.attempts, 1);

    // Stateful verify: fails the first run (creating its marker), passes after the retry prompt.
    const markerCmd =
      'node -e "const fs=require(\'fs\'); if(fs.existsSync(\'verify-marker.txt\')) process.exit(0); fs.writeFileSync(\'verify-marker.txt\',\'x\'); process.exit(1)"';
    const retried = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      prompt: 'please satisfy the verification marker',
      dataDir,
      verifyCmd: markerCmd,
      maxRetries: 1,
    });
    assert.equal(retried.status, 'completed');
    assert.equal(retried.verification.passed, true);
    assert.equal(retried.verification.attempts, 2);
    assert.match(retried.responseText, /Verification failed/, 'mock echoes the retry prompt back on the same session');

    const doomed = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      prompt: 'never passes',
      dataDir,
      verifyCmd: 'node -e "process.exit(7)"',
      maxRetries: 1,
    });
    assert.equal(doomed.status, 'completed');
    assert.equal(doomed.verification.passed, false);
    assert.equal(doomed.verification.exitCode, 7);
    assert.equal(doomed.verification.attempts, 2);
    assert.match(doomed.verificationWarning || '', /Verification failed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#183 acp-run CLI: --verify failure exits 3 after retries, pass exits 0', () => {
  const { dir, workDir, dataDir } = makeHeadlessEnv();
  try {
    const env = { ...process.env, ACP_AGY_DATA_DIR: dataDir };
    const cli = path.resolve('scripts/acp-run.mjs');

    const failRes = spawnSync(
      process.execPath,
      [cli, '--agent', 'mock', '--cwd', workDir, '--json', '--verify', 'node -e "process.exit(7)"', '--max-retries', '1', 'hello verify fail'],
      { cwd: workDir, env, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(failRes.status, 3, `expected exit 3, stderr=${failRes.stderr}`);
    const failOut = JSON.parse(failRes.stdout);
    assert.equal(failOut.verification.passed, false);
    assert.equal(failOut.verification.attempts, 2);

    const passRes = spawnSync(
      process.execPath,
      [cli, '--agent', 'mock', '--cwd', workDir, '--json', '--verify', 'true', 'hello verify pass'],
      { cwd: workDir, env, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(passRes.status, 0, passRes.stderr);
    const passOut = JSON.parse(passRes.stdout);
    assert.equal(passOut.status, 'completed');
    assert.equal(passOut.verification.passed, true);
    assert.equal(passOut.verification.attempts, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#183 acp-run: --worktree runs in an isolated worktree and reports worktreePath/branch (API + CLI)', async () => {
  const { dir, workDir, dataDir } = makeHeadlessEnv({ gitRepo: true, withNodeModules: true });
  try {
    const res = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      prompt: 'hello worktree',
      dataDir,
      worktree: true,
      baseRef: 'HEAD',
      verifyCmd: 'true',
    });
    assert.equal(res.status, 'completed');
    assert.ok(res.worktreePath && existsSync(res.worktreePath), 'worktreePath must exist');
    assert.equal(res.branch, `acp/${res.localSessionId}`);
    assert.equal(res.cwd, res.worktreePath);
    assert.equal(res.verification.passed, true);
    assert.ok(
      lstatSync(path.join(res.worktreePath, 'node_modules')).isSymbolicLink(),
      'headless worktree should also bootstrap node_modules',
    );

    // CLI: --worktree + --compact + --telemetry-log together.
    const telemetryLog = path.join(dir, 'cli-telemetry.jsonl');
    const longPrompt = `summarize ${'y'.repeat(3000)}`;
    const cliRes = spawnSync(
      process.execPath,
      [
        path.resolve('scripts/acp-run.mjs'),
        '--agent', 'mock',
        '--cwd', workDir,
        '--json',
        '--worktree',
        '--compact',
        '--verify', 'true',
        '--telemetry-log', telemetryLog,
        longPrompt,
      ],
      { cwd: workDir, env: { ...process.env, ACP_AGY_DATA_DIR: dataDir }, encoding: 'utf8', timeout: 60_000 },
    );
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const out = JSON.parse(cliRes.stdout);
    assert.ok(out.worktreePath && existsSync(out.worktreePath));
    assert.match(out.branch, /^acp\/sess_/);
    assert.ok(out.responseText.length <= 1200, `compact response must be capped, got ${out.responseText.length}`);
    assert.equal(out.verification.passed, true);
    const telemetryLines = readFileSync(telemetryLog, 'utf8').trim().split('\n');
    assert.equal(telemetryLines.length, 1);
    const entry = JSON.parse(telemetryLines[0]);
    assert.equal(entry.verifyPassed, true);
    assert.equal(entry.attempts, 1);
    assert.equal(entry.cwd, out.worktreePath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#183 acp-run: --compact caps responseText to a tail excerpt, suppresses tool chatter, and telemetry logs one JSON line per run', async () => {
  const { dir, workDir, dataDir } = makeHeadlessEnv();
  try {
    const logs = [];
    const compactRes = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      prompt: `echo ${'x'.repeat(3000)}`,
      dataDir,
      compact: true,
      onLog: (line) => logs.push(line),
    });
    assert.equal(compactRes.status, 'completed');
    assert.ok(compactRes.responseText.length <= 1200, `expected <=1200 chars, got ${compactRes.responseText.length}`);
    assert.ok(compactRes.responseText.endsWith('x'.repeat(50)), 'compact response must be a tail excerpt');
    assert.ok(!logs.some((l) => l.includes('[tool]')), 'compact mode must suppress tool chatter');
    assert.ok(Array.isArray(compactRes.touchedFiles));
    assert.ok('verification' in compactRes);
    assert.equal(typeof compactRes.durationMs, 'number');
    assert.ok(compactRes.sessionId);
    assert.ok('resumeCommand' in compactRes);

    const capped = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      prompt: `echo ${'z'.repeat(2000)}`,
      dataDir,
      compact: true,
      maxResponseChars: 100,
    });
    assert.ok(capped.responseText.length <= 100);

    // Explicit telemetry log path.
    const explicitLog = path.join(dir, 'telemetry.jsonl');
    const teleRes = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      prompt: 'telemetry please',
      dataDir,
      verifyCmd: 'true',
      telemetryLog: explicitLog,
    });
    assert.equal(teleRes.verification.passed, true);
    const lines = readFileSync(explicitLog, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.equal(typeof entry.ts, 'number');
    assert.equal(entry.cwd, workDir);
    assert.equal(entry.agent, 'mock');
    assert.equal(entry.mode, 'auto');
    assert.equal(entry.status, 'completed');
    assert.equal(typeof entry.durationMs, 'number');
    assert.equal(entry.touchedFilesCount, teleRes.touchedFiles.length);
    assert.equal(entry.verifyPassed, true);
    assert.equal(entry.attempts, 1);

    // --telemetry defaults to <dataDir>/telemetry.jsonl.
    const defaultRes = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      prompt: 'default telemetry',
      dataDir,
      telemetry: true,
    });
    assert.equal(defaultRes.status, 'completed');
    const defaultLines = readFileSync(path.join(dataDir, 'telemetry.jsonl'), 'utf8').trim().split('\n');
    assert.equal(defaultLines.length, 1);
    const defaultEntry = JSON.parse(defaultLines[0]);
    assert.equal(defaultEntry.verifyPassed, null);
    assert.equal(defaultEntry.attempts, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pane to hub to journal preserves isolated branch and compact retry evidence', async () => {
  const { createSseServer } = await import('../src/server/sse-server.mjs');
  const { runPane } = await import('../scripts/acp-pane.mjs');
  const env = await setupHub({ withNodeModules: true });
  const server = createSseServer({ hub: env.hub, dataDir: env.dir });
  try {
    await server.start();
    const { state, code } = await runPane([
      '--data-dir', env.dir, '--cwd', env.repo, '--worktree', '--compact',
      '--verify', 'node -e "process.exit(7)"', '--max-retries', '1',
      '--require-clean-git', '--wait-through-permissions', '--timeout', '10', 'go',
    ]);
    assert.equal(code, 3);
    assert.equal(state.branch, `acp/${state.sessionId}`);
    assert.ok(existsSync(path.join(state.worktreePath, 'node_modules')));
    assert.equal(state.verification.attempts, 2);
    assert.equal(state.verification.cleanGit, true);
    assert.equal(state.verification.exitCode, 7);
    assert.equal(state.responseText, undefined);
    assert.equal(state.verification.outputTail, undefined);
  } finally {
    await server.close();
    await env.cleanup();
  }
});

test('verification stays running until finished and queued verification survives drain', async () => {
  const env = await setupHub();
  try {
    const first = await env.hub.delegatePrompt({
      prompt: 'first', cwd: env.repo, waitSec: 0,
      verifyCmd: 'node -e "require(\'fs\').writeFileSync(\'started\',\'1\');setTimeout(()=>{},500)"',
    });
    for (let i = 0; i < 200 && !existsSync(path.join(env.repo, 'started')); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const { sessionId, turnId } = first;
    assert.equal((await env.hub.waitForTurn({ sessionId, turnId, waitSec: 0 })).status, 'running');
    const queued = await env.hub.delegatePrompt({ sessionId, prompt: 'second', queueIfBusy: true, verifyCmd: 'true' });
    assert.equal(queued.status, 'queued');
    await env.hub.waitForTurn({ sessionId, turnId });
    await new Promise(resolve => setImmediate(resolve));
    const next = await env.hub.waitForTurn({ sessionId });
    assert.equal(next.verification.command, 'true');
  } finally {
    await env.cleanup();
  }
});
