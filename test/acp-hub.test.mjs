import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';

// Scripted ACP connection used by the #42 post-turn / session-load replay tests.
// `emitRef.current` is the push function for the most recent `sendPrompt`, so a test can
// deliver unsolicited `session/update` notifications after the prompt RPC has resolved.
function makeScriptedMockAgent({ replayOnLoad = false, titleOnLoad = null, usageOnLoad = null } = {}) {
  const emitRef = { current: null };
  let seq = 1;
  const meta = () => ({
    currentModeId: 'default',
    currentModelId: 'mock-sonnet',
    modes: [{ id: 'default', name: 'Ask' }],
    models: [{ id: 'mock-sonnet', name: 'Mock Sonnet' }],
    configOptions: [],
  });
  const factory = (opts) => {
    const acpToLocal = new Map();
    const connection = {
      sessionMeta: new Map(),
      acpToLocalSession: acpToLocal,
      getStatus: () => ({ agentId: opts.agent.id, state: 'ready', pid: 1234, lastError: null }),
      getCapabilities: () => ({ loadSession: true, sessionCapabilities: {} }),
      ensureStarted: async () => ({ agentInfo: { name: 'Mock' }, agentCapabilities: { loadSession: true } }),
      createSession: async ({ localSessionId } = {}) => {
        const acpSessionId = `acp_${seq++}`;
        if (localSessionId) acpToLocal.set(acpSessionId, localSessionId);
        connection.sessionMeta.set(acpSessionId, meta());
        return { acpSessionId, ...meta() };
      },
      loadSession: async ({ acpSessionId, localSessionId } = {}) => {
        if (localSessionId) acpToLocal.set(acpSessionId, localSessionId);
        connection.sessionMeta.set(acpSessionId, meta());
        if (titleOnLoad) {
          // A title replayed while `session/load` is in flight is historical (#71).
          const push = (update) => opts.onSessionUpdate({ acpSessionId, localSessionId, agentId: opts.agent.id, update });
          push({ sessionUpdate: 'session_info_update', title: titleOnLoad });
        }
        if (usageOnLoad) {
          // Stale usage replayed while `session/load` is in flight is historical (#76).
          const push = (update) => opts.onSessionUpdate({ acpSessionId, localSessionId, agentId: opts.agent.id, update });
          push(usageOnLoad);
        }
        if (replayOnLoad) {
          const push = (update) => opts.onSessionUpdate({ acpSessionId, localSessionId, agentId: opts.agent.id, update });
          push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Replayed load thought' } });
          push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Replayed load answer' } });
          push({
            sessionUpdate: 'tool_call',
            toolCallId: 'tc_load_replay',
            title: 'Replayed load tool',
            kind: 'read',
            status: 'completed',
          });
          await new Promise((r) => setTimeout(r, 20));
        }
        return { acpSessionId, ...meta() };
      },
      setMode: async () => ({ ok: true }),
      setModel: async () => ({ ok: true }),
      sendPrompt: async ({ acpSessionId }) => {
        const localSessionId = acpToLocal.get(acpSessionId);
        const push = (update) => opts.onSessionUpdate({ acpSessionId, localSessionId, agentId: opts.agent.id, update });
        emitRef.current = push;
        push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Interim thought' } });
        push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Interim answer' } });
        return { stopReason: 'end_turn' };
      },
      close: () => {},
    };
    return connection;
  };
  return { factory, emitRef };
}

function makeScriptedEnv({ replayOnLoad = false, backgroundIdleMs, titleOnLoad, usageOnLoad } = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-scripted-'));
  const repo = path.join(dataDir, 'repo');
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const scripted = makeScriptedMockAgent({ replayOnLoad, titleOnLoad, usageOnLoad });
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory: scripted.factory,
    ...(backgroundIdleMs !== undefined ? { backgroundIdleMs } : {}),
  });
  return {
    dataDir,
    repo,
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    hub,
    emitRef: scripted.emitRef,
    connectionFactory: scripted.factory,
  };
}

function makeTestEnv() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-hub-'));
  const repoA = path.join(dataDir, 'repo-a');
  const repoB = path.join(dataDir, 'repo-b');
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [
        { id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] },
        { id: 'mock-b', name: 'Mock B', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] },
      ],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repoA);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus });
  return {
    dataDir,
    repoA,
    repoB,
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    hub,
    cleanup: () => {
      hub.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('delegatePrompt continues an explicit idle session (not the focused tab) and never mutates prefs on overrides', async () => {
  const ctx = makeTestEnv();
  try {
    const { session } = await ctx.hub.createSession({ agentId: 'mock-a', cwd: ctx.repoA, focus: true });
    // #179: without a sessionId a delegation never reuses the user's focused tab.
    const fresh = await ctx.hub.delegatePrompt({ prompt: 'fresh delegation', waitSec: 5 });
    assert.notEqual(fresh.sessionId, session.sessionId);
    const res1 = await ctx.hub.delegatePrompt({ prompt: 'review server', sessionId: session.sessionId, waitSec: 5 });
    assert.equal(res1.status, 'completed');
    assert.equal(res1.sessionId, session.sessionId);
    assert.match(res1.responseText, /review server/);

    // Scoped overrides must NOT overwrite prefs.json
    const res2 = await ctx.hub.delegatePrompt({
      prompt: 'second opinion',
      agent: 'mock-b',
      mode: 'auto',
      cwd: ctx.repoB,
      waitSec: 5,
    });
    assert.equal(res2.status, 'completed');
    assert.notEqual(res2.sessionId, session.sessionId);
    assert.equal(ctx.prefsStore.load().agent, 'mock-a');
    assert.equal(ctx.prefsStore.load().mode, 'ask');
    assert.equal(ctx.workspaceStore.getActiveState().pinned, false);
  } finally {
    ctx.cleanup();
  }
});

test('sendUserPrompt keeps prefs.agent aligned with the user session while delegatePrompt overrides stay non-mutating (#54)', async () => {
  const ctx = makeTestEnv();
  try {
    const { session } = await ctx.hub.createSession({ agentId: 'mock-b', cwd: ctx.repoA, focus: true });
    assert.equal(ctx.prefsStore.load().agent, 'mock-a', 'createSession must not mutate prefs without persistPrefs');

    const { sessionId } = await ctx.hub.sendUserPrompt({ sessionId: session.sessionId, text: 'user picks mock-b' });
    assert.equal(ctx.prefsStore.load().agent, 'mock-b', 'user-initiated prompt must persist the active agent');
    await ctx.hub.waitForTurn({ sessionId, waitSec: 5 });

    // #28 contract: acp_delegate scoped overrides must still never mutate prefs.
    const delegated = await ctx.hub.delegatePrompt({
      prompt: 'delegate as mock-a',
      agent: 'mock-a',
      newSession: true,
      waitSec: 5,
    });
    assert.equal(delegated.status, 'completed');
    assert.equal(ctx.prefsStore.load().agent, 'mock-b', 'delegatePrompt must not persist agent overrides');
  } finally {
    ctx.cleanup();
  }
});

test('delegatePrompt auto-forks when focused session is busy and rejects explicit pinned busy session', async () => {
  const ctx = makeTestEnv();
  try {
    const { session } = await ctx.hub.createSession({ agentId: 'mock-a', cwd: ctx.repoA, focus: true });
    const slowTurn = ctx.hub.sendUserPrompt({ sessionId: session.sessionId, text: '[slow:1500]' });
    await slowTurn;

    const forked = await ctx.hub.delegatePrompt({ prompt: 'parallel check', waitSec: 5 });
    assert.equal(forked.status, 'completed');
    assert.notEqual(forked.sessionId, session.sessionId);

    const busyErr = await ctx.hub.delegatePrompt({
      prompt: 'collide',
      sessionId: session.sessionId,
      waitSec: 2,
    });
    assert.equal(busyErr.status, 'error');
    assert.match(busyErr.error, /busy/i);

    await ctx.hub.cancelTurn(session.sessionId);
  } finally {
    ctx.cleanup();
  }
});

test('delegatePrompt fails fast with needs_permission in Ask mode when no UI poller is active', async () => {
  const ctx = makeTestEnv();
  try {
    const started = Date.now();
    const res = await ctx.hub.delegatePrompt({ prompt: '[ask]', waitSec: 10 });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 'needs_permission');
    assert.ok(elapsed < 3000, `Expected fast fail, took ${elapsed}ms`);
  } finally {
    ctx.cleanup();
  }
});

test('delegatePrompt returns running after bounded waitSec and waitForTurn finishes with progress updates', async () => {
  const ctx = makeTestEnv();
  try {
    const progressEvents = [];
    const first = await ctx.hub.delegatePrompt({
      prompt: '[slow:1200]',
      waitSec: 0.25,
      onProgress: (p) => progressEvents.push(p),
    });
    assert.equal(first.status, 'running');
    assert.ok(first.sessionId);
    assert.ok(first.turnId);
    const waitInfo = ctx.hub.getTurnWaitInfo(first.sessionId, first.turnId);
    assert.ok(waitInfo.stateFile.startsWith(path.join(ctx.dataDir, 'turns')));
    assert.equal(waitInfo.seq, 1);

    const final = await ctx.hub.waitForTurn({
      sessionId: first.sessionId,
      turnId: first.turnId,
      waitSec: 5,
      onProgress: (p) => progressEvents.push(p),
    });
    assert.equal(final.status, 'completed');
    assert.match(final.responseText, /chunk-0/);
    assert.ok(progressEvents.length > 0);
    // Streaming chunks must emit lightweight session/delta events instead of cumulative full-text session/item snapshots
    const polledAll = await ctx.hub.poll({ afterSeq: 0, timeoutMs: 60, viewId: 'delta-check' });
    const deltas = polledAll.events.filter((e) => e.type === 'session/delta' && e.payload.kind === 'assistant');
    assert.ok(deltas.length >= 2, 'Expected session/delta events during multi-chunk stream');
    assert.ok(deltas.every((e) => typeof e.payload.delta === 'string' && e.payload.delta.length < 30));
    // #135: deltas carry the turn's model so the live label matches the final one.
    assert.ok(final.model, 'the mock turn reports a model');
    assert.ok(deltas.every((e) => e.payload.modelId === final.model), 'assistant deltas must carry the turn model');
  } finally {
    ctx.cleanup();
  }
});

test('headless-blocked needs_permission writes a terminal journal state and getTurnWaitInfo returns null (#69)', async () => {
  const ctx = makeTestEnv();
  try {
    const res = await ctx.hub.delegatePrompt({ prompt: '[ask]', waitSec: 10 });
    assert.equal(res.status, 'needs_permission');
    assert.match(res.error, /ACP pane/);
    // The turn already ended: no live waiter info may be handed out for it.
    assert.equal(ctx.hub.getTurnWaitInfo(res.sessionId, res.turnId), null);
    // The journal state is terminal so a later markServerExited() cannot overwrite it.
    const turnsDir = path.join(ctx.dataDir, 'turns');
    const instanceDir = readdirSync(turnsDir).find((name) => name.startsWith(`${process.pid}-`));
    const state = JSON.parse(readFileSync(path.join(turnsDir, instanceDir, `${res.turnId}.json`), 'utf8'));
    assert.equal(state.status, 'needs_permission');
    assert.equal(state.terminal, true);
    assert.equal(state.result.status, 'needs_permission');
  } finally { ctx.cleanup(); }
});

test('turn journal records permission block, resume sequence, and terminal completion', async () => {
  const ctx = makeTestEnv();
  try {
    ctx.eventBus.markPollerSeen('journal-test');
    const started = await ctx.hub.delegatePrompt({ prompt: '[ask]', waitSec: 0 });
    let permission;
    for (let i = 0; i < 40 && !permission; i += 1) {
      permission = ctx.eventBus.listPendingPermissions()[0];
      if (!permission) await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(permission);
    const waitInfo = ctx.hub.getTurnWaitInfo(started.sessionId, started.turnId);
    assert.ok(waitInfo.stateFile.startsWith(path.join(ctx.dataDir, 'turns')));
    assert.match(waitInfo.waitCmd, new RegExp(`--after-seq ${waitInfo.seq}`));
    const file = waitInfo.stateFile;
    let state = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(state.status, 'needs_permission');
    assert.equal(state.permission.id, permission.permissionId);
    ctx.eventBus.respondPermission(permission.permissionId, { outcome: 'selected', optionId: 'allow_once' });
    for (let i = 0; i < 40; i += 1) {
      state = JSON.parse(readFileSync(file, 'utf8'));
      if (state.status === 'completed') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(state.status, 'completed');
    assert.ok(state.seq >= 4);
  } finally { ctx.cleanup(); }
});

test('thought duration stops at a permission request, not when the user answers (#134)', async () => {
  const ctx = makeTestEnv();
  try {
    ctx.eventBus.markPollerSeen('thought-perm');
    const { session } = await ctx.hub.createSession({ agentId: 'mock-a', cwd: ctx.repoA, focus: true });
    await ctx.hub.sendUserPrompt({ sessionId: session.sessionId, text: '[ask]' });
    let permission;
    for (let i = 0; i < 100 && !permission; i += 1) {
      permission = ctx.eventBus.listPendingPermissions()[0];
      if (!permission) await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(permission, 'mock agent must request permission');
    await new Promise((r) => setTimeout(r, 600)); // the user takes a while to decide
    ctx.eventBus.respondPermission(permission.permissionId, { outcome: 'selected', optionId: 'allow_once' });
    await ctx.hub.waitForTurn({ sessionId: session.sessionId, waitSec: 5 });

    const thought = ctx.sessionStore.readTranscript(session.sessionId).find((i) => i.kind === 'thought');
    assert.ok(thought, 'the turn must record a thought');
    assert.equal(thought.streaming, false);
    assert.ok(thought.durationMs < 400, `thought must not count approval wait (got ${thought.durationMs}ms)`);
  } finally { ctx.cleanup(); }
});

test('poll detects active-workspace.json changes and emits workspace/changed unless pinned', async () => {
  const ctx = makeTestEnv();
  try {
    const initial = await ctx.hub.poll({ afterSeq: 0, timeoutMs: 60, viewId: 'v1' });
    writeFileSync(
      path.join(ctx.dataDir, 'active-workspace.json'),
      JSON.stringify({ cwd: ctx.repoB, workspacePaths: [ctx.repoB], conversationId: 'conv-2', updatedAt: Date.now(), recentWorkspaces: [ctx.repoB] }),
    );
    const next = await ctx.hub.poll({ afterSeq: initial.seq, timeoutMs: 200, viewId: 'v1' });
    assert.ok(next.events.some((e) => e.type === 'workspace/changed' && e.payload.cwd === ctx.repoB));
  } finally {
    ctx.cleanup();
  }
});

test('workspace/changed reports cwdChanged and conversationChanged for same-project switches and overrides (#55)', async () => {
  const ctx = makeTestEnv();
  const writeActive = (cwd, conversationId) =>
    writeFileSync(
      path.join(ctx.dataDir, 'active-workspace.json'),
      JSON.stringify({
        cwd,
        workspacePaths: [cwd],
        conversationId,
        updatedAt: Date.now(),
        recentWorkspaces: [cwd],
      }),
    );
  try {
    const initial = await ctx.hub.poll({ afterSeq: 0, timeoutMs: 40, viewId: 'v55' });

    // Establish a baseline observation for repoA.
    writeActive(ctx.repoA, 'conv-55a');
    const baseline = await ctx.hub.poll({ afterSeq: initial.seq, timeoutMs: 200, viewId: 'v55' });
    assert.ok(baseline.events.some((e) => e.type === 'workspace/changed'));

    // Same project, different Antigravity conversation: cwd did not change.
    writeActive(ctx.repoA, 'conv-55b');
    const sameProject = await ctx.hub.poll({ afterSeq: baseline.seq, timeoutMs: 200, viewId: 'v55' });
    const sameEvt = sameProject.events.find((e) => e.type === 'workspace/changed');
    assert.ok(sameEvt, 'same-project conversation switch must still emit workspace/changed');
    assert.equal(sameEvt.payload.cwdChanged, false);
    assert.equal(sameEvt.payload.conversationChanged, true);

    // Cross-project switch: cwd changed as well.
    writeActive(ctx.repoB, 'conv-55c');
    const crossProject = await ctx.hub.poll({ afterSeq: sameProject.seq, timeoutMs: 200, viewId: 'v55' });
    const crossEvt = crossProject.events.find((e) => e.type === 'workspace/changed');
    assert.ok(crossEvt);
    assert.equal(crossEvt.payload.cwdChanged, true);
    assert.equal(crossEvt.payload.conversationChanged, true);

    // setWorkspaceOverride must include the same booleans.
    const sameSeq = ctx.eventBus.getSeq();
    ctx.hub.setWorkspaceOverride({ cwd: ctx.repoB });
    const overrideSame = await ctx.hub.poll({ afterSeq: sameSeq, timeoutMs: 100, viewId: 'v55-override' });
    const overrideSameEvt = overrideSame.events.find((e) => e.type === 'workspace/changed');
    assert.ok(overrideSameEvt);
    assert.equal(overrideSameEvt.payload.cwdChanged, false, 'same cwd override reports cwdChanged: false');

    const crossSeq = ctx.eventBus.getSeq();
    ctx.hub.setWorkspaceOverride({ cwd: ctx.repoA });
    const overrideCross = await ctx.hub.poll({ afterSeq: crossSeq, timeoutMs: 100, viewId: 'v55-override' });
    const overrideCrossEvt = overrideCross.events.find((e) => e.type === 'workspace/changed');
    assert.ok(overrideCrossEvt);
    assert.equal(overrideCrossEvt.payload.cwdChanged, true, 'cross-cwd override reports cwdChanged: true');
    assert.equal(typeof overrideCrossEvt.payload.conversationChanged, 'boolean');
  } finally {
    ctx.cleanup();
  }
});

test('configureSession persists mode globally across restarts and openSession restores transcript', async () => {
  const ctx = makeTestEnv();
  try {
    const { session } = await ctx.hub.createSession({ agentId: 'mock-a', cwd: ctx.repoA, focus: true });
    await ctx.hub.configureSession({ sessionId: session.sessionId, mode: 'auto', modelId: 'mock-opus' });
    const res = await ctx.hub.delegatePrompt({ prompt: 'remember this', sessionId: session.sessionId, waitSec: 5 });
    assert.equal(res.status, 'completed');

    ctx.hub.close();

    // Fresh hub simulates server restart
    const prefs2 = createPrefsStore(ctx.dataDir);
    assert.equal(prefs2.load().mode, 'auto');
    const ws2 = createWorkspaceStore(ctx.dataDir, prefs2, ctx.repoA);
    const sessions2 = createSessionStore(ctx.dataDir);
    const reg2 = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: ctx.dataDir });
    const bus2 = createEventBus();
    const hub2 = createAcpHub({ prefsStore: prefs2, workspaceStore: ws2, sessionStore: sessions2, agentRegistry: reg2, eventBus: bus2 });
    try {
      const opened = await hub2.openSession(session.sessionId, { focus: true });
      assert.ok(opened.transcript.some((item) => item.kind === 'user' && item.text.includes('remember this')));
      assert.ok(opened.transcript.some((item) => item.kind === 'assistant' && item.text.includes('remember this')));
      // Critical #2: session/load replay must NOT duplicate historical tool_call items
      const countAfterFirstOpen = opened.transcript.length;
      assert.equal(opened.transcript.filter((i) => i.toolCallId === 'tc_hist_1').length, 0);
      const openedAgain = await hub2.openSession(session.sessionId, { focus: true });
      assert.equal(openedAgain.transcript.length, countAfterFirstOpen);
    } finally {
      hub2.close();
    }
  } finally {
    rmSync(ctx.dataDir, { recursive: true, force: true });
  }
});

test('hub finalizes streaming on crash, updates focusedSessionId on workspace change, emits session/updated, caps readSession, and isolates overridden cwd/model', async () => {
  const ctx = makeTestEnv();
  const { mkdirSync } = await import('node:fs');
  mkdirSync(ctx.repoA, { recursive: true });
  mkdirSync(ctx.repoB, { recursive: true });
  try {
    // 1. Mid-turn crash must not leave any transcript item stuck in streaming: true and must invalidate agentMetaCache (#3)
    await ctx.hub.probeAgent('mock-a', ctx.repoA);
    assert.ok(ctx.hub.bootstrap().agents.find((a) => a.id === 'mock-a').capabilities, 'Expected cached capabilities after probe');
    const crashRes = await ctx.hub.delegatePrompt({ prompt: '[crash]', cwd: ctx.repoA, waitSec: 5 });
    assert.equal(crashRes.status, 'error');
    const crashItems = ctx.sessionStore.readTranscript(crashRes.sessionId);
    assert.equal(crashItems.some((i) => i.streaming === true), false, 'No item should stay streaming: true after crash');
    assert.equal(ctx.hub.bootstrap().agents.find((a) => a.id === 'mock-a').capabilities, null, 'agentMetaCache must be invalidated on child exit');

    // 2. First prompt updates session title and emits session/updated
    const { session: sA } = await ctx.hub.createSession({ agentId: 'mock-a', cwd: ctx.repoA, modelId: 'mock-sonnet', focus: true });
    const seqBefore = ctx.eventBus.getSeq();
    await ctx.hub.delegatePrompt({ prompt: 'Title should sync', sessionId: sA.sessionId, model: 'mock-opus', waitSec: 5 });
    const evts = (await ctx.hub.poll({ afterSeq: seqBefore, timeoutMs: 60, viewId: 'v1' })).events;
    assert.ok(evts.some((e) => e.type === 'session/updated' && e.payload.session?.title === 'Title should sync'));

    // 3. #128: a delegated model override on an explicitly targeted, already-bound session is
    // recorded on that session (so the side-pane Model pill shows the real provider model) and
    // the follow-up user turn continues on it — but saved global prefs are never mutated (#28).
    assert.ok(evts.some((e) => e.type === 'session/updated' && e.payload.session?.modelId === 'mock-opus'));
    assert.ok(evts.some((e) => e.type === 'session/meta' && e.payload.sessionId === sA.sessionId && e.payload.currentModelId === 'mock-opus'));
    const { sessionId: userSid } = await ctx.hub.sendUserPrompt({ sessionId: sA.sessionId, text: 'follow up' });
    await ctx.hub.waitForTurn({ sessionId: userSid, waitSec: 5 });
    assert.equal(ctx.sessionStore.get(sA.sessionId).modelId, 'mock-opus');
    assert.equal(ctx.hub.getRuntimeModelForTest(sA.sessionId), 'mock-opus');
    assert.equal(ctx.prefsStore.load().modelsByAgent['mock-a'], undefined, 'prefs.json must not be mutated (#28)');

    // 4. Overridden cwd delegation must NOT allow writing into active Antigravity workspace repoA
    const leakPath = path.join(ctx.repoA, 'leaked.txt');
    const leakRes = await ctx.hub.delegatePrompt({
      prompt: `[write:${leakPath}]`,
      cwd: ctx.repoB,
      mode: 'auto',
      waitSec: 5,
    });
    assert.notEqual(leakRes.status, 'completed', 'Write into repoA from repoB delegation must be blocked/escalated');

    // 5. readSession caps huge tool outputs well below 1 MiB
    ctx.sessionStore.appendItem(sA.sessionId, {
      id: 'huge_tool',
      kind: 'tool',
      title: 'Huge output',
      status: 'completed',
      output: 'A'.repeat(600_000),
      diff: 'B'.repeat(600_000),
    });
    const readOut = ctx.hub.readSession({ sessionId: sA.sessionId });
    assert.ok(JSON.stringify(readOut).length < 200_000, 'readSession payload must stay well under 1 MiB');

    // 6. Switching workspace via active-workspace.json resets stale focusedSessionId
    writeFileSync(
      path.join(ctx.dataDir, 'active-workspace.json'),
      JSON.stringify({ cwd: ctx.repoB, workspacePaths: [ctx.repoB], conversationId: 'conv-b', updatedAt: Date.now(), recentWorkspaces: [ctx.repoB] }),
    );
    await ctx.hub.poll({ afterSeq: ctx.eventBus.getSeq(), timeoutMs: 60, viewId: 'v1' });
    ctx.hub.bootstrap();
    const readAfterSwitch = ctx.hub.readSession({});
    assert.notEqual(readAfterSwitch.session?.sessionId, sA.sessionId, 'readSession() must not return old repoA session after workspace switch');
  } finally {
    ctx.cleanup();
  }
});

test('probeAgent closes temporary ACP probe sessions instead of leaking them (#4)', async () => {
  const closedSessions = [];
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-probe-close-'));
  const repoA = path.join(dataDir, 'repo-a');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(repoA, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs'), '--caps=close'] }],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repoA);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const { AcpConnection } = await import('../src/server/acp-connection.mjs');

  let activeConn = null;
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory: (opts) => {
      const conn = new AcpConnection(opts);
      activeConn = conn;
      const origClose = conn.closeSession?.bind(conn);
      conn.closeSession = async (sid) => {
        closedSessions.push(sid);
        if (origClose) return origClose(sid);
      };
      return conn;
    },
  });

  try {
    const probed = await hub.probeAgent('mock-a', repoA);
    assert.equal(probed.status, 'available');
    assert.ok(probed.models.length >= 2);
    assert.equal(closedSessions.length, 1, 'Expected probeAgent to close its temporary probe session');
    assert.equal(activeConn.sessionMeta.size, 0, 'Temporary probe session metadata should be cleaned up');
  } finally {
    hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('probeAgent deletes temporary probe session when agent advertises sessionCapabilities.delete (#119)', async () => {
  const deletedSessions = [];
  const closedSessions = [];
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-probe-del-'));
  const repoA = path.join(dataDir, 'repo-a');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(repoA, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repoA);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const { AcpConnection } = await import('../src/server/acp-connection.mjs');

  let activeConn = null;
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory: (opts) => {
      const conn = new AcpConnection(opts);
      activeConn = conn;
      const origDelete = conn.deleteSession.bind(conn);
      conn.deleteSession = async (sid) => {
        deletedSessions.push(sid);
        return origDelete(sid);
      };
      const origClose = conn.closeSession.bind(conn);
      conn.closeSession = async (sid) => {
        closedSessions.push(sid);
        return origClose(sid);
      };
      return conn;
    },
  });

  try {
    const probed = await hub.probeAgent('mock-a', repoA);
    assert.equal(probed.status, 'available');
    assert.ok(probed.models.length >= 2);
    assert.equal(deletedSessions.length, 1, 'Expected probeAgent to delete its temporary probe session');
    assert.equal(closedSessions.length, 0, 'Expected probeAgent not to call session/close when session/delete succeeds');
    assert.equal(activeConn.sessionMeta.size, 0, 'Temporary probe session metadata should be cleaned up');
  } finally {
    hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('probeAgent falls back to session/close when sessionCapabilities.delete is not advertised (#119)', async () => {
  const deletedSessions = [];
  const closedSessions = [];
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-probe-close-only-'));
  const repoA = path.join(dataDir, 'repo-a');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(repoA, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs'), '--caps=close'] }],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repoA);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const { AcpConnection } = await import('../src/server/acp-connection.mjs');

  let activeConn = null;
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory: (opts) => {
      const conn = new AcpConnection(opts);
      activeConn = conn;
      const origDelete = conn.deleteSession.bind(conn);
      conn.deleteSession = async (sid) => {
        deletedSessions.push(sid);
        return origDelete(sid);
      };
      const origClose = conn.closeSession.bind(conn);
      conn.closeSession = async (sid) => {
        closedSessions.push(sid);
        return origClose(sid);
      };
      return conn;
    },
  });

  try {
    const probed = await hub.probeAgent('mock-a', repoA);
    assert.equal(probed.status, 'available');
    assert.equal(deletedSessions.length, 0, 'Expected probeAgent not to call session/delete when unsupported');
    assert.equal(closedSessions.length, 1, 'Expected probeAgent to fall back to session/close');
    assert.equal(activeConn.sessionMeta.size, 0, 'Temporary probe session metadata should be cleaned up');
  } finally {
    hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('probeAgent falls back to session/close when session/delete fails (#119)', async () => {
  const deletedSessions = [];
  const closedSessions = [];
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-probe-del-fail-'));
  const repoA = path.join(dataDir, 'repo-a');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(repoA, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repoA);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const { AcpConnection } = await import('../src/server/acp-connection.mjs');

  let activeConn = null;
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory: (opts) => {
      const conn = new AcpConnection(opts);
      activeConn = conn;
      conn.deleteSession = async (sid) => {
        deletedSessions.push(sid);
        return { ok: false, supported: true, error: 'simulated delete failure' };
      };
      const origClose = conn.closeSession.bind(conn);
      conn.closeSession = async (sid) => {
        closedSessions.push(sid);
        return origClose(sid);
      };
      return conn;
    },
  });

  try {
    const probed = await hub.probeAgent('mock-a', repoA);
    assert.equal(probed.status, 'available');
    assert.ok(probed.models.length >= 2);
    assert.equal(deletedSessions.length, 1, 'Expected probeAgent to attempt session/delete first');
    assert.equal(closedSessions.length, 1, 'Expected probeAgent to fall back to session/close when session/delete fails');
    assert.equal(activeConn.sessionMeta.size, 0, 'Temporary probe session metadata should be cleaned up');
  } finally {
    hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('probeAgent with force=true closes existing connection and spawns a fresh agent (#73)', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-probe-force-'));
  const repoA = path.join(dataDir, 'repo-a');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(repoA, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repoA);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const { AcpConnection } = await import('../src/server/acp-connection.mjs');

  let spawnCount = 0;
  let closeCount = 0;
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory: (opts) => {
      spawnCount += 1;
      const conn = new AcpConnection(opts);
      const origClose = conn.close.bind(conn);
      conn.close = () => {
        closeCount += 1;
        return origClose();
      };
      return conn;
    },
  });

  try {
    const first = await hub.probeAgent('mock-a', repoA);
    assert.equal(first.status, 'available');
    assert.equal(spawnCount, 1);

    // Without force, probeAgent serves the cached probe without respawning.
    await hub.probeAgent('mock-a', repoA);
    assert.equal(spawnCount, 1);

    // With force=true, probeAgent tears down the existing connection and spawns a new one.
    const restarted = await hub.probeAgent('mock-a', repoA, { force: true });
    assert.equal(restarted.status, 'available');
    assert.equal(closeCount, 1, 'Expected existing connection to be closed on forced restart');
    assert.equal(spawnCount, 2, 'Expected a fresh agent connection to be spawned on forced restart');
  } finally {
    hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('deleteSession prunes lastTurnResults so waitForTurn no longer returns deleted session results (#10)', async () => {
  const ctx = makeTestEnv();
  try {
    const res = await ctx.hub.delegatePrompt({ prompt: 'ephemeral turn', waitSec: 5 });
    assert.equal(res.status, 'completed');
    const cached = await ctx.hub.waitForTurn({ sessionId: res.sessionId, turnId: res.turnId, waitSec: 1 });
    assert.equal(cached.status, 'completed');

    await ctx.hub.deleteSession(res.sessionId);
    const afterDelete = await ctx.hub.waitForTurn({ sessionId: res.sessionId, turnId: res.turnId, waitSec: 1 });
    assert.equal(afterDelete.status, 'error');
    assert.match(afterDelete.error, /No active or recent turn found/);
  } finally {
    ctx.cleanup();
  }
});

test('hub.poll performs no disk reads on prefs/sessions when unchanged and avoids redundant getActiveState (#15)', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-poll-cache-'));
  const repo = path.join(dataDir, 'repo');
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  let prefsDiskReads = 0;
  let sessionDiskReads = 0;
  const prefsStore = createPrefsStore(dataDir, { onDiskRead: () => { prefsDiskReads += 1; } });
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir, { onDiskRead: () => { sessionDiskReads += 1; } });
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();

  let getActiveStateCalls = 0;
  const origGetActive = workspaceStore.getActiveState;
  const trackedWs = {
    ...workspaceStore,
    getActiveState: () => {
      getActiveStateCalls += 1;
      return origGetActive();
    },
  };

  const hub = createAcpHub({ prefsStore, workspaceStore: trackedWs, sessionStore, agentRegistry, eventBus });
  try {
    await hub.createSession({ agentId: 'mock-a', cwd: repo, focus: true });
    // Warm caches
    hub.bootstrap();
    const prefsBefore = prefsDiskReads;
    const sessBefore = sessionDiskReads;
    getActiveStateCalls = 0;

    // Trigger an event so poll returns immediately
    eventBus.push('session/delta', { sessionId: 'x', id: 'd1', delta: 'a' });
    await hub.poll({ afterSeq: 0, timeoutMs: 200, viewId: 'perf-v' });

    assert.equal(prefsDiskReads, prefsBefore, 'poll must not read prefs.json from disk when unchanged');
    assert.equal(sessionDiskReads, sessBefore, 'poll must not read sessions.json from disk when unchanged');
    assert.equal(getActiveStateCalls, 1, 'poll should compute getActiveState once when returning events');
  } finally {
    hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('hub does not rewrite sessions.json index per tool_call update during a turn (#16)', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-tool-idx-'));
  const repo = path.join(dataDir, 'repo');
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const realSessionStore = createSessionStore(dataDir);
  let updateCallsDuringTurn = 0;
  let counting = false;
  const toolAppendOpts = [];
  const sessionStore = {
    ...realSessionStore,
    update: (...args) => {
      if (counting) updateCallsDuringTurn += 1;
      return realSessionStore.update(...args);
    },
    appendItem: (sid, item, opts) => {
      if (counting && item?.kind === 'tool') {
        toolAppendOpts.push(opts);
      }
      return realSessionStore.appendItem(sid, item, opts);
    },
  };
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus });
  try {
    const { session } = await hub.createSession({ agentId: 'mock-a', cwd: repo, focus: true });
    counting = true;
    const res = await hub.delegatePrompt({ prompt: 'run tool turn', sessionId: session.sessionId, waitSec: 5 });
    counting = false;
    assert.equal(res.status, 'completed');
    assert.ok(toolAppendOpts.length >= 2, 'Expected tool_call and tool_call_update items');
    assert.ok(toolAppendOpts.every((o) => o?.touchIndex === false), 'tool updates must pass touchIndex: false');
    // Only turn start (title/lastSource) and turn end should touch the index, not tool_call / tool_call_update
    assert.ok(updateCallsDuringTurn <= 3, `Expected <=3 index updates for turn boundaries, got ${updateCallsDuringTurn}`);
  } finally {
    hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('createSession and openSession surface ACP startup/auth errors via agentError (#9)', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-err-'));
  const repo = path.join(dataDir, 'repo');
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [
        { id: 'broken-agent', name: 'Broken', command: process.execPath, args: ['-e', 'console.error("Auth expired"); process.exit(1)'] },
      ],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'broken-agent', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus });
  try {
    const created = await hub.createSession({ agentId: 'broken-agent', cwd: repo, focus: true });
    assert.ok(created.session?.sessionId);
    assert.ok(typeof created.agentError === 'string' && created.agentError.length > 0, 'createSession must return agentError on startup failure');

    const opened = await hub.openSession(created.session.sessionId, { focus: true });
    assert.equal(opened.session.sessionId, created.session.sessionId);
    assert.ok(typeof opened.agentError === 'string' && opened.agentError.length > 0, 'openSession must return agentError on startup failure');
  } finally {
    hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('deleteSession propagates session/delete, falls back to session/close, warns when unsupported, cancels active turns, and respects localOnly (#11)', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-del-'));
  const repo = path.join(dataDir, 'repo');
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [
        { id: 'mock-del', name: 'Mock Del', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs'), '--caps=all'] },
        { id: 'mock-close', name: 'Mock Close', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs'), '--caps=close'] },
        { id: 'mock-none', name: 'Mock None', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs'), '--caps=none'] },
      ],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-del', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const { AcpConnection } = await import('../src/server/acp-connection.mjs');

  const conns = new Map();
  const closedOnHubClose = [];
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory: (opts) => {
      const c = new AcpConnection(opts);
      const origCloseSess = c.closeSession.bind(c);
      c.closeSession = async (sid) => {
        closedOnHubClose.push({ agentId: opts.agent.id, sid });
        return origCloseSess(sid);
      };
      conns.set(opts.agent.id, c);
      return c;
    },
  });

  try {
    // 1. Agent with sessionCapabilities.delete removes from agent session/list and clears maps
    const { session: sDel } = await hub.createSession({ agentId: 'mock-del', cwd: repo, focus: true });
    assert.ok(conns.get('mock-del').getCapabilities().sessionCapabilities?.delete);
    const delAcpId = sDel.acpSessionId;
    const delRes = await hub.deleteSession(sDel.sessionId);
    assert.equal(delRes.ok, true);
    assert.equal(delRes.agentDeleted, true);
    assert.equal(delRes.agentClosed, false);
    assert.equal(conns.get('mock-del').acpToLocalSession.has(delAcpId), false);
    assert.equal(conns.get('mock-del').sessionMeta.has(delAcpId), false);
    const listAfterDel = await conns.get('mock-del').conn.agent.request('session/list', {});
    assert.equal(listAfterDel.sessions.some((s) => s.sessionId === delAcpId), false, 'Deleted session must not remain in session/list');

    // 2. localOnly: true preserves agent-side session
    const { session: sLocal } = await hub.createSession({ agentId: 'mock-del', cwd: repo, focus: true });
    const localAcpId = sLocal.acpSessionId;
    const localRes = await hub.deleteSession(sLocal.sessionId, { localOnly: true });
    assert.equal(localRes.ok, true);
    assert.equal(localRes.agentDeleted, false);
    assert.equal(localRes.agentClosed, false);
    const listAfterLocal = await conns.get('mock-del').conn.agent.request('session/list', {});
    assert.equal(listAfterLocal.sessions.some((s) => s.sessionId === localAcpId), true, 'localOnly delete must keep session on agent');

    // 3. Active turn is cancelled before deletion and permissions are cleaned up
    const { session: sSlow } = await hub.createSession({ agentId: 'mock-del', cwd: repo, focus: true });
    await hub.sendUserPrompt({ sessionId: sSlow.sessionId, text: '[slow:4000]' });
    await new Promise((r) => setTimeout(r, 80));
    const slowDel = await hub.deleteSession(sSlow.sessionId);
    assert.equal(slowDel.ok, true);
    assert.equal(slowDel.agentDeleted, true);
    assert.equal(eventBus.listPendingPermissions().filter((p) => p.sessionId === sSlow.sessionId).length, 0);

    // 4. Close-only fallback when agent advertises close but not delete
    const { session: sClose } = await hub.createSession({ agentId: 'mock-close', cwd: repo, focus: true });
    const closeAcpId = sClose.acpSessionId;
    const closeRes = await hub.deleteSession(sClose.sessionId);
    assert.equal(closeRes.ok, true);
    assert.equal(closeRes.agentDeleted, false);
    assert.equal(closeRes.agentClosed, true);
    assert.equal(conns.get('mock-close').acpToLocalSession.has(closeAcpId), false);

    // 5. Neither delete nor close advertised -> local deletion succeeds with explicit warning
    const { session: sNone } = await hub.createSession({ agentId: 'mock-none', cwd: repo, focus: true });
    const noneRes = await hub.deleteSession(sNone.sessionId);
    assert.equal(noneRes.ok, true);
    assert.equal(noneRes.agentDeleted, false);
    assert.equal(noneRes.agentClosed, false);
    assert.ok(typeof noneRes.warning === 'string' && noneRes.warning.length > 0, 'Expected explicit warning when agent supports neither delete nor close');

    // 6. hub.close() sends best-effort closeSession for bound sessions before killing child
    const { session: sBound } = await hub.createSession({ agentId: 'mock-close', cwd: repo, focus: true });
    const boundAcpId = sBound.acpSessionId;
    closedOnHubClose.length = 0;
    await hub.close();
    assert.ok(closedOnHubClose.some((x) => x.agentId === 'mock-close' && x.sid === boundAcpId), 'hub.close() should call closeSession for bound sessions');
  } finally {
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('delegatePrompt auto-forks when explicit model differs from focused session and reports actual model + modelWarning (#28)', async () => {
  const ctx = makeTestEnv();
  try {
    const { session: s1 } = await ctx.hub.createSession({
      agentId: 'mock-a',
      cwd: ctx.repoA,
      modelId: 'mock-sonnet',
      focus: true,
    });

    // Explicit sessionId with a matching model continues that session
    const sameModelRes = await ctx.hub.delegatePrompt({
      prompt: 'reuse same model',
      sessionId: s1.sessionId,
      model: 'mock-sonnet',
      waitSec: 5,
    });
    assert.equal(sameModelRes.status, 'completed');
    assert.equal(sameModelRes.sessionId, s1.sessionId);
    assert.equal(sameModelRes.model, 'mock-sonnet');

    // Explicit differing model auto-forks instead of mutating focused session or prefs
    const diffModelRes = await ctx.hub.delegatePrompt({
      prompt: 'use opus instead',
      model: 'mock-opus',
      waitSec: 5,
    });
    assert.equal(diffModelRes.status, 'completed');
    assert.notEqual(diffModelRes.sessionId, s1.sessionId, 'Different model override must auto-fork a new delegated session');
    assert.equal(diffModelRes.model, 'mock-opus');
    assert.equal(ctx.hub.getRuntimeModelForTest(diffModelRes.sessionId), 'mock-opus');
    assert.equal(ctx.hub.getRuntimeModelForTest(s1.sessionId), 'mock-sonnet');
    assert.equal(ctx.sessionStore.get(s1.sessionId).modelId, 'mock-sonnet');
    assert.equal(ctx.hub.readSession({}).session?.sessionId, s1.sessionId, 'Focused session must remain unchanged');
    assert.equal(ctx.prefsStore.load().modelsByAgent['mock-a'], undefined, 'prefs.json must not be mutated');
    assert.equal(
      ctx.sessionStore.readTranscript(s1.sessionId).some((i) => i.text?.includes('use opus instead')),
      false,
      'Focused session transcript must not receive forked delegation prompt',
    );

    // Unsupported model ID is not silently claimed as active and returns modelWarning
    const unsupportedRes = await ctx.hub.delegatePrompt({
      prompt: 'try bogus model',
      model: 'nonexistent-model',
      newSession: true,
      waitSec: 5,
    });
    assert.equal(unsupportedRes.status, 'completed');
    assert.equal(unsupportedRes.model, 'mock-sonnet');
    assert.equal(ctx.hub.getRuntimeModelForTest(unsupportedRes.sessionId), 'mock-sonnet');
    assert.match(unsupportedRes.modelWarning || '', /nonexistent-model/);
  } finally {
    ctx.cleanup();
  }
});

test('AcpConnection and ensureAcpSessionBound preserve currentModelId and surface modelWarning when setModel throws (#28)', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-model-err-'));
  const repo = path.join(dataDir, 'repo');
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const { AcpConnection } = await import('../src/server/acp-connection.mjs');

  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory: (opts) => {
      const conn = new AcpConnection(opts);
      conn.setModel = async () => {
        throw new Error('Model rejected by agent');
      };
      return conn;
    },
  });

  try {
    const { session: s1 } = await hub.createSession({
      agentId: 'mock-a',
      cwd: repo,
      modelId: 'mock-sonnet',
      focus: true,
    });
    const res = await hub.delegatePrompt({
      prompt: 'attempt rejected model switch',
      sessionId: s1.sessionId,
      model: 'mock-opus',
      waitSec: 5,
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.model, 'mock-sonnet');
    assert.equal(hub.getRuntimeModelForTest(s1.sessionId), 'mock-sonnet');
    assert.match(res.modelWarning || '', /mock-opus/);
    assert.match(res.modelWarning || '', /Model rejected by agent/);
  } finally {
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('interleaves assistant text blocks around tool calls instead of concatenating into one bubble (#29)', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-interleave-'));
  const repo = path.join(dataDir, 'repo');
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();

  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory: (opts) => {
      const sessionMeta = new Map();
      const acpToLocal = new Map();
      let seq = 1;
      return {
        sessionMeta,
        acpToLocalSession: acpToLocal,
        getStatus: () => ({ agentId: opts.agent.id, state: 'ready', pid: 1234, lastError: null }),
        getCapabilities: () => ({ loadSession: false, sessionCapabilities: {} }),
        ensureStarted: async () => ({ agentInfo: { name: 'Mock' }, agentCapabilities: {} }),
        createSession: async ({ localSessionId } = {}) => {
          const acpSessionId = `acp_${seq++}`;
          if (localSessionId) acpToLocal.set(acpSessionId, localSessionId);
          const meta = {
            currentModeId: 'default',
            currentModelId: 'mock-sonnet',
            modes: [{ id: 'default', name: 'Ask' }],
            models: [{ id: 'mock-sonnet', name: 'Mock Sonnet' }],
            configOptions: [],
          };
          sessionMeta.set(acpSessionId, meta);
          return { acpSessionId, ...meta };
        },
        setMode: async () => ({ ok: true }),
        setModel: async () => ({ ok: true }),
        sendPrompt: async ({ acpSessionId, promptBlocks }) => {
          const localSessionId = acpToLocal.get(acpSessionId);
          const promptText = promptBlocks?.[0]?.text || '';
          if (promptText.includes('[via-update]')) {
            opts.onSessionUpdate({
              acpSessionId,
              localSessionId,
              agentId: opts.agent.id,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before' } },
            });
            opts.onSessionUpdate({
              acpSessionId,
              localSessionId,
              agentId: opts.agent.id,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'tc_direct_update',
                title: 'Direct tool update',
                kind: 'read',
                status: 'completed',
              },
            });
            opts.onSessionUpdate({
              acpSessionId,
              localSessionId,
              agentId: opts.agent.id,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after' } },
            });
            return { stopReason: 'end_turn' };
          }

          opts.onSessionUpdate({
            acpSessionId,
            localSessionId,
            agentId: opts.agent.id,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'text1' } },
          });
          opts.onSessionUpdate({
            acpSessionId,
            localSessionId,
            agentId: opts.agent.id,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc_interleave_1',
              title: 'Read file',
              kind: 'read',
              status: 'in_progress',
            },
          });
          opts.onSessionUpdate({
            acpSessionId,
            localSessionId,
            agentId: opts.agent.id,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc_interleave_1',
              status: 'completed',
              content: [{ type: 'content', content: { type: 'text', text: 'done' } }],
            },
          });
          opts.onSessionUpdate({
            acpSessionId,
            localSessionId,
            agentId: opts.agent.id,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'text2' } },
          });
          return { stopReason: 'end_turn' };
        },
        close: () => {},
      };
    },
  });

  try {
    const res = await hub.delegatePrompt({ prompt: 'interleave test', waitSec: 5 });
    assert.equal(res.status, 'completed');
    assert.equal(res.responseText, 'text1\n\ntext2');

    const transcript = sessionStore.readTranscript(res.sessionId);
    const items = transcript.filter((i) => i.kind !== 'user');
    assert.equal(items.length, 3, `Expected 3 non-user transcript items, got ${items.length}: ${JSON.stringify(items)}`);
    assert.equal(items[0].kind, 'assistant');
    assert.equal(items[0].text, 'text1');
    assert.equal(items[0].streaming, false);
    assert.equal(items[1].kind, 'tool');
    assert.equal(items[1].toolCallId, 'tc_interleave_1');
    assert.equal(items[1].status, 'completed');
    assert.equal(items[2].kind, 'assistant');
    assert.equal(items[2].text, 'text2');
    assert.equal(items[2].streaming, false);
    assert.notEqual(items[0].id, items[2].id);

    // Also verify a new tool arriving directly via tool_call_update splits assistant bubbles
    const res2 = await hub.delegatePrompt({ prompt: '[via-update]', newSession: true, waitSec: 5 });
    assert.equal(res2.status, 'completed');
    assert.equal(res2.responseText, 'before\n\nafter');
    const items2 = sessionStore.readTranscript(res2.sessionId).filter((i) => i.kind !== 'user');
    assert.equal(items2.length, 3);
    assert.deepEqual(
      items2.map((i) => [i.kind, i.text ?? i.toolCallId]),
      [
        ['assistant', 'before'],
        ['tool', 'tc_direct_update'],
        ['assistant', 'after'],
      ],
    );
  } finally {
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('delegatePrompt and waitForTurn support waitSec: 0 for immediate fire-and-return (#32)', async () => {
  const ctx = makeTestEnv();
  try {
    await ctx.hub.createSession({ agentId: 'mock-a', cwd: ctx.repoA, focus: true });
    const started = Date.now();
    const res = await ctx.hub.delegatePrompt({
      prompt: '[slow:800]',
      waitSec: 0,
    });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 'running');
    assert.ok(res.sessionId);
    assert.ok(res.turnId);
    assert.ok(elapsed < 250, `Expected immediate return for waitSec: 0, took ${elapsed}ms`);

    const pollImmediate = await ctx.hub.waitForTurn({
      sessionId: res.sessionId,
      turnId: res.turnId,
      waitSec: 0,
    });
    assert.equal(pollImmediate.status, 'running');

    const final = await ctx.hub.waitForTurn({
      sessionId: res.sessionId,
      turnId: res.turnId,
      waitSec: 5,
    });
    assert.equal(final.status, 'completed');
    assert.match(final.responseText, /chunk-0/);
  } finally {
    ctx.cleanup();
  }
});

test('startTurn ignores session/load replay updates before sendPrompt while keeping session busy (#33)', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-replay-'));
  const repo = path.join(dataDir, 'repo');
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();

  const makeMockConnection = (opts) => {
    const sessionMeta = new Map();
    const acpToLocal = new Map();
    let seq = 1;
    return {
      sessionMeta,
      acpToLocalSession: acpToLocal,
      getStatus: () => ({ agentId: opts.agent.id, state: 'ready', pid: 1234, lastError: null }),
      getCapabilities: () => ({ loadSession: true, sessionCapabilities: {} }),
      ensureStarted: async () => ({ agentInfo: { name: 'Mock' }, agentCapabilities: { loadSession: true } }),
      createSession: async ({ localSessionId } = {}) => {
        const acpSessionId = `acp_${seq++}`;
        if (localSessionId) acpToLocal.set(acpSessionId, localSessionId);
        const meta = {
          currentModeId: 'default',
          currentModelId: 'mock-sonnet',
          modes: [{ id: 'default', name: 'Ask' }],
          models: [{ id: 'mock-sonnet', name: 'Mock Sonnet' }],
          configOptions: [],
        };
        sessionMeta.set(acpSessionId, meta);
        return { acpSessionId, ...meta };
      },
      loadSession: async ({ acpSessionId, localSessionId }) => {
        if (localSessionId) acpToLocal.set(acpSessionId, localSessionId);
        const meta = {
          currentModeId: 'default',
          currentModelId: 'mock-sonnet',
          modes: [{ id: 'default', name: 'Ask' }],
          models: [{ id: 'mock-sonnet', name: 'Mock Sonnet' }],
          configOptions: [],
        };
        sessionMeta.set(acpSessionId, meta);
        opts.onSessionUpdate({
          acpSessionId,
          localSessionId,
          agentId: opts.agent.id,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Replayed old thought' } },
        });
        opts.onSessionUpdate({
          acpSessionId,
          localSessionId,
          agentId: opts.agent.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Replayed old answer' } },
        });
        opts.onSessionUpdate({
          acpSessionId,
          localSessionId,
          agentId: opts.agent.id,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'tc_hist_replay',
            title: 'Replayed old tool',
            kind: 'read',
            status: 'completed',
          },
        });
        await new Promise((r) => setTimeout(r, 80));
        return { acpSessionId, ...meta };
      },
      setMode: async () => ({ ok: true }),
      setModel: async () => ({ ok: true }),
      sendPrompt: async ({ acpSessionId }) => {
        const localSessionId = acpToLocal.get(acpSessionId);
        opts.onSessionUpdate({
          acpSessionId,
          localSessionId,
          agentId: opts.agent.id,
          update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Fresh thought' } },
        });
        opts.onSessionUpdate({
          acpSessionId,
          localSessionId,
          agentId: opts.agent.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fresh answer' } },
        });
        return { stopReason: 'end_turn' };
      },
      close: () => {},
    };
  };

  const hub1 = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory: makeMockConnection,
  });

  let hub2 = null;
  try {
    const first = await hub1.delegatePrompt({ prompt: 'initial turn', waitSec: 5 });
    assert.equal(first.status, 'completed');
    await hub1.close();

    // Fresh hub has empty sessionRuntime, so resuming first.sessionId runs conn.loadSession
    const bus2 = createEventBus();
    hub2 = createAcpHub({
      prefsStore,
      workspaceStore,
      sessionStore,
      agentRegistry,
      eventBus: bus2,
      connectionFactory: makeMockConnection,
    });

    const resumedPromise = hub2.delegatePrompt({
      prompt: 'resumed turn',
      sessionId: first.sessionId,
      waitSec: 5,
    });
    // Concurrent turn while loadSession is still binding must still be rejected as busy
    await new Promise((r) => setTimeout(r, 20));
    const concurrent = await hub2.delegatePrompt({
      prompt: 'collide during loadSession',
      sessionId: first.sessionId,
      waitSec: 1,
    });
    assert.equal(concurrent.status, 'error');
    assert.match(concurrent.error, /busy/i);

    const resumed = await resumedPromise;
    assert.equal(resumed.status, 'completed');
    assert.equal(resumed.responseText, 'Fresh answer');

    const transcript = sessionStore.readTranscript(first.sessionId);
    assert.equal(transcript.some((i) => i.text?.includes('Replayed old thought')), false, 'replayed thought must not leak');
    assert.equal(transcript.some((i) => i.text?.includes('Replayed old answer')), false, 'replayed answer must not leak');
    assert.equal(transcript.some((i) => i.toolCallId === 'tc_hist_replay'), false, 'replayed tool_call must not leak');
    assert.ok(transcript.some((i) => i.kind === 'thought' && i.text === 'Fresh thought'));
    assert.ok(transcript.some((i) => i.kind === 'assistant' && i.text === 'Fresh answer'));
  } finally {
    if (hub2) await hub2.close();
    await hub1.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('post-turn background session/update chunks are accepted, persisted, streamed, and finalized (#42)', async () => {
  const env = makeScriptedEnv();
  const { hub, eventBus, sessionStore, emitRef } = env;
  try {
    const first = await hub.delegatePrompt({ prompt: 'start background work', waitSec: 5 });
    assert.equal(first.status, 'completed');
    assert.equal(first.responseText, 'Interim answer');
    assert.ok(emitRef.current, 'sendPrompt should expose a session/update emitter');

    const seqBefore = eventBus.getSeq();
    // The prompt RPC has resolved (stopReason: end_turn) and the session is now idle.
    emitRef.current({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Background thought' } });
    emitRef.current({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Background answer' } });
    emitRef.current({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc_bg',
      title: 'Background tool',
      kind: 'read',
      status: 'in_progress',
    });
    emitRef.current({ sessionUpdate: 'tool_call_update', toolCallId: 'tc_bg', status: 'completed' });
    emitRef.current({ sessionUpdate: 'usage_update', used: 10, size: 100, cost: { amount: 0, currency: 'USD' } });

    const transcript = sessionStore.readTranscript(first.sessionId);
    const thought = transcript.find((i) => i.kind === 'thought' && i.text === 'Background thought');
    assert.ok(thought, 'post-turn thought must be persisted');
    assert.equal(thought.streaming, false, 'post-turn thought must be finalized');
    const assistant = transcript.find((i) => i.kind === 'assistant' && i.text === 'Background answer');
    assert.ok(assistant, 'post-turn assistant message must be persisted');
    assert.equal(assistant.streaming, false, 'post-turn assistant message must be finalized');
    const tool = transcript.find((i) => i.toolCallId === 'tc_bg');
    assert.ok(tool, 'post-turn tool_call must be persisted');
    assert.equal(tool.status, 'completed', 'tool_call_update must be applied');
    assert.equal(transcript.some((i) => i.streaming === true), false, 'no transcript item may stay streaming after finalize');

    const events = (await hub.poll({ afterSeq: seqBefore, timeoutMs: 60, viewId: 'bg' })).events;
    assert.ok(
      events.some((e) => e.type === 'session/delta' && e.payload.kind === 'thought' && e.payload.delta === 'Background thought'),
      'post-turn thought delta must stream to the UI',
    );
    assert.ok(
      events.some((e) => e.type === 'session/delta' && e.payload.kind === 'assistant' && e.payload.delta === 'Background answer'),
      'post-turn assistant delta must stream to the UI',
    );
    assert.ok(
      events.some((e) => e.type === 'session/item' && e.payload.item?.toolCallId === 'tc_bg'),
      'post-turn tool item must stream to the UI',
    );

    const read = hub.readSession({ sessionId: first.sessionId });
    assert.ok(read.turns.some((i) => i.text === 'Background answer'), 'acp_read_session must see post-turn content');

    await hub.close();
    const diskStore = createSessionStore(env.dataDir);
    const disk = diskStore.readTranscript(first.sessionId);
    assert.ok(
      disk.some((i) => i.kind === 'assistant' && i.text === 'Background answer' && i.streaming === false),
      'post-turn content must be flushed to disk',
    );
  } finally {
    await hub.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('session_info_update renames the session and emits session/updated (#71)', async () => {
  const env = makeScriptedEnv();
  const { hub, eventBus, sessionStore, emitRef } = env;
  try {
    const first = await hub.delegatePrompt({ prompt: 'name my session', waitSec: 5 });
    assert.equal(first.status, 'completed');
    assert.ok(emitRef.current, 'sendPrompt should expose a session/update emitter');

    // Blank and non-string titles are ignored.
    emitRef.current({ sessionUpdate: 'session_info_update', title: '   ' });
    emitRef.current({ sessionUpdate: 'session_info_update', title: 42 });
    emitRef.current({ sessionUpdate: 'session_info_update' });
    emitRef.current({ sessionUpdate: 'session_info_update', title: '' });
    assert.equal(
      sessionStore.get(first.sessionId).title,
      'name my session',
      'blank or non-string titles must not rename the session',
    );

    // A valid title is whitespace-normalized, persisted, and pushed to the UI.
    const seqBefore = eventBus.getSeq();
    emitRef.current({ sessionUpdate: 'session_info_update', title: '  Investigate   flaky\nlogin test  ' });
    assert.equal(sessionStore.get(first.sessionId).title, 'Investigate flaky login test');
    const events = (await hub.poll({ afterSeq: seqBefore, timeoutMs: 60, viewId: 'title' })).events;
    assert.ok(
      events.some((e) => e.type === 'session/updated' && e.payload.session?.title === 'Investigate flaky login test'),
      'a session_info_update must emit session/updated with the new title',
    );

    // Very long titles are capped so the tab strip stays compact.
    emitRef.current({ sessionUpdate: 'session_info_update', title: 'x'.repeat(400) });
    const capped = sessionStore.get(first.sessionId).title;
    assert.equal(capped.length, 120, 'a session title must be capped at 120 characters');
    assert.ok(capped.endsWith('…'), 'a capped session title ends with an ellipsis');
  } finally {
    await hub.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('a session_info_update replayed during session/load does not rename the session (#71)', async () => {
  const env = makeScriptedEnv({ titleOnLoad: 'Replayed title' });
  const { hub, sessionStore, connectionFactory } = env;
  let hub2 = null;
  try {
    const first = await hub.delegatePrompt({ prompt: 'first turn', waitSec: 5 });
    assert.equal(first.status, 'completed');
    assert.equal(sessionStore.get(first.sessionId).title, 'first turn');
    await hub.close();

    // A fresh hub resumes the session through `session/load`; titles replayed there are historical.
    hub2 = createAcpHub({
      prefsStore: env.prefsStore,
      workspaceStore: env.workspaceStore,
      sessionStore: env.sessionStore,
      agentRegistry: env.agentRegistry,
      eventBus: env.eventBus,
      connectionFactory,
    });
    const second = await hub2.delegatePrompt({ prompt: 'second turn', sessionId: first.sessionId, waitSec: 5 });
    assert.equal(second.status, 'completed');
    assert.equal(
      sessionStore.get(first.sessionId).title,
      'first turn',
      'a title replayed while session/load is in flight must be ignored',
    );
  } finally {
    if (hub2) await hub2.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('background idle timer keeps live tool streams so tool_call_update updates in place (#42)', async () => {
  // Use a short idle window; the pre-fix default (800 ms) would still fire during the wait below.
  const env = makeScriptedEnv({ backgroundIdleMs: 25 });
  const { hub, sessionStore, emitRef } = env;
  try {
    const first = await hub.delegatePrompt({ prompt: 'start slow tool', waitSec: 5 });
    assert.equal(first.status, 'completed');
    assert.ok(emitRef.current);

    emitRef.current({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc_slow',
      title: 'read',
      kind: 'read',
      rawInput: { filePath: 'src/main.ts', offset: 2, limit: 7, unrelated: 'omit' },
      status: 'in_progress',
    });

    // Wait past both the configured idle window and the old 800 ms default.
    await new Promise((r) => setTimeout(r, 1000));

    let rows = sessionStore.readTranscript(first.sessionId).filter((i) => i.toolCallId === 'tc_slow');
    assert.equal(rows.length, 1, 'an idle timer must not duplicate or drop a live tool row');
    assert.equal(rows[0].status, 'in_progress', 'a live tool must stay in_progress across the idle window');
    assert.deepEqual(rows[0].files, ['src/main.ts']);
    assert.deepEqual(rows[0].rawInput, { offset: 2, limit: 7 });
    const originalId = rows[0].id;

    emitRef.current({ sessionUpdate: 'tool_call_update', toolCallId: 'tc_slow', status: 'completed' });
    emitRef.current({ sessionUpdate: 'usage_update', used: 10, size: 100, cost: { amount: 0, currency: 'USD' } });

    rows = sessionStore.readTranscript(first.sessionId).filter((i) => i.toolCallId === 'tc_slow');
    assert.equal(rows.length, 1, 'tool_call_update must update the original item, not append a duplicate');
    assert.equal(rows[0].status, 'completed', 'tool_call_update must complete the original item');
    assert.equal(rows[0].id, originalId, 'tool item id should remain stable');
  } finally {
    await hub.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('openSession suppresses session/load replay updates for idle sessions while keeping them bound (#42)', async () => {
  const env = makeScriptedEnv();
  const { hub, sessionStore } = env;
  let hub2 = null;
  try {
    const first = await hub.delegatePrompt({ prompt: 'initial turn', waitSec: 5 });
    assert.equal(first.status, 'completed');
    await hub.close();

    const bus2 = createEventBus();
    const scripted2 = makeScriptedMockAgent({ replayOnLoad: true });
    hub2 = createAcpHub({
      prefsStore: env.prefsStore,
      workspaceStore: env.workspaceStore,
      sessionStore,
      agentRegistry: env.agentRegistry,
      eventBus: bus2,
      connectionFactory: scripted2.factory,
    });

    const seqBefore = bus2.getSeq();
    const opened = await hub2.openSession(first.sessionId, { focus: true });
    await new Promise((r) => setTimeout(r, 30));

    assert.ok(opened.transcript.some((i) => i.kind === 'user' && i.text.includes('initial turn')));
    const transcript = sessionStore.readTranscript(first.sessionId);
    assert.equal(transcript.some((i) => i.text?.includes('Replayed load')), false, 'replayed chunks must not leak');
    assert.equal(transcript.some((i) => i.toolCallId === 'tc_load_replay'), false, 'replayed tool_call must not leak');

    const events = (await hub2.poll({ afterSeq: seqBefore, timeoutMs: 50, viewId: 'replay' })).events;
    assert.equal(
      events.some((e) => e.type === 'session/delta' && String(e.payload.delta || '').includes('Replayed load')),
      false,
      'replayed chunks must not stream to the UI',
    );
  } finally {
    if (hub2) await hub2.close();
    await hub.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('pending post-turn streams finalize on next turn, delete, and hub close (#42)', async () => {
  const env = makeScriptedEnv();
  const { hub, eventBus, sessionStore, emitRef } = env;
  try {
    const first = await hub.delegatePrompt({ prompt: 'first turn', waitSec: 5 });
    assert.equal(first.status, 'completed');
    const sessionId = first.sessionId;

    // 1. A subsequent turn must close a pending background thought.
    emitRef.current({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Pending before next turn' } });
    let transcript = sessionStore.readTranscript(sessionId);
    let pending = transcript.find((i) => i.text === 'Pending before next turn');
    assert.ok(pending);
    assert.equal(pending.streaming, true, 'background stream should still be open before next turn');

    await hub.sendUserPrompt({ sessionId, text: 'second turn' });
    await hub.waitForTurn({ sessionId, waitSec: 5 });
    transcript = sessionStore.readTranscript(sessionId);
    pending = transcript.find((i) => i.text === 'Pending before next turn');
    assert.equal(pending.streaming, false, 'starting the next turn must finalize the pending stream');

    // 2. deleteSession must emit a finalized item before removing local history.
    emitRef.current({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Pending before delete' } });
    const seqBeforeDelete = eventBus.getSeq();
    await hub.deleteSession(sessionId, { localOnly: true });
    const deleteEvents = (await hub.poll({ afterSeq: seqBeforeDelete, timeoutMs: 50, viewId: 'delete' })).events;
    const finalized = deleteEvents.find(
      (e) => e.type === 'session/item' && e.payload.item?.text === 'Pending before delete',
    );
    assert.ok(finalized, 'delete must finalize the pending thought before dropping it');
    assert.equal(finalized.payload.item.streaming, false);

    // 3. close() must finalize and flush a pending stream to disk.
    const created = await hub.createSession({ agentId: 'mock-a', cwd: env.repo, focus: true });
    const secondSessionId = created.session.sessionId;
    await hub.sendUserPrompt({ sessionId: secondSessionId, text: 'third turn' });
    await hub.waitForTurn({ sessionId: secondSessionId, waitSec: 5 });
    emitRef.current({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Pending at close' } });
    await hub.close();

    const diskStore = createSessionStore(env.dataDir);
    const disk = diskStore.readTranscript(secondSessionId);
    const closedPending = disk.find((i) => i.text === 'Pending at close');
    assert.ok(closedPending, 'pending stream must be flushed on close');
    assert.equal(closedPending.streaming, false, 'close must finalize streaming items');
  } finally {
    await hub.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('checkWorkspaceChanged and bootstrap scope sessions by conversationId and clear on cwd override (#43)', async () => {
  const env = makeScriptedEnv();
  const { hub, dataDir, repo, eventBus } = env;
  const otherDir = path.join(dataDir, 'other-repo');
  mkdirSync(otherDir, { recursive: true });
  try {
    writeFileSync(
      path.join(dataDir, 'active-workspace.json'),
      JSON.stringify({ cwd: repo, workspacePaths: [repo], conversationId: 'conv_A', updatedAt: 100 }),
    );
    const bootA = hub.bootstrap();
    assert.equal(bootA.workspace.conversationId, 'conv_A');

    const createdA = await hub.createSession({ agentId: 'mock-a', cwd: repo, focus: true });
    assert.equal(createdA.session.conversationId, 'conv_A');

    const seqBefore = eventBus.getSeq();
    // Switch Antigravity conversation in the SAME repo (cwd unchanged, conversationId changed)
    writeFileSync(
      path.join(dataDir, 'active-workspace.json'),
      JSON.stringify({ cwd: repo, workspacePaths: [repo], conversationId: 'conv_B', updatedAt: 200 }),
    );
    const polled = await hub.poll({ afterSeq: seqBefore, timeoutMs: 80, viewId: 'convo-watch' });
    assert.ok(
      polled.events.some((e) => e.type === 'workspace/changed' && e.payload.workspace?.conversationId === 'conv_B'),
      'poll must emit workspace/changed when conversationId changes in the same cwd',
    );

    const bootB = hub.bootstrap();
    assert.equal(bootB.workspace.conversationId, 'conv_B');
    assert.equal(bootB.activeSession, null, 'bootstrap in conv_B must not pull conv_A session as active');
    assert.ok(bootB.sessions.some((s) => s.sessionId === createdA.session.sessionId), 'history still lists conv_A session');

    // Explicit cwd override clears conversationId so tabs fall back to workspace sessions
    const bootOther = hub.bootstrap({ cwd: otherDir });
    assert.equal(bootOther.workspace.cwd, path.resolve(otherDir));
    assert.equal(bootOther.workspace.conversationId, null);

    // Re-open conv_A session as focused, then delegate in conv_B: must NOT reuse conv_A's session
    await hub.openSession(createdA.session.sessionId, { focus: true });
    const delegated = await hub.delegatePrompt({ prompt: 'work in conv B', waitSec: 5 });
    assert.equal(delegated.status, 'completed');
    assert.notEqual(delegated.sessionId, createdA.session.sessionId, 'delegatePrompt must not reuse another conversation session');
    assert.equal(env.sessionStore.get(delegated.sessionId)?.conversationId, 'conv_B');
  } finally {
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('hub extracts, applies, persists effort configOption and syncs saved effort across setModel (#43)', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-hub-effort-'));
  const repo = path.join(dataDir, 'repo');
  mkdirSync(repo, { recursive: true });
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-effort', mode: 'auto' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const eventBus = createEventBus();
  const agentRegistry = {
    listAgents: () => [{ id: 'mock-effort', name: 'Mock Effort', builtIn: true, status: 'available' }],
    getAgent: (id) => (id === 'mock-effort' ? { id: 'mock-effort', name: 'Mock Effort', builtIn: true, status: 'available' } : null),
    getSpawnEnv: () => process.env,
    classifyMode: () => 'auto',
    resolveModeForAgent: () => ({ nativeModeId: 'auto', policy: 'auto' }),
  };

  const setConfigCalls = [];
  const effortConfigsByModel = {
    m1: {
      id: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      currentValue: 'low',
      options: [
        { value: 'low', name: 'Low', description: 'Fast' },
        { value: 'high', name: 'High', description: 'Deep' },
      ],
    },
    m2: {
      id: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      currentValue: 'medium',
      options: [
        { value: 'medium', name: 'Medium', description: 'Balanced' },
        { value: 'max', name: 'Max', description: 'Thorough' },
      ],
    },
    m3: null,
  };

  function buildConfigOptions(modelId, effortValueOverride) {
    const opts = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        currentValue: modelId,
        options: [
          { value: 'm1', name: 'Model 1' },
          { value: 'm2', name: 'Model 2' },
          { value: 'm3', name: 'Model 3' },
        ],
      },
    ];
    const eff = effortConfigsByModel[modelId];
    if (eff) {
      opts.push({ ...eff, currentValue: effortValueOverride ?? eff.currentValue });
    }
    return opts;
  }

  const connectionFactory = () => {
    const sessionMeta = new Map();
    let seq = 0;
    const makeMeta = (modelId, effortVal) => {
      const configOptions = buildConfigOptions(modelId, effortVal);
      const eff = effortConfigsByModel[modelId];
      return {
        models: [
          { id: 'm1', name: 'Model 1' },
          { id: 'm2', name: 'Model 2' },
          { id: 'm3', name: 'Model 3' },
        ],
        modes: [{ id: 'auto', name: 'Auto' }],
        currentModelId: modelId,
        currentModeId: 'auto',
        configOptions,
        effort: eff
          ? {
              configId: eff.id,
              name: eff.name,
              currentValue: effortVal ?? eff.currentValue,
              options: eff.options.map((o) => ({ id: o.value, name: o.name, description: o.description || '' })),
            }
          : null,
      };
    };
    return {
      sessionMeta,
      acpToLocalSession: new Map(),
      getStatus: () => ({ state: 'ready' }),
      getCapabilities: () => ({ loadSession: true, sessionCapabilities: {} }),
      ensureStarted: async () => ({}),
      createSession: async ({ modelId }) => {
        const acpSessionId = `acp_eff_${++seq}`;
        const meta = makeMeta(modelId || 'm1');
        sessionMeta.set(acpSessionId, meta);
        return { acpSessionId, ...meta };
      },
      loadSession: async ({ acpSessionId }) => {
        const meta = sessionMeta.get(acpSessionId) || makeMeta('m1');
        sessionMeta.set(acpSessionId, meta);
        return { acpSessionId, ...meta };
      },
      setMode: async () => ({ ok: true }),
      setModel: async (acpSessionId, nextModel) => {
        const meta = makeMeta(nextModel);
        sessionMeta.set(acpSessionId, meta);
        return { ok: true };
      },
      setConfigOption: async (acpSessionId, configId, value) => {
        setConfigCalls.push({ acpSessionId, configId, value });
        const cur = sessionMeta.get(acpSessionId);
        const meta = makeMeta(cur?.currentModelId || 'm1', value);
        sessionMeta.set(acpSessionId, meta);
        return { configOptions: meta.configOptions };
      },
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

  try {
    // 1. createSession surfaces capabilities.effort
    const created = await hub.createSession({ agentId: 'mock-effort', cwd: repo, modelId: 'm1', focus: true });
    assert.equal(created.capabilities.effort?.configId, 'thought_level');
    assert.equal(created.capabilities.effort?.currentValue, 'low');
    assert.deepEqual(
      created.capabilities.effort?.options.map((o) => o.id),
      ['low', 'high'],
    );

    // 2. configureSession sets effort, persists prefs.effortByKey, updates session, emits session/meta
    const seq1 = eventBus.getSeq();
    const cfgHigh = await hub.configureSession({
      sessionId: created.session.sessionId,
      agentId: 'mock-effort',
      configId: 'thought_level',
      value: 'high',
    });
    assert.equal(cfgHigh.session.effortConfigId, 'thought_level');
    assert.equal(cfgHigh.session.effortValue, 'high');
    assert.equal(cfgHigh.prefs.effortByKey['mock-effort:m1'], 'high');
    assert.equal(cfgHigh.capabilities.effort?.currentValue, 'high');
    const evts1 = (await hub.poll({ afterSeq: seq1, timeoutMs: 50, viewId: 'eff1' })).events;
    assert.ok(
      evts1.some((e) => e.type === 'session/meta' && e.payload.sessionId === created.session.sessionId && e.payload.effort?.currentValue === 'high'),
    );

    // 3. Switch to m2 (no saved effort for m2) -> adopts m2 default ('medium'), updates session.effortValue
    const seq2 = eventBus.getSeq();
    const cfgM2 = await hub.configureSession({
      sessionId: created.session.sessionId,
      agentId: 'mock-effort',
      modelId: 'm2',
    });
    assert.equal(cfgM2.session.modelId, 'm2');
    assert.equal(cfgM2.session.effortValue, 'medium');
    assert.equal(cfgM2.capabilities.effort?.currentValue, 'medium');
    assert.deepEqual(
      cfgM2.capabilities.effort?.options.map((o) => o.id),
      ['medium', 'max'],
    );
    const evts2 = (await hub.poll({ afterSeq: seq2, timeoutMs: 50, viewId: 'eff2' })).events;
    assert.ok(
      evts2.some((e) => e.type === 'session/meta' && e.payload.sessionId === created.session.sessionId && e.payload.effort?.currentValue === 'medium'),
    );

    // 4. Set m2 effort to 'max', then switch back to m1 -> chains setConfigOption to restore saved 'high'
    await hub.configureSession({
      sessionId: created.session.sessionId,
      agentId: 'mock-effort',
      configId: 'thought_level',
      value: 'max',
    });
    assert.equal(prefsStore.load().effortByKey['mock-effort:m2'], 'max');

    setConfigCalls.length = 0;
    const cfgBackM1 = await hub.configureSession({
      sessionId: created.session.sessionId,
      agentId: 'mock-effort',
      modelId: 'm1',
    });
    assert.equal(cfgBackM1.session.effortValue, 'high');
    assert.equal(cfgBackM1.capabilities.effort?.currentValue, 'high');
    assert.ok(
      setConfigCalls.some((c) => c.configId === 'thought_level' && c.value === 'high'),
      'switching back to m1 must chain setConfigOption to restore saved effort',
    );

    // 5. Switch to m3 (no effort option) -> clears session effort fields and emits effort: null
    const seq3 = eventBus.getSeq();
    const cfgM3 = await hub.configureSession({
      sessionId: created.session.sessionId,
      agentId: 'mock-effort',
      modelId: 'm3',
    });
    assert.equal(cfgM3.session.effortConfigId, null);
    assert.equal(cfgM3.session.effortValue, null);
    assert.equal(cfgM3.capabilities.effort, null);
    const evts3 = (await hub.poll({ afterSeq: seq3, timeoutMs: 50, viewId: 'eff3' })).events;
    assert.ok(
      evts3.some((e) => e.type === 'session/meta' && e.payload.sessionId === created.session.sessionId && e.payload.effort === null),
    );
  } finally {
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('cold-start bootstrap leaves activeCapabilities null until probed, unbound effort configure reflects new value, and followActive syncs conversation state (#43 review)', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-hub-review43-'));
  const repoA = path.join(dataDir, 'repo-a');
  const repoB = path.join(dataDir, 'repo-b');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });

  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-e', mode: 'auto' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repoA);
  const sessionStore = createSessionStore(dataDir);
  const eventBus = createEventBus();
  const agentRegistry = {
    listAgents: () => [{ id: 'mock-e', name: 'Mock E', builtIn: true, status: 'available' }],
    getAgent: (id) => (id === 'mock-e' ? { id: 'mock-e', name: 'Mock E', builtIn: true, status: 'available' } : null),
    getSpawnEnv: () => process.env,
    classifyMode: () => 'auto',
    resolveModeForAgent: () => ({ nativeModeId: 'auto', policy: 'auto' }),
  };

  const probeEffort = {
    configId: 'thought_level',
    name: 'Effort',
    currentValue: 'low',
    options: [
      { id: 'low', name: 'Low', description: '' },
      { id: 'high', name: 'High', description: '' },
    ],
  };

  const connectionFactory = () => ({
    sessionMeta: new Map(),
    acpToLocalSession: new Map(),
    getStatus: () => ({ state: 'ready' }),
    getCapabilities: () => ({ loadSession: false, sessionCapabilities: {} }),
    ensureStarted: async () => ({}),
    createSession: async () => ({
      acpSessionId: 'acp_probe_1',
      models: [{ id: 'm1', name: 'M1' }],
      modes: [{ id: 'auto', name: 'Auto' }],
      currentModelId: 'm1',
      currentModeId: 'auto',
      configOptions: [
        {
          id: 'thought_level',
          name: 'Effort',
          category: 'thought_level',
          currentValue: 'low',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'high', name: 'High' },
          ],
        },
      ],
      effort: probeEffort,
    }),
    closeSession: async () => ({ ok: true }),
    close: () => {},
  });

  // Pre-seed existing persisted sessions BEFORE hub starts (cold start!)
  writeFileSync(
    path.join(dataDir, 'active-workspace.json'),
    JSON.stringify({ cwd: repoA, workspacePaths: [repoA], conversationId: 'conv_1', updatedAt: 100 }),
  );
  const coldSess = sessionStore.create({
    agentId: 'mock-e',
    cwd: repoA,
    conversationId: 'conv_1',
    title: 'Cold session',
    modelId: 'm1',
    modeId: 'auto',
  });
  const otherConvoSess = sessionStore.create({
    agentId: 'mock-e',
    cwd: repoA,
    conversationId: 'conv_2',
    title: 'Other convo session',
    modelId: 'm1',
    modeId: 'auto',
  });

  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory,
  });

  try {
    // 1. Cold-start bootstrap: activeSession exists, but neither sessionRuntime nor agentMetaCache is populated -> activeCapabilities must be null
    const bootCold = hub.bootstrap();
    assert.equal(bootCold.activeSession?.sessionId, coldSess.sessionId);
    assert.equal(bootCold.activeCapabilities, null, 'unprobed cold-start bootstrap must return activeCapabilities: null');

    // 2. After probeAgent, configureSession on unbound session / sessionless agent must return updated capabilities.effort.currentValue
    const probed = await hub.probeAgent('mock-e', repoA);
    assert.equal(probed.effort?.currentValue, 'low');
    const cfgUnbound = await hub.configureSession({
      sessionId: coldSess.sessionId,
      agentId: 'mock-e',
      configId: 'thought_level',
      value: 'high',
    });
    assert.equal(cfgUnbound.capabilities.effort?.currentValue, 'high', 'unbound configureSession must reflect updated effort value');

    const cfgSessionless = await hub.configureSession({
      agentId: 'mock-e',
      configId: 'thought_level',
      value: 'low',
    });
    assert.equal(cfgSessionless.capabilities.effort?.currentValue, 'low', 'sessionless configureSession must reflect updated effort value');

    // 3. Pin repoB, switch Antigravity conversation to conv_2 while pinned, then followActive:
    //    - next poll() must NOT emit a duplicate workspace/changed
    //    - bootstrap/focusedSessionId must pick conv_2 session (not conv_1)
    hub.setWorkspaceOverride({ cwd: repoB });
    writeFileSync(
      path.join(dataDir, 'active-workspace.json'),
      JSON.stringify({ cwd: repoA, workspacePaths: [repoA], conversationId: 'conv_2', updatedAt: 200 }),
    );
    const followed = hub.setWorkspaceOverride({ followActive: true });
    assert.equal(followed.workspace.conversationId, 'conv_2');

    const seqAfterFollow = eventBus.getSeq();
    const polled = await hub.poll({ afterSeq: seqAfterFollow, timeoutMs: 50, viewId: 'follow-check' });
    assert.equal(
      polled.events.some((e) => e.type === 'workspace/changed'),
      false,
      'followActive must sync lastObservedConversationId so poll does not emit a duplicate workspace/changed',
    );
    const bootAfterFollow = hub.bootstrap();
    assert.equal(bootAfterFollow.activeSession?.sessionId, otherConvoSess.sessionId);
  } finally {
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('ACP diff content blocks with full-file oldText/newText report real line stats (#58)', async () => {
  const env = makeScriptedEnv();
  const { hub, sessionStore, emitRef } = env;
  try {
    const first = await hub.delegatePrompt({ prompt: 'edit a file', waitSec: 5 });
    assert.equal(first.status, 'completed');
    const before = Array.from({ length: 600 }, (_, i) => `line ${i + 1}`);
    const after = before.slice();
    after.splice(299, 2, 'changed 300', 'changed 301', 'added');
    const filePath = path.join(env.repo, 'big.js');
    emitRef.current({
      sessionUpdate: 'tool_call',
      toolCallId: 'tc_diff',
      title: 'Edit big.js',
      kind: 'edit',
      status: 'in_progress',
    });
    emitRef.current({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc_diff',
      status: 'completed',
      content: [{ type: 'diff', path: filePath, oldText: `${before.join('\n')}\n`, newText: `${after.join('\n')}\n` }],
    });
    emitRef.current({ sessionUpdate: 'usage_update', used: 10, size: 100, cost: { amount: 0, currency: 'USD' } });

    const tool = sessionStore.readTranscript(first.sessionId).find((i) => i.toolCallId === 'tc_diff');
    assert.equal(tool.additions, 3);
    assert.equal(tool.deletions, 2);
    assert.deepEqual(tool.files, [filePath]);
    assert.match(tool.diff, /@@ -297,8 \+297,9 @@/);
    assert.ok(!tool.diff.includes('line 100\n'), 'unchanged lines far from the edit are omitted');
  } finally {
    await hub.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('delegatePrompt stageOnly stages a composer draft without starting a turn (#66)', async () => {
  const ctx = makeTestEnv();
  try {
    const { session } = await ctx.hub.createSession({ agentId: 'mock-a', cwd: ctx.repoA, focus: true });

    const res = await ctx.hub.delegatePrompt({
      prompt: 'draft this in the tab',
      sessionId: session.sessionId,
      stageOnly: true,
    });
    assert.equal(res.status, 'staged');
    assert.equal(res.sessionId, session.sessionId);
    assert.equal(res.stagedText, 'draft this in the tab');
    assert.equal(res.responseText, '');
    assert.deepEqual(res.touchedFiles, []);

    // A session/draft event is emitted so the UI can fill the composer.
    const polled = await ctx.hub.poll({ afterSeq: 0, timeoutMs: 60, viewId: 'stage-check' });
    const draftEvents = polled.events.filter((e) => e.type === 'session/draft');
    assert.equal(draftEvents.length, 1);
    assert.equal(draftEvents[0].payload.sessionId, session.sessionId);
    assert.equal(draftEvents[0].payload.text, 'draft this in the tab');

    // No turn was started: no user item, no turn/started event.
    const items = ctx.sessionStore.readTranscript(session.sessionId);
    assert.equal(items.filter((i) => i.kind === 'user').length, 0);
    assert.equal(polled.events.filter((e) => e.type === 'turn/started').length, 0);

    // The draft survives a reload of the session and the pane bootstrap.
    const boot = ctx.hub.bootstrap();
    assert.equal(boot.activeSession?.sessionId, session.sessionId);
    assert.equal(boot.stagedDraft, 'draft this in the tab');
    const opened = await ctx.hub.openSession(session.sessionId);
    assert.equal(opened.stagedDraft, 'draft this in the tab');

    // Sending a real prompt consumes the staged draft.
    await ctx.hub.sendUserPrompt({ sessionId: session.sessionId, text: 'now run it' });
    await ctx.hub.waitForTurn({ sessionId: session.sessionId, waitSec: 5 });
    assert.equal(ctx.hub.bootstrap().stagedDraft, null);
    const reopened = await ctx.hub.openSession(session.sessionId);
    assert.equal(reopened.stagedDraft, null);
  } finally {
    ctx.cleanup();
  }
});

test('delegatePrompt stageOnly stages into a busy session without starting a turn (#66)', async () => {
  const ctx = makeTestEnv();
  try {
    const { session } = await ctx.hub.createSession({ agentId: 'mock-a', cwd: ctx.repoA, focus: true });
    await ctx.hub.sendUserPrompt({ sessionId: session.sessionId, text: '[slow:900]' });

    const res = await ctx.hub.delegatePrompt({
      prompt: 'stage while busy',
      sessionId: session.sessionId,
      stageOnly: true,
    });
    assert.equal(res.status, 'staged', 'stageOnly must not fail on a busy session');
    assert.equal(res.stagedText, 'stage while busy');

    const polled = await ctx.hub.poll({ afterSeq: 0, timeoutMs: 60, viewId: 'stage-busy-check' });
    assert.equal(polled.events.filter((e) => e.type === 'session/draft').length, 1);
    assert.equal(
      ctx.sessionStore.readTranscript(session.sessionId).filter((i) => i.kind === 'user' && i.text === 'stage while busy').length,
      0,
      'staging must not enqueue a user turn',
    );

    await ctx.hub.waitForTurn({ sessionId: session.sessionId, waitSec: 5 });
  } finally {
    ctx.cleanup();
  }
});

test('sendUserPrompt queues a pane prompt on a busy session and drains it with its files (#133)', async () => {
  const ctx = makeTestEnv();
  try {
    mkdirSync(ctx.repoA, { recursive: true });
    writeFileSync(path.join(ctx.repoA, 'notes.md'), '# notes\n');
    const { session } = await ctx.hub.createSession({ agentId: 'mock-a', cwd: ctx.repoA, focus: true });
    await ctx.hub.sendUserPrompt({ sessionId: session.sessionId, text: '[slow:1200]' });

    const queued = await ctx.hub.sendUserPrompt({
      sessionId: session.sessionId,
      text: 'pane follow-up',
      files: ['notes.md'],
    });
    assert.equal(queued.sessionId, session.sessionId);
    assert.equal(queued.queued, true, 'a busy pane send must queue instead of throwing');
    assert.equal(queued.queuePosition, 1);
    assert.equal(queued.turnId, undefined, 'a queued send has not started a turn yet');

    const deadline = Date.now() + 10_000;
    let completed = 0;
    while (Date.now() < deadline) {
      const p = await ctx.hub.poll({ afterSeq: 0, timeoutMs: 60, viewId: 'pane-drain' });
      completed = p.events.filter((e) => e.type === 'turn/completed').length;
      if (completed >= 2) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(completed, 2, 'the queued pane prompt must run after the active turn');

    const items = ctx.sessionStore.readTranscript(session.sessionId);
    assert.ok(items.some((i) => i.kind === 'user' && i.text === 'pane follow-up'), 'queued prompt appears as a user turn');
    assert.ok(
      items.some((i) => i.kind === 'assistant' && /\[file:[^\]]*notes\.md\]/.test(i.text || '')),
      'the attached file must travel with the queued prompt',
    );
  } finally {
    ctx.cleanup();
  }
});

test('delegatePrompt queueIfBusy queues on a busy session and auto-drains it after the active turn (#66)', async () => {
  const ctx = makeTestEnv();
  try {
    const { session } = await ctx.hub.createSession({ agentId: 'mock-a', cwd: ctx.repoA, focus: true });
    await ctx.hub.sendUserPrompt({ sessionId: session.sessionId, text: '[slow:1200]' });

    // Backwards compatibility: no queueIfBusy -> busy error as before.
    const busyErr = await ctx.hub.delegatePrompt({
      prompt: 'collide',
      sessionId: session.sessionId,
      waitSec: 2,
    });
    assert.equal(busyErr.status, 'error');
    assert.match(busyErr.error, /busy/i);

    const queued = await ctx.hub.delegatePrompt({
      prompt: 'follow-up context',
      sessionId: session.sessionId,
      queueIfBusy: true,
    });
    assert.equal(queued.status, 'queued');
    assert.equal(queued.sessionId, session.sessionId);
    assert.equal(queued.queuePosition, 1);
    assert.ok(queued.queueId, 'a queue id must be returned');
    assert.equal(queued.responseText, '');

    const polled = await ctx.hub.poll({ afterSeq: 0, timeoutMs: 60, viewId: 'queue-check' });
    const queueEvents = polled.events.filter((e) => e.type === 'session/queue');
    assert.equal(queueEvents.length, 1);
    assert.equal(queueEvents[0].payload.sessionId, session.sessionId);
    assert.equal(queueEvents[0].payload.count, 1);
    assert.equal(queueEvents[0].payload.preview, 'follow-up context');

    // The queued prompt runs automatically once the active turn finishes.
    const deadline = Date.now() + 10_000;
    let completed = 0;
    while (Date.now() < deadline) {
      const p = await ctx.hub.poll({ afterSeq: 0, timeoutMs: 60, viewId: 'drain-check' });
      completed = p.events.filter((e) => e.type === 'turn/completed').length;
      if (completed >= 2) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(completed, 2, 'the queued follow-up must run after the active turn completes');

    const items = ctx.sessionStore.readTranscript(session.sessionId);
    assert.ok(
      items.some((i) => i.kind === 'user' && i.text === 'follow-up context'),
      'the queued prompt must appear as a user turn',
    );
    assert.ok(
      items.some((i) => i.kind === 'assistant' && /follow-up context/.test(i.text || '')),
      'the queued prompt must produce an assistant reply',
    );

    const after = await ctx.hub.poll({ afterSeq: 0, timeoutMs: 60, viewId: 'drain-check' });
    const drained = after.events.filter((e) => e.type === 'session/queue');
    assert.equal(drained[drained.length - 1].payload.count, 0, 'the queue must be empty after the drain');
  } finally {
    ctx.cleanup();
  }
});

test('cancelling the active turn clears queued prompts without running them (#66)', async () => {
  const ctx = makeTestEnv();
  try {
    const { session } = await ctx.hub.createSession({ agentId: 'mock-a', cwd: ctx.repoA, focus: true });
    const { turnId } = await ctx.hub.sendUserPrompt({ sessionId: session.sessionId, text: '[slow:3000]' });

    const queued = await ctx.hub.delegatePrompt({
      prompt: 'must not run',
      sessionId: session.sessionId,
      queueIfBusy: true,
    });
    assert.equal(queued.status, 'queued');

    // Wait until the agent is really streaming before cancelling (binding takes a moment).
    const startDeadline = Date.now() + 5_000;
    while (Date.now() < startDeadline) {
      if (ctx.sessionStore.readTranscript(session.sessionId).some((i) => i.kind === 'assistant')) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.deepEqual(await ctx.hub.cancelTurn(session.sessionId, 'earlier-turn'), { ok: false });
    assert.deepEqual(await ctx.hub.cancelTurn(session.sessionId, turnId), { ok: true });

    const deadline = Date.now() + 10_000;
    let cancelled = false;
    while (Date.now() < deadline) {
      const p = await ctx.hub.poll({ afterSeq: 0, timeoutMs: 60, viewId: 'cancel-check' });
      cancelled = p.events.some((e) => e.type === 'turn/completed' && e.payload?.status === 'cancelled');
      if (cancelled) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(cancelled, 'the active turn must report a cancelled status');

    // Give the drain a chance to (not) fire.
    await new Promise((r) => setTimeout(r, 400));
    const items = ctx.sessionStore.readTranscript(session.sessionId);
    const stopped = items.at(-1);
    assert.equal(stopped.kind, 'stopped', 'the terminal marker must persist after the partial reply');
    assert.ok(items.some((item) => item.kind === 'assistant' && item.turnId === stopped.turnId && item.text));
    assert.equal(
      items.filter((i) => i.kind === 'user' && i.text === 'must not run').length,
      0,
      'a cancelled turn must not run queued prompts',
    );

    const p = await ctx.hub.poll({ afterSeq: 0, timeoutMs: 60, viewId: 'cancel-check' });
    const queueEvents = p.events.filter((e) => e.type === 'session/queue');
    assert.ok(
      queueEvents.some((e) => e.payload.count === 0),
      'the queue must be cleared and reported when the turn is cancelled',
    );
  } finally {
    ctx.cleanup();
  }
});

// #68: stub agent whose `session/load` returns no configOptions, matching ACP agents that
// restore a session without resending config options. Used to prove a crash/respawn does not
// wipe cached or persisted effort state, and that model switches still hide the effort pill.
function makeEffortRestoreEnv() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-effort-restore-'));
  const repo = path.join(dataDir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [
        { id: 'mock-restore', name: 'Mock Restore', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] },
      ],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-restore', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const state = { degraded: false };

  const buildMeta = (modelId) => {
    const withEffort = modelId !== 'm-no-effort';
    return {
      currentModeId: 'ask',
      currentModelId: modelId,
      models: [
        { id: 'm-effort', name: 'Effort Model' },
        { id: 'm-no-effort', name: 'Plain Model' },
      ],
      modes: [{ id: 'ask', name: 'Ask' }],
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          currentValue: modelId,
          options: [
            { value: 'm-effort', name: 'Effort Model' },
            { value: 'm-no-effort', name: 'Plain Model' },
          ],
        },
        ...(withEffort
          ? [
              {
                id: 'thought_level',
                name: 'Effort',
                category: 'thought_level',
                type: 'select',
                currentValue: 'low',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'high', name: 'High' },
                ],
              },
            ]
          : []),
      ],
      effort: withEffort
        ? {
            configId: 'thought_level',
            name: 'Effort',
            currentValue: 'low',
            options: [
              { id: 'low', name: 'Low', description: '' },
              { id: 'high', name: 'High', description: '' },
            ],
          }
        : null,
    };
  };

  const connectionFactory = (opts) => {
    const sessionMeta = new Map();
    let seq = 0;
    return {
      sessionMeta,
      getStatus: () => ({ agentId: opts.agent.id, state: state.degraded ? 'restarting' : 'ready', pid: 1234, lastError: null }),
      getCapabilities: () => ({ loadSession: true, sessionCapabilities: {} }),
      ensureStarted: async () => ({ agentInfo: { name: 'Mock' }, agentCapabilities: { loadSession: true } }),
      createSession: async ({ modelId } = {}) => {
        const acpSessionId = `acp_restore_${++seq}`;
        const meta = buildMeta(modelId || 'm-effort');
        sessionMeta.set(acpSessionId, meta);
        return { acpSessionId, ...meta };
      },
      loadSession: async ({ acpSessionId }) => {
        const existing = sessionMeta.get(acpSessionId) || buildMeta('m-effort');
        // A bare session/load result: no configOptions are reported.
        const meta = {
          currentModeId: existing.currentModeId,
          currentModelId: existing.currentModelId,
          models: existing.models,
          modes: existing.modes,
          configOptions: [],
        };
        sessionMeta.set(acpSessionId, meta);
        return { acpSessionId, ...meta };
      },
      setMode: async () => ({ ok: true }),
      setModel: async (acpSessionId, nextModel) => {
        sessionMeta.set(acpSessionId, buildMeta(nextModel));
        return { ok: true };
      },
      setConfigOption: async (acpSessionId, configId, value) => {
        const cur = sessionMeta.get(acpSessionId) || buildMeta('m-effort');
        const next = buildMeta(cur.currentModelId);
        const effortOption = next.configOptions.find((o) => o.id === configId);
        if (effortOption) {
          effortOption.currentValue = value;
          if (next.effort) next.effort.currentValue = value;
        }
        sessionMeta.set(acpSessionId, next);
        return { configOptions: next.configOptions };
      },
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
    state,
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    hub,
    cleanup: async () => {
      await hub.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('rebinding a session whose loadSession omits configOptions keeps cached and persisted effort (#68)', async () => {
  const ctx = makeEffortRestoreEnv();
  try {
    const created = await ctx.hub.createSession({ agentId: 'mock-restore', cwd: ctx.repo, modelId: 'm-effort', focus: true });
    assert.equal(created.capabilities.effort?.currentValue, 'low');
    assert.equal(created.session.effortConfigId, 'thought_level');
    assert.equal(created.session.effortValue, 'low');

    // Simulate a crash/respawn where the connection is rebuilt before the next RPC.
    ctx.state.degraded = true;
    const opened = await ctx.hub.openSession(created.session.sessionId);
    assert.equal(opened.capabilities.effort?.currentValue, 'low', 'capabilities must fall back to the cached effort');
    assert.equal(opened.capabilities.effort?.configId, 'thought_level');

    const persisted = ctx.sessionStore.get(created.session.sessionId);
    assert.equal(persisted.effortConfigId, 'thought_level', 'persisted effort config must not be wiped');
    assert.equal(persisted.effortValue, 'low', 'persisted effort value must not be wiped');

    const cachedCaps = ctx.hub.bootstrap().agents.find((a) => a.id === 'mock-restore')?.capabilities;
    assert.equal(cachedCaps?.effort?.currentValue, 'low', 'agent meta cache must not be clobbered with null');
  } finally {
    await ctx.cleanup();
  }
});

test('respawn after a crash emits session/meta with restored effort (#68)', async () => {
  const ctx = makeEffortRestoreEnv();
  try {
    const created = await ctx.hub.createSession({ agentId: 'mock-restore', cwd: ctx.repo, modelId: 'm-effort', focus: true });
    ctx.state.degraded = true;
    const afterSeq = ctx.eventBus.getSeq();
    const { sessionId } = await ctx.hub.sendUserPrompt({ sessionId: created.session.sessionId, text: 'follow up after crash' });
    await ctx.hub.waitForTurn({ sessionId, waitSec: 5 });

    const events = (await ctx.hub.poll({ afterSeq, timeoutMs: 100, viewId: 'restore-meta' })).events;
    assert.ok(
      events.some(
        (e) => e.type === 'session/meta' && e.payload?.sessionId === sessionId && e.payload?.effort?.currentValue === 'low',
      ),
      'a respawn must emit session/meta with the restored effort so open tabs refresh',
    );
  } finally {
    await ctx.cleanup();
  }
});

test('switching to a model whose configOptions omit effort still reports effort: null (#68)', async () => {
  const ctx = makeEffortRestoreEnv();
  try {
    const created = await ctx.hub.createSession({ agentId: 'mock-restore', cwd: ctx.repo, modelId: 'm-effort', focus: true });
    ctx.state.degraded = false;
    const afterSeq = ctx.eventBus.getSeq();

    const cfg = await ctx.hub.configureSession({
      sessionId: created.session.sessionId,
      agentId: 'mock-restore',
      modelId: 'm-no-effort',
    });

    assert.equal(cfg.capabilities.effort, null, 'a model without effort must report effort: null');
    assert.equal(cfg.session.effortConfigId, null);
    assert.equal(cfg.session.effortValue, null);

    const events = (await ctx.hub.poll({ afterSeq, timeoutMs: 100, viewId: 'restore-null' })).events;
    assert.ok(
      events.some((e) => e.type === 'session/meta' && e.payload?.sessionId === created.session.sessionId && e.payload?.effort === null),
      'session/meta must carry effort: null so the UI hides the pill',
    );
  } finally {
    await ctx.cleanup();
  }
});

test('usage_update is normalized, persisted, streamed as session/meta, and still finalizes background streams (#76)', async () => {
  const env = makeScriptedEnv();
  const { hub, eventBus, sessionStore, emitRef } = env;
  try {
    const first = await hub.delegatePrompt({ prompt: 'context check', waitSec: 5 });
    assert.equal(first.status, 'completed');

    const seqBefore = eventBus.getSeq();
    // Open a background stream, then end the turn with usage: the finalize from #42
    // must still run even though usage is now captured too (#76).
    emitRef.current({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Post-turn answer' } });
    emitRef.current({ sessionUpdate: 'usage_update', used: 12345, size: 200000, cost: { amount: 0.42, currency: 'usd' } });

    const record = sessionStore.get(first.sessionId);
    assert.deepEqual(
      record.usage,
      { used: 12345, size: 200000, costAmount: 0.42, costCurrency: 'USD' },
      'normalized usage must be persisted on the session record',
    );

    const transcript = sessionStore.readTranscript(first.sessionId);
    const item = transcript.find((i) => i.kind === 'assistant' && i.text === 'Post-turn answer');
    assert.ok(item, 'the background assistant message must still be persisted');
    assert.equal(item.streaming, false, 'usage_update must still finalizeBackgroundStream');

    const events = (await hub.poll({ afterSeq: seqBefore, timeoutMs: 60, viewId: 'usage-76' })).events;
    const meta = events.find((e) => e.type === 'session/meta' && e.payload?.usage);
    assert.ok(meta, 'session/meta must carry the usage payload so the UI meter updates live');
    assert.equal(meta.payload.sessionId, first.sessionId);
    assert.equal('agentId' in meta.payload, false, 'usage meta is session-scoped and must not fake an agentId');
    assert.deepEqual(meta.payload.usage, { used: 12345, size: 200000, costAmount: 0.42, costCurrency: 'USD' });

    // Bootstrap (reload / tab switch) restores the persisted usage from the record.
    const boot = hub.bootstrap();
    assert.deepEqual(boot.sessions.find((s) => s.sessionId === first.sessionId).usage, record.usage);
    assert.deepEqual(boot.activeSession.usage, record.usage);

    // Later unrelated updates must not clobber the persisted usage.
    sessionStore.update(first.sessionId, { title: 'renamed later' });
    assert.deepEqual(sessionStore.get(first.sessionId).usage, record.usage);
  } finally {
    await hub.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('usage_update accepts contextUsed/contextSize and nested usage variants but ignores garbage (#76)', async () => {
  const env = makeScriptedEnv();
  const { hub, eventBus, sessionStore, emitRef } = env;
  try {
    const first = await hub.delegatePrompt({ prompt: 'variant check', waitSec: 5 });
    assert.equal(first.status, 'completed');

    // Agent-variant flat keys.
    let seqBefore = eventBus.getSeq();
    emitRef.current({ sessionUpdate: 'usage_update', contextUsed: 8000, contextSize: 32000 });
    assert.deepEqual(sessionStore.get(first.sessionId).usage, { used: 8000, size: 32000, costAmount: null, costCurrency: null });
    let events = (await hub.poll({ afterSeq: seqBefore, timeoutMs: 60, viewId: 'usage-variants-a' })).events;
    assert.ok(events.some((e) => e.type === 'session/meta' && e.payload?.usage?.used === 8000));

    // Nested `usage` object.
    seqBefore = eventBus.getSeq();
    emitRef.current({ sessionUpdate: 'usage_update', usage: { used: 500, size: 1000000, cost: { amount: 0.05, currency: 'EUR' } } });
    assert.deepEqual(sessionStore.get(first.sessionId).usage, { used: 500, size: 1000000, costAmount: 0.05, costCurrency: 'EUR' });

    // Size-only payload still counts as structured usage.
    emitRef.current({ sessionUpdate: 'usage_update', size: 4096 });
    assert.deepEqual(sessionStore.get(first.sessionId).usage, { used: null, size: 4096, costAmount: null, costCurrency: null });

    // Garbage payloads are ignored: no persist, no session/meta.
    seqBefore = eventBus.getSeq();
    emitRef.current({ sessionUpdate: 'usage_update' });
    emitRef.current({ sessionUpdate: 'usage_update', used: 'many', size: null });
    emitRef.current({ sessionUpdate: 'usage_update', used: -5, size: Number.NaN });
    emitRef.current({ sessionUpdate: 'usage_update', usage: 'n/a' });
    events = (await hub.poll({ afterSeq: seqBefore, timeoutMs: 60, viewId: 'usage-variants-b' })).events;
    assert.equal(
      events.some((e) => e.type === 'session/meta' && e.payload?.usage),
      false,
      'payloads without numeric usage must not emit session/meta',
    );
    assert.deepEqual(sessionStore.get(first.sessionId).usage, { used: null, size: 4096, costAmount: null, costCurrency: null });
  } finally {
    await hub.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('a usage_update replayed during session/load neither persists nor notifies (#76)', async () => {
  const env = makeScriptedEnv({ usageOnLoad: { sessionUpdate: 'usage_update', used: 999999, size: 1000000 } });
  const { hub, sessionStore, connectionFactory } = env;
  let hub2 = null;
  try {
    const first = await hub.delegatePrompt({ prompt: 'first turn', waitSec: 5 });
    assert.equal(first.status, 'completed');
    assert.equal(sessionStore.get(first.sessionId).usage, undefined, 'a fresh session has no usage yet');
    await hub.close();

    // A fresh hub resumes through `session/load`; usage replayed there is historical.
    const seqBefore = env.eventBus.getSeq();
    hub2 = createAcpHub({
      prefsStore: env.prefsStore,
      workspaceStore: env.workspaceStore,
      sessionStore,
      agentRegistry: env.agentRegistry,
      eventBus: env.eventBus,
      connectionFactory,
    });
    const second = await hub2.delegatePrompt({ prompt: 'second turn', sessionId: first.sessionId, waitSec: 5 });
    assert.equal(second.status, 'completed');
    assert.equal(
      sessionStore.get(first.sessionId).usage,
      undefined,
      'a usage_update replayed while session/load is in flight must not persist',
    );

    // Live post-turn usage still streams.
    env.emitRef.current({ sessionUpdate: 'usage_update', used: 12, size: 100 });
    assert.deepEqual(sessionStore.get(first.sessionId).usage, { used: 12, size: 100, costAmount: null, costCurrency: null });
    const events = (await hub2.poll({ afterSeq: seqBefore, timeoutMs: 60, viewId: 'usage-76-load' })).events;
    assert.ok(events.some((e) => e.type === 'session/meta' && e.payload?.usage?.used === 12));
  } finally {
    if (hub2) await hub2.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});
