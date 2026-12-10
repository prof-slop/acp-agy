// #158: creating a tab must not eagerly bind an ACP session. session/new writes a
// permanent (title-less) row into the agent's own store (e.g. OpenCode Desktop shows
// it as a blank "New session"), so binds are deferred until the first prompt. When a
// failed session/load forces a rebind, the orphaned previous ACP session is removed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';

function makeEnv() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-158-'));
  const repo = path.join(dataDir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: ['-e', 'process.exit(0)'] }],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();

  const stats = { createCalls: 0, loadCalls: 0, promptCalls: 0, deleted: [], closed: [], seq: 0 };
  const flags = { loadFails: false, deleteFails: false };
  const factory = (opts) => {
    const sessionMeta = new Map();
    const acpToLocalSession = new Map();
    const meta = () => ({
      currentModeId: 'ask',
      currentModelId: 'm1',
      models: [{ id: 'm1', name: 'M1' }],
      modes: [{ id: 'ask', name: 'Ask' }],
      configOptions: [],
      effort: null,
    });
    return {
      sessionMeta,
      acpToLocalSession,
      getStatus: () => ({ agentId: opts.agent.id, state: 'ready', pid: 1234, lastError: null }),
      getCapabilities: () => ({ loadSession: true, sessionCapabilities: { delete: {}, close: {} } }),
      ensureStarted: async () => ({
        agentInfo: { name: 'Mock A' },
        agentCapabilities: { loadSession: true, sessionCapabilities: { delete: {}, close: {} } },
      }),
      createSession: async ({ localSessionId, modelId } = {}) => {
        stats.createCalls += 1;
        const acpSessionId = `acp_${++stats.seq}`;
        if (localSessionId) acpToLocalSession.set(acpSessionId, localSessionId);
        const m = { ...meta(), currentModelId: modelId || 'm1' };
        sessionMeta.set(acpSessionId, m);
        return { acpSessionId, ...m };
      },
      loadSession: async ({ acpSessionId, localSessionId } = {}) => {
        stats.loadCalls += 1;
        if (flags.loadFails) throw new Error('simulated session/load failure');
        if (localSessionId) acpToLocalSession.set(acpSessionId, localSessionId);
        sessionMeta.set(acpSessionId, meta());
        return { acpSessionId, ...meta() };
      },
      setMode: async () => ({ ok: true }),
      setModel: async () => ({ ok: true }),
      setConfigOption: async () => ({ configOptions: [] }),
      sendPrompt: async () => {
        stats.promptCalls += 1;
        return { stopReason: 'end_turn' };
      },
      deleteSession: async (sid) => {
        stats.deleted.push(sid);
        sessionMeta.delete(sid);
        acpToLocalSession.delete(sid);
        return flags.deleteFails ? { ok: false, error: 'simulated delete failure' } : { ok: true };
      },
      closeSession: async (sid) => {
        stats.closed.push(sid);
        sessionMeta.delete(sid);
        acpToLocalSession.delete(sid);
        return { ok: true };
      },
      close: () => {},
    };
  };

  const makeHub = () =>
    createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus, connectionFactory: factory });
  const hub = makeHub();

  return {
    dataDir,
    repo,
    sessionStore,
    flags,
    stats,
    factory,
    makeHub,
    hub,
    cleanup: async (h = hub) => {
      await h.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return predicate();
}

test('createSession with deferBind creates no ACP session until the first prompt (#158)', async () => {
  const env = makeEnv();
  try {
    const created = await env.hub.createSession({
      agentId: 'mock-a',
      cwd: env.repo,
      mode: 'ask',
      focus: true,
      deferBind: true,
    });
    const sid = created.session.sessionId;
    assert.equal(env.stats.createCalls, 0, 'deferBind create must not call session/new');
    assert.ok(!env.sessionStore.get(sid).acpSessionId, 'the shell has no ACP session yet');
    assert.equal(env.sessionStore.get(sid).bindDeferred, true, 'the deferred shell is flagged persistently');

    const opened = await env.hub.openSession(sid, { focus: true, backgroundBind: true });
    assert.ok(Array.isArray(opened.transcript));
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(env.stats.createCalls, 0, 'opening a never-bound tab must not create a blank ACP session');

    await env.hub.sendUserPrompt({ sessionId: sid, text: 'hello there' });
    const prompted = await waitFor(() => env.stats.promptCalls === 1 && Boolean(env.sessionStore.get(sid)?.acpSessionId));
    assert.equal(prompted, true, 'first prompt binds and sends exactly one turn');
    assert.equal(env.stats.createCalls, 1, 'first prompt binds exactly one ACP session');
    assert.ok(!env.sessionStore.get(sid).bindDeferred, 'the deferred flag clears once bound');
  } finally {
    await env.cleanup();
  }
});

test('acp_session_create and delegatePrompt create with deferBind (#158)', () => {
  const serverSrc = readFileSync(path.resolve('src/server/mcp-server.mjs'), 'utf8');
  assert.match(serverSrc, /createSession\(\{[^}]*deferBind:\s*true[^}]*\}\)/);
  assert.doesNotMatch(serverSrc, /createSession\(\{[^}]*backgroundBind:\s*true[^}]*\}\)/);

  const delegationSrc = readFileSync(path.resolve('src/server/delegation.mjs'), 'utf8');
  assert.match(delegationSrc, /createSession\(\{\s*agentId: targetAgent,[\s\S]*?deferBind:\s*true,[\s\S]*?\}\);/);
});

test('delegatePrompt stageOnly creates a tab without binding an ACP session (#158)', async () => {
  const env = makeEnv();
  try {
    const res = await env.hub.delegatePrompt({ prompt: 'stage this note', agent: 'mock-a', newSession: true, stageOnly: true });
    assert.equal(res.status, 'staged');
    assert.equal(env.stats.createCalls, 0, 'a staged drop-off must not call session/new');
    assert.ok(res.sessionId);
    assert.ok(!env.sessionStore.get(res.sessionId).acpSessionId, 'staged tab stays unbound until sent');
  } finally {
    await env.cleanup();
  }
});

test('failed session/load rebind deletes the orphaned previous ACP session (#158)', async () => {
  const env = makeEnv();
  let hub2 = null;
  try {
    const created = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, mode: 'ask', focus: true });
    const sid = created.session.sessionId;
    const oldAcpId = env.sessionStore.get(sid).acpSessionId;
    assert.ok(oldAcpId, 'synchronous create binds the ACP session');
    assert.equal(env.stats.createCalls, 1);

    // Simulate a server restart: fresh hub (no in-memory runtime), load now fails.
    // Hub shutdown closes bound sessions, so reset the recordings before the rebind.
    await env.hub.close();
    env.stats.deleted.length = 0;
    env.stats.closed.length = 0;
    env.flags.loadFails = true;
    hub2 = env.makeHub();

    await hub2.openSession(sid, { focus: true, backgroundBind: false });
    assert.equal(env.stats.loadCalls >= 1, true, 'rebind attempts session/load first');
    assert.equal(env.stats.createCalls, 2, 'failed load rebinds with a fresh ACP session');
    const newAcpId = env.sessionStore.get(sid).acpSessionId;
    assert.ok(newAcpId && newAcpId !== oldAcpId, 'the fresh ACP session id replaces the old one');
    assert.deepEqual(env.stats.deleted, [oldAcpId], 'the orphaned previous ACP session is deleted');
    assert.deepEqual(env.stats.closed, [], 'session/close is not needed when delete succeeds');
  } finally {
    if (hub2) await hub2.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('failed session/load rebind falls back to session/close when delete fails (#158)', async () => {
  const env = makeEnv();
  let hub2 = null;
  try {
    const created = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, mode: 'ask', focus: true });
    const sid = created.session.sessionId;
    const oldAcpId = env.sessionStore.get(sid).acpSessionId;
    assert.ok(oldAcpId);

    await env.hub.close();
    env.stats.deleted.length = 0;
    env.stats.closed.length = 0;
    env.flags.loadFails = true;
    env.flags.deleteFails = true;
    hub2 = env.makeHub();

    await hub2.openSession(sid, { focus: true, backgroundBind: false });
    const newAcpId = env.sessionStore.get(sid).acpSessionId;
    assert.ok(newAcpId && newAcpId !== oldAcpId, 'rebind still succeeds when orphan cleanup delete fails');
    assert.deepEqual(env.stats.deleted, [oldAcpId], 'session/delete is attempted first');
    assert.deepEqual(env.stats.closed, [oldAcpId], 'session/close is the fallback');
  } finally {
    if (hub2) await hub2.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});
