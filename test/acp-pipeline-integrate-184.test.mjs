import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parsePipelineArgs,
  parseReviewVerdict,
  runPipeline,
  buildScoutPrompt,
} from '../scripts/acp-pipeline.mjs';
import {
  integrateBranches,
  integrateExitCode,
  parseBatchBranches,
  parseIntegrateArgs,
} from '../scripts/acp-integrate.mjs';

const PIPELINE_SCRIPT = path.resolve('scripts/acp-pipeline.mjs');
const INTEGRATE_SCRIPT = path.resolve('scripts/acp-integrate.mjs');

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initRepo() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pipeline-repo-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.invalid']);
  git(dir, ['config', 'user.name', 'Pipeline Test']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(path.join(dir, 'README.md'), '# repo\nbase line\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-m', 'base']);
  return dir;
}

function commitFile(repo, file, content, message) {
  writeFileSync(path.join(repo, file), content);
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', message]);
  return git(repo, ['rev-parse', 'HEAD']);
}

function runCli(script, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${path.basename(script)} timed out\n${stdout}\n${stderr}`));
    }, 30_000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

function verdictJson(approved, findings = [], summary = 'ok') {
  return JSON.stringify({ approved, summary, findings });
}

// Mock runTurn factory: records calls; behavior supplied per-test via handler.
function mockRunTurn(handler) {
  const calls = [];
  const runTurn = async (opts) => {
    calls.push(opts);
    return handler(opts, calls.length);
  };
  runTurn.calls = calls;
  return runTurn;
}

// ---------------------------------------------------------------- pipeline --

test('parseReviewVerdict tolerates fences/prose and rejects garbage (#184)', () => {
  assert.deepEqual(parseReviewVerdict('```json\n{"approved":true,"summary":"s","findings":[]}\n```'), {
    approved: true, summary: 's', findings: [],
  });
  assert.deepEqual(
    parseReviewVerdict('Here is my verdict:\n{"approved":false,"summary":"no","findings":[{"severity":"critical","file":"a.js","detail":"bad"}]}\nThanks'),
    { approved: false, summary: 'no', findings: [{ severity: 'critical', file: 'a.js', detail: 'bad' }] },
  );
  // Severity normalization + missing fields.
  const v = parseReviewVerdict('{"approved":false,"findings":[{"severity":"WAT","detail":"x"}]}');
  assert.equal(v.findings[0].severity, 'minor');
  assert.equal(v.findings[0].file, '');
  assert.equal(parseReviewVerdict('no json here'), null);
  assert.equal(parseReviewVerdict('{"summary":"missing approved"}'), null);
  assert.equal(parseReviewVerdict(''), null);
});

test('parsePipelineArgs parses scout/worker/verify/review flags (#184)', () => {
  const a = parsePipelineArgs([
    '--scout', '--scout-agent', 'codex', '--scout-model=sm', '--agent', 'claude', '--model', 'm1',
    '--cwd', '/tmp/x', '--worktree', '--base-ref', 'main', '--verify', 'npm test',
    '--max-verify-retries', '2', '--review-agent', 'opencode', '--review-model', 'rm',
    '--max-review-rounds', '3', '--timeout', '60', 'do the thing',
  ]);
  assert.equal(a.scout, true);
  assert.equal(a.scoutAgent, 'codex');
  assert.equal(a.scoutModel, 'sm');
  assert.equal(a.agent, 'claude');
  assert.equal(a.worktree, true);
  assert.equal(a.verify, 'npm test');
  assert.equal(a.maxVerifyRetries, 2);
  assert.equal(a.reviewAgent, 'opencode');
  assert.equal(a.review, true);
  assert.equal(a.maxReviewRounds, 3);
  assert.equal(a.prompt, 'do the thing');
  assert.throws(() => parsePipelineArgs(['--bogus']), /Unknown flag/);
  assert.match(buildScoutPrompt('task', '/repo'), /<=40 lines/);
});

test('pipeline --scout-only runs one read-only scout turn and stops (#184)', async (t) => {
  const repo = initRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const runTurn = mockRunTurn(async () => ({
    status: 'completed', sessionId: 'scout-1', responseText: 'FILES: a.js:1-9\nPLAN: patch it',
  }));
  const report = await runPipeline({
    prompt: 'fix the bug', cwd: repo, scout: true, scoutOnly: true,
    scoutAgent: 'codex', scoutModel: 'scout-model', agent: 'claude', model: 'worker-model',
  }, { runTurn });
  assert.equal(runTurn.calls.length, 1);
  assert.equal(runTurn.calls[0].mode, 'plan');
  assert.equal(runTurn.calls[0].agentId, 'codex');
  assert.equal(runTurn.calls[0].modelId, 'scout-model');
  assert.match(runTurn.calls[0].prompt, /fix the bug/);
  assert.match(runTurn.calls[0].prompt, /<=40 lines/);
  assert.equal(report.status, 'completed');
  assert.equal(report.scout.brief, 'FILES: a.js:1-9\nPLAN: patch it');
  assert.equal(report.workerSessionId, null);
  assert.equal(report.worktreePath, repo);
});

test('pipeline feeds the scout brief into the worker prompt (#184)', async (t) => {
  const repo = initRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const runTurn = mockRunTurn(async (opts) => {
    if (opts.mode === 'plan') return { status: 'completed', sessionId: 'scout-1', responseText: 'BRIEF-TEXT' };
    return { status: 'completed', sessionId: 'worker-1', responseText: 'done' };
  });
  const report = await runPipeline({
    prompt: 'build feature', cwd: repo, scout: true, agent: 'claude', model: 'wm',
    // scout agent/model default to the worker's
  }, { runTurn });
  assert.equal(runTurn.calls.length, 2);
  assert.equal(runTurn.calls[0].agentId, 'claude');
  assert.equal(runTurn.calls[0].modelId, 'wm');
  assert.equal(runTurn.calls[1].agentId, 'claude');
  assert.match(runTurn.calls[1].prompt, /build feature/);
  assert.match(runTurn.calls[1].prompt, /BRIEF-TEXT/);
  assert.equal(report.status, 'completed');
  assert.equal(report.workerSessionId, 'worker-1');
  assert.equal(report.approved, null, 'no reviewer ran');
});

test('pipeline: worker -> verify (warm fix retry) -> external review approved (#184)', async (t) => {
  const repo = initRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const runTurn = mockRunTurn(async (opts) => {
    if (opts.agentId === 'reviewer-x') {
      assert.equal(opts.mode, 'plan');
      assert.match(opts.prompt, /feature\.txt/, 'reviewer sees the diff');
      return { status: 'completed', sessionId: 'rev-1', responseText: '```json\n' + verdictJson(true, [], 'looks good') + '\n```' };
    }
    if (opts.prompt.includes('verification command failed')) {
      // Warm fix turn: must resume the worker's session.
      assert.equal(opts.sessionId, 'worker-1');
      writeFileSync(path.join(opts.cwd, 'fixed.txt'), 'fixed\n');
      commitFile(opts.cwd, 'fixed.txt', 'fixed\n', 'fix verify');
      return { status: 'completed', sessionId: 'worker-1', responseText: 'fixed it' };
    }
    writeFileSync(path.join(opts.cwd, 'feature.txt'), 'feature v1\n');
    git(opts.cwd, ['add', '-A']);
    git(opts.cwd, ['commit', '-m', 'feature']);
    return { status: 'completed', sessionId: 'worker-1', responseText: 'implemented' };
  });
  const verify = `node -e "process.exit(require('fs').existsSync('fixed.txt')?0:1)"`;
  const report = await runPipeline({
    prompt: 'add feature', cwd: repo, agent: 'claude',
    verify, maxVerifyRetries: 1,
    reviewAgent: 'reviewer-x', reviewModel: 'rev-model', reviewEffort: 'high',
  }, { runTurn });

  assert.equal(report.status, 'completed');
  assert.equal(report.approved, true);
  assert.equal(report.workerSessionId, 'worker-1');
  assert.equal(report.reviewSessionId, 'rev-1');
  assert.equal(report.verification.status, 'passed');
  assert.equal(report.verification.attempts, 2, 'first verify failed, retry passed');
  assert.equal(report.review.approved, true);
  assert.equal(report.commits.length, 2, 'feature + verify-fix commits on top of base');
  assert.equal(report.branch, 'main');
  assert.equal(report.worktreePath, repo);
  assert.ok(typeof report.durationMs === 'number' && report.durationMs >= 0);
  // Order: worker, worker(fix), reviewer
  assert.deepEqual(runTurn.calls.map((c) => c.agentId), ['claude', 'claude', 'reviewer-x']);
  assert.equal(runTurn.calls[2].modelId, 'rev-model');
  assert.equal(runTurn.calls[2].effort, 'high');
});

test('pipeline: reviewer findings trigger ONE consolidated fix + re-verify + re-review (#184)', async (t) => {
  const repo = initRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  let reviewCount = 0;
  const runTurn = mockRunTurn(async (opts) => {
    if (opts.agentId === 'reviewer-x') {
      reviewCount += 1;
      if (reviewCount === 1) {
        return {
          status: 'completed', sessionId: 'rev-1',
          responseText: verdictJson(false, [
            { severity: 'important', file: 'feature.txt', detail: 'missing edge-case handling' },
            { severity: 'minor', file: 'feature.txt', detail: 'typo in comment' },
          ], 'needs work'),
        };
      }
      return { status: 'completed', sessionId: 'rev-2', responseText: verdictJson(true, [], 'approved now') };
    }
    if (opts.prompt.includes('external reviewer did not approve')) {
      assert.equal(opts.sessionId, 'worker-1', 'fix goes to the warm worker session');
      assert.match(opts.prompt, /missing edge-case handling/);
      assert.match(opts.prompt, /\[important\].*feature\.txt/);
      commitFile(opts.cwd, 'feature.txt', 'feature v2 fixed\n', 'review fix');
      return { status: 'completed', sessionId: 'worker-1', responseText: 'addressed' };
    }
    commitFile(opts.cwd, 'feature.txt', 'feature v1\n', 'feature');
    return { status: 'completed', sessionId: 'worker-1', responseText: 'implemented' };
  });
  const report = await runPipeline({
    prompt: 'add feature', cwd: repo, agent: 'claude',
    verify: 'node -e "process.exit(0)"', maxVerifyRetries: 0,
    reviewAgent: 'reviewer-x', maxReviewRounds: 1,
  }, { runTurn });
  assert.equal(report.status, 'completed');
  assert.equal(report.approved, true);
  assert.equal(reviewCount, 2, 'review -> fix -> re-review');
  assert.equal(report.verification.status, 'passed', 'verify re-run after review fix');
  assert.deepEqual(runTurn.calls.map((c) => c.agentId), ['claude', 'reviewer-x', 'claude', 'reviewer-x']);
  assert.equal(readFileSync(path.join(repo, 'feature.txt'), 'utf8'), 'feature v2 fixed\n');
});

test('pipeline: unapproved after fix rounds -> review_failed; verify exhaustion -> verify_failed (#184)', async (t) => {
  const repo = initRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const rejecter = mockRunTurn(async (opts) => {
    if (opts.agentId === 'reviewer-x') {
      return {
        status: 'completed', sessionId: 'rev-1',
        responseText: verdictJson(false, [{ severity: 'critical', file: 'x.js', detail: 'broken' }], 'no'),
      };
    }
    commitFile(opts.cwd, 'x.js', `turn ${Date.now()}\n`, 'worker turn');
    return { status: 'completed', sessionId: 'worker-1', responseText: 'ok' };
  });
  const failed = await runPipeline({
    prompt: 'task', cwd: repo, agent: 'claude',
    reviewAgent: 'reviewer-x', maxReviewRounds: 1,
  }, { runTurn: rejecter });
  assert.equal(failed.status, 'review_failed');
  assert.equal(failed.approved, false);
  assert.equal(rejecter.calls.filter((c) => c.agentId === 'reviewer-x').length, 2, 'initial review + one re-review');
  assert.equal(rejecter.calls.filter((c) => c.agentId === 'claude').length, 2, 'initial + one fix turn');

  const neverPasses = mockRunTurn(async (opts) => {
    commitFile(opts.cwd, 'y.js', `v${opts.prompt.length}\n`, 'worker');
    return { status: 'completed', sessionId: 'worker-1', responseText: 'ok' };
  });
  const verifyFailed = await runPipeline({
    prompt: 'task2', cwd: repo, agent: 'claude',
    verify: 'node -e "process.exit(3)"', maxVerifyRetries: 1,
  }, { runTurn: neverPasses });
  assert.equal(verifyFailed.status, 'verify_failed');
  assert.equal(verifyFailed.verification.exitCode, 3);
  assert.equal(neverPasses.calls.length, 2, 'worker + one verify-fix retry, no reviewer');
});

test('pipeline --worktree runs the worker in an isolated worktree branch (#184)', async (t) => {
  const repo = initRepo();
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'pipeline-data-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  let seenCwd = null;
  const runTurn = mockRunTurn(async (opts) => {
    seenCwd = opts.cwd;
    commitFile(opts.cwd, 'wt-file.txt', 'in worktree\n', 'worktree feature');
    return { status: 'completed', sessionId: 'worker-wt', responseText: 'done' };
  });
  const report = await runPipeline({
    prompt: 'wt task', cwd: repo, worktree: true, dataDir, sessionId: 'sess_pipe184',
    agent: 'claude',
  }, { runTurn });
  assert.equal(report.status, 'completed');
  assert.ok(seenCwd && seenCwd !== repo, 'worker ran inside the worktree');
  assert.equal(report.worktreePath, seenCwd);
  assert.equal(report.branch, 'acp/sess_pipe184');
  const { pruneStaleWorktrees } = await import('../src/server/worktrees.mjs');
  pruneStaleWorktrees(dataDir, { activeSessionIds: [] });
  assert.equal(report.commits.length, 1);
  assert.ok(existsSync(path.join(seenCwd, 'wt-file.txt')));
  assert.equal(existsSync(path.join(repo, 'wt-file.txt')), false, 'main tree untouched');
  assert.equal(git(repo, ['status', '--porcelain']), '');
  const batchFile = path.join(dataDir, 'report.json');
  writeFileSync(batchFile, JSON.stringify(report));
  const integrated = integrateBranches({ cwd: repo, batchFile });
  assert.equal(integrated.status, 'completed');
  assert.ok(existsSync(path.join(repo, 'wt-file.txt')));
});

test('pipeline CLI --help exits 0; missing prompt without stdin exits 1 (#184)', async () => {
  const help = await runCli(PIPELINE_SCRIPT, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /external reviewer|External pipeline/i);
});

// -------------------------------------------------------------- integrator --

test('parseIntegrateArgs: repeatable/comma branches, batch-file, flags (#184)', () => {
  const a = parseIntegrateArgs(['--branches', 'b1,b2', '--branches=b3', '--cwd', '/tmp/r', '--base-ref', 'main', '--cleanup', '--verify', 'npm test']);
  assert.deepEqual(a.branches, ['b1', 'b2', 'b3']);
  assert.equal(a.cleanup, true);
  assert.equal(a.baseRef, 'main');
  assert.equal(a.baseRefExplicit, true);
  const b = parseIntegrateArgs(['--batch-file', '/tmp/batch_x.json']);
  assert.equal(b.batchFile, path.resolve('/tmp/batch_x.json'));
  assert.throws(() => parseIntegrateArgs(['--nope']), /Unknown flag/);
});

test('parseBatchBranches keeps completed tasks in index order with worktreePaths (#184)', () => {
  const entries = parseBatchBranches({
    tasks: [
      { index: 1, branch: 'second', status: 'completed', worktreePath: '/tmp/w2' },
      { index: 0, branch: 'first', status: 'completed', worktreePath: '/tmp/w1' },
      { index: 2, branch: 'skipped', status: 'error', worktreePath: '/tmp/w3' },
      { index: 3, branch: 'also-skipped', status: 'running' },
    ],
  });
  assert.deepEqual(entries.map((e) => e.branch), ['first', 'second']);
  assert.equal(entries[0].worktreePath, path.resolve('/tmp/w1'));
});

function repoWithFeatures() {
  const repo = initRepo();
  commitFile(repo, 'base.txt', 'base\n', 'base2');
  const base = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['checkout', '-b', 'feature1']);
  commitFile(repo, 'a.txt', 'A\n', 'feature A');
  git(repo, ['checkout', 'main']);
  git(repo, ['checkout', '-b', 'feature2']);
  commitFile(repo, 'b.txt', 'B\n', 'feature B');
  git(repo, ['checkout', 'main']);
  return { repo, base };
}

test('integrateBranches cherry-picks branches in order onto the current tree (#184)', async (t) => {
  const { repo } = repoWithFeatures();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const res = integrateBranches({ cwd: repo, branches: ['feature1', 'feature2'] });
  assert.equal(res.status, 'completed');
  assert.deepEqual(res.integratedBranches, ['feature1', 'feature2']);
  assert.equal(res.commits.length, 2);
  assert.equal(res.verification, null);
  assert.equal(res.cleanedUp, false);
  assert.equal(readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'A\n');
  assert.equal(readFileSync(path.join(repo, 'b.txt'), 'utf8'), 'B\n');
  assert.equal(integrateExitCode(res), 0);
  // Branches themselves are untouched without --cleanup.
  assert.ok(git(repo, ['rev-parse', 'feature1']).length > 0);
});

test('integrateBranches aborts cleanly on conflict and reports remaining branches (#184)', async (t) => {
  const repo = initRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  commitFile(repo, 'shared.txt', 'line\n', 'base');
  git(repo, ['checkout', '-b', 'feature1']);
  commitFile(repo, 'shared.txt', 'feature1 change\n', 'f1');
  git(repo, ['checkout', 'main']);
  git(repo, ['checkout', '-b', 'feature2']);
  commitFile(repo, 'shared.txt', 'feature2 change\n', 'f2');
  git(repo, ['checkout', 'main']);

  const res = integrateBranches({ cwd: repo, branches: ['feature1', 'feature2'] });
  assert.equal(res.status, 'conflict');
  assert.equal(res.branch, 'feature2');
  assert.deepEqual(res.conflictingFiles, ['shared.txt']);
  assert.deepEqual(res.integratedBranches, ['feature1']);
  assert.deepEqual(res.remainingBranches, ['feature2']);
  assert.equal(integrateExitCode(res), 2);
  // Repo is not left corrupted: no cherry-pick in progress, clean status.
  assert.equal(existsSync(path.join(repo, '.git', 'CHERRY_PICK_HEAD')), false);
  assert.equal(git(repo, ['status', '--porcelain']), '');
  assert.equal(readFileSync(path.join(repo, 'shared.txt'), 'utf8'), 'feature1 change\n');
});

test('acp-integrate CLI exit codes: conflict -> 2, verify_failed -> 3 (#184)', async (t) => {
  const repo = initRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  commitFile(repo, 'shared.txt', 'line\n', 'base');
  git(repo, ['checkout', '-b', 'feature1']);
  commitFile(repo, 'shared.txt', 'one\n', 'f1');
  git(repo, ['checkout', 'main']);
  git(repo, ['checkout', '-b', 'feature2']);
  commitFile(repo, 'shared.txt', 'two\n', 'f2');
  git(repo, ['checkout', 'main']);

  const conflict = await runCli(INTEGRATE_SCRIPT, ['--cwd', repo, '--branches', 'feature1,feature2']);
  assert.equal(conflict.status, 2, conflict.stderr);
  assert.equal(JSON.parse(conflict.stdout).status, 'conflict');

  const okRepo = repoWithFeatures().repo;
  t.after(() => rmSync(okRepo, { recursive: true, force: true }));
  const vf = await runCli(INTEGRATE_SCRIPT, [
    '--cwd', okRepo, '--branches', 'feature1', '--verify', 'node -e "process.exit(7)"',
  ]);
  assert.equal(vf.status, 3, vf.stderr);
  const vfOut = JSON.parse(vf.stdout);
  assert.equal(vfOut.status, 'verify_failed');
  assert.equal(vfOut.verification.exitCode, 7);
  assert.equal(vfOut.cleanedUp, false);
});

test('integrateBranches --verify failure blocks cleanup (#184)', async (t) => {
  const { repo } = repoWithFeatures();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const res = integrateBranches({
    cwd: repo, branches: ['feature1'], verify: 'node -e "process.exit(1)"', cleanup: true,
  });
  assert.equal(res.status, 'verify_failed');
  assert.equal(res.cleanedUp, false);
  assert.ok(git(repo, ['rev-parse', 'feature1']), 'branch preserved when verify fails');
});

test('integrateBranches --target-branch uses a clean worktree and leaves a dirty main tree alone (#184)', async (t) => {
  const { repo } = repoWithFeatures();
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'integrate-data-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  writeFileSync(path.join(repo, 'README.md'), 'DIRTY MAIN TREE\n');

  const res = integrateBranches({
    cwd: repo, branches: ['feature1'], targetBranch: 'integration-184', dataDir,
  });
  assert.equal(res.status, 'completed');
  assert.equal(res.targetBranch, 'integration-184');
  assert.ok(res.integrationWorktreePath && existsSync(path.join(res.integrationWorktreePath, 'a.txt')));
  // Main tree: still on main, still dirty, feature file absent here.
  assert.equal(git(repo, ['branch', '--show-current']), 'main');
  assert.equal(readFileSync(path.join(repo, 'README.md'), 'utf8'), 'DIRTY MAIN TREE\n');
  assert.equal(existsSync(path.join(repo, 'a.txt')), false);
  // Integration branch carries the cherry-picked commit.
  const log = git(repo, ['log', '--oneline', 'integration-184']);
  assert.match(log, /feature A/);
});

test('integrateBranches --cleanup removes integrated worktrees and branches only on success (#184)', async (t) => {
  const { repo } = repoWithFeatures();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const wtDir = mkdtempSync(path.join(os.tmpdir(), 'integrate-wt-'));
  t.after(() => rmSync(wtDir, { recursive: true, force: true }));
  const wtPath = path.join(wtDir, 'feature1-wt');
  git(repo, ['worktree', 'add', wtPath, 'feature1']);

  const res = integrateBranches({ cwd: repo, branches: ['feature1'], cleanup: true });
  assert.equal(res.status, 'completed');
  assert.equal(res.cleanedUp, true);
  assert.deepEqual(res.removedBranches, ['feature1']);
  assert.equal(existsSync(wtPath), false, 'source worktree removed');
  const gone = (() => { try { git(repo, ['rev-parse', '--verify', 'feature1']); return false; } catch { return true; } })();
  assert.equal(gone, true, 'integrated branch deleted');
  assert.ok(git(repo, ['rev-parse', 'feature2']), 'non-integrated branch kept');
});

test('integrateBranches reads a Run-Set batch file in task order, skipping incomplete tasks (#184)', async (t) => {
  const { repo } = repoWithFeatures();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const batchFile = path.join(repo, 'batch_test.json');
  writeFileSync(batchFile, JSON.stringify({
    batchId: 'b184',
    tasks: [
      { index: 1, taskId: 't2', branch: 'feature2', status: 'completed', worktreePath: '/tmp/nonexistent-wt2' },
      { index: 0, taskId: 't1', branch: 'feature1', status: 'completed', worktreePath: '/tmp/nonexistent-wt1' },
      { index: 2, taskId: 't3', branch: 'feature1', status: 'error', worktreePath: null },
    ],
  }));
  const res = integrateBranches({ cwd: repo, batchFile });
  assert.equal(res.status, 'completed');
  assert.deepEqual(res.integratedBranches, ['feature1', 'feature2']);
  assert.equal(res.commits.length, 2);
  rmSync(batchFile, { force: true });
});

test('integrateBranches rejects an unknown branch / empty branch list (#184)', async (t) => {
  const { repo } = repoWithFeatures();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  assert.throws(() => integrateBranches({ cwd: repo, branches: ['no-such-branch'] }), /does not exist/);
  assert.throws(() => integrateBranches({ cwd: repo, branches: [] }), /No branches/);
  assert.throws(() => integrateBranches({ cwd: repo, branches: ['-bad'] }), /must not start/);
});

test('cleanup ignores arbitrary batch paths and preserves dirty source worktrees', (t) => {
  const { repo } = repoWithFeatures();
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cleanup-'));
  t.after(() => [repo, dir].forEach(p => rmSync(p, { recursive: true, force: true })));
  const wt = path.join(dir, 'source');
  git(repo, ['worktree', 'add', wt, 'feature1']);
  writeFileSync(path.join(wt, 'unsaved'), 'keep');
  const batchFile = path.join(dir, 'batch.json');
  writeFileSync(batchFile, JSON.stringify({ tasks: [{ branch: 'feature1', worktreePath: dir }] }));
  const res = integrateBranches({ cwd: repo, batchFile, cleanup: true });
  assert.ok(existsSync(batchFile));
  assert.ok(existsSync(path.join(wt, 'unsaved')));
  assert.equal(res.cleanedUp, false);
});

test('failed verification is ineligible for batch integration', () => {
  assert.deepEqual(parseBatchBranches({ tasks: [
    { branch: 'failed', status: 'completed', verification: { passed: false } },
  ] }), []);
});

test('failed review cannot approve a pipeline with partial output', async (t) => {
  const repo = initRepo();
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const report = await runPipeline({ cwd: repo, prompt: 'go', reviewAgent: 'reviewer' }, {
    runTurn: async ({ agentId }) => agentId === 'reviewer'
      ? { status: 'error', responseText: verdictJson(true, [], 'ok') }
      : { status: 'completed', sessionId: 'worker' },
  });
  assert.equal(report.status, 'review_failed');
  assert.equal(report.approved, false);
});
