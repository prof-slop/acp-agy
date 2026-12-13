// #151: workspace-scoped Runs inbox inside History and a Run-Set dashboard.
// The server owns execution/scoping; the UI groups bounded snapshots and only
// reports verification evidence that the transcript actually recorded.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createRunSets,
  deriveVerificationFromTranscript,
  isVerificationCommand,
} from '../src/server/run-sets.mjs';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  writeFileSync(path.join(repoDir, 'README.md'), '# Fixture\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'initial commit']);
}

function makeRunSets({ repo, dataDir, transcripts = new Map(), sessions = new Map() }) {
  const sessionsById = new Map(sessions);
  const activeTurns = new Map();
  const runSets = createRunSets({
    prefsStore: { load: () => ({ agent: 'mock', mode: 'ask', modelsByAgent: {}, effortByKey: {} }), dataDir },
    workspaceStore: { getActiveState: () => ({ cwd: repo, workspacePaths: [repo], conversationId: null }) },
    sessionStore: {
      get: (sessionId) => sessionsById.get(sessionId) || null,
      readTranscript: (sessionId) => transcripts.get(sessionId) || [],
    },
    turnJournal: { instanceId: 'test-instance' },
    dataDir,
    activeTurns,
    shared: { closed: false },
    delegatePrompt: async ({ prompt }) => {
      if (prompt.includes('RUN_TASK')) {
        const sessionId = 'sess_run';
        let resolveDone;
        const donePromise = new Promise((resolve) => {
          resolveDone = resolve;
        });
        activeTurns.set(sessionId, { sessionId, turnId: 'turn_run', donePromise, resolveDone });
        sessionsById.set(sessionId, { sessionId, conversationId: 'conv-a' });
        return {
          status: 'running',
          sessionId,
          turnId: 'turn_run',
          branch: 'acp/sess_run',
          worktreePath: path.join(repo, '.worktrees', 'sess_run'),
        };
      }
      if (prompt.includes('FAIL_TASK')) {
        sessionsById.set('sess_fail', { sessionId: 'sess_fail', conversationId: 'conv-a' });
        return {
          status: 'error',
          sessionId: 'sess_fail',
          turnId: 'turn_fail',
          branch: 'acp/sess_fail',
          worktreePath: path.join(repo, '.worktrees', 'sess_fail'),
          error: 'fixture failure',
          summary: { filesTouched: [], lastAssistantExcerpt: 'fixture failure', toolFailures: { count: 1, labels: ['Run npm test'] } },
        };
      }
      sessionsById.set('sess_pass', { sessionId: 'sess_pass', conversationId: 'conv-a' });
      return {
        status: 'completed',
        sessionId: 'sess_pass',
        turnId: 'turn_pass',
        branch: 'acp/sess_pass',
        worktreePath: path.join(repo, '.worktrees', 'sess_pass'),
        summary: {
          gitChangeset: {
            branch: 'acp/sess_pass',
            files: [{ path: 'src/fixture.ts', status: 'modified', added: 2, removed: 1 }],
            totalAdded: 2,
            totalRemoved: 1,
          },
          filesTouched: [{ path: 'src/fixture.ts', added: 2, removed: 1 }],
          lastAssistantExcerpt: 'Fixture complete',
          toolFailures: { count: 0, labels: [] },
        },
      };
    },
  });
  return { runSets, activeTurns };
}

function withTemp(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-151-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

async function loadRunSetHelpers() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/runSets.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('Run-Set inbox scopes by workspace and conversation while keeping isolated worktrees (#151)', () =>
  withTemp(async (dir) => {
    const repoA = path.join(dir, 'repo-a');
    const repoB = path.join(dir, 'repo-b');
    initRepo(repoA);
    initRepo(repoB);
    const transcripts = new Map([
      [
        'sess_pass',
        [
          { id: 't1', kind: 'tool', title: 'Run shell command: npm test', status: 'completed', rawInput: { command: 'npm test' }, output: 'Process exited with code 0', ts: 10 },
        ],
      ],
    ]);
    const { runSets } = makeRunSets({ repo: repoA, dataDir: dir, transcripts });

    const started = await runSets.startRunSet({
      cwd: repoA,
      callerConversationId: 'conv-a',
      maxParallel: 3,
      tasks: [
        { prompt: 'PASS_TASK', label: 'Passing task' },
        { prompt: 'FAIL_TASK', label: 'Failing task' },
        { prompt: 'RUN_TASK', label: 'Running task' },
      ],
    });
    assert.ok(started.batchId);
    assert.notEqual(started.tasks[0].worktreePath, repoA, 'task session lives in an isolated worktree');

    const scopeA = runSets.listRunSets({
      workspace: { cwd: repoA, workspacePaths: [repoA] },
      conversationId: 'conv-a',
    });
    assert.equal(scopeA.runSets.length, 1);
    const runSet = scopeA.runSets[0];
    assert.equal(runSet.batchId, started.batchId);
    assert.equal(path.basename(runSet.repoRoot), 'repo-a');
    assert.deepEqual(runSet.tasks.map((task) => task.status), ['completed', 'error', 'running']);
    assert.ok(runSet.tasks.every((task) => task.branch && task.worktreePath));
    assert.deepEqual(runSet.tasks[0].verification, {
      reported: true,
      command: 'npm test',
      status: 'passed',
      at: 10,
    });
    assert.equal(runSet.tasks[1].verification, null, 'a failed task with no recorded test command stays unreported');
    assert.equal(runSet.tasks[0].summary.gitChangeset.files[0].path, 'src/fixture.ts');

    // A different pane conversation never sees another conversation's run-set.
    assert.equal(
      runSets.listRunSets({ workspace: { cwd: repoA, workspacePaths: [repoA] }, conversationId: 'conv-b' }).runSets.length,
      0,
    );
    // A different project never sees this workspace's run-set.
    assert.equal(
      runSets.listRunSets({ workspace: { cwd: repoB, workspacePaths: [repoB] }, conversationId: 'conv-a' }).runSets.length,
      0,
    );
    // Global/CLI-style views (no conversation scope) stay workspace-scoped.
    assert.equal(
      runSets.listRunSets({ workspace: { cwd: repoA, workspacePaths: [repoA] }, conversationId: null }).runSets.length,
      1,
    );

    const other = await runSets.startRunSet({
      cwd: repoB,
      callerConversationId: 'conv-a',
      tasks: [{ prompt: 'PASS_TASK', label: 'Other repo' }],
    });
    assert.ok(other.batchId);
    assert.equal(
      runSets.listRunSets({ workspace: { cwd: repoA, workspacePaths: [repoA] }, conversationId: 'conv-a' }).runSets.length,
      1,
      'same conversation but another project stays hidden',
    );
  }));

test('verification evidence is only what the transcript reported (#151)', () => {
  assert.equal(isVerificationCommand('npm test'), true);
  assert.equal(isVerificationCommand('pnpm run typecheck'), true);
  assert.equal(isVerificationCommand('pytest -q'), true);
  assert.equal(isVerificationCommand('cat README.md'), false);
  assert.equal(deriveVerificationFromTranscript([]), null);
  assert.deepEqual(
    deriveVerificationFromTranscript([
      { kind: 'tool', title: 'Run shell command: npm test', status: 'failed', rawInput: { command: 'npm test' } },
    ]),
    { reported: true, command: 'npm test', status: 'failed' },
  );
  assert.deepEqual(
    deriveVerificationFromTranscript([
      { kind: 'tool', title: 'Edit src/file.ts', status: 'completed' },
      { kind: 'tool', title: 'Run tests', status: 'completed', rawInput: { command: 'npm test' } },
    ]),
    { reported: true, command: 'npm test', status: 'unknown' },
  );
  assert.deepEqual(
    deriveVerificationFromTranscript([
      { kind: 'tool', title: 'npm test', status: 'completed', output: 'Exit code: 1' },
    ]),
    { reported: true, command: 'npm test', status: 'failed' },
  );
});

test('History groups runs into Needs approval, Running and Finished and links task rows (#151)', async () => {
  const session = (over) => ({
    sessionId: over.sessionId,
    agentId: 'claude',
    modelId: 'opus',
    title: over.title,
    conversationId: 'conv-a',
    createdAt: 1,
    updatedAt: 1,
  });
  const runSet = {
    batchId: 'batch151abc',
    status: 'needs_permission',
    terminal: false,
    maxParallel: 3,
    baseRef: 'HEAD',
    cwd: '/workspace/acp-agy',
    repoRoot: '/workspace/acp-agy',
    createdAt: 1,
    updatedAt: 2,
    tasks: [
      {
        index: 0,
        taskId: 'task_1',
        title: 'Approve migration',
        sessionId: 'sess_appr',
        turnId: 'turn_appr',
        agent: 'claude',
        model: 'opus',
        mode: 'ask',
        branch: 'acp/sess_appr',
        worktreePath: '/workspace/wt/appr',
        status: 'needs_permission',
        summary: null,
        verification: null,
      },
      {
        index: 1,
        taskId: 'task_2',
        title: 'Run the suite',
        sessionId: 'sess_run',
        turnId: 'turn_run',
        agent: 'claude',
        model: 'opus',
        mode: 'ask',
        branch: 'acp/sess_run',
        worktreePath: '/workspace/wt/run',
        status: 'running',
        summary: { filesTouched: [{ path: 'src/running.ts', added: 1, removed: 0 }] },
        verification: { reported: true, command: 'npm test', status: 'running' },
      },
      {
        index: 2,
        taskId: 'task_3',
        title: 'Finish docs',
        sessionId: 'sess_done',
        turnId: 'turn_done',
        agent: 'claude',
        model: 'opus',
        mode: 'ask',
        branch: 'acp/sess_done',
        worktreePath: '/workspace/wt/done',
        status: 'completed',
        summary: {
          gitChangeset: {
            branch: 'acp/sess_done',
            files: [{ path: 'README.md', status: 'modified', added: 3, removed: 0 }],
            totalAdded: 3,
            totalRemoved: 0,
          },
        },
        verification: { reported: true, command: 'npm test', status: 'passed' },
      },
      {
        index: 3,
        taskId: 'task_4',
        title: 'No evidence task',
        sessionId: null,
        turnId: null,
        agent: 'claude',
        model: 'opus',
        mode: 'ask',
        branch: null,
        worktreePath: null,
        status: 'completed',
        summary: null,
        verification: null,
      },
    ],
  };
  const selected = [];
  const toggled = [];
  const h = await mountTopBarHarness({});
  try {
    const inbox = (expandedId, query = '') =>
      h.mod.RunsInbox({
        runSets: [runSet],
        query,
        workspaceName: 'acp-agy',
        expandedId,
        onToggle: (batchId) => toggled.push(batchId),
        onJump: (sessionId) => selected.push(sessionId),
      });

    let tree = inbox(null);
    const runs = h.findAll(tree, (n) => n.props?.['aria-label'] === 'Runs')[0];
    assert.ok(runs, 'History must render a Runs section');
    assert.match(h.textOf(runs), /Needs approval 1/);
    assert.match(h.textOf(runs), /Running 1/);
    assert.match(h.textOf(runs), /Finished 2/);

    const setRow = h.findAll(runs, (n) => String(n.props?.className || '').includes('runs-set-row'))[0];
    assert.equal(setRow.props['aria-expanded'], false);
    setRow.props.onClick();
    assert.deepEqual(toggled, ['batch151abc']);

    tree = inbox('batch151abc');
    const dashboard = h.findAll(tree, (n) => n.props?.role === 'group' && /Run-Set batch151abc tasks/.test(n.props?.['aria-label'] || ''))[0];
    assert.ok(dashboard, 'expanding a Run-Set must reveal its dashboard');
    const text = h.textOf(dashboard);
    for (const heading of ['Needs approval', 'Running', 'Finished']) assert.match(text, new RegExp(heading));
    assert.match(text, /acp\/sess_done/);
    assert.match(text, /README\.md/);
    assert.match(text, /npm test · passed/);
    assert.match(text, /npm test · running/);
    assert.match(text, /Verification not reported/);

    const noEvidence = h.findAll(dashboard, (n) => String(n.props?.className || '').includes('runs-task-row') && h.textOf(n).includes('No evidence task'))[0];
    assert.ok(noEvidence, 'the unreported task must still be listed');
    assert.doesNotMatch(h.textOf(noEvidence), /passed/, 'an unreported task must never imply a pass');

    const taskRows = h.findAll(dashboard, (n) => String(n.props?.className || '').includes('runs-task-row'));
    assert.equal(taskRows.length, 4);
    const staticRows = taskRows.filter((row) => String(row.props?.className || '').includes('is-static'));
    assert.equal(staticRows.length, 1, 'a task without a session is not an accessible jump row');
    const jumpRow = taskRows.find((row) => row.type === 'button' && h.textOf(row).includes('Finish docs'));
    assert.ok(jumpRow);
    jumpRow.props.onClick();
    assert.deepEqual(selected, ['sess_done']);

    tree = inbox(null, 'no-such-run');
    assert.match(h.textOf(h.findAll(tree, (n) => n.props?.['aria-label'] === 'Runs')[0]), /No matching runs/);
  } finally {
    h.cleanup();
  }
});

test('App reads the scoped Run-Set path and TopBar receives it (#151)', () => {
  const app = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  const topbar = readFileSync(path.resolve('src/ui/components/TopBar.tsx'), 'utf8');
  const server = readFileSync(path.resolve('src/server/mcp-server.mjs'), 'utf8');
  assert.match(app, /acp_run_set_list/);
  assert.match(app, /runSets=\{runActivity\?\.scope === runsScope \? runActivity\.data\.runSets : undefined\}/);
  assert.match(topbar, /<RunsInbox/);
  assert.match(server, /name: 'acp_run_set_list'/);
  assert.match(server, /_meta: APP_ONLY/);
});

test('Run-Set status grouping does not treat unreported verification as a pass (#151)', async () => {
  const helpers = await loadRunSetHelpers();
  const runSet = {
    tasks: [
      { status: 'needs_permission', verification: null },
      { status: 'running', verification: { reported: true, command: 'npm test', status: 'running' } },
      { status: 'completed', verification: { reported: true, command: 'npm test', status: 'failed' } },
      { status: 'completed', verification: null },
    ],
  };
  const groups = helpers.groupRunTasks(runSet);
  assert.deepEqual(groups.map((group) => [group.label, group.tasks.length]), [
    ['Needs approval', 1],
    ['Running', 1],
    ['Finished', 2],
  ]);
  assert.equal(helpers.verificationLabel(runSet.tasks[3]), 'Verification not reported');
  assert.match(helpers.verificationLabel(runSet.tasks[2]), /failed/);
  assert.doesNotMatch(helpers.verificationLabel(runSet.tasks[3]), /passed/);
  assert.deepEqual(helpers.countRunTasks([runSet]), { needs_approval: 1, running: 1, finished: 2 });
  assert.equal(helpers.runSetStatusLabel({ status: 'needs_permission', tasks: runSet.tasks }), 'Needs approval');
});

test('standalone runs for open sessions dedupe against Open tabs, keeping Needs approval (#152, #154)', async () => {
  const helpers = await loadRunSetHelpers();
  assert.equal(typeof helpers.dedupeRunsForOpenTabs, 'function');
  const runs = [
    { sessionId: 's-open-running', status: 'running' },
    { sessionId: 's-open-blocked', status: 'needs_permission', permissionTitle: 'Run shell command' },
    { sessionId: 's-open-done', status: 'completed' },
    { sessionId: 's-background-running', status: 'running' },
    { sessionId: 's-background-done', status: 'finished' },
  ];
  const open = new Set(['s-open-running', 's-open-blocked', 's-open-done']);
  // #154: finished standalone activity no longer claims the Runs slot — a
  // closed completed session falls through to Sessions (open ones already
  // sit under Open tabs). Needs approval and still-running closed sessions
  // keep their Runs rows.
  assert.deepEqual(
    helpers.dedupeRunsForOpenTabs(runs, open).map((r) => r.sessionId),
    ['s-open-blocked', 's-background-running'],
  );
  // Array input and null runs are accepted; pendingPermission counts as approval too.
  assert.deepEqual(
    helpers.dedupeRunsForOpenTabs(
      [{ sessionId: 's-open-running', status: 'running', pendingPermission: { id: 'p1' } }],
      ['s-open-running'],
    ).map((r) => r.sessionId),
    ['s-open-running'],
  );
  assert.deepEqual(helpers.dedupeRunsForOpenTabs(null, open), []);
});

test('Run-Set normalizes raw verifyCmd { passed, command } verification payloads (#190)', async () => {
  const helpers = await loadRunSetHelpers();
  const passTask = { status: 'completed', verification: { passed: true, command: 'npm test', attempts: 1 } };
  const failTask = { status: 'error', verification: { passed: false, command: 'npm run lint', attempts: 2 } };
  assert.equal(helpers.verificationLabel(passTask), 'npm test · passed');
  assert.equal(helpers.verificationClassName(passTask), 'runs-verification passed');
  assert.equal(helpers.verificationLabel(failTask), 'npm run lint · failed');
  assert.equal(helpers.verificationClassName(failTask), 'runs-verification failed');
  assert.equal(
    helpers.runSetStatusLabel({ status: 'completed', tasks: [passTask, failTask] }),
    'Verification failed',
    'collapsed Run-Set row surfaces failed verification instead of neutral Finished',
  );
  assert.equal(
    helpers.runSetStatusLabel({ status: 'completed', tasks: [passTask] }),
    'Finished',
    'collapsed Run-Set row shows Finished when verification passed',
  );
});
