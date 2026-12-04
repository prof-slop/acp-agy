import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';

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

test('delegatePrompt reuses idle focused session when agent/cwd match and never mutates prefs on overrides', async () => {
  const ctx = makeTestEnv();
  try {
    const { session } = await ctx.hub.createSession({ agentId: 'mock-a', cwd: ctx.repoA, focus: true });
    const res1 = await ctx.hub.delegatePrompt({ prompt: 'review server', waitSec: 5 });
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

    const final = await ctx.hub.waitForTurn({
      sessionId: first.sessionId,
      turnId: first.turnId,
      waitSec: 5,
      onProgress: (p) => progressEvents.push(p),
    });
    assert.equal(final.status, 'completed');
    assert.match(final.responseText, /chunk-0/);
    assert.ok(progressEvents.length > 0);
  } finally {
    ctx.cleanup();
  }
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
    } finally {
      hub2.close();
    }
  } finally {
    rmSync(ctx.dataDir, { recursive: true, force: true });
  }
});
