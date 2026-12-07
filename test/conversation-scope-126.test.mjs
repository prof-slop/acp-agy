// #126: side-pane workspace resolution is scoped per Antigravity conversation via
// the MCP request metadata key `_meta["antigravity.google/conversation_id"]`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MAX_CONVERSATIONS, syncWorkspacePayload } from '../scripts/sync-workspace-hook.mjs';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { CONVERSATION_META_KEY, createAcpServer } from '../src/server/mcp-server.mjs';
import { createSseServer } from '../src/server/sse-server.mjs';

const NO_ENV = { env: {} };
const readActive = (dir) => JSON.parse(readFileSync(path.join(dir, 'active-workspace.json'), 'utf8'));

function withDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-126-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

test('hook keeps a bounded per-conversation workspace map next to the legacy fields (#126)', () =>
  withDir((dir) => {
    assert.equal(syncWorkspacePayload({ conversationId: 'conv-a', cwd: '/workspace/proj-a' }, dir, NO_ENV), true);
    assert.equal(
      syncWorkspacePayload({ conversationId: 'conv-b', cwd: '/workspace/proj-b', workspacePaths: ['/workspace/proj-b', '/workspace/lib'] }, dir, NO_ENV),
      true,
    );
    let rec = readActive(dir);
    // Legacy top-level fields still describe the latest invocation.
    assert.equal(rec.cwd, '/workspace/proj-b');
    assert.equal(rec.conversationId, 'conv-b');
    assert.deepEqual(rec.recentWorkspaces, ['/workspace/proj-b', '/workspace/proj-a']);
    assert.equal(typeof rec.updatedAt, 'number');
    // Both conversations are remembered independently.
    assert.equal(rec.conversations['conv-a'].cwd, '/workspace/proj-a');
    assert.deepEqual(rec.conversations['conv-a'].workspacePaths, ['/workspace/proj-a']);
    assert.deepEqual(rec.conversations['conv-b'].workspacePaths, ['/workspace/proj-b', '/workspace/lib']);

    // A subagent / ephemeral worktree never lands in the map.
    assert.equal(syncWorkspacePayload({ conversationId: 'sub', cwd: '/repo/.claude/worktrees/agent-1' }, dir, NO_ENV), false);
    assert.equal(readActive(dir).conversations.sub, undefined);

    // A payload without a conversation id leaves the map intact.
    assert.equal(syncWorkspacePayload({ cwd: '/workspace/proj-c' }, dir, NO_ENV), true);
    rec = readActive(dir);
    assert.deepEqual(Object.keys(rec.conversations).sort(), ['conv-a', 'conv-b']);

    // LRU cap: oldest entries (by updatedAt) are dropped, the newest write survives.
    const conversations = {};
    for (let i = 0; i < MAX_CONVERSATIONS + 20; i += 1) {
      conversations[`old-${i}`] = { cwd: `/workspace/p${i}`, workspacePaths: [`/workspace/p${i}`], updatedAt: 1000 + i };
    }
    writeFileSync(path.join(dir, 'active-workspace.json'), JSON.stringify({ ...rec, conversations }));
    assert.equal(syncWorkspacePayload({ conversationId: 'conv-new', cwd: '/workspace/proj-new' }, dir, NO_ENV), true);
    rec = readActive(dir);
    assert.equal(Object.keys(rec.conversations).length, MAX_CONVERSATIONS);
    assert.ok(rec.conversations['conv-new']);
    assert.equal(rec.conversations['old-0'], undefined, 'oldest entry trimmed');
    assert.ok(rec.conversations[`old-${MAX_CONVERSATIONS + 19}`], 'newest old entry kept');
  }));

test('workspaceStore resolves, overrides and falls back per conversation without clobbering others (#126)', () =>
  withDir((dir) => {
    const a = path.join(dir, 'proj-a');
    const b = path.join(dir, 'proj-b');
    const c = path.join(dir, 'proj-c');
    for (const p of [a, b, c]) mkdirSync(p);
    syncWorkspacePayload({ conversationId: 'conv-a', cwd: a }, dir, NO_ENV);
    syncWorkspacePayload({ conversationId: 'conv-b', cwd: b }, dir, NO_ENV);
    const prefs = createPrefsStore(dir);
    const store = createWorkspaceStore(dir, prefs, dir);

    const wsA = store.getActiveState({ conversationId: 'conv-a' });
    assert.equal(wsA.cwd, a);
    assert.equal(wsA.conversationId, 'conv-a');
    assert.equal(wsA.conversationKnown, true);
    assert.equal(wsA.ownerConversationId, 'conv-a');
    assert.equal(store.getActiveState({ conversationId: 'conv-b' }).cwd, b);
    // Global (no conversation) still follows the latest invocation.
    assert.equal(store.getActiveState().cwd, b);

    // A folder switch in conv-a's pane only moves conv-a.
    const tmp = store.setTemporaryWorkspace(c, { conversationId: 'conv-a' });
    assert.equal(tmp.cwd, c);
    assert.equal(tmp.pinned, false);
    assert.equal(store.getActiveState({ conversationId: 'conv-b' }).cwd, b);
    assert.equal(store.getActiveState().cwd, b);
    assert.equal(prefs.load().pinnedCwd ?? null, null, 'global pin untouched');
    const pinned = store.setManualPin(c, { conversationId: 'conv-b' });
    assert.equal(pinned.pinned, true);
    assert.equal(store.getActiveState().pinned, false);
    assert.equal(prefs.load().pinnedCwd ?? null, null);
    store.clearTemporaryWorkspace({ conversationId: 'conv-b' });
    assert.equal(store.getActiveState({ conversationId: 'conv-b' }).cwd, c, 'clearing a temporary switch keeps a pin');
    assert.equal(store.clearManualPin({ conversationId: 'conv-b' }).cwd, b);
    assert.equal(store.clearTemporaryWorkspace({ conversationId: 'conv-a' }).cwd, a);

    // Unknown conversation: global fallback, frozen, never written to the durable map.
    const wsU = store.getActiveState({ conversationId: 'conv-unknown' });
    assert.equal(wsU.cwd, b);
    assert.equal(wsU.conversationKnown, false);
    assert.equal(readActive(dir).conversations['conv-unknown'], undefined);
    syncWorkspacePayload({ conversationId: 'conv-a', cwd: a }, dir, NO_ENV); // global moves to A
    assert.equal(store.getActiveState().cwd, a);
    assert.equal(store.getActiveState({ conversationId: 'conv-unknown' }).cwd, b, 'another conversation never moves it');
    // Its own temporary switch stays local to it.
    assert.equal(store.setTemporaryWorkspace(c, { conversationId: 'conv-unknown' }).cwd, c);
    assert.equal(store.getActiveState({ conversationId: 'conv-a' }).cwd, a);
    store.clearTemporaryWorkspace({ conversationId: 'conv-unknown' });
    // Once its hook writes, the real entry wins.
    syncWorkspacePayload({ conversationId: 'conv-unknown', cwd: c }, dir, NO_ENV);
    const known = store.getActiveState({ conversationId: 'conv-unknown' });
    assert.equal(known.cwd, c);
    assert.equal(known.conversationKnown, true);
  }));

test('a pre-#126 active-workspace.json (no conversations map) still resolves its own conversation (#126)', () =>
  withDir((dir) => {
    writeFileSync(
      path.join(dir, 'active-workspace.json'),
      JSON.stringify({ cwd: '/workspace/legacy', workspacePaths: ['/workspace/legacy'], conversationId: 'conv-l', updatedAt: 5, recentWorkspaces: [] }),
    );
    const store = createWorkspaceStore(dir, createPrefsStore(dir), dir);
    const ws = store.getActiveState({ conversationId: 'conv-l' });
    assert.equal(ws.cwd, '/workspace/legacy');
    assert.equal(ws.conversationKnown, true);
    assert.equal(ws.conversationId, 'conv-l');
  }));

async function setupMcp() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-126-mcp-'));
  const repoA = path.join(dir, 'proj-a');
  const repoB = path.join(dir, 'proj-b');
  const repoC = path.join(dir, 'proj-c');
  for (const p of [repoA, repoB, repoC]) mkdirSync(p);
  writeFileSync(path.join(repoB, 'only-in-b.ts'), 'export {};\n');
  writeFileSync(
    path.join(dir, 'agents.json'),
    JSON.stringify({ agents: [{ id: 'mock', name: 'Mock', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }] }),
  );
  syncWorkspacePayload({ conversationId: 'conv-b', cwd: repoB }, dir, NO_ENV);
  syncWorkspacePayload({ conversationId: 'conv-a', cwd: repoA }, dir, NO_ENV);

  const prefsStore = createPrefsStore(dir);
  prefsStore.save({ agent: 'mock', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dir, prefsStore, dir);
  const sessionStore = createSessionStore(dir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: dir });
  const eventBus = createEventBus();
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus, dataDir: dir });
  const server = createAcpServer({ hub, workspaceStore, eventBus, appHtmlPath: path.join(dir, 'missing.html') });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-126', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const call = async (name, args = {}, conversationId = null) => {
    const res = await client.callTool({
      name,
      arguments: args,
      ...(conversationId ? { _meta: { [CONVERSATION_META_KEY]: conversationId } } : {}),
    });
    assert.ok(!res.isError, `${name} failed: ${res.content?.[0]?.text}`);
    return res.structuredContent;
  };
  const hookFires = (conversationId, cwd) => syncWorkspacePayload({ conversationId, cwd }, dir, NO_ENV);
  const workspaceEvents = (res) => res.events.filter((e) => e.type.startsWith('workspace/'));

  return {
    dir, repoA, repoB, repoC, hub, sessionStore, call, hookFires, workspaceEvents,
    async cleanup() {
      await client.close();
      await hub.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('two conversations in different projects bootstrap, focus and poll independently via _meta (#126)', async () => {
  const env = await setupMcp();
  try {
    const { call, repoA, repoB } = env;
    const bootA = await call('acp_bootstrap', {}, 'conv-a');
    const bootB = await call('acp_bootstrap', {}, 'conv-b');
    const bootGlobal = await call('acp_bootstrap', {});
    assert.equal(bootA.workspace.cwd, repoA);
    assert.equal(bootA.ownerConversationId, 'conv-a');
    assert.equal(bootB.workspace.cwd, repoB, 'conv-b pane shows its own project, not the last-invoked one');
    assert.equal(bootB.workspace.conversationId, 'conv-b');
    assert.equal(bootGlobal.workspace.cwd, repoA, 'global view follows the latest invocation');
    assert.equal(bootGlobal.ownerConversationId, null);

    // open_acp / acp_list_agents / acp_workspace_files resolve the caller's workspace.
    assert.equal((await call('open_acp', {}, 'conv-b')).workspace.cwd, repoB);
    assert.equal((await call('acp_list_agents', {}, 'conv-b')).workspace.cwd, repoB);
    const files = await call('acp_workspace_files', { query: 'only' }, 'conv-b');
    assert.equal(files.cwd, repoB);
    assert.deepEqual(files.files, ['only-in-b.ts']);

    // Sessions are created in, and tagged with, the caller's conversation; focus is per conversation.
    const sA = (await call('acp_session_create', { agentId: 'mock' }, 'conv-a')).session;
    const sB1 = (await call('acp_session_create', { agentId: 'mock' }, 'conv-b')).session;
    const sB2 = (await call('acp_session_create', { agentId: 'mock' }, 'conv-b')).session;
    assert.equal(sA.cwd, repoA);
    assert.equal(sA.conversationId, 'conv-a');
    assert.equal(sB1.cwd, repoB);
    assert.equal(sB1.conversationId, 'conv-b');
    await call('acp_session_open', { sessionId: sB1.sessionId }, 'conv-b');
    assert.equal((await call('acp_bootstrap', {}, 'conv-a')).activeSession.sessionId, sA.sessionId);
    assert.equal((await call('acp_bootstrap', {}, 'conv-b')).activeSession.sessionId, sB1.sessionId, 'conv-a activity kept conv-b focus');
    assert.notEqual(sB2.sessionId, sB1.sessionId);

    // acp_read_session without a sessionId reads the caller's focused tab.
    assert.equal((await call('acp_read_session', {}, 'conv-a')).session.sessionId, sA.sessionId);
    assert.equal((await call('acp_read_session', {}, 'conv-b')).session.sessionId, sB1.sessionId);
  } finally {
    await env.cleanup();
  }
});

test("Project A's PreInvocation never moves Project B's pane; the global view still follows (#126)", async () => {
  const env = await setupMcp();
  try {
    const { call, repoA, repoB, repoC, hookFires, workspaceEvents } = env;
    await call('acp_bootstrap', {}, 'conv-a');
    const bootB = await call('acp_bootstrap', {}, 'conv-b');
    const bootGlobal = await call('acp_bootstrap', {});
    const seq = bootB.seq;

    // Conversation A moves to project C (e.g. a new workspace folder in that conversation).
    hookFires('conv-a', repoC);

    const pollB = await call('acp_poll', { afterSeq: seq, timeoutMs: 60, viewId: 'pane-b' }, 'conv-b');
    assert.deepEqual(workspaceEvents(pollB), [], 'conv-b pane gets no workspace event');
    assert.equal(pollB.workspace.cwd, repoB);
    assert.equal((await call('acp_bootstrap', {}, 'conv-b')).workspace.cwd, repoB);

    const pollA = await call('acp_poll', { afterSeq: seq, timeoutMs: 60, viewId: 'pane-a' }, 'conv-a');
    const evA = workspaceEvents(pollA);
    assert.equal(evA.length, 1);
    assert.equal(evA[0].type, 'workspace/changed');
    assert.equal(evA[0].payload.targetConversationId, 'conv-a');
    assert.equal(evA[0].payload.cwd, repoC);

    const pollG = await call('acp_poll', { afterSeq: bootGlobal.seq, timeoutMs: 60, viewId: 'global' });
    const evG = workspaceEvents(pollG);
    assert.equal(evG.length, 1, 'global view sees exactly the global change');
    assert.equal(evG[0].payload.targetConversationId, null);
    assert.equal(evG[0].payload.cwd, repoC);
    assert.ok(pollB.events.every((e) => e.payload?.targetConversationId !== 'conv-a'));

    // An in-flight conv-b poll is not woken early by conv-a's workspace event.
    const idleSeq = (await call('acp_bootstrap', {}, 'conv-b')).seq;
    const t0 = Date.now();
    const pendingB = call('acp_poll', { afterSeq: idleSeq, timeoutMs: 400, viewId: 'pane-b' }, 'conv-b');
    await new Promise((r) => setTimeout(r, 30));
    await call('acp_workspace_set', { cwd: repoB, pin: false }, 'conv-a');
    const quietB = await pendingB;
    assert.deepEqual(workspaceEvents(quietB), []);
    assert.ok(Date.now() - t0 >= 350, 'poll kept waiting past the foreign event');
    assert.ok(quietB.seq > idleSeq, 'cursor still advances past skipped events');
    await call('acp_workspace_set', { followActive: true }, 'conv-a');

    // A folder switch in conv-b's pane is addressed only to conv-b.
    const before = (await call('acp_bootstrap', {}, 'conv-a')).seq;
    const set = await call('acp_workspace_set', { cwd: repoA, pin: false }, 'conv-b');
    assert.equal(set.workspace.cwd, repoA);
    assert.equal((await call('acp_bootstrap', {}, 'conv-a')).workspace.cwd, repoC);
    assert.equal((await call('acp_bootstrap', {})).workspace.cwd, repoC);
    const pollA2 = await call('acp_poll', { afterSeq: before, timeoutMs: 60, viewId: 'pane-a' }, 'conv-a');
    assert.deepEqual(workspaceEvents(pollA2), []);
    const pollB2 = await call('acp_poll', { afterSeq: before, timeoutMs: 60, viewId: 'pane-b' }, 'conv-b');
    assert.equal(workspaceEvents(pollB2)[0]?.payload.targetConversationId, 'conv-b');
    // Follow active returns conv-b to its own project, not the global one.
    assert.equal((await call('acp_workspace_set', { followActive: true }, 'conv-b')).workspace.cwd, repoB);
  } finally {
    await env.cleanup();
  }
});

test('an unknown conversation falls back to the global workspace, then auto-syncs once its hook writes (#126)', async () => {
  const env = await setupMcp();
  try {
    const { call, repoA, repoB, repoC, hookFires, workspaceEvents, dir } = env;
    const boot = await call('acp_bootstrap', {}, 'conv-new');
    assert.equal(boot.workspace.cwd, repoA, 'falls back to the global workspace');
    assert.equal(boot.workspace.conversationKnown, false);
    assert.equal(readActive(dir).conversations['conv-new'], undefined, 'fallback is not written into the map');

    // Another conversation's turn does not drag it along.
    hookFires('conv-b', repoB);
    const quiet = await call('acp_poll', { afterSeq: boot.seq, timeoutMs: 60, viewId: 'pane-new' }, 'conv-new');
    assert.deepEqual(workspaceEvents(quiet), []);
    assert.equal(quiet.workspace.cwd, repoA);

    // Its own hook fires while a poll is in flight: fs.watch wakes it with the new entry.
    const started = Date.now();
    const pending = call('acp_poll', { afterSeq: quiet.seq, timeoutMs: 4000, viewId: 'pane-new' }, 'conv-new');
    await new Promise((r) => setTimeout(r, 50));
    hookFires('conv-new', repoC);
    const woke = await pending;
    const ev = workspaceEvents(woke);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].type, 'workspace/changed');
    assert.equal(ev[0].payload.targetConversationId, 'conv-new');
    assert.equal(ev[0].payload.cwd, repoC);
    assert.equal(ev[0].payload.workspace.conversationKnown, true);
    assert.ok(Date.now() - started < 3000, 'woken by the watcher, not the timeout');
  } finally {
    await env.cleanup();
  }
});

test('SSE forwards the pane conversation to hub.poll (#126)', async () => {
  const calls = [];
  let resolveFirst;
  const first = new Promise((r) => {
    resolveFirst = r;
  });
  const hub = {
    async poll(opts) {
      calls.push(opts);
      resolveFirst();
      await new Promise((r) => setTimeout(r, 20));
      return { seq: 0, events: [] };
    },
  };
  const sse = createSseServer({ hub, heartbeatMs: 50 });
  const cfg = await sse.start();
  const ctrl = new AbortController();
  try {
    const res = await fetch(`${cfg.url}?token=${cfg.token}&viewId=v1&conversationId=conv-b`, { signal: ctrl.signal });
    assert.equal(res.status, 200);
    await first;
    assert.equal(calls[0].callerConversationId, 'conv-b');
  } finally {
    ctrl.abort();
    await sse.close();
  }
});

test('reducer ignores workspace events addressed to another pane scope (#126)', async () => {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/sessionEventReducer.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const { reduceEventBatch } = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
  const wsB = { cwd: '/workspace/proj-b', workspacePaths: ['/workspace/proj-b'], conversationId: 'conv-b', pinned: false, autoSynced: true, hookCwd: '/workspace/proj-b', recentWorkspaces: [], updatedAt: 1 };
  const wsA = { ...wsB, cwd: '/workspace/proj-a', workspacePaths: ['/workspace/proj-a'], conversationId: 'conv-a', hookCwd: '/workspace/proj-a' };
  const state = {
    sessions: [], activeSession: null, transcript: [], agentCaps: {}, sessionEffortMap: {}, prefs: { agent: 'mock', mode: 'ask', modelsByAgent: {} },
    workspace: wsB, workspaceCwd: wsB.cwd, deferredWorkspaceCwd: null, ephemeralCwd: null, composerInsert: { seq: 0, text: '' },
    drafts: {}, queues: {}, attention: {}, errorBanner: null, crashAgentId: null, agents: [], isStreaming: false,
    ownerConversationId: 'conv-b',
  };
  const evt = (type, target, workspace) => ({ type, payload: { cwd: workspace.cwd, cwdChanged: true, workspace, targetConversationId: target } });

  for (const target of ['conv-a', null]) {
    const r = reduceEventBatch(state, { events: [evt('workspace/changed', target, wsA), evt('workspace/hook', target, wsA)] });
    assert.equal(r.resyncs, 0, `event for ${target} must not resync conv-b`);
    assert.equal(r.state.workspace, wsB);
  }
  const mine = reduceEventBatch(state, { events: [evt('workspace/changed', 'conv-b', wsA)] });
  assert.equal(mine.resyncs, 1);
  assert.equal(mine.state.workspace.cwd, wsA.cwd);
  // Global views (no owner) keep reacting to global and legacy untagged events.
  const global = { ...state, ownerConversationId: null };
  assert.equal(reduceEventBatch(global, { events: [evt('workspace/changed', null, wsA)] }).resyncs, 1);
  assert.equal(reduceEventBatch(global, { events: [{ type: 'workspace/changed', payload: { workspace: wsA } }] }).resyncs, 1);
  assert.equal(reduceEventBatch(global, { events: [evt('workspace/changed', 'conv-a', wsA)] }).resyncs, 0);
  // Cross-project and cross-conversation session/created must not hijack a blank pane (#126).
  const sOtherProj = { sessionId: 's-proj-a', agentId: 'mock', cwd: '/workspace/proj-a', conversationId: 'conv-a', title: 'Other proj', createdAt: 1, updatedAt: 1 };
  const sOtherConvo = { sessionId: 's-convo-a', agentId: 'mock', cwd: '/workspace/proj-b', conversationId: 'conv-a', title: 'Other convo', createdAt: 2, updatedAt: 2 };
  const sMine = { sessionId: 's-mine', agentId: 'mock', cwd: '/workspace/proj-b', conversationId: 'conv-b', title: 'Mine', createdAt: 3, updatedAt: 3 };
  const afterOtherProj = reduceEventBatch(state, { events: [{ type: 'session/created', payload: { session: sOtherProj } }] }).state;
  assert.equal(afterOtherProj.sessions.length, 0, 'other project session must not leak into this pane');
  assert.equal(afterOtherProj.activeSession, null);
  const afterOtherConvo = reduceEventBatch(state, { events: [{ type: 'session/created', payload: { session: sOtherConvo } }] }).state;
  assert.equal(afterOtherConvo.sessions.length, 1, 'same-project session may appear in History');
  assert.equal(afterOtherConvo.activeSession, null, 'other conversation session must not hijack blank pane');
  const afterMine = reduceEventBatch(state, { events: [{ type: 'session/created', payload: { session: sMine } }] }).state;
  assert.equal(afterMine.activeSession?.sessionId, 's-mine', 'own conversation session auto-focuses blank pane');
});

test('App binds SSE to the pane conversation from acp_bootstrap (#126)', () => {
  const appSrc = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(appSrc, /ownerConversationIdRef\.current = data\.ownerConversationId \?\? null/);
  assert.match(appSrc, /&conversationId=\$\{encodeURIComponent\(ownerConversationIdRef\.current\)\}/);
  assert.match(appSrc, /ownerConversationId: ownerConversationIdRef\.current/);
});
