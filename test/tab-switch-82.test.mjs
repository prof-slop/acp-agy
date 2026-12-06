import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { AcpConnection } from '../src/server/acp-connection.mjs';

function makeSlowBindEnv({ loadDelayMs = 450, failStart = false } = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-82-'));
  const repo = path.join(dataDir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [
        { id: 'slow-agent', name: 'Slow Agent', command: process.execPath, args: ['-e', 'process.exit(0)'] },
      ],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'slow-agent', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();

  const stats = { loadCalls: 0, createCalls: 0, ensureStartedCalls: 0 };
  const connectionFactory = (opts) => {
    const sessionMeta = new Map();
    let seq = 0;
    let state = 'idle';
    let lastError = null;
    return {
      sessionMeta,
      getStatus: () => ({ agentId: opts.agent.id, state, pid: 1234, lastError }),
      getCapabilities: () => ({ loadSession: true, sessionCapabilities: {} }),
      ensureStarted: async () => {
        stats.ensureStartedCalls += 1;
        if (failStart) {
          await new Promise((r) => setTimeout(r, loadDelayMs));
          state = 'error';
          lastError = 'Auth expired on background bind';
          throw new Error(lastError);
        }
        state = 'ready';
        return { agentInfo: { name: 'Slow Agent' }, agentCapabilities: { loadSession: true } };
      },
      createSession: async ({ modelId } = {}) => {
        stats.createCalls += 1;
        await new Promise((r) => setTimeout(r, loadDelayMs));
        if (failStart) {
          state = 'error';
          lastError = 'Auth expired on background bind';
          throw new Error(lastError);
        }
        state = 'ready';
        const acpSessionId = `acp_slow_${++seq}`;
        const meta = {
          currentModeId: 'ask',
          currentModelId: modelId || 'm1',
          models: [{ id: 'm1', name: 'M1' }],
          modes: [{ id: 'ask', name: 'Ask' }],
          configOptions: [],
          effort: null,
        };
        sessionMeta.set(acpSessionId, meta);
        return { acpSessionId, ...meta };
      },
      loadSession: async ({ acpSessionId }) => {
        stats.loadCalls += 1;
        await new Promise((r) => setTimeout(r, loadDelayMs));
        state = 'ready';
        const meta = {
          currentModeId: 'ask',
          currentModelId: 'm1',
          models: [{ id: 'm1', name: 'M1' }],
          modes: [{ id: 'ask', name: 'Ask' }],
          configOptions: [],
          effort: null,
        };
        sessionMeta.set(acpSessionId, meta);
        return { acpSessionId, ...meta };
      },
      setMode: async () => ({ ok: true }),
      setModel: async () => ({ ok: true }),
      setConfigOption: async () => ({ configOptions: [] }),
      sendPrompt: async () => ({ stopReason: 'end_turn' }),
      close: () => {},
    };
  };

  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory,
  });

  return {
    dataDir,
    repo,
    sessionStore,
    eventBus,
    hub,
    stats,
    cleanup: async () => {
      await hub.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('openSession with backgroundBind returns persisted transcript immediately without blocking on slow session/load (#82)', async () => {
  const ctx = makeSlowBindEnv({ loadDelayMs: 450 });
  try {
    const sess = ctx.sessionStore.create({
      agentId: 'slow-agent',
      cwd: ctx.repo,
      title: 'Saved tab',
      acpSessionId: 'acp_existing_1',
      modelId: 'm1',
      modeId: 'ask',
    });
    ctx.sessionStore.appendItem(sess.sessionId, {
      id: 'u1',
      kind: 'user',
      text: 'saved prompt',
      ts: Date.now(),
    });

    const seqBefore = ctx.eventBus.getSeq();
    const t0 = Date.now();
    const opened = await ctx.hub.openSession(sess.sessionId, { focus: true, backgroundBind: true });
    const elapsedMs = Date.now() - t0;

    assert.ok(elapsedMs < 200, `backgroundBind openSession must return immediately, took ${elapsedMs}ms`);
    assert.equal(opened.session.sessionId, sess.sessionId);
    assert.equal(opened.transcript.length, 1);
    assert.equal(opened.transcript[0].text, 'saved prompt');

    // Wait for background bind to finish and emit session/meta.
    const deadline = Date.now() + 2000;
    let sawMeta = false;
    while (Date.now() < deadline) {
      const polled = await ctx.hub.poll({ afterSeq: seqBefore, timeoutMs: 50, viewId: 'bg-bind' });
      if (polled.events.some((e) => e.type === 'session/meta' && e.payload?.sessionId === sess.sessionId)) {
        sawMeta = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(sawMeta, true, 'background bind must emit session/meta when ready');
    assert.equal(ctx.stats.loadCalls, 1, 'loadSession must run once');
  } finally {
    await ctx.cleanup();
  }
});

test('concurrent openSession calls deduplicate in-flight ensureAcpSessionBound per session (#82)', async () => {
  const ctx = makeSlowBindEnv({ loadDelayMs: 250 });
  try {
    const sess = ctx.sessionStore.create({
      agentId: 'slow-agent',
      cwd: ctx.repo,
      title: 'Concurrent tab',
      acpSessionId: 'acp_existing_2',
      modelId: 'm1',
      modeId: 'ask',
    });

    const [a, b, c] = await Promise.all([
      ctx.hub.openSession(sess.sessionId, { focus: true, backgroundBind: true }),
      ctx.hub.openSession(sess.sessionId, { focus: true, backgroundBind: true }),
      ctx.hub.openSession(sess.sessionId, { focus: true, backgroundBind: false }),
    ]);

    assert.equal(a.session.sessionId, sess.sessionId);
    assert.equal(b.session.sessionId, sess.sessionId);
    assert.equal(c.session.sessionId, sess.sessionId);
    assert.equal(ctx.stats.loadCalls, 1, 'duplicate concurrent binds must collapse into a single loadSession call');
    assert.equal(ctx.stats.createCalls, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('backgroundBind failure emits agent/status error event without blocking openSession (#82)', async () => {
  const ctx = makeSlowBindEnv({ loadDelayMs: 120, failStart: true });
  try {
    const sess = ctx.sessionStore.create({
      agentId: 'slow-agent',
      cwd: ctx.repo,
      title: 'Failing tab',
      acpSessionId: 'acp_existing_3',
    });

    const seqBefore = ctx.eventBus.getSeq();
    const t0 = Date.now();
    const opened = await ctx.hub.openSession(sess.sessionId, { focus: true, backgroundBind: true });
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs < 100, `must return immediately even if agent fails to start (${elapsedMs}ms)`);
    assert.equal(opened.session.sessionId, sess.sessionId);

    const deadline = Date.now() + 1500;
    let sawError = false;
    while (Date.now() < deadline) {
      const polled = await ctx.hub.poll({ afterSeq: seqBefore, timeoutMs: 50, viewId: 'bg-err' });
      if (
        polled.events.some(
          (e) =>
            e.type === 'agent/status' &&
            e.payload?.agentId === 'slow-agent' &&
            e.payload?.state === 'error' &&
            /Auth expired/.test(String(e.payload?.error || '')),
        )
      ) {
        sawError = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal(sawError, true, 'background bind failure must surface via agent/status error event');
  } finally {
    await ctx.cleanup();
  }
});

test('AcpConnection.loadSession rejects cleanly when loadTimeoutMs expires (#82)', async () => {
  const conn = new AcpConnection({
    agent: { id: 'hang-agent', name: 'Hang Agent' },
    eventBus: createEventBus(),
    loadTimeoutMs: 60,
  });
  conn.state = 'ready';
  conn.agentCapabilities = { loadSession: true };
  conn.ensureStarted = async () => ({ agentInfo: { name: 'Hang Agent' }, agentCapabilities: { loadSession: true } });
  conn.conn = {
    agent: {
      request: () => new Promise(() => {}), // hangs forever
    },
  };

  await assert.rejects(
    () => conn.loadSession({ acpSessionId: 'acp_hang', cwd: process.cwd(), localSessionId: 's_hang' }),
    /timeout/i,
  );
});

test('mcp-server acp_session_open uses backgroundBind and App.tsx switches optimistically with sequence guard (#82)', () => {
  const serverSrc = readFileSync(path.resolve('src/server/mcp-server.mjs'), 'utf8');
  assert.match(serverSrc, /openSession\(args\.sessionId,\s*\{\s*focus:\s*true,\s*backgroundBind:\s*true\s*\}\)/);

  const appSrc = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(appSrc, /selectSeqRef/);
  const selectBody = appSrc.slice(
    appSrc.indexOf('const handleSelectSession = async'),
    appSrc.indexOf('const handleNewSession = async'),
  );
  // Optimistic setActiveSession must occur before awaiting acp_session_open.
  const openPos = selectBody.indexOf("callTool<any>('acp_session_open'");
  const optimisticPos = selectBody.indexOf('setActiveSession(');
  assert.ok(openPos > 0 && optimisticPos > 0 && optimisticPos < openPos, 'handleSelectSession must update activeSession optimistically before awaiting acp_session_open');
  assert.match(selectBody, /selectSeqRef\.current/, 'handleSelectSession must discard stale out-of-order responses');
});
