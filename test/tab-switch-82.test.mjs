import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createEventBus } from '../src/server/event-bus.mjs';
import { AcpConnection } from '../src/server/acp-connection.mjs';
import { makeSlowBindEnv } from './helpers/slow-bind-env.mjs';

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
  assert.match(serverSrc, /openSession\(args\.sessionId,\s*\{\s*focus:\s*true,\s*backgroundBind:\s*true(?:,\s*callerConversationId)?\s*\}\)/);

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

test('AcpConnection.withTimeout keeps the event loop alive until it fires and clears its timer on settle (#198)', async () => {
  const conn = new AcpConnection({ agent: { id: 'timer-agent', name: 'Timer Agent' }, eventBus: createEventBus() });

  // A hanging promise with no other handles: the timeout timer itself must
  // hold the loop open, otherwise Node cancels the test before it rejects.
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const timers = [];
  const cleared = new Set();
  globalThis.setTimeout = (...args) => {
    const t = realSetTimeout(...args);
    timers.push(t);
    return t;
  };
  globalThis.clearTimeout = (t) => {
    cleared.add(t);
    return realClearTimeout(t);
  };
  try {
    const hung = conn.withTimeout(new Promise(() => {}), 40, 'hang');
    const settled = conn.withTimeout(Promise.resolve('ok'), 60_000, 'fast');
    assert.equal(timers.length, 2);
    assert.equal(timers[0].hasRef(), true, 'withTimeout timer must stay ref\'d so the loop waits for it');

    await assert.rejects(hung, /hang timeout \(40ms\)/);
    assert.equal(await settled, 'ok');
    assert.ok(cleared.has(timers[1]), 'timer must be cleared once the wrapped promise settles');
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
});
