import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { createAcpServer } from '../src/server/mcp-server.mjs';
import { AcpConnection } from '../src/server/acp-connection.mjs';
import { parseWaitArgs, waitForTurnState } from '../scripts/acp-wait.mjs';

const WAIT_CLI = fileURLToPath(new URL('../scripts/acp-wait.mjs', import.meta.url));

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  writeFileSync(path.join(repoDir, 'README.md'), '# Run-Set Repo\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'initial commit']);
  return git(repoDir, ['rev-parse', 'HEAD']);
}

function runWaitCli(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WAIT_CLI, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function setupServer({ connectionFactory, trackRealConnections = false } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-runsets-25-'));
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
  const realConns = [];

  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    dataDir: dir,
    ...(connectionFactory
      ? { connectionFactory }
      : trackRealConnections
        ? {
            connectionFactory: (opts) => {
              const conn = new AcpConnection(opts);
              realConns.push({ connectionKey: opts.connectionKey, conn });
              return conn;
            },
          }
        : {}),
  });
  const server = createAcpServer({ hub, workspaceStore, eventBus, appHtmlPath: htmlPath });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'runsets-test', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    dir,
    repo,
    hub,
    sessionStore,
    eventBus,
    client,
    realConns,
    async cleanup() {
      await client.close();
      await hub.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function makeControlledFactory({ onPrompt } = {}) {
  let connSeq = 0;
  let acpSeq = 0;
  const created = [];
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
    const record = { id, connectionKey: opts.connectionKey, closed: false };
    const conn = {
      _state: 'ready',
      sessionMeta: new Map(),
      acpToLocalSession: acpToLocal,
      getStatus: () => ({ agentId: opts.agent.id, state: conn._state, pid: 20000 + id, lastError: null }),
      getCapabilities: () => ({ loadSession: true, sessionCapabilities: {} }),
      ensureStarted: async () => ({ agentInfo: { name: 'Mock' }, agentCapabilities: { loadSession: true } }),
      createSession: async ({ localSessionId } = {}) => {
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
        if (typeof onPrompt === 'function') {
          const customReply = await onPrompt({ id, connectionKey: opts.connectionKey, localSessionId, cwd: sessCtx.cwd, text, opts });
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
        record.closed = true;
        conn._state = 'idle';
      },
    };
    created.push(record);
    return conn;
  };

  return { factory, created };
}

test('#25 Phase 2: concurrent Run-Set tasks run in isolated worktrees + processes with zero cross-contamination and bounded summaries', async () => {
  let inFlight = 0;
  let maxObserved = 0;
  const { factory, created } = makeControlledFactory({
    onPrompt: async ({ cwd, text }) => {
      inFlight += 1;
      maxObserved = Math.max(maxObserved, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 80));
        const tag = text.match(/TASK_(\w+)/)?.[1] || 'unknown';
        writeFileSync(path.join(cwd, `only-${tag}.txt`), `content for ${tag}\n`, 'utf8');
        return `Completed ${tag} in ${path.basename(cwd)}`;
      } finally {
        inFlight -= 1;
      }
    },
  });

  const ctx = await setupServer({ connectionFactory: factory });
  try {
    const startRes = await ctx.client.callTool({
      name: 'acp_run_set',
      arguments: {
        tasks: [
          { prompt: 'Work on TASK_ALPHA', label: 'Alpha module' },
          { prompt: 'Work on TASK_BETA', label: 'Beta module' },
        ],
        maxParallel: 3,
      },
    });
    assert.equal(startRes.isError, undefined);
    const sc = startRes.structuredContent;
    assert.ok(sc.batchId);
    assert.equal(sc.status, 'running');
    assert.equal(sc.maxParallel, 3);
    assert.ok(sc.stateFile.includes(path.join('turn-journal', String(process.pid), `batch_${sc.batchId}.json`)));
    assert.match(sc.waitCmd, /acp-wait\.mjs/);
    assert.equal(sc.tasks.length, 2);
    assert.equal(sc.tasks[0].status, 'running');
    assert.equal(sc.tasks[1].status, 'running');
    assert.notEqual(sc.tasks[0].worktreePath, sc.tasks[1].worktreePath);
    assert.notEqual(sc.tasks[0].branch, sc.tasks[1].branch);

    // State file has strict 0600 permissions
    const mode = statSync(sc.stateFile).mode & 0o777;
    assert.equal(mode, 0o600);

    // Sessions are registered as normal tabs titled swarm:<n> — <label> and visible in bootstrap + backgroundRuns
    const boot = ctx.hub.bootstrap();
    const s0 = boot.sessions.find((s) => s.sessionId === sc.tasks[0].sessionId);
    const s1 = boot.sessions.find((s) => s.sessionId === sc.tasks[1].sessionId);
    assert.ok(s0 && s1, 'Run-Set sessions must appear in bootstrap sessions for the repo');
    assert.equal(s0.title, 'swarm:1 — Alpha module');
    assert.equal(s1.title, 'swarm:2 — Beta module');
    assert.equal(boot.backgroundRuns.length, 2, 'Running Run-Set sessions must appear in StatusStrip backgroundRuns');

    // Wait via scripts/acp-wait.mjs CLI using --state-file
    const waited = await runWaitCli(['--state-file', sc.stateFile, '--poll-ms', '20', '--timeout', '10']);
    assert.equal(waited.code, 0, `expected exit 0, stderr=${waited.stderr}`);
    const waitedState = JSON.parse(waited.stdout);
    assert.equal(waitedState.batchId, sc.batchId);
    assert.equal(waitedState.status, 'completed');

    // Both tasks ran concurrently in separate isolated processes (#102)
    assert.equal(maxObserved, 2, '2 tasks should execute concurrently');
    assert.equal(created.length, 2);
    assert.equal(created[0].connectionKey, `mock:${sc.tasks[0].sessionId}`);
    assert.equal(created[1].connectionKey, `mock:${sc.tasks[1].sessionId}`);

    // Zero file cross-contamination between worktrees and main repo
    assert.ok(existsSync(path.join(sc.tasks[0].worktreePath, 'only-ALPHA.txt')));
    assert.equal(existsSync(path.join(sc.tasks[0].worktreePath, 'only-BETA.txt')), false);
    assert.ok(existsSync(path.join(sc.tasks[1].worktreePath, 'only-BETA.txt')));
    assert.equal(existsSync(path.join(sc.tasks[1].worktreePath, 'only-ALPHA.txt')), false);
    assert.equal(existsSync(path.join(ctx.repo, 'only-ALPHA.txt')), false);
    assert.equal(existsSync(path.join(ctx.repo, 'only-BETA.txt')), false);

    // Aggregate status returns bounded #98 summaries and omits waitCmd once terminal
    const statusRes = await ctx.client.callTool({
      name: 'acp_run_set_status',
      arguments: { batchId: sc.batchId },
    });
    assert.equal(statusRes.isError, undefined);
    const status = statusRes.structuredContent;
    assert.equal(status.status, 'completed');
    assert.equal(status.waitCmd, undefined);
    for (const t of status.tasks) {
      assert.equal(t.status, 'completed');
      assert.ok(t.summary, 'each task must have a bounded #98 summary');
      assert.ok(t.summary.lastAssistantExcerpt.length > 0 && t.summary.lastAssistantExcerpt.length <= 1500);
      assert.ok(t.summary.gitChangeset?.files?.length === 1);
    }
  } finally {
    await ctx.cleanup();
  }
});

test('#25 Phase 2: maxParallel caps concurrency (<= 3), queues extra tasks, and drains automatically', async () => {
  let inFlight = 0;
  let maxObserved = 0;
  const { factory } = makeControlledFactory({
    onPrompt: async ({ text }) => {
      inFlight += 1;
      maxObserved = Math.max(maxObserved, inFlight);
      try {
        await new Promise((r) => setTimeout(r, 70));
        return `Finished ${text}`;
      } finally {
        inFlight -= 1;
      }
    },
  });

  const ctx = await setupServer({ connectionFactory: factory });
  try {
    // 1. 4 tasks with maxParallel: 2 -> at most 2 run concurrently, 2 start queued and drain cleanly
    const run2 = await ctx.client.callTool({
      name: 'acp_run_set',
      arguments: {
        tasks: [
          { prompt: 'task-1' },
          { prompt: 'task-2' },
          { prompt: 'task-3' },
          { prompt: 'task-4' },
        ],
        maxParallel: 2,
      },
    });
    const sc2 = run2.structuredContent;
    assert.equal(sc2.maxParallel, 2);
    assert.equal(sc2.tasks.filter((t) => t.status === 'running').length, 2);
    assert.equal(sc2.tasks.filter((t) => t.status === 'queued').length, 2);

    const out2 = await waitForTurnState({ file: sc2.stateFile, pollMs: 20, timeoutSec: 10 });
    assert.equal(out2.code, 0);
    assert.equal(out2.state.status, 'completed');
    assert.equal(out2.state.tasks.filter((t) => t.status === 'completed').length, 4);
    assert.equal(maxObserved, 2, 'maxParallel: 2 must never exceed 2 concurrent tasks');

    // 2. maxParallel: 5 is hard-clamped to 3
    maxObserved = 0;
    const run5 = await ctx.client.callTool({
      name: 'acp_run_set',
      arguments: {
        tasks: [
          { prompt: 'clamp-1' },
          { prompt: 'clamp-2' },
          { prompt: 'clamp-3' },
          { prompt: 'clamp-4' },
        ],
        maxParallel: 5,
      },
    });
    const sc5 = run5.structuredContent;
    assert.equal(sc5.maxParallel, 3, 'maxParallel > 3 must be clamped to 3');
    assert.equal(sc5.tasks.filter((t) => t.status === 'running').length, 3);
    assert.equal(sc5.tasks.filter((t) => t.status === 'queued').length, 1);

    const out5 = await waitForTurnState({ file: sc5.stateFile, pollMs: 20, timeoutSec: 10 });
    assert.equal(out5.code, 0);
    assert.equal(out5.state.status, 'completed');
    assert.equal(maxObserved, 3, 'clamped maxParallel must cap concurrency at 3');
  } finally {
    await ctx.cleanup();
  }
});

test('#25 Phase 2: scripts/acp-wait.mjs wakes with exit 2 on batch needs_permission, resumes after approval, and exits 0', async () => {
  const ctx = await setupServer({ trackRealConnections: true });
  try {
    // Mark UI poller active so [ask] triggers an interactive permission pause
    ctx.eventBus.markPollerSeen('runset-ui');

    const startRes = await ctx.client.callTool({
      name: 'acp_run_set',
      arguments: {
        tasks: [
          { prompt: '[ask]', label: 'Needs approval' },
          { prompt: 'fast sibling task', label: 'Fast sibling' },
        ],
        maxParallel: 2,
      },
    });
    const sc = startRes.structuredContent;
    assert.equal(sc.status, 'running');

    // Run scripts/acp-wait.mjs in parallel while task 1 hits [ask]
    const firstWait = await runWaitCli(['--batch-file', sc.stateFile, '--poll-ms', '20', '--timeout', '10']);
    assert.equal(firstWait.code, 2, `expected exit 2 on needs_permission, got ${firstWait.code}: ${firstWait.stdout} ${firstWait.stderr}`);
    const paused = JSON.parse(firstWait.stdout);
    assert.equal(paused.batchId, sc.batchId);
    assert.equal(paused.status, 'needs_permission');
    assert.ok(paused.afterSeq > 0);
    assert.match(paused.waitCmd, new RegExp(`--after-seq ${paused.afterSeq}`));
    assert.equal(paused.pendingPermissions.length, 1);

    // Distinct real OS PIDs for the 2 isolated agent processes (#102)
    assert.equal(ctx.realConns.length, 2);
    const pids = ctx.realConns.map((c) => c.conn.getStatus().pid);
    assert.equal(new Set(pids).size, 2);

    // Approve the pending permission in the pane, then resume waiting with --after-seq
    const perm = ctx.eventBus.listPendingPermissions()[0];
    assert.ok(perm);
    ctx.eventBus.respondPermission(perm.permissionId, { outcome: 'selected', optionId: 'allow_once' });

    const secondWait = await runWaitCli(['--file', sc.stateFile, '--after-seq', String(paused.afterSeq), '--poll-ms', '20', '--timeout', '10']);
    assert.equal(secondWait.code, 0, `expected exit 0 after approval, got ${secondWait.code}: ${secondWait.stdout}`);
    const finalState = JSON.parse(secondWait.stdout);
    assert.equal(finalState.status, 'completed');
    assert.equal(finalState.tasks.filter((t) => t.status === 'completed').length, 2);
  } finally {
    await ctx.cleanup();
  }
});

test('#25 Phase 2: partial_error exits 0, hub.close() marks running batch server_exited (exit 1), and rules/AGENTS.md documents Run-Sets', async () => {
  // 1. partial_error (1 completed + 1 errored) -> batch status partial_error, waiter exits 0
  const { factory: partialFactory } = makeControlledFactory({
    onPrompt: async ({ text }) => {
      if (text.includes('FAIL_ME')) throw new Error('Simulated task failure');
      return 'All good';
    },
  });
  const ctx1 = await setupServer({ connectionFactory: partialFactory });
  try {
    const start = await ctx1.hub.startRunSet({
      tasks: [{ prompt: 'OK_TASK' }, { prompt: 'FAIL_ME' }],
      maxParallel: 2,
    });
    const out = await waitForTurnState({ file: start.stateFile, pollMs: 20, timeoutSec: 10 });
    assert.equal(out.code, 0, 'partial_error must exit 0');
    assert.equal(out.state.status, 'partial_error');
    assert.equal(out.state.tasks[0].status, 'completed');
    assert.equal(out.state.tasks[1].status, 'error');
    assert.match(out.state.tasks[1].error, /Simulated task failure/);
  } finally {
    await ctx1.cleanup();
  }

  // 2. hub.close() marks running batch server_exited on disk -> waiter exits 1
  let releaseGate;
  const gate = new Promise((r) => { releaseGate = r; });
  const { factory: holdFactory } = makeControlledFactory({
    onPrompt: async () => {
      await gate;
      return 'never reached';
    },
  });
  const ctx2 = await setupServer({ connectionFactory: holdFactory });
  try {
    const start = await ctx2.hub.startRunSet({
      tasks: [{ prompt: 'long running task' }],
    });
    assert.equal(start.status, 'running');
    await ctx2.hub.close();
    releaseGate();

    const disk = JSON.parse(readFileSync(start.stateFile, 'utf8'));
    assert.equal(disk.status, 'server_exited');
    assert.equal(disk.terminal, true);
    assert.equal(disk.tasks[0].status, 'server_exited');

    const waited = await waitForTurnState({ file: start.stateFile, pollMs: 20, timeoutSec: 5 });
    assert.equal(waited.code, 1);
    assert.equal(waited.state.status, 'server_exited');
  } finally {
    releaseGate?.();
    await ctx2.cleanup();
  }

  // 3. parseWaitArgs supports --file, --state-file, and --batch-file aliases
  assert.equal(parseWaitArgs(['--state-file', '/tmp/a.json']).file, path.resolve('/tmp/a.json'));
  assert.equal(parseWaitArgs(['--batch-file', '/tmp/b.json']).file, path.resolve('/tmp/b.json'));

  // 4. rules/AGENTS.md documents isolate: "worktree", acp_run_set, and acp_run_set_status
  const rules = readFileSync(path.resolve('rules/AGENTS.md'), 'utf8');
  assert.match(rules, /`isolate: "worktree"`/);
  assert.match(rules, /`acp_run_set`/);
  assert.match(rules, /`acp_run_set_status`/);
});
