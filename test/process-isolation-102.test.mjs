import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { AcpConnection } from '../src/server/acp-connection.mjs';

function makeEnv({ connectionFactory, isolatedIdleMs, reaperIntervalMs } = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-iso-102-'));
  const repo = path.join(dataDir, 'repo');
  mkdirSync(repo, { recursive: true });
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
    dataDir,
    connectionFactory,
    isolatedIdleMs,
    reaperIntervalMs,
  });
  return {
    dataDir,
    repo,
    hub,
    sessionStore,
    async cleanup() {
      await hub.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function makeTrackedFactory({ onPrompt } = {}) {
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
    const record = {
      id,
      connectionKey: opts.connectionKey,
      agentId: opts.agent.id,
      closed: false,
      crashed: false,
      prompts: [],
      loadedSessions: [],
      crash(reason = 'SIGKILL') {
        record.crashed = true;
        conn._state = 'error';
        const affectedSessions = Array.from(new Set(acpToLocal.values()));
        acpToLocal.clear();
        conn.sessionMeta.clear();
        opts.onChildExit?.({ agentId: opts.agent.id, reason, affectedSessions });
      },
    };
    const conn = {
      _state: 'ready',
      sessionMeta: new Map(),
      acpToLocalSession: acpToLocal,
      getStatus: () => ({ agentId: opts.agent.id, state: conn._state, pid: 10000 + id, lastError: null }),
      getCapabilities: () => ({ loadSession: true, sessionCapabilities: {} }),
      ensureStarted: async () => {
        conn._state = 'ready';
        return { agentInfo: { name: 'Mock' }, agentCapabilities: { loadSession: true } };
      },
      createSession: async ({ localSessionId } = {}) => {
        const acpSessionId = `acp_${id}_${++acpSeq}`;
        if (localSessionId) acpToLocal.set(acpSessionId, localSessionId);
        conn.sessionMeta.set(acpSessionId, meta());
        return { acpSessionId, ...meta() };
      },
      loadSession: async ({ acpSessionId, localSessionId } = {}) => {
        record.loadedSessions.push(acpSessionId);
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
        record.prompts.push({ acpSessionId, localSessionId, text });
        if (typeof onPrompt === 'function') {
          await onPrompt({ record, acpSessionId, localSessionId, text, opts });
        }
        opts.onSessionUpdate?.({
          acpSessionId,
          localSessionId,
          agentId: opts.agent.id,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `reply-from-conn-${id}:${text}` } },
        });
        return { stopReason: 'end_turn' };
      },
      close: () => {
        record.closed = true;
        conn._state = 'idle';
      },
    };
    record.conn = conn;
    created.push(record);
    return conn;
  };

  return { factory, created };
}

test('#102 default sessions share one connection (connectionKey = agentId)', async () => {
  const { factory, created } = makeTrackedFactory();
  const env = makeEnv({ connectionFactory: factory });
  try {
    const s1 = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo });
    const s2 = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo });

    assert.equal(created.length, 1);
    assert.equal(created[0].connectionKey, 'mock-a');
    assert.equal(s1.session.isolateProcess, undefined);
    assert.equal(s2.session.isolateProcess, undefined);

    const r1 = await env.hub.delegatePrompt({ sessionId: s1.session.sessionId, prompt: 'hello-1' });
    const r2 = await env.hub.delegatePrompt({ sessionId: s2.session.sessionId, prompt: 'hello-2' });
    assert.equal(r1.status, 'completed');
    assert.equal(r2.status, 'completed');
    assert.equal(r1.responseText, 'reply-from-conn-1:hello-1');
    assert.equal(r2.responseText, 'reply-from-conn-1:hello-2');
    assert.equal(created.length, 1);
  } finally {
    await env.cleanup();
  }
});

test('#102 isolated sessions spawn distinct processes (connectionKey = agentId:sessionId) and persist isolateProcess', async () => {
  const realConns = [];
  const env = makeEnv({
    connectionFactory: (opts) => {
      const conn = new AcpConnection(opts);
      realConns.push({ connectionKey: opts.connectionKey, conn });
      return conn;
    },
  });
  try {
    const shared = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo });
    const iso1 = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, isolateProcess: true });
    const iso2 = await env.hub.delegatePrompt({
      agent: 'mock-a',
      cwd: env.repo,
      prompt: 'hi from iso2',
      newSession: true,
      isolateProcess: true,
    });

    assert.equal(iso1.session.isolateProcess, true);
    assert.equal(env.sessionStore.get(iso1.session.sessionId).isolateProcess, true);
    assert.equal(env.sessionStore.get(iso2.sessionId).isolateProcess, true);

    assert.equal(realConns.length, 3);
    assert.equal(realConns[0].connectionKey, 'mock-a');
    assert.equal(realConns[1].connectionKey, `mock-a:${iso1.session.sessionId}`);
    assert.equal(realConns[2].connectionKey, `mock-a:${iso2.sessionId}`);

    const pids = realConns.map((c) => c.conn.getStatus().pid);
    assert.equal(new Set(pids).size, 3, `Expected 3 distinct PIDs, got ${JSON.stringify(pids)}`);
    assert.equal(iso2.status, 'completed');
  } finally {
    await env.cleanup();
  }
});

test('#102 crashing an isolated session leaves shared and sibling isolated sessions alive and responsive', async () => {
  const { factory, created } = makeTrackedFactory();
  const env = makeEnv({ connectionFactory: factory });
  try {
    const shared = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo });
    const iso1 = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, isolateProcess: true });
    const iso2 = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, isolateProcess: true });

    assert.equal(created.length, 3);
    const sharedConn = created[0];
    const iso1Conn = created[1];
    const iso2Conn = created[2];

    // Crash iso1's process
    iso1Conn.crash('SIGKILL');

    // Shared and iso2 must stay on their original connections without respawning
    const rShared = await env.hub.delegatePrompt({ sessionId: shared.session.sessionId, prompt: 'still-here-shared' });
    const rIso2 = await env.hub.delegatePrompt({ sessionId: iso2.session.sessionId, prompt: 'still-here-iso2' });
    assert.equal(rShared.status, 'completed');
    assert.equal(rShared.responseText, `reply-from-conn-${sharedConn.id}:still-here-shared`);
    assert.equal(rIso2.status, 'completed');
    assert.equal(rIso2.responseText, `reply-from-conn-${iso2Conn.id}:still-here-iso2`);
    assert.equal(created.length, 3);

    // Follow-up on crashed iso1 transparently spawns a fresh isolated connection
    const rIso1 = await env.hub.delegatePrompt({ sessionId: iso1.session.sessionId, prompt: 'recovered-iso1' });
    assert.equal(rIso1.status, 'completed');
    assert.equal(created.length, 4);
    assert.equal(created[3].connectionKey, `mock-a:${iso1.session.sessionId}`);
    assert.equal(rIso1.responseText, `reply-from-conn-4:recovered-iso1`);
  } finally {
    await env.cleanup();
  }
});

test('#102 idle reaper closes inactive isolated connections, skips active turns, and respawns cleanly on follow-up', async () => {
  let releaseActiveTurn = null;
  const activeTurnGate = new Promise((resolve) => {
    releaseActiveTurn = resolve;
  });

  const { factory, created } = makeTrackedFactory({
    onPrompt: async ({ text }) => {
      if (text === 'hold-open') {
        await activeTurnGate;
      }
    },
  });

  const env = makeEnv({
    connectionFactory: factory,
    isolatedIdleMs: 60,
    reaperIntervalMs: 20,
  });

  try {
    const shared = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo });
    const isoIdle = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, isolateProcess: true });
    const isoBusy = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, isolateProcess: true });

    const sharedConn = created[0];
    const isoIdleConn = created[1];
    const isoBusyConn = created[2];

    // Start an active turn on isoBusy that outlasts isolatedIdleMs
    const busyPromise = env.hub.delegatePrompt({
      sessionId: isoBusy.session.sessionId,
      prompt: 'hold-open',
      waitSec: 5,
    });

    // Wait past isolatedIdleMs + reaperIntervalMs
    await new Promise((r) => setTimeout(r, 140));

    // isoIdle should have been reaped; shared and isoBusy must remain open
    assert.equal(isoIdleConn.closed, true, 'inactive isolated connection should be reaped');
    assert.equal(sharedConn.closed, false, 'shared connection must never be reaped');
    assert.equal(isoBusyConn.closed, false, 'isolated connection with active turn must not be reaped');

    // Release active turn on isoBusy and confirm it finishes cleanly
    releaseActiveTurn();
    const busyRes = await busyPromise;
    assert.equal(busyRes.status, 'completed');
    assert.equal(busyRes.responseText, `reply-from-conn-${isoBusyConn.id}:hold-open`);

    // Send a follow-up prompt to the reaped isoIdle session -> spawns fresh isolated connection & loads session
    const followUp = await env.hub.delegatePrompt({
      sessionId: isoIdle.session.sessionId,
      prompt: 'after-reap',
    });
    assert.equal(followUp.status, 'completed');
    assert.equal(created.length, 4);
    assert.equal(created[3].connectionKey, `mock-a:${isoIdle.session.sessionId}`);
    assert.equal(created[3].loadedSessions.length, 1);
    assert.equal(followUp.responseText, 'reply-from-conn-4:after-reap');
  } finally {
    releaseActiveTurn?.();
    await env.cleanup();
  }
});

test('#102 deleting an isolated session closes its dedicated connection', async () => {
  const { factory, created } = makeTrackedFactory();
  const env = makeEnv({ connectionFactory: factory });
  try {
    const shared = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo });
    const iso = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, isolateProcess: true });

    assert.equal(created.length, 2);
    const sharedConn = created[0];
    const isoConn = created[1];

    await env.hub.deleteSession(iso.session.sessionId);
    assert.equal(isoConn.closed, true, 'isolated connection should close promptly on deleteSession');
    assert.equal(sharedConn.closed, false, 'shared connection must remain open');

    // Shared session still works
    const res = await env.hub.delegatePrompt({ sessionId: shared.session.sessionId, prompt: 'after-delete' });
    assert.equal(res.status, 'completed');
  } finally {
    await env.cleanup();
  }
});

test('#102 late onChildExit from a reaped isolated connection does not wipe respawned runtime', async () => {
  const { factory, created } = makeTrackedFactory();
  const env = makeEnv({ connectionFactory: factory, isolatedIdleMs: 40, reaperIntervalMs: 15 });
  try {
    const iso = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, isolateProcess: true });
    const oldConn = created[0];
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(oldConn.closed, true);

    // Respawn on a fresh isolated connection
    const first = await env.hub.delegatePrompt({ sessionId: iso.session.sessionId, prompt: 'respawned' });
    assert.equal(first.status, 'completed');
    assert.equal(created.length, 2);

    // Simulate a late exit event arriving from the already-reaped old connection
    oldConn.crash('SIGTERM');

    // Follow-up should stay on conn-2 without spawning conn-3
    const second = await env.hub.delegatePrompt({ sessionId: iso.session.sessionId, prompt: 'still-conn-2' });
    assert.equal(second.status, 'completed');
    assert.equal(created.length, 2);
    assert.equal(second.responseText, 'reply-from-conn-2:still-conn-2');
  } finally {
    await env.cleanup();
  }
});
