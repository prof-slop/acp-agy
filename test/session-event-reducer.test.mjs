import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

// #80: direct unit tests for the pure event-batch reducer extracted from
// App.tsx's applyEventBatch if/else chain.
async function loadReducerModule() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/sessionEventReducer.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

function baseState(overrides = {}) {
  const session = {
    sessionId: 's1',
    acpSessionId: 'acp-1',
    agentId: 'mock',
    cwd: '/tmp/ws',
    conversationId: null,
    title: 'Reducer session',
    modelId: 'mock-sonnet',
    modeId: 'ask',
    createdAt: 1,
    updatedAt: 1,
    lastSource: 'user',
    usage: null,
  };
  return {
    sessions: [session],
    activeSession: session,
    transcript: [],
    agentCaps: {},
    sessionEffortMap: {},
    prefs: { agent: 'mock', mode: 'ask', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
    workspace: {
      cwd: '/tmp/ws',
      workspacePaths: ['/tmp/ws'],
      conversationId: null,
      pinned: false,
      autoSynced: false,
      hookCwd: null,
      recentWorkspaces: [],
      updatedAt: null,
    },
    workspaceCwd: '/tmp/ws',
    deferredWorkspaceCwd: null,
    ephemeralCwd: null,
    composerInsert: { seq: 0, text: '' },
    drafts: {},
    queues: {},
    attention: {},
    errorBanner: null,
    crashAgentId: null,
    agents: [{ id: 'mock', name: 'Mock ACP', builtIn: false, status: 'available' }],
    isStreaming: false,
    ...overrides,
  };
}

const delta = (text, extra = {}) => ({
  type: 'session/delta',
  payload: { sessionId: 's1', id: 'asst_1', turnId: 'turn_1', kind: 'assistant', agentId: 'mock', delta: text, streaming: true, ...extra },
});

const item = (it, sessionId = 's1') => ({
  type: 'session/item',
  payload: { sessionId, item: it },
});

test('reduceEventBatch streams deltas into one coalesced transcript item (#80)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const state = baseState({ transcript: [{ id: 'u1', kind: 'user', text: 'hi' }] });

  const { state: next } = reduceEventBatch(state, {
    events: [delta('Hello'), delta(' big'), delta(' world'), delta('skip', { sessionId: 'other' })],
  });

  assert.equal(next.transcript.length, 2);
  assert.equal(next.transcript[1].id, 'asst_1');
  assert.equal(next.transcript[1].text, 'Hello big world');
  assert.equal(next.transcript[1].streaming, true);
  // Purity: the input transcript was never mutated and untouched rows keep identity.
  assert.equal(state.transcript.length, 1);
  assert.equal(state.transcript[0].text, 'hi');
  assert.equal(next.transcript[0], state.transcript[0]);
});

test('reduceEventBatch inserts tool calls and patches them in place (#80)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const state = baseState();

  const { state: next } = reduceEventBatch(state, {
    events: [
      item({ id: 'tool_1', turnId: 'turn_1', kind: 'tool', title: 'Read README.md', toolKind: 'read', status: 'in_progress' }),
      item({ id: 'tool_1', turnId: 'turn_1', kind: 'tool', title: 'Read README.md', toolKind: 'read', status: 'completed', output: 'ok' }),
      item({ id: 'tool_2', turnId: 'turn_1', kind: 'tool', title: 'Run npm test', toolKind: 'execute', status: 'in_progress' }, 'other'),
    ],
  });

  assert.equal(next.transcript.length, 1, 'other-session and duplicate-id tool rows must not stack');
  assert.equal(next.transcript[0].id, 'tool_1');
  assert.equal(next.transcript[0].status, 'completed');
  assert.equal(next.transcript[0].output, 'ok');
});

test('reduceEventBatch replaces the live plan card in place instead of stacking (#75, #80)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const state = baseState();

  const planA = item({ id: 'plan_turn_1', turnId: 'turn_1', kind: 'plan', entries: [{ content: 'step one', status: 'in_progress', priority: 'medium' }] });
  const planB = item({
    id: 'plan_turn_1',
    turnId: 'turn_1',
    kind: 'plan',
    entries: [
      { content: 'step one', status: 'completed', priority: 'medium' },
      { content: 'step two', status: 'in_progress', priority: 'high' },
    ],
  });

  const { state: next1 } = reduceEventBatch(state, { events: [planA] });
  const { state: next2 } = reduceEventBatch(next1, { events: [planB] });

  const plans = next2.transcript.filter((t) => t.kind === 'plan');
  assert.equal(plans.length, 1, 'plan updates must replace the card, not append duplicates');
  assert.equal(plans[0].entries.length, 2);
  assert.equal(plans[0].entries[0].status, 'completed');
  assert.equal(plans[0].entries[1].priority, 'high');
});

test('reduceEventBatch hydrates usage_update meta into sessions and the active tab (#76, #80)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const usage = { used: 12000, size: 200000, costAmount: 0.1, costCurrency: 'USD' };
  const state = baseState();

  // usage meta arrives without agentId and must not be swallowed by the agentId gate.
  const { state: next } = reduceEventBatch(state, {
    events: [{ type: 'session/meta', payload: { sessionId: 's1', usage } }],
  });
  assert.deepEqual(next.sessions[0].usage, usage);
  assert.deepEqual(next.activeSession.usage, usage);
  assert.notEqual(next.sessions, state.sessions, 'matched session rows are refreshed');

  // usage for a background tab must not disturb the active composer state.
  const { state: next2 } = reduceEventBatch(next, {
    events: [{ type: 'session/meta', payload: { sessionId: 's-other', usage: { used: 1, size: 2 } } }],
  });
  assert.deepEqual(next2.activeSession.usage, usage);
  assert.deepEqual(next2.sessions.map((s) => s.sessionId), ['s1'], 'unknown usage targets must not add rows');

  // agentId-only meta (config options) still updates caps and must not clear usage.
  const { state: next3 } = reduceEventBatch(next2, {
    events: [{ type: 'session/meta', payload: { sessionId: 's1', agentId: 'mock', models: [{ id: 'm1', name: 'M1' }] } }],
  });
  assert.deepEqual(next3.activeSession.usage, usage);
  assert.deepEqual(next3.agentCaps.mock.models, [{ id: 'm1', name: 'M1' }]);

  // Malformed usage (non-object) is normalized to null, mirroring the old inline branch.
  const { state: next4 } = reduceEventBatch(next3, {
    events: [{ type: 'session/meta', payload: { sessionId: 's1', usage: 'nope' } }],
  });
  assert.equal(next4.activeSession.usage, null);
});

test('reduceEventBatch appends inline permission decision records as transcript items (#77, #80)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const state = baseState({ transcript: [{ id: 'u1', kind: 'user', text: '[ask]' }] });

  const { state: next } = reduceEventBatch(state, {
    events: [
      item({
        id: 'permrec_1_perm_1',
        kind: 'permission',
        title: 'Run shell command: npm test',
        decision: 'allowed',
        optionName: 'Allow once',
        optionKind: 'allow_once',
        ts: 123,
      }),
    ],
  });

  assert.equal(next.transcript.length, 2, 'the permission record must land in the transcript');
  const rec = next.transcript[1];
  assert.equal(rec.kind, 'permission');
  assert.equal(rec.decision, 'allowed');
  assert.equal(rec.optionKind, 'allow_once');
  assert.equal(rec.title, 'Run shell command: npm test');
  // All renderer fields survive untouched so PermissionRecordRow can label it.
  assert.equal(next.transcript[0], state.transcript[0]);
});

test('reduceEventBatch applies agent session_info_update titles delivered as session/updated (#71, #80)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const other = {
    sessionId: 's2', acpSessionId: 'acp-2', agentId: 'mock', cwd: '/tmp/ws', conversationId: null,
    title: 'Second tab', modelId: null, modeId: 'ask', createdAt: 2, updatedAt: 2, lastSource: 'user', usage: null,
  };
  const state = baseState();
  const twoTabs = { ...state, sessions: [...state.sessions, other] };

  // The server persists the agent-provided title and re-emits the session record.
  const retitled = { ...twoTabs.sessions[0], title: 'Agent-named tab', updatedAt: 3 };
  const { state: next } = reduceEventBatch(twoTabs, {
    events: [{ type: 'session/updated', payload: { session: retitled } }],
  });
  assert.equal(next.sessions[0].title, 'Agent-named tab');
  assert.equal(next.activeSession.title, 'Agent-named tab', 'the active tab must follow the rename');

  // A background tab rename updates the list but never the active session.
  const retitled2 = { ...other, title: 'Renamed in background', updatedAt: 4 };
  const { state: next2 } = reduceEventBatch(next, {
    events: [{ type: 'session/updated', payload: { session: retitled2 } }],
  });
  assert.equal(next2.sessions.find((s) => s.sessionId === 's2').title, 'Renamed in background');
  assert.equal(next2.activeSession.title, 'Agent-named tab');
});

test('reduceEventBatch dedupes terminal crash errors between banner and inline row (#73, #80)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const crashEvent = {
    type: 'agent/status',
    payload: { agentId: 'mock', state: 'error', error: 'ACP agent "mock" exited (stream closed)' },
  };

  // Case 1: idle crash with a healthy transcript -> the banner is the surface.
  const healthy = baseState({
    transcript: [{ id: 'u1', kind: 'user', text: 'hi' }, { id: 'a1', kind: 'assistant', text: 'done' }],
  });
  const { state: banner } = reduceEventBatch(healthy, { events: [crashEvent] });
  assert.equal(banner.errorBanner, 'ACP agent "mock" exited (stream closed)');
  assert.equal(banner.crashAgentId, 'mock');

  // Case 2: the transcript already ends with the crashed turn's error -> banner suppressed.
  const crashed = baseState({
    transcript: [{ id: 'u1', kind: 'user', text: 'hi' }, { id: 'e1', kind: 'error', text: 'ACP connection closed' }],
  });
  const { state: suppressed } = reduceEventBatch(crashed, { events: [crashEvent] });
  assert.equal(suppressed.errorBanner, null, 'inline error row must stay the single crash surface');
  assert.equal(suppressed.crashAgentId, null);

  // Case 3: crash banner and the inline error land in the same batch -> banner clears.
  const { state: sameBatch } = reduceEventBatch(healthy, {
    events: [
      crashEvent,
      item({ id: 'e1', turnId: 'turn_1', kind: 'error', text: 'ACP connection closed' }),
    ],
  });
  assert.equal(sameBatch.errorBanner, null, 'same-batch crash must not double up as a top banner');
  assert.equal(sameBatch.transcript[sameBatch.transcript.length - 1].kind, 'error');

  // Case 4: a stale crash banner from a previous batch clears once the inline
  // error for the active session arrives.
  const withBanner = { ...healthy, errorBanner: 'ACP agent "mock" exited (stream closed)', crashAgentId: 'mock' };
  const { state: cleared } = reduceEventBatch(withBanner, {
    events: [item({ id: 'e1', turnId: 'turn_1', kind: 'error', text: 'ACP connection closed' })],
  });
  assert.equal(cleared.errorBanner, null, 'a terminal error item supersedes the stale crash banner');
  assert.equal(cleared.crashAgentId, null);

  // Case 5: an error item for a background tab must NOT clear the active crash banner.
  const { state: kept } = reduceEventBatch(withBanner, {
    events: [item({ id: 'e_other', turnId: 'turn_9', kind: 'error', text: 'other tab error' }, 's-other')],
  });
  assert.equal(kept.errorBanner, 'ACP agent "mock" exited (stream closed)');
  assert.equal(kept.crashAgentId, 'mock');
});

test('reduceEventBatch adopts a session/created tab when none is active and streams into it (#80)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const created = {
    sessionId: 's_new', acpSessionId: 'acp-9', agentId: 'mock', cwd: '/tmp/ws', conversationId: null,
    title: 'Pane tab', modelId: null, modeId: 'ask', createdAt: 9, updatedAt: 9, lastSource: 'user', origin: 'user', usage: null,
  };
  const state = baseState({ sessions: [], activeSession: null });

  const { state: next } = reduceEventBatch(state, {
    events: [
      { type: 'session/created', payload: { session: created } },
      { type: 'session/delta', payload: { sessionId: 's_new', id: 'asst_new', turnId: 'turn_1', kind: 'assistant', agentId: 'mock', delta: 'delegated reply', streaming: true } },
    ],
  });

  assert.deepEqual(next.sessions[0], created);
  assert.equal(next.activeSession.sessionId, 's_new', 'the first created tab becomes active');
  // Transcript events later in the same batch already stream into the adopted tab.
  assert.equal(next.transcript.length, 1);
  assert.equal(next.transcript[0].text, 'delegated reply');
});

test('reduceEventBatch routes session/draft into the composer or staged drafts (#66, #80)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const state = baseState();

  // Draft for the active tab fills the composer insert once.
  const { state: next } = reduceEventBatch(state, {
    events: [{ type: 'session/draft', payload: { sessionId: 's1', text: 'drop-off draft' } }],
  });
  assert.deepEqual(next.composerInsert, { seq: 1, text: 'drop-off draft' });
  assert.deepEqual(next.drafts, {}, 'the active tab consumes its staged draft');

  // Drafts for other tabs are remembered until the user switches to them.
  const { state: next2 } = reduceEventBatch(next, {
    events: [{ type: 'session/draft', payload: { sessionId: 's2', text: 'background draft' } }],
  });
  assert.deepEqual(next2.drafts, { s2: 'background draft' });
  assert.deepEqual(next2.composerInsert, { seq: 1, text: 'drop-off draft' });
});

test('reduceEventBatch defers cross-project workspace switches while streaming and resyncs otherwise (#55, #80)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const nextWs = { ...baseState().workspace, cwd: '/tmp/other', conversationId: 'conv-2', updatedAt: 2 };
  const crossProject = { type: 'workspace/changed', payload: { cwd: '/tmp/other', conversationId: 'conv-2', workspace: nextWs, cwdChanged: true, conversationChanged: true } };
  const sameProject = { type: 'workspace/changed', payload: { cwd: '/tmp/ws', conversationId: 'conv-3', workspace: { ...baseState().workspace, conversationId: 'conv-3' }, cwdChanged: false, conversationChanged: true } };

  // Streaming: cross-project switches defer to the Switch banner.
  const streaming = baseState({ isStreaming: true });
  const { state: deferred, resyncs } = reduceEventBatch(streaming, { events: [crossProject] });
  assert.equal(deferred.deferredWorkspaceCwd, '/tmp/other');
  assert.equal(deferred.workspace.cwd, '/tmp/ws', 'active stream workspace must stay put');
  assert.equal(deferred.ephemeralCwd, streaming.ephemeralCwd);
  assert.equal(resyncs, 0, 'streaming tabs never trigger a bootstrap resync');

  // Streaming + same project, different conversation: no redundant banner.
  const { state: noBanner } = reduceEventBatch(streaming, { events: [sameProject] });
  assert.equal(noBanner.deferredWorkspaceCwd, null);

  // Idle: the workspace swaps immediately and App must refreshBootstrap(null).
  const idle = baseState({ ephemeralCwd: '/tmp/ephemeral' });
  const { state: swapped, resyncs: idleResyncs } = reduceEventBatch(idle, { events: [crossProject] });
  assert.equal(swapped.workspace.cwd, '/tmp/other');
  assert.equal(swapped.workspaceCwd, '/tmp/other');
  assert.equal(swapped.ephemeralCwd, null);
  assert.equal(swapped.deferredWorkspaceCwd, null);
  assert.equal(idleResyncs, 1);

  // Without an explicit cwdChanged flag the reducer falls back to the tracked cwd.
  const { state: inferred } = reduceEventBatch(idle, {
    events: [{ type: 'workspace/changed', payload: { workspace: nextWs } }],
  });
  assert.equal(inferred.deferredWorkspaceCwd, null);
  assert.equal(inferred.workspace.cwd, '/tmp/other', 'inferred cross-project switch still swaps when idle');
});

test('reduceEventBatch prunes deleted sessions and their effort entries (#80)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const state = baseState({
    sessionEffortMap: { s1: null, s2: { configId: 'effort', name: 'Effort', currentValue: 'low', options: [] } },
  });

  const { state: next2 } = reduceEventBatch(state, {
    events: [{ type: 'session/deleted', payload: { sessionId: 's2' } }],
  });
  assert.deepEqual(next2.sessions.map((s) => s.sessionId), ['s1'], 'unknown sessions must not be removed from the list');
  assert.ok(!('s2' in next2.sessionEffortMap), 'deleted tab effort entries are pruned');
  assert.ok('s1' in next2.sessionEffortMap);

  const { state: next3 } = reduceEventBatch(next2, {
    events: [{ type: 'session/deleted', payload: { sessionId: 's1' } }],
  });
  assert.equal(next3.sessions.length, 0);
  assert.ok(!('s1' in next3.sessionEffortMap));
});

test('reduceEventBatch passes references through untouched and ignores unknown events (#80)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const state = baseState({ errorBanner: 'stale agent error', crashAgentId: null });

  const { state: next, resyncs } = reduceEventBatch(state, {
    events: [
      { type: 'workspace/pinned', payload: { cwd: '/tmp/x' } },
      { type: 'session/meta', payload: { sessionId: 's1', currentModeId: 'plan' } },
    ],
  });

  // Every field keeps its input reference: no re-render, no churn.
  for (const key of Object.keys(state)) {
    assert.equal(next[key], state[key], `field ${key} must keep its reference`);
  }
  assert.equal(resyncs, 0);
  // A non-crash banner (agentError without crashAgentId) is never cleared
  // by unrelated batches.
  assert.equal(next.errorBanner, 'stale agent error');
});

test('reduceEventBatch applies prefs/updated and agent/commands (#80)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const state = baseState({ agentCaps: { mock: { models: [{ id: 'm1', name: 'M1' }], commands: [{ name: 'old' }] } } });

  const prefs = { ...state.prefs, agent: 'claude' };
  const { state: next } = reduceEventBatch(state, {
    events: [
      { type: 'prefs/updated', payload: { prefs } },
      { type: 'agent/commands', payload: { agentId: 'mock', commands: [{ name: 'review', description: 'Review diff' }] } },
    ],
  });

  assert.equal(next.prefs, prefs);
  assert.deepEqual(next.agentCaps.mock.commands, [{ name: 'review', description: 'Review diff' }]);
  assert.deepEqual(next.agentCaps.mock.models, [{ id: 'm1', name: 'M1' }], 'commands updates must not clobber models');
});
