import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { build } from 'esbuild';
import { deferred, flushMicrotasks, mountAppHarness } from './helpers/app-harness.mjs';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';

// #125: kept tabs (#124) are tracked in App, scoped to workspace cwd + conversation,
// and a previous conversation's active session must never be latched into a new scope.

async function loadModule(rel) {
  const out = await build({
    entryPoints: [path.resolve(rel)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

const CWD = '/workspace/acp-agy';
const CAPS = { models: [{ id: 'mock-a', name: 'A' }], modes: [{ id: 'ask', name: 'Ask' }], commands: [] };

function session(sessionId, conversationId, createdAt, title = sessionId) {
  return {
    sessionId,
    acpSessionId: `acp-${sessionId}`,
    agentId: 'mock',
    cwd: CWD,
    conversationId,
    title,
    modelId: 'mock-a',
    modeId: 'ask',
    createdAt,
    updatedAt: createdAt,
    lastSource: 'user',
  };
}

function workspace(conversationId) {
  return {
    cwd: CWD,
    workspacePaths: [CWD],
    conversationId,
    pinned: false,
    autoSynced: true,
    hookCwd: CWD,
    recentWorkspaces: [CWD],
    updatedAt: 1,
  };
}

function bootstrapPayload({ ws, sessions, active }) {
  return {
    structuredContent: {
      workspace: ws,
      agents: [{ id: 'mock', name: 'Mock ACP', builtIn: false, status: 'available', capabilities: CAPS }],
      prefs: { agent: 'mock', mode: 'ask', modelsByAgent: { mock: 'mock-a' }, cwd: null, pinnedCwd: null },
      sessions,
      activeSession: active,
      transcript: active ? [{ id: `u-${active.sessionId}`, kind: 'user', text: 'hi' }] : [],
      pendingPermissions: [],
      backgroundRuns: [],
      seq: 1,
    },
  };
}

/**
 * Mounts App with a scripted server. `bootstraps` is consumed one entry per
 * acp_bootstrap call (the last entry repeats); an entry may be a deferred whose
 * promise resolves to a payload.
 */
async function mountApp({ bootstraps, sessions, onTool = () => undefined }) {
  const pollQueue = [];
  let pollWaiter = null;
  let bootIdx = 0;
  const calls = [];
  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    calls.push({ name, args });
    const custom = onTool(name, args);
    if (custom !== undefined) return custom;
    if (name === 'acp_bootstrap') {
      const entry = bootstraps[Math.min(bootIdx, bootstraps.length - 1)];
      bootIdx += 1;
      return entry && typeof entry.promise?.then === 'function' ? entry.promise : entry;
    }
    if (name === 'acp_session_open') {
      const hit = sessions.find((s) => s.sessionId === args.sessionId);
      return { structuredContent: { session: hit, transcript: [{ id: `u-${args.sessionId}`, kind: 'user', text: 'hi' }] } };
    }
    if (name === 'acp_session_delete') return { structuredContent: { ok: true } };
    if (name === 'acp_agent_probe') return { structuredContent: { agentId: 'mock', status: 'available', ...CAPS } };
    if (name === 'acp_poll') {
      if (pollQueue.length > 0) return pollQueue.shift();
      return new Promise((resolve) => {
        pollWaiter = resolve;
      });
    }
    return { structuredContent: {} };
  });
  app.render();
  await flushMicrotasks();
  app.render();
  await flushMicrotasks();
  return {
    app,
    calls,
    pushPoll(res) {
      if (pollWaiter) {
        const resolve = pollWaiter;
        pollWaiter = null;
        resolve(res);
      } else {
        pollQueue.push(res);
      }
    },
  };
}

/** Tabs the strip would show: conversation members, kept tabs, and the active tab. */
function visibleTabIds(bar) {
  const all = bar.draftSession ? [...bar.sessions, bar.draftSession] : bar.sessions;
  const keep = new Set(bar.keepIds || []);
  const conv = bar.workspace.conversationId;
  const ids = all.filter((s) => !conv || s.conversationId === conv || keep.has(s.sessionId)).map((s) => s.sessionId);
  if (bar.activeSession && !ids.includes(bar.activeSession.sessionId)) ids.push(bar.activeSession.sessionId);
  return ids;
}

test('keptTabs helpers track real active sessions per scope, ignore drafts, reset on scope change, and prune (#125)', async () => {
  const { keptTabScope, trackKeptTabs, forgetKeptTab, sessionInScope } = await loadModule('src/ui/keptTabs.ts');
  const scopeA = keptTabScope({ cwd: CWD, conversationId: 'conv-a' });
  const scopeB = keptTabScope({ cwd: CWD, conversationId: 'conv-b' });
  assert.notEqual(scopeA, scopeB);
  assert.equal(keptTabScope({ cwd: CWD, conversationId: null }), keptTabScope({ cwd: CWD }));

  const empty = { scope: '', ids: [] };
  let kept = trackKeptTabs(empty, scopeA, 's1');
  assert.deepEqual(kept, { scope: scopeA, ids: ['s1'] });
  assert.equal(trackKeptTabs(kept, scopeA, 's1'), kept, 'unchanged state keeps its reference');
  assert.equal(trackKeptTabs(kept, scopeA, null), kept);
  assert.equal(trackKeptTabs(kept, scopeA, 'draft_x1'), kept, 'draft tabs are never kept');
  kept = trackKeptTabs(kept, scopeA, 's2');
  assert.deepEqual(kept.ids, ['s1', 's2']);

  assert.deepEqual(trackKeptTabs(kept, scopeB, null), { scope: scopeB, ids: [] }, 'new scope starts empty');
  assert.deepEqual(trackKeptTabs(kept, scopeB, 's9'), { scope: scopeB, ids: ['s9'] });

  assert.deepEqual(forgetKeptTab(kept, 's1'), { scope: scopeA, ids: ['s2'] });
  assert.equal(forgetKeptTab(kept, 'nope'), kept);

  const ws = { cwd: CWD, conversationId: 'conv-a' };
  assert.equal(sessionInScope(session('a', 'conv-a', 1), ws), true);
  assert.equal(sessionInScope(session('b', 'conv-b', 1), ws), false);
  assert.equal(sessionInScope(session('n', null, 1), ws), false, 'out-of-conversation session is not in a conversation scope');
  assert.equal(sessionInScope({ ...session('o', 'conv-a', 1), cwd: '/workspace/other' }, ws), false);
  assert.equal(sessionInScope(session('n', null, 1), { cwd: CWD, conversationId: null }), true);
  assert.equal(sessionInScope(null, ws), false);
});

test('reduceEventBatch clears a stale active session synchronously on an idle conversation switch (#125)', async () => {
  const { reduceEventBatch } = await loadModule('src/ui/sessionEventReducer.ts');
  const sA = session('sA', 'conv-a', 1);
  const base = {
    sessions: [sA],
    activeSession: sA,
    transcript: [{ id: 'u1', kind: 'user', text: 'hi' }],
    agentCaps: {},
    sessionEffortMap: {},
    prefs: { agent: 'mock', mode: 'ask', modelsByAgent: {}, cwd: null, pinnedCwd: null },
    workspace: workspace('conv-a'),
    workspaceCwd: CWD,
    deferredWorkspaceCwd: null,
    ephemeralCwd: null,
    composerInsert: { seq: 0, text: '' },
    drafts: {},
    queues: {},
    attention: {},
    errorBanner: null,
    crashAgentId: null,
    agents: [],
    isStreaming: false,
  };
  const toConvB = {
    type: 'workspace/changed',
    payload: { cwd: CWD, conversationId: 'conv-b', workspace: workspace('conv-b'), cwdChanged: false, conversationChanged: true },
  };

  const { state: idle, resyncs } = reduceEventBatch(base, { events: [toConvB] });
  assert.equal(resyncs, 1);
  assert.equal(idle.workspace.conversationId, 'conv-b');
  assert.equal(idle.activeSession, null, 'previous conversation session must not stay active in the new scope');
  assert.deepEqual(idle.transcript, []);
  assert.equal(idle.sessions, base.sessions, 'session list is untouched');

  // A late delta for the old session in the same batch must not resurrect its transcript.
  const lateDelta = {
    type: 'session/delta',
    payload: { sessionId: 'sA', id: 'asst_1', turnId: 't1', kind: 'assistant', agentId: 'mock', delta: 'late', streaming: true },
  };
  const { state: withDelta } = reduceEventBatch(base, { events: [toConvB, lateDelta] });
  assert.equal(withDelta.activeSession, null);
  assert.deepEqual(withDelta.transcript, []);

  // An active session that already belongs to the new scope is kept (no flash).
  const sB = session('sB', 'conv-b', 2);
  const { state: kept } = reduceEventBatch({ ...base, sessions: [sA, sB], activeSession: sB }, { events: [toConvB] });
  assert.equal(kept.activeSession, sB);
  assert.equal(kept.transcript, base.transcript);

  // While streaming the workspace does not move, so the active tab stays.
  const { state: streaming } = reduceEventBatch({ ...base, isStreaming: true }, { events: [toConvB] });
  assert.equal(streaming.activeSession, sA);
  assert.equal(streaming.workspace.conversationId, 'conv-a');
});

test('same-project conversation switch never latches the old tab into the new conversation (#125)', async () => {
  const sA = session('sA', 'conv-a', 100, 'Old convo chat');
  const nextBoot = deferred();
  const h = await mountApp({
    sessions: [sA],
    bootstraps: [bootstrapPayload({ ws: workspace('conv-a'), sessions: [sA], active: sA }), nextBoot],
  });
  const { app } = h;
  try {
    assert.equal(app.getComponentProps('TopBar').activeSession.sessionId, 'sA');
    assert.deepEqual(app.getComponentProps('TopBar').keepIds, ['sA']);

    h.pushPoll({
      structuredContent: {
        seq: 2,
        events: [
          {
            type: 'workspace/changed',
            payload: { cwd: CWD, conversationId: 'conv-b', workspace: workspace('conv-b'), cwdChanged: false, conversationChanged: true },
          },
        ],
      },
    });
    await flushMicrotasks();

    // Intermediate render: workspace is conv-b, bootstrap has not resolved yet.
    app.render();
    let bar = app.getComponentProps('TopBar');
    assert.equal(bar.workspace.conversationId, 'conv-b');
    assert.equal(bar.activeSession, null, 'stale conv-a session must be cleared before bootstrap resolves');
    assert.ok(!(bar.keepIds || []).includes('sA'), `sA must not be kept in conv-b, got ${JSON.stringify(bar.keepIds)}`);

    nextBoot.resolve(bootstrapPayload({ ws: workspace('conv-b'), sessions: [sA], active: null }));
    await flushMicrotasks();
    app.render();
    await flushMicrotasks();
    app.render();
    bar = app.getComponentProps('TopBar');
    assert.equal(bar.activeSession, null);
    assert.deepEqual(visibleTabIds(bar), [], 'blank new conversation shows no tabs from the old one');
  } finally {
    app.unmount();
  }
});

test('Follow active never latches the previous conversation tab into the new scope (#125)', async () => {
  const sA = session('sA', 'conv-a', 100, 'Old convo chat');
  const nextBoot = deferred();
  const h = await mountApp({
    sessions: [sA],
    bootstraps: [bootstrapPayload({ ws: workspace('conv-a'), sessions: [sA], active: sA }), nextBoot],
    onTool: (name) =>
      name === 'acp_workspace_set' ? { structuredContent: { workspace: workspace('conv-b'), sessions: [sA] } } : undefined,
  });
  const { app } = h;
  try {
    await app.getComponentProps('TopBar').onFollowActiveWorkspace();
    app.render();
    let bar = app.getComponentProps('TopBar');
    assert.equal(bar.workspace.conversationId, 'conv-b');
    assert.equal(bar.activeSession, null, 'stale conv-a session must be cleared before bootstrap resolves');
    assert.ok(!(bar.keepIds || []).includes('sA'));

    nextBoot.resolve(bootstrapPayload({ ws: workspace('conv-b'), sessions: [sA], active: null }));
    await flushMicrotasks();
    app.render();
    bar = app.getComponentProps('TopBar');
    assert.deepEqual(visibleTabIds(bar), []);
  } finally {
    app.unmount();
  }
});

test('closing a draft tab refocuses the kept out-of-conversation tab (#125)', async () => {
  const sLegacy = session('sLegacy', null, 200, 'Current chat');
  const h = await mountApp({
    sessions: [sLegacy],
    bootstraps: [bootstrapPayload({ ws: workspace('conv-1'), sessions: [sLegacy], active: sLegacy })],
  });
  const { app } = h;
  try {
    await app.getComponentProps('TopBar').onNewSession();
    app.render();
    const bar = app.getComponentProps('TopBar');
    const draftId = bar.draftSession.sessionId;
    assert.deepEqual(bar.keepIds, ['sLegacy']);
    assert.deepEqual(visibleTabIds(bar), ['sLegacy', draftId]);

    await app.getComponentProps('TopBar').onDeleteSession(draftId);
    await flushMicrotasks();
    app.render();
    assert.equal(app.getComponentProps('TopBar').draftSession, null);
    assert.equal(app.getComposerProps().sessionId, 'sLegacy', 'must return to the kept tab, not the empty state');
  } finally {
    app.unmount();
  }
});

test('closing a draft returns to the tab it was opened from, even with conversation tabs present (#125)', async () => {
  const s1 = session('s1', 'conv-1', 100, 'In convo');
  const sLegacy = session('sLegacy', null, 200, 'Current chat');
  const h = await mountApp({
    sessions: [s1, sLegacy],
    bootstraps: [bootstrapPayload({ ws: workspace('conv-1'), sessions: [s1, sLegacy], active: sLegacy })],
  });
  const { app } = h;
  try {
    await app.getComponentProps('TopBar').onNewSession();
    app.render();
    const draftId = app.getComponentProps('TopBar').draftSession.sessionId;
    await app.getComponentProps('TopBar').onDeleteSession(draftId);
    await flushMicrotasks();
    app.render();
    assert.equal(app.getComposerProps().sessionId, 'sLegacy');
  } finally {
    app.unmount();
  }
});

test('deleting the active kept tab falls back to another kept tab and prunes it (#125)', async () => {
  const sOld = session('sOld', null, 50, 'Older chat');
  const sCur = session('sCur', null, 60, 'Current chat');
  const h = await mountApp({
    sessions: [sOld, sCur],
    bootstraps: [bootstrapPayload({ ws: workspace('conv-1'), sessions: [sOld, sCur], active: sOld })],
  });
  const { app } = h;
  try {
    await app.getComponentProps('TopBar').onSelectSession('sCur');
    await flushMicrotasks();
    app.render();
    assert.deepEqual(app.getComponentProps('TopBar').keepIds, ['sOld', 'sCur']);

    await app.getComponentProps('TopBar').onDeleteSession('sCur');
    await flushMicrotasks();
    app.render();
    const bar = app.getComponentProps('TopBar');
    assert.equal(app.getComposerProps().sessionId, 'sOld', 'must refocus the remaining kept tab, not drop to empty state');
    assert.ok(!bar.keepIds.includes('sCur'), 'deleted tab is pruned from kept tabs');
  } finally {
    app.unmount();
  }
});

test('TopBar shows tabs from the keepIds prop and no longer tracks kept tabs itself (#125)', async () => {
  const ws = workspace('conv_1');
  const s1 = session('s1', 'conv_1', 100, 'In convo');
  const sLegacy = session('s4', null, 200, 'Current chat');
  const draft = { ...session('draft_1', 'conv_1', 300, 'New session') };
  const h = await mountTopBarHarness({
    sessions: [s1, sLegacy],
    activeSession: sLegacy,
    workspace: ws,
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });
  try {
    let tree = h.render();
    assert.equal(h.findAll(tree, (n) => n.props?.role === 'tab').length, 2);
    // Without keepIds the out-of-conversation tab is not remembered by TopBar.
    tree = h.render({ activeSession: null, draftSession: draft });
    assert.equal(h.findAll(tree, (n) => n.props?.role === 'tab').length, 2);
    // With keepIds from App it stays next to the draft.
    tree = h.render({ activeSession: null, draftSession: draft, keepIds: ['s4'] });
    const titles = h.findAll(tree, (n) => n.props?.role === 'tab').map((t) => h.textOf(t));
    assert.equal(titles.length, 3, JSON.stringify(titles));
    assert.ok(titles.some((t) => t.includes('Current chat')));
  } finally {
    h.cleanup();
  }
});
