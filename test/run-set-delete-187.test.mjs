// #187: Run-Sets and every delegation artifact are cleanly deletable from
// History and on the server — individually and via Clear finished — with zero
// resurrection on reload/restart (persisted batch files + headless drops).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { build } from 'esbuild';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { createAcpServer } from '../src/server/mcp-server.mjs';
import { writeHeadlessRunDrop } from '../src/server/headless-runs.mjs';
import { runPipeline } from '../scripts/acp-pipeline.mjs';
import { waitForTurnState } from '../scripts/acp-wait.mjs';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';
import { flushMicrotasks, mountAppHarness } from './helpers/app-harness.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  writeFileSync(path.join(repoDir, 'README.md'), '# Delete Repo\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'initial commit']);
}

function makeControlledFactory({ onPrompt } = {}) {
  let connSeq = 0;
  let acpSeq = 0;
  const stats = { prompts: 0, creates: 0 };
  const meta = () => ({
    currentModeId: 'default',
    currentModelId: 'mock-sonnet',
    modes: [{ id: 'default', name: 'Ask' }],
    models: [{ id: 'mock-sonnet', name: 'Mock Sonnet' }],
    configOptions: [],
  });
  const factory = (opts) => {
    const id = ++connSeq;
    const acpToLocal = new Map();
    const conn = {
      _state: 'ready',
      sessionMeta: new Map(),
      acpToLocalSession: acpToLocal,
      getStatus: () => ({ agentId: opts.agent.id, state: conn._state, pid: 20000 + id, lastError: null }),
      getCapabilities: () => ({ loadSession: true, sessionCapabilities: {} }),
      ensureStarted: async () => ({ agentInfo: { name: 'Mock' }, agentCapabilities: { loadSession: true } }),
      createSession: async ({ localSessionId } = {}) => {
        stats.creates += 1;
        const acpSessionId = `acp_${id}_${++acpSeq}`;
        if (localSessionId) acpToLocal.set(acpSessionId, localSessionId);
        conn.sessionMeta.set(acpSessionId, meta());
        return { acpSessionId, ...meta() };
      },
      setMode: async () => ({ ok: true }),
      setModel: async () => ({ ok: true }),
      cancel: async () => ({ ok: true }),
      sendPrompt: async ({ acpSessionId, promptBlocks }) => {
        stats.prompts += 1;
        const localSessionId = acpToLocal.get(acpSessionId);
        const text = promptBlocks?.[0]?.text || '';
        const sessCtx = opts.resolveSessionContext?.({ acpSessionId, localSessionId, agentId: opts.agent.id }) || {};
        if (typeof onPrompt === 'function') {
          const customReply = await onPrompt({ id, localSessionId, cwd: sessCtx.cwd, text, opts });
          if (customReply !== undefined) {
            opts.onSessionUpdate?.({
              acpSessionId,
              localSessionId,
              agentId: opts.agent.id,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: String(customReply) } },
            });
            return { stopReason: 'end_turn' };
          }
        }
        opts.onSessionUpdate?.({
          acpSessionId,
          localSessionId,
          agentId: opts.agent.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Done: ${text}` } },
        });
        return { stopReason: 'end_turn' };
      },
      close: () => {
        conn._state = 'idle';
      },
    };
    return conn;
  };
  return { factory, stats };
}

async function setupServer({ connectionFactory } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-delete-187-'));
  const repo = path.join(dir, 'repo');
  initGitRepo(repo);
  const htmlPath = path.join(dir, 'app.html');
  writeFileSync(htmlPath, '<!DOCTYPE html><html><body>ACP</body></html>', 'utf8');
  writeFileSync(
    path.join(dir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock', name: 'Mock', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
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
    ...(connectionFactory ? { connectionFactory } : {}),
  });
  const server = createAcpServer({ hub, workspaceStore, eventBus, appHtmlPath: htmlPath });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'delete187-test', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    dir,
    repo,
    hub,
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    client,
    async cleanup() {
      await client.close().catch(() => {});
      await hub.close().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function waitTerminal(hub, batchId) {
  for (let i = 0; i < 200; i += 1) {
    const st = hub.getRunSetStatus(batchId);
    if (st.terminal) return st;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Run-Set ${batchId} never became terminal`);
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- server: finished in-memory Run-Set + MCP app-only tool -----------------

test('deleteRunSet removes a finished in-memory Run-Set, its file and child sessions, preserving worktree/branch (#187)', async () => {
  const { factory } = makeControlledFactory();
  const ctx = await setupServer({ connectionFactory: factory });
  try {
    // App-only MCP visibility: the delete tool must not bloat the model list.
    const tools = (await ctx.client.listTools()).tools;
    const delTool = tools.find((t) => t.name === 'acp_run_set_delete');
    assert.ok(delTool, 'acp_run_set_delete is registered');
    assert.deepEqual(delTool._meta?.ui?.visibility, ['app'], 'acp_run_set_delete is app-only');

    const start = await ctx.hub.startRunSet({
      tasks: [{ prompt: 'first task', label: 'One' }, { prompt: 'second task', label: 'Two' }],
      maxParallel: 2,
    });
    const done = await waitTerminal(ctx.hub, start.batchId);
    assert.equal(done.status, 'completed');
    const childIds = done.tasks.map((t) => t.sessionId);
    assert.ok(childIds.every(Boolean));
    const stateFile = start.stateFile;
    assert.ok(existsSync(stateFile), 'batch file exists before delete');
    const firstWorktree = done.tasks[0].worktreePath;
    const firstBranch = done.tasks[0].branch;

    const res = await ctx.hub.deleteRunSet(start.batchId);
    assert.equal(res.ok, true);
    assert.deepEqual([...res.deletedSessionIds].sort(), [...childIds].sort());
    assert.equal(existsSync(stateFile), false, 'persisted batch file is unlinked');
    for (const sid of childIds) assert.equal(ctx.sessionStore.get(sid), null, `child session ${sid} deleted`);
    assert.ok(existsSync(firstWorktree), 'git worktree is preserved (no automatic worktree deletion)');
    assert.doesNotThrow(() => git(ctx.repo, ['rev-parse', '--verify', firstBranch]), 'git branch is preserved');
    const restarted = createAcpHub({
      prefsStore: ctx.prefsStore, workspaceStore: ctx.workspaceStore,
      sessionStore: createSessionStore(ctx.dir), agentRegistry: ctx.agentRegistry,
      eventBus: createEventBus(), dataDir: ctx.dir, connectionFactory: factory,
    });
    try {
      assert.ok(existsSync(firstWorktree), 'startup pruning also preserves the worktree');
    } finally {
      await restarted.close();
    }
    assert.ok(!ctx.hub.listRunSets().runSets.some((rs) => rs.batchId === start.batchId), 'gone from listRunSets');
    assert.match(ctx.hub.getRunSetStatus(start.batchId).error || '', /not found/);

    // Idempotent second delete; unknown ids are an error.
    assert.equal((await ctx.hub.deleteRunSet(start.batchId)).ok, true, 'second delete is idempotent');
    assert.equal((await ctx.hub.deleteRunSet('batch_nope_187')).ok, false, 'unknown batchId errors');
    assert.equal((await ctx.hub.deleteRunSet('')).ok, false, 'empty batchId errors');
    for (const id of ['../../sessions', '..\\sessions', '/absolute', 'bad.id']) {
      assert.match((await ctx.hub.deleteRunSet(id)).error, /Invalid batchId/);
      assert.match(ctx.hub.getRunSetStatus(id).error, /Invalid batchId/);
    }
  } finally {
    await ctx.cleanup();
  }
});

test('deleteRunSet removes persisted-on-disk Run-Sets (prior server run) for good, incl. MCP + restart (#187)', async () => {
  const { factory } = makeControlledFactory();
  const ctx = await setupServer({ connectionFactory: factory });
  let hub2 = null;
  try {
    const writePersistedBatch = (batchId, sessionId) => {
      ctx.sessionStore.create({
        sessionId,
        agentId: 'mock',
        cwd: ctx.repo,
        title: `persisted ${sessionId}`,
        batchId,
        origin: 'gemini',
      });
      const pidDir = path.join(ctx.dir, 'turn-journal', '11111');
      mkdirSync(pidDir, { recursive: true });
      const file = path.join(pidDir, `batch_${batchId}.json`);
      writeFileSync(file, `${JSON.stringify({
        batchId,
        status: 'completed',
        terminal: true,
        seq: 3,
        maxParallel: 1,
        baseRef: 'HEAD',
        cwd: ctx.repo,
        repoRoot: ctx.repo,
        createdAt: 100,
        updatedAt: 200,
        tasks: [{
          index: 0, taskId: 'task_1', title: 'persisted task', sessionId, turnId: 'turn_p',
          agent: 'mock', model: null, mode: 'auto', branch: null, worktreePath: null,
          status: 'completed', summary: null, pendingPermission: null, error: null,
        }],
      })}\n`, 'utf8');
      return file;
    };

    const file1 = writePersistedBatch('batchpersist1', 'sess_persist187');
    assert.ok(ctx.hub.listRunSets().runSets.some((rs) => rs.batchId === 'batchpersist1'), 'persisted batch lists from disk');

    const mcpRes = await ctx.client.callTool({ name: 'acp_run_set_delete', arguments: { batchId: 'batchpersist1' } });
    assert.equal(mcpRes.isError, undefined, 'MCP delete succeeds');
    assert.equal(mcpRes.structuredContent.ok, true);
    assert.deepEqual(mcpRes.structuredContent.deletedSessionIds, ['sess_persist187']);
    assert.ok(Array.isArray(mcpRes.structuredContent.runSets), 'MCP delete returns updated list state');
    assert.equal(existsSync(file1), false, 'persisted file unlinked across pid dirs');
    const staleSnapshot = writePersistedBatch('batchpersist1', 'sess_stale_fixture187');
    ctx.sessionStore.delete('sess_stale_fixture187');
    assert.equal(staleSnapshot, file1);
    assert.equal(ctx.sessionStore.get('sess_persist187'), null, 'persisted child session deleted');

    // Restart simulation: a fresh hub (empty in-memory map) on the same data dir.
    hub2 = createAcpHub({
      prefsStore: ctx.prefsStore,
      workspaceStore: ctx.workspaceStore,
      sessionStore: ctx.sessionStore,
      agentRegistry: ctx.agentRegistry,
      eventBus: createEventBus(),
      dataDir: ctx.dir,
      connectionFactory: factory,
    });
    assert.ok(!hub2.listRunSets().runSets.some((rs) => rs.batchId === 'batchpersist1'), 'no resurrection after restart');
    assert.match(hub2.getRunSetStatus('batchpersist1').error || '', /not found/);
    await hub2.close();
    hub2 = null;

    // deleteSessions:false keeps the child session but removes the batch.
    assert.equal((await ctx.hub.deleteRunSet('batchpersist1')).ok, true);
    assert.equal(existsSync(file1), false, 'retry unlinks a stale copy across pid dirs');

    const file2 = writePersistedBatch('batchpersist2', 'sess_persist287');
    const res2 = await ctx.hub.deleteRunSet('batchpersist2', { deleteSessions: false });
    assert.equal(res2.ok, true);
    assert.deepEqual(res2.deletedSessionIds, []);
    assert.equal(existsSync(file2), false);
    assert.ok(ctx.sessionStore.get('sess_persist287'), 'child session kept when deleteSessions=false');
    assert.ok(!ctx.hub.listRunSets().runSets.some((rs) => rs.batchId === 'batchpersist2'));

    // MCP unknown batch is an error result.
    const bad = await ctx.client.callTool({ name: 'acp_run_set_delete', arguments: { batchId: 'batch_nope_187' } });
    assert.equal(bad.isError, true);
  } finally {
    if (hub2) await hub2.close().catch(() => {});
    await ctx.cleanup();
  }
});

test('deleteRunSet on an active Run-Set cancels queued work and a late turn completion cannot resurrect the file (#187)', async () => {
  let releaseGate;
  const gate = new Promise((r) => { releaseGate = r; });
  let requestPermission;
  const { factory, stats } = makeControlledFactory({
    onPrompt: async ({ localSessionId, opts }) => {
      requestPermission = () => {
        const session = opts.resolveSessionContext({ localSessionId });
        const title = 'Approve gated task';
        const { permissionId, promise } = opts.eventBus.enqueuePermission({ sessionId: localSessionId, title });
        session.onPermissionRequested({ id: permissionId, title });
        return promise.then((decision) => {
          session.onPermissionResolved(permissionId);
          return decision;
        });
      };
      await gate;
      return 'gated done';
    },
  });
  const ctx = await setupServer({ connectionFactory: factory });
  try {
    const start = await ctx.hub.startRunSet({
      tasks: [{ prompt: 'gated one' }, { prompt: 'queued two' }, { prompt: 'queued three' }],
      maxParallel: 1,
    });
    assert.equal(start.status, 'running');
    assert.equal(start.tasks.filter((t) => t.status === 'running').length, 1);
    assert.equal(start.tasks.filter((t) => t.status === 'queued').length, 2);
    const runningChild = start.tasks[0].sessionId;
    for (let i = 0; i < 100 && stats.prompts < 1; i += 1) await delay(10);
    assert.equal(stats.prompts, 1, 'only the first task launched');

    const permission = requestPermission();
    assert.equal(ctx.hub.getRunSetStatus(start.batchId).status, 'needs_permission');

    const skipped = await ctx.client.callTool({
      name: 'acp_run_set_delete', arguments: { batchId: start.batchId, finishedOnly: true },
    });
    assert.equal(skipped.structuredContent.reason, 'not_finished_run_set');
    assert.ok(ctx.sessionStore.get(runningChild));
    const delPromise = ctx.hub.deleteRunSet(start.batchId);
    assert.equal((await permission).outcome, 'cancelled');
    assert.equal(ctx.eventBus.listPendingPermissions().length, 0);
    releaseGate();
    const res = await delPromise;
    assert.equal(res.ok, true);
    assert.deepEqual(res.deletedSessionIds, [runningChild]);
    assert.equal(existsSync(start.stateFile), false, 'batch file gone right after delete');
    assert.equal(ctx.sessionStore.get(runningChild), null);
    const turn = await ctx.hub.waitForTurn({ sessionId: runningChild, waitSec: 0 });
    assert.match(turn.error, /No active or recent turn/);

    // Late turn completion fires finishTask/drain/persist paths — all guarded.
    await delay(400);
    assert.equal(existsSync(start.stateFile), false, 'late completion must not recreate the batch file');
    assert.equal(stats.prompts, 1, 'queued tasks never launched after delete');
    assert.equal(stats.creates, 1, 'no new child sessions created for queued tasks');
    assert.ok(!ctx.hub.listRunSets().runSets.some((rs) => rs.batchId === start.batchId), 'still gone from list');
    assert.match(ctx.hub.getRunSetStatus(start.batchId).error || '', /not found/);
  } finally {
    releaseGate?.();
    await ctx.cleanup();
  }
});

// ---- server: every other delegation surface ---------------------------------

test('deleting delegated, headless and pipeline runs clears run activity with no resurrection; individual child delete is graceful (#187)', async () => {
  const { factory } = makeControlledFactory();
  const ctx = await setupServer({ connectionFactory: factory });
  try {
    const runIds = () => ctx.hub.listRunSets().runs.map((r) => r.sessionId);

    // Delegated (acp_delegate / acp-pane POST /delegate share this path).
    const delegated = await ctx.hub.delegatePrompt({ prompt: 'delegated task', waitSec: 10 });
    assert.equal(delegated.status, 'completed');
    assert.ok(runIds().includes(delegated.sessionId), 'delegated run shows in run activity');
    await ctx.hub.deleteSession(delegated.sessionId);
    assert.equal(ctx.sessionStore.get(delegated.sessionId), null);
    assert.ok(!runIds().includes(delegated.sessionId), 'deleted delegated run leaves run activity');
    ctx.hub.bootstrap();
    assert.ok(!runIds().includes(delegated.sessionId), 'no resurrection after bootstrap/ingest');

    writeHeadlessRunDrop(ctx.dir, {
      sessionId: delegated.sessionId, agentId: 'mock', cwd: ctx.repo, title: 'Late first headless follow-up', items: [],
    });
    const restartedStore = createSessionStore(ctx.dir);
    restartedStore.ingestHeadlessRuns();
    assert.equal(restartedStore.get(delegated.sessionId), null, 'restart rejects a late first headless follow-up');

    // Headless (acp-run drop bridge): ingest -> delete -> late follow-up drop.
    writeHeadlessRunDrop(ctx.dir, {
      sessionId: 'sess_hl187', agentId: 'mock', cwd: ctx.repo, title: 'Headless 187',
      items: [{ id: 'u1', kind: 'user', text: 'hi', ts: 1 }],
    });
    ctx.sessionStore.ingestHeadlessRuns();
    assert.ok(runIds().includes('sess_hl187'), 'ingested headless run shows in run activity');
    await ctx.hub.deleteSession('sess_hl187');
    assert.equal(ctx.sessionStore.get('sess_hl187'), null);
    writeHeadlessRunDrop(ctx.dir, {
      sessionId: 'sess_hl187', agentId: 'mock', cwd: ctx.repo, title: 'Headless late follow-up', items: [],
    });
    ctx.hub.bootstrap();
    assert.equal(ctx.sessionStore.get('sess_hl187'), null, 'late headless drop must not resurrect a deleted session');
    assert.ok(!runIds().includes('sess_hl187'));

    // Pending (not-yet-ingested) headless drop deleted by id: drop removed + tombstoned.
    writeHeadlessRunDrop(ctx.dir, {
      sessionId: 'sess_pending187', agentId: 'mock', cwd: ctx.repo, title: 'Pending headless', items: [],
    });
    await ctx.hub.deleteSession('sess_pending187');
    ctx.hub.bootstrap();
    assert.equal(ctx.sessionStore.get('sess_pending187'), null, 'pending drop deleted before ingest never appears');
    assert.ok(!runIds().includes('sess_pending187'));

    // Pipeline worker (headless turn under the hood) via injected runTurn drop.
    const pipeReport = await runPipeline(
      { prompt: 'pipe task', cwd: ctx.repo, dataDir: ctx.dir },
      {
        runTurn: async () => {
          writeHeadlessRunDrop(ctx.dir, {
            sessionId: 'sess_pipe187', agentId: 'mock', cwd: ctx.repo, title: 'Pipeline worker', items: [],
          });
          return { status: 'completed', sessionId: 'sess_pipe187', responseText: 'ok' };
        },
      },
    );
    assert.equal(pipeReport.status, 'completed');
    ctx.sessionStore.ingestHeadlessRuns();
    assert.ok(runIds().includes('sess_pipe187'), 'pipeline run shows in run activity');
    await ctx.hub.deleteSession('sess_pipe187');
    writeHeadlessRunDrop(ctx.dir, {
      sessionId: 'sess_pipe187', agentId: 'mock', cwd: ctx.repo, title: 'Pipeline late', items: [],
    });
    ctx.hub.bootstrap();
    assert.equal(ctx.sessionStore.get('sess_pipe187'), null, 'pipeline run stays deleted');
    assert.ok(!runIds().includes('sess_pipe187'));

    // Individual child deletion: Run-Set remains, task row session is simply gone.
    const start = await ctx.hub.startRunSet({
      tasks: [{ prompt: 'child one', label: 'One' }, { prompt: 'child two', label: 'Two' }],
      maxParallel: 2,
    });
    const done = await waitTerminal(ctx.hub, start.batchId);
    const [c0, c1] = done.tasks.map((t) => t.sessionId);
    await ctx.hub.deleteSession(c0);
    assert.equal(ctx.sessionStore.get(c0), null);
    const listed = ctx.hub.listRunSets().runSets.find((rs) => rs.batchId === start.batchId);
    assert.ok(listed, 'Run-Set survives individual child deletion');
    assert.equal(listed.tasks[0].sessionId, c0, 'task still references the (now deleted) session id');
    assert.ok(ctx.sessionStore.get(c1), 'sibling child untouched');
    const cleanup = await ctx.hub.deleteRunSet(start.batchId);
    assert.equal(cleanup.ok, true);
    assert.equal(ctx.sessionStore.get(c1), null, 'Run-Set delete removes the remaining child');
  } finally {
    await ctx.cleanup();
  }
});

// ---- pure UI helpers ----------------------------------------------------------

async function loadEntry(entry) {
  const out = await build({ entryPoints: [path.resolve(entry)], bundle: true, format: 'esm', platform: 'node', write: false });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}
const G = await loadEntry('src/ui/geminiSpace.ts');
const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

test('isFinishedRunSet: terminal only, never running/queued/waiting or with live children (#187)', () => {
  const task = (status, extra = {}) => ({ sessionId: 'sess_c', status, ...extra });
  const rs = (status, tasks, extra = {}) => ({ batchId: 'b1', status, terminal: true, tasks, ...extra });
  assert.equal(G.isFinishedRunSet(rs('completed', [task('completed')])), true);
  assert.equal(G.isFinishedRunSet(rs('partial_error', [task('completed'), task('error')])), true);
  assert.equal(G.isFinishedRunSet(rs('server_exited', [task('server_exited')])), true);
  assert.equal(G.isFinishedRunSet(rs('completed', [], { terminal: false })), true, 'terminal status counts even if flag absent');
  assert.equal(G.isFinishedRunSet(rs('running', [task('running')], { terminal: false })), false, 'running blocks');
  assert.equal(G.isFinishedRunSet(rs('running', [task('completed')], { terminal: false })), false, 'running status blocks even if tasks done');
  assert.equal(G.isFinishedRunSet(rs('needs_permission', [task('needs_permission')], { terminal: false })), false, 'needs_permission blocks');
  assert.equal(G.isFinishedRunSet(rs('completed', [task('queued')])), false, 'queued child blocks');
  assert.equal(G.isFinishedRunSet(rs('completed', [task('running')])), false, 'running child blocks');
  assert.equal(G.isFinishedRunSet(rs('completed', [task('completed', { pendingPermission: { id: 'p' } })])), false, 'pending permission child blocks');
  assert.equal(G.isFinishedRunSet(rs('queued', [], { terminal: false })), false, 'queued status blocks');
  assert.equal(G.isFinishedRunSet(null), false);
  assert.equal(G.isFinishedRunSet({ status: 'completed', tasks: [] }), false, 'batchId required');
  // Live-signal context blocks even a terminal-looking child.
  assert.equal(G.isFinishedRunSet(rs('completed', [task('completed')]), { waitingSessionIds: ['sess_c'] }), false);
  assert.equal(G.isFinishedRunSet(rs('completed', [task('completed')]), { runningIds: ['sess_c'] }), false);
  assert.equal(G.isFinishedRunSet(rs('completed', [task('completed')]), { backgroundRuns: [{ sessionId: 'sess_c' }] }), false);
  assert.equal(G.isFinishedRunSet(rs('completed', [task('completed')]), { queues: { sess_c: { count: 1 } } }), false);
  assert.deepEqual(
    G.finishedRunSetIds([rs('completed', []), { ...rs('running', []), batchId: 'b2', terminal: false }]),
    ['b1'],
  );
});

// ---- RunsInbox component --------------------------------------------------------

const inboxTask = {
  index: 0, taskId: 'task_1', title: 'Child task', sessionId: 'sess_child', turnId: 'turn_1',
  agent: 'mock', model: 'm1', mode: 'auto', branch: 'acp/sess_child', worktreePath: '/wt/child',
  status: 'completed', summary: null, pendingPermission: null, error: null, verification: null,
};
const inboxRunSet = {
  batchId: 'batch187abc', status: 'completed', terminal: true, maxParallel: 1, baseRef: 'HEAD',
  cwd: '/repo', repoRoot: '/repo', createdAt: 100, updatedAt: Date.now(), tasks: [inboxTask],
};
const inboxRun = { sessionId: 'sess_stand', agentId: 'claude', title: 'Standalone run', status: 'running', updatedAt: Date.now() };

test('RunsInbox: Run-Set and standalone-run two-step deletes are siblings (never toggle/jump), Escape/query reset (#187)', async () => {
  const toggled = [];
  const jumped = [];
  const deletedRunSets = [];
  const deletedSessions = [];
  const h = await mountTopBarHarness({});
  try {
    const render = (over = {}) => h.renderRunsInbox({
      runSets: [inboxRunSet],
      runs: [inboxRun],
      query: '',
      workspaceName: 'repo',
      expandedId: null,
      onToggle: (b) => toggled.push(b),
      onJump: (s) => jumped.push(s),
      availableSessionIds: new Map([['sess_child', {}]]),
      onDeleteRunSet: (b) => deletedRunSets.push(b),
      onDeleteSession: (s) => deletedSessions.push(s),
      ...over,
    });
    const deleteBtn = (tree, label) => h.findAll(tree, (n) => n.props?.['aria-label'] === label)[0];
    const confirmBtn = (tree) => h.findAll(tree, (n) => String(n.props?.className || '').includes('popover-delete-confirm'))[0];
    const cancelBtn = (tree) => h.findAll(tree, (n) => String(n.props?.className || '').includes('popover-delete-cancel'))[0];

    let tree = render();
    // Run-Set delete: sibling × must not toggle expand.
    const rsDelete = deleteBtn(tree, 'Delete Run-Set batch187abc');
    assert.ok(rsDelete, 'Run-Set delete button renders');
    assert.equal(rsDelete.props.type, 'button');
    assert.equal(rsDelete.props['data-nav-item'], true, 'delete participates in popover keyboard nav');
    rsDelete.props.onClick({ stopPropagation() {} });
    assert.deepEqual(toggled, [], 'delete click never toggles the Run-Set');
    tree = render();
    assert.ok(confirmBtn(tree) && h.textOf(confirmBtn(tree)).trim() === 'Delete?', 'inline Delete? confirm appears');
    assert.equal(cancelBtn(tree).props.autoFocus, true, 'Cancel is autofocused for keyboard users');
    cancelBtn(tree).props.onClick();
    tree = render();
    assert.equal(confirmBtn(tree), undefined, 'Cancel collapses the confirm');
    assert.deepEqual(deletedRunSets, [], 'cancel deletes nothing');

    // Escape on the confirm bar cancels without deleting.
    deleteBtn(tree, 'Delete Run-Set batch187abc').props.onClick({ stopPropagation() {} });
    tree = render();
    const confirmBarNode = h.findAll(tree, (n) => typeof n.props?.onKeyDown === 'function' && h.textOf(n).includes('Delete?'))[0];
    assert.ok(confirmBarNode, 'confirm bar carries the Escape handler');
    let stopped = false;
    confirmBarNode.props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() { stopped = true; } });
    assert.equal(stopped, true, 'Escape is stopped from closing the whole popover');
    tree = render();
    assert.equal(confirmBtn(tree), undefined, 'Escape cancels the confirm');
    assert.deepEqual(deletedRunSets, []);

    // Confirm path deletes the Run-Set.
    deleteBtn(tree, 'Delete Run-Set batch187abc').props.onClick({ stopPropagation() {} });
    tree = render();
    confirmBtn(tree).props.onClick();
    assert.deepEqual(deletedRunSets, ['batch187abc']);
    tree = render();
    assert.equal(confirmBtn(tree), undefined, 'confirm collapses after deleting');

    // Standalone run delete: sibling × must not jump.
    const runDelete = deleteBtn(tree, 'Delete run Standalone run');
    assert.ok(runDelete, 'standalone run delete button renders');
    runDelete.props.onClick({ stopPropagation() {} });
    assert.deepEqual(jumped, [], 'delete click never jumps to the session');
    tree = render();
    confirmBtn(tree).props.onClick();
    assert.deepEqual(deletedSessions, ['sess_stand'], 'confirm deletes the standalone session in place');
    tree = render();

    // Query change resets any open confirm.
    deleteBtn(tree, 'Delete run Standalone run').props.onClick({ stopPropagation() {} });
    tree = render();
    assert.ok(confirmBtn(tree), 'confirm open before search');
    tree = render({ query: 'stand' });
    assert.equal(confirmBtn(tree), undefined, 'search query change resets the confirm');
    assert.deepEqual(deletedSessions, ['sess_stand'], 'reset deletes nothing more');

    // Expanded child rows: open works when the session exists, static when deleted.
    tree = render({ query: '', expandedId: 'batch187abc' });
    let taskRows = h.findAll(tree, (n) => String(n.props?.className || '').includes('runs-task-row'));
    const openRow = taskRows.find((n) => n.type === 'button' && h.textOf(n).includes('Child task'));
    assert.ok(openRow, 'existing child session keeps an open button');
    openRow.props.onClick();
    assert.deepEqual(jumped, ['sess_child']);
    tree = render({ query: '', expandedId: 'batch187abc', availableSessionIds: new Map() });
    taskRows = h.findAll(tree, (n) => String(n.props?.className || '').includes('runs-task-row'));
    const staticRow = taskRows.find((n) => h.textOf(n).includes('Child task'));
    assert.ok(staticRow && String(staticRow.props.className).includes('is-static'), 'deleted child session renders as a graceful static row');
  } finally {
    h.cleanup();
  }
});

// ---- TopBar Clear finished -------------------------------------------------------

const workspace187 = { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv-1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 };
const sess187 = (id, extra = {}) => ({
  sessionId: id, acpSessionId: null, agentId: 'claude', modelId: 'opus', modeId: 'auto',
  cwd: '/repo', conversationId: 'conv-1', title: id, createdAt: 100, updatedAt: 100,
  lastSource: 'user', origin: 'user', ...extra,
});
const finTask187 = (sessionId) => ({
  index: 0, taskId: 'task_1', title: 'child', sessionId, turnId: 't', agent: 'mock', model: null,
  mode: 'auto', branch: null, worktreePath: null, status: 'completed', summary: null,
  pendingPermission: null, error: null, verification: null,
});
const FIN_RUNSET = {
  batchId: 'batchFin187x', status: 'completed', terminal: true, maxParallel: 1, baseRef: 'HEAD',
  cwd: '/repo', repoRoot: '/repo', createdAt: 1, updatedAt: 2,
  tasks: [finTask187('sess_childdone')],
};
const ACTIVE_RUNSET = {
  batchId: 'batchRun187x', status: 'running', terminal: false, maxParallel: 1, baseRef: 'HEAD',
  cwd: '/repo', repoRoot: '/repo', createdAt: 1, updatedAt: 2,
  tasks: [{ ...finTask187('agent-run'), status: 'running' }],
};

function clearFixture(over = {}) {
  const log = [];
  const props = {
    sessions: [
      sess187('chat1', { title: 'Chat one' }),
      sess187('agent-done', { title: 'Done agent', origin: 'gemini', lastSource: 'gemini', lastTurn: { status: 'done', startedAt: 1, endedAt: 2, filesEdited: 0 } }),
      sess187('agent-run', { title: 'Running agent', origin: 'gemini', lastSource: 'gemini' }),
      sess187('agent-wait', { title: 'Waiting agent', origin: 'gemini', lastSource: 'gemini' }),
      sess187('sess_childdone', { title: 'Child done', origin: 'gemini', lastSource: 'gemini', lastTurn: { status: 'done', startedAt: 1, endedAt: 2, filesEdited: 0 } }),
    ],
    activeSession: sess187('chat1', { title: 'Chat one' }),
    workspace: workspace187,
    backgroundRuns: [{ sessionId: 'agent-run', turnId: 't1', agentId: 'claude', source: 'gemini', title: 'Running agent', startedAt: 1 }],
    runs: [
      { sessionId: 'agent-run', agentId: 'claude', title: 'Running agent', status: 'running', updatedAt: 10 },
      { sessionId: 'agent-wait', agentId: 'claude', title: 'Waiting agent', status: 'needs_permission', permissionTitle: 'Run shell', updatedAt: 10 },
    ],
    runSets: [FIN_RUNSET, ACTIVE_RUNSET],
    waitingSessionIds: ['agent-wait'],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onDeleteSessions: (ids) => log.push(['sessions', [...ids]]),
    onDeleteRunSets: (ids) => log.push(['runsets', [...ids]]),
    onDeleteRunSet: (id) => log.push(['runset', id]),
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
    ...over,
  };
  return { props, log };
}

const byIdprop187 = (h, tree, id) => h.findAll(tree, (n) => n.props?.id === id)[0];
const dialog187 = (h, tree) => h.findAll(tree, (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'Sessions')[0];

async function openAgents187(h) {
  let tree = h.render();
  h.findAll(tree, (n) => n.props?.['aria-label'] === 'All workspace sessions')[0].props.onClick();
  tree = h.render();
  byIdprop187(h, tree, 'history-tab-agents').props.onClick();
  return h.render();
}

test('Clear finished clears finished Run-Sets + standalone agents without double-counting children, preserving active/waiting/chats (#187)', async () => {
  const { props, log } = clearFixture();
  const h = await mountTopBarHarness(props);
  try {
    let tree = await openAgents187(h);
    const clearBtn = () => h.findAll(tree, (n) => n.props?.className === 'history-clear-btn')[0];
    assert.ok(clearBtn(), 'Clear finished renders (finished Run-Set + finished agent exist)');

    // Query change resets an open confirm.
    clearBtn().props.onClick();
    tree = h.render();
    assert.match(h.textOf(dialog187(h, tree)), /Clear 2 finished\?/, 'count = 1 Run-Set + 1 standalone agent (child not double-counted)');
    const search = h.findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === 'Search sessions')[0];
    search.props.onChange({ currentTarget: { value: 'agent' } });
    tree = h.render();
    assert.ok(!h.textOf(dialog187(h, tree)).includes('finished?'), 'search resets the clear confirm');
    search.props.onChange({ currentTarget: { value: '' } });
    tree = h.render();

    clearBtn().props.onClick();
    tree = h.render();
    assert.match(h.textOf(dialog187(h, tree)), /Clear 2 finished\?/);
    const confirm = h.findAll(tree, (n) => n.props?.title === 'Confirm clear finished agents')[0];
    await confirm.props.onClick();
    assert.deepEqual(log, [
      ['runsets', ['batchFin187x']],
      ['sessions', ['agent-done']],
    ], 'Run-Sets first, then standalone finished agents; child done agent excluded');
  } finally {
    h.cleanup();
  }
});

test('Clear finished appears with ONLY a finished Run-Set and drops newly-busy targets at confirm time (#187)', async () => {
  // Only finished Run-Sets exist (no finished standalone agents).
  const only = clearFixture({
    sessions: [
      sess187('chat1', { title: 'Chat one' }),
      sess187('agent-run', { title: 'Running agent', origin: 'gemini', lastSource: 'gemini' }),
    ],
    runSets: [FIN_RUNSET, ACTIVE_RUNSET],
  });
  const h1 = await mountTopBarHarness(only.props);
  try {
    let tree = await openAgents187(h1);
    const btn = h1.findAll(tree, (n) => n.props?.className === 'history-clear-btn')[0];
    assert.ok(btn, 'button appears even when only finished Run-Sets remain');
    btn.props.onClick();
    tree = h1.render();
    assert.match(h1.textOf(dialog187(h1, tree)), /Clear 1 finished\?/, 'sole finished Run-Set counts once');
    const confirm = h1.findAll(tree, (n) => n.props?.title === 'Confirm clear finished agents')[0];
    await confirm.props.onClick();
    assert.deepEqual(only.log, [['runsets', ['batchFin187x']]], 'only the finished Run-Set is deleted');
  } finally {
    h1.cleanup();
  }

  // Newly busy at confirm time: nothing is deleted.
  const busy = clearFixture();
  const h2 = await mountTopBarHarness(busy.props);
  try {
    let tree = await openAgents187(h2);
    h2.findAll(tree, (n) => n.props?.className === 'history-clear-btn')[0].props.onClick();
    tree = h2.render({
      ...busy.props,
      runSets: [{ ...FIN_RUNSET, status: 'running', terminal: false, tasks: [{ ...finTask187('sess_childdone'), status: 'running' }] }, ACTIVE_RUNSET],
      waitingSessionIds: ['agent-wait', 'agent-done'],
      backgroundRuns: [
        { sessionId: 'agent-run', turnId: 't1', agentId: 'claude', source: 'gemini', title: 'Running agent', startedAt: 1 },
        { sessionId: 'sess_childdone', turnId: 't2', agentId: 'claude', source: 'gemini', title: 'Child done', startedAt: 1 },
      ],
    });
    const confirm = h2.findAll(tree, (n) => n.props?.title === 'Confirm clear finished agents')[0];
    assert.ok(confirm, 'confirm still shown');
    assert.equal(confirm.props.disabled, true, 'confirm disabled when nothing remains eligible');
    assert.ok(!h2.textOf(dialog187(h2, tree)).includes('Clear 1 finished?'), 'count drops to zero');
    await confirm.props.onClick();
    assert.deepEqual(busy.log, [], 'newly busy/waiting work is never deleted');
  } finally {
    h2.cleanup();
  }
});

// ---- App-level handlers ----------------------------------------------------------

test('App onDeleteRunSet/onClearFinished re-check eligibility, prune sessions, and refresh the inbox (#187)', async () => {
  globalThis.window = Object.assign(new EventTarget(), { localStorage: { getItem: () => null, setItem() {}, removeItem() {} } });
  const serverDeletedSessions = new Set();
  const runSetChildren = new Map([
    ['batchFin187x', ['sess_childdone', 'sess_child2']],
    ['batchRun187x', ['agent-run']],
  ]);
  let liveRunSets = [
    { ...FIN_RUNSET, tasks: [finTask187('sess_childdone'), finTask187('sess_child2')] },
    ACTIVE_RUNSET,
  ];
  const runSetDeleteCalls = [];
  const sessionDeleteCalls = [];
  const finishedAgents = new Set(['agent-done', 'hl-done', 'sess_childdone']);
  const sessions = [
    sess187('chat1', { title: 'Chat one' }),
    sess187('agent-done', { title: 'Done agent', origin: 'gemini', lastSource: 'gemini', lastTurn: { status: 'done', startedAt: 1, endedAt: 2, filesEdited: 0 } }),
    sess187('agent-run', { title: 'Running agent', origin: 'gemini', lastSource: 'gemini' }),
    sess187('hl-done', { title: 'Headless done', source: 'headless', lastSource: 'headless', lastTurn: { status: 'done', startedAt: 1, endedAt: 2, filesEdited: 0 } }),
    sess187('sess_childdone', { title: 'Child done', origin: 'gemini', lastSource: 'gemini', lastTurn: { status: 'done', startedAt: 1, endedAt: 2, filesEdited: 0 } }),
  ];
  let pollWaiter = null;
  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') {
      return { structuredContent: {
        workspace: workspace187,
        agents: [{ id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' }],
        prefs: { agent: 'claude', mode: 'ask', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
        sessions, activeSession: sessions[0], transcript: [], pendingPermissions: [], pendingElicitations: [],
        backgroundRuns: [{ sessionId: 'agent-run', turnId: 't1', agentId: 'claude', source: 'gemini', title: 'Running', startedAt: 1 }],
        seq: 1,
      } };
    }
    if (name === 'acp_run_set_list') {
      return { structuredContent: {
        runSets: liveRunSets.map((rs) => ({ ...rs })),
        runs: [{ sessionId: 'agent-run', agentId: 'claude', title: 'Running agent', status: 'running', updatedAt: 10 }],
      } };
    }
    if (name === 'acp_run_set_delete') {
      runSetDeleteCalls.push(args.batchId);
      assert.equal(args.finishedOnly, args.batchId === 'batchFin187x');
      const children = runSetChildren.get(args.batchId) || [];
      for (const sid of children) serverDeletedSessions.add(sid);
      liveRunSets = liveRunSets.filter((rs) => rs.batchId !== args.batchId);
      return { structuredContent: { ok: true, batchId: args.batchId, deletedSessionIds: children } };
    }
    if (name === 'acp_session_delete') {
      sessionDeleteCalls.push({ sessionId: args.sessionId, finishedAgentOnly: args.finishedAgentOnly });
      assert.equal(args.finishedAgentOnly, true);
      if (serverDeletedSessions.has(args.sessionId) || !finishedAgents.has(args.sessionId)) {
        return { structuredContent: { ok: false, reason: 'not_finished_agent' } };
      }
      serverDeletedSessions.add(args.sessionId);
      return { structuredContent: { ok: true } };
    }
    if (name === 'acp_session_open') {
      const s = sessions.find((x) => x.sessionId === args.sessionId) || sessions[0];
      return { structuredContent: { session: s, transcript: [], capabilities: null } };
    }
    if (name === 'acp_poll') return new Promise((resolve) => { pollWaiter = (res) => resolve({ structuredContent: res }); });
    return { structuredContent: {} };
  });
  try {
    const settle = async () => { await flushMicrotasks(16); app.render(); await flushMicrotasks(16); app.render(); };
    app.render();
    await settle();
    let topProps = app.getComponentProps('TopBar');
    assert.equal(typeof topProps.onDeleteRunSet, 'function');
    assert.equal(typeof topProps.onDeleteRunSets, 'function');
    assert.equal(typeof topProps.onClearFinished, 'function');
    assert.deepEqual(topProps.runSets.map((r) => r.batchId), ['batchFin187x', 'batchRun187x']);

    // Stale/buggy caller mix: chat, running agent, Run-Set child, active Run-Set.
    await topProps.onClearFinished({
      sessionIds: ['chat1', 'agent-done', 'agent-run', 'sess_childdone', 'hl-done'],
      runSetIds: ['batchRun187x', 'batchFin187x', 'batchFin187x'],
    });
    await settle();
    assert.deepEqual(runSetDeleteCalls, ['batchFin187x'], 'only the eligible finished Run-Set is deleted, once');
    assert.deepEqual(
      sessionDeleteCalls.map((c) => c.sessionId),
      ['agent-done', 'hl-done'],
      'only finished standalone agents; child goes with its Run-Set (no double delete)',
    );
    topProps = app.getComponentProps('TopBar');
    assert.deepEqual(
      topProps.sessions.map((s) => s.sessionId),
      ['chat1', 'agent-run'],
      'chats and running agents remain; finished agents + Run-Set children are gone',
    );
    assert.deepEqual(topProps.runSets.map((r) => r.batchId), ['batchRun187x'], 'active Run-Set preserved');

    // Single Run-Set delete from its row has no finished-only restriction.
    await topProps.onDeleteRunSet('batchRun187x');
    await settle();
    assert.deepEqual(runSetDeleteCalls, ['batchFin187x', 'batchRun187x']);
    topProps = app.getComponentProps('TopBar');
    assert.deepEqual(topProps.sessions.map((s) => s.sessionId), ['chat1'], 'its child session is pruned locally');
    assert.deepEqual(topProps.runSets, [], 'inbox refresh reflects the deletion');
  } finally {
    app.unmount();
    delete globalThis.window;
  }
});

test('styles: RunsInbox delete affordances reuse the popover-row delete pattern (#187)', () => {
  assert.match(css, /\.runs-set-wrap,[\s\S]*?\.runs-run-row\s*\{[^}]*align-items:\s*flex-start/, 'sibling rows align the × with the first line');
  assert.match(css, /\.runs-set-wrap \.runs-set-row,[\s\S]*?\.runs-run-row \.runs-task-row\s*\{[^}]*flex:\s*1 1 auto/, 'hit buttons flex beside the sibling delete');
  assert.match(css, /\.popover-delete\s*\{/, 'shared popover-delete styling');
});
