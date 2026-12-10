import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { makeSlowBindEnv } from './helpers/slow-bind-env.mjs';

async function waitForEvent(ctx, afterSeq, match, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const polled = await ctx.hub.poll({ afterSeq, timeoutMs: 50, viewId: 'new-tab-85' });
    if (polled.events.some(match)) return true;
    await new Promise((r) => setTimeout(r, 30));
  }
  return false;
}

test('createSession with backgroundBind returns the new tab without waiting for session/new (#85)', async () => {
  const ctx = makeSlowBindEnv({ loadDelayMs: 450 });
  try {
    const seqBefore = ctx.eventBus.getSeq();
    const t0 = Date.now();
    const created = await ctx.hub.createSession({
      agentId: 'slow-agent',
      cwd: ctx.repo,
      mode: 'ask',
      focus: true,
      backgroundBind: true,
    });
    const elapsedMs = Date.now() - t0;

    assert.ok(elapsedMs < 200, `backgroundBind createSession must return immediately, took ${elapsedMs}ms`);
    assert.ok(created.session.sessionId);
    assert.equal(created.session.agentId, 'slow-agent');
    assert.ok(created.capabilities, 'returns cached capabilities so the composer can render');

    const sid = created.session.sessionId;
    const sawMeta = await waitForEvent(
      ctx,
      seqBefore,
      (e) => e.type === 'session/meta' && e.payload?.sessionId === sid,
    );
    assert.equal(sawMeta, true, 'background bind must emit session/meta when ready');
    assert.equal(ctx.stats.createCalls, 1, 'session/new runs exactly once');
    assert.ok(ctx.sessionStore.get(sid).acpSessionId, 'bound ACP session id is persisted');
  } finally {
    await ctx.cleanup();
  }
});

test('a bind requested while the background create bind is in flight reuses it (#85)', async () => {
  const ctx = makeSlowBindEnv({ loadDelayMs: 250 });
  try {
    const created = await ctx.hub.createSession({
      agentId: 'slow-agent',
      cwd: ctx.repo,
      mode: 'ask',
      backgroundBind: true,
    });
    // Simulates the user sending a prompt / reopening the tab before the bind settles.
    await ctx.hub.openSession(created.session.sessionId, { focus: true, backgroundBind: false });
    assert.equal(ctx.stats.createCalls, 1, 'must not open a second ACP session for the same tab');
  } finally {
    await ctx.cleanup();
  }
});

test('background create bind failure surfaces as agent/status error (#85)', async () => {
  const ctx = makeSlowBindEnv({ loadDelayMs: 100, failStart: true });
  try {
    const seqBefore = ctx.eventBus.getSeq();
    const created = await ctx.hub.createSession({
      agentId: 'slow-agent',
      cwd: ctx.repo,
      backgroundBind: true,
    });
    assert.ok(created.session.sessionId, 'the tab shell still exists');
    const sawError = await waitForEvent(
      ctx,
      seqBefore,
      (e) =>
        e.type === 'agent/status' &&
        e.payload?.agentId === 'slow-agent' &&
        e.payload?.state === 'error' &&
        /Auth expired/.test(String(e.payload?.error || '')),
    );
    assert.equal(sawError, true);
  } finally {
    await ctx.cleanup();
  }
});

test('acp_session_create defers the ACP bind and the + handler guards double clicks and stale opens (#85, #158)', () => {
  const serverSrc = readFileSync(path.resolve('src/server/mcp-server.mjs'), 'utf8');
  // #158: backgroundBind still returns instantly, but eagerly binding left permanent
  // blank sessions in the agent's store, so the MCP create path now defers the bind
  // to the first prompt instead.
  assert.match(serverSrc, /createSession\(\{[^}]*deferBind:\s*true[^}]*\}\)/);
  assert.doesNotMatch(serverSrc, /createSession\(\{[^}]*backgroundBind:\s*true[^}]*\}\)/);

  const appSrc = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  const body = appSrc.slice(
    appSrc.indexOf('const handleNewSession = async'),
    appSrc.indexOf('const handleDeleteSession = async'),
  );
  // #115: "+" no longer calls the server; it only opens a local draft tab, and an
  // in-flight tab open is still invalidated so it cannot overwrite the draft.
  assert.match(body, /\+\+selectSeqRef\.current|selectSeqRef\.current \+= 1/, 'invalidates an in-flight tab open');
  assert.doesNotMatch(body, /acp_session_create/, 'the + handler must not create a server session');
});
