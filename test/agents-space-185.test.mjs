// #185: Agents-space dogfood regressions — remote deletes, cleared-agent revival,
// keyboard nav, History delete pruning, pill/dot status, and delete-vs-bind races.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { build } from 'esbuild';
import { mountComponentHarness } from './helpers/component-harness.mjs';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';
import { flushMicrotasks, mountAppHarness } from './helpers/app-harness.mjs';
import { createSessionStore } from '../src/server/stores.mjs';
import { makeSlowBindEnv } from './helpers/slow-bind-env.mjs';

async function loadEntry(entry) {
  const out = await build({ entryPoints: [path.resolve(entry)], bundle: true, format: 'esm', platform: 'node', write: false });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}
const G = await loadEntry('src/ui/geminiSpace.ts');
const R = await loadEntry('src/ui/geminiSpacePrefs.ts');
const RED = await loadEntry('src/ui/sessionEventReducer.ts');

const sess = (id, extra = {}) => ({
  sessionId: id, agentId: 'mock', title: id, createdAt: 100, lastSource: 'user', cwd: '/repo', conversationId: 'conv-1', ...extra,
});
const doneTurn = (startedAt) => ({ status: 'done', startedAt, endedAt: startedAt + 10, filesEdited: 0 });

// ---- pure logic: cleared revival baselines ---------------------------------------

test('hiddenClearedIds: live or newer-turn revives, baseline/legacy stays hidden (#185)', () => {
  const sessions = [
    sess('live', { lastTurn: doneTurn(100) }),
    sess('fresh', { lastTurn: doneTurn(200) }),
    sess('same', { lastTurn: doneTurn(100) }),
    sess('legacy', { lastTurn: doneTurn(999) }),
    sess('idle', { lastTurn: null }),
  ];
  const hidden = G.hiddenClearedIds(['live', 'fresh', 'same', 'legacy', 'idle', 'gone'], {
    sessions,
    liveSessionIds: new Set(['live']),
    clearedAt: { live: 100, fresh: 100, same: 100, idle: 0 },
  });
  assert.deepEqual(hidden, ['same', 'legacy', 'idle', 'gone'], 'live + started-after-baseline revive; same turn and never-run idle stay hidden; no baseline = legacy (stays hidden unless live)');
  // idle cleared at baseline 0 revives once any turn completes after that
  const hidden2 = G.hiddenClearedIds(['idle'], {
    sessions: [sess('idle', { lastTurn: doneTurn(50) })],
    liveSessionIds: [],
    clearedAt: { idle: 0 },
  });
  assert.deepEqual(hidden2, []);
});

// ---- pure logic: keyboard index + idle summary -----------------------------------

test('agentKeyboardIndex wraps arrows and handles Home/End/null keys (#185)', () => {
  assert.equal(G.agentKeyboardIndex(3, 0, 'ArrowRight'), 1);
  assert.equal(G.agentKeyboardIndex(3, 2, 'ArrowRight'), 0, 'wraps past the end');
  assert.equal(G.agentKeyboardIndex(3, 0, 'ArrowLeft'), 2, 'wraps before the start');
  assert.equal(G.agentKeyboardIndex(3, 1, 'Home'), 0);
  assert.equal(G.agentKeyboardIndex(3, 1, 'End'), 2);
  assert.equal(G.agentKeyboardIndex(3, -1, 'ArrowRight'), 0);
  assert.equal(G.agentKeyboardIndex(0, 0, 'ArrowRight'), null);
  assert.equal(G.agentKeyboardIndex(3, 0, 'Enter'), null);
});

test('spaceSummary counts done; idle-only agents do not read as done on the pill (#185)', () => {
  const counts = G.spaceSummary([{ status: 'idle' }, { status: 'stopped' }]);
  assert.deepEqual(counts, { total: 2, running: 0, waiting: 0, failed: 0, done: 0 });
  assert.equal(G.summaryStatus(counts), 'idle', 'never-run agents are idle, not green done');
  assert.equal(G.summaryStatus(G.spaceSummary([{ status: 'done' }])), 'done');
  assert.equal(G.summaryStatus(G.spaceSummary([{ status: 'failed' }, { status: 'done' }])), 'failed');
});

// ---- prefs baselines --------------------------------------------------------------

test('cleared baselines round-trip per conversation and drop cleanly (#185)', () => {
  const store = new Map();
  globalThis.window = { localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) } };
  try {
    R.saveClearedAt('conv-1', { a: 100, b: 0 });
    assert.deepEqual(R.loadClearedAt('conv-1'), { a: 100, b: 0 });
    assert.deepEqual(R.loadClearedAt('conv-2'), {});
    assert.deepEqual(R.dropClearedAt({ a: 100, b: 0 }, ['a']), { b: 0 });
    store.set('acp-agy:geminiClearedAt:conv-1', JSON.stringify({ x: 'junk', y: 5 }));
    assert.deepEqual(R.loadClearedAt('conv-1'), { y: 5 }, 'non-numeric baselines are filtered');
  } finally {
    delete globalThis.window;
  }
});

// ---- reducer: remote delete + worktree created ------------------------------------

function reducerState(over = {}) {
  const active = sess('s1');
  return {
    sessions: [active, sess('s2')], activeSession: active, transcript: [{ kind: 'user', text: 'hi' }],
    agentCaps: {}, sessionEffortMap: {}, prefs: {}, workspace: { cwd: '/repo' },
    workspaceCwd: '/repo', deferredWorkspaceCwd: null, ephemeralCwd: null,
    composerInsert: { seq: 0, text: '' }, drafts: {}, queues: {}, attention: {},
    errorBanner: null, crashAgentId: null, agents: [], isStreaming: false, backgroundRuns: [],
    ...over,
  };
}

test('reducer: session/deleted for the active session clears it and its transcript (#185)', () => {
  const { state } = RED.reduceEventBatch(reducerState(), { events: [{ type: 'session/deleted', payload: { sessionId: 's1' } }] });
  assert.equal(state.activeSession, null, 'a remotely deleted active tab must not linger as a zombie');
  assert.deepEqual(state.transcript, [], 'the deleted transcript leaves with it');
  assert.deepEqual(state.sessions.map((s) => s.sessionId), ['s2']);
});

test('reducer: session/deleted for a background session keeps the active tab (#185)', () => {
  const before = reducerState();
  const { state } = RED.reduceEventBatch(before, { events: [{ type: 'session/deleted', payload: { sessionId: 's2' } }] });
  assert.equal(state.activeSession, before.activeSession);
  assert.equal(state.transcript, before.transcript);
});

test('reducer: session/created accepts worktree sessions of this repo live (#185)', () => {
  const wt = sess('wt1', { cwd: '/elsewhere/wt/sess_x', worktreeRepoRoot: '/repo', origin: 'gemini' });
  const { state } = RED.reduceEventBatch(reducerState({ activeSession: null, sessions: [] }), {
    events: [{ type: 'session/created', payload: { session: wt } }],
  });
  assert.deepEqual(state.sessions.map((s) => s.sessionId), ['wt1'], 'worktreeRepoRoot match keeps the live agent visible without a reload');
  const alien = sess('al1', { cwd: '/somewhere/else', origin: 'gemini' });
  const { state: s2 } = RED.reduceEventBatch(reducerState({ activeSession: null, sessions: [] }), {
    events: [{ type: 'session/created', payload: { session: alien } }],
  });
  assert.deepEqual(s2.sessions, [], 'unrelated cwd sessions still stay out');
});

// ---- TopBar: pill grammar + live gemini deletable from History ---------------------

const workspace = { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv-1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 };
const AGENTS = [{ id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' }];

test('TopBar pill aria uses the singular for one agent (#185)', async () => {
  const h = await mountTopBarHarness({
    sessions: [sess('chat1')], activeSession: sess('chat1'), workspace, backgroundRuns: [], runs: [],
    geminiSummary: { total: 1, running: 0, waiting: 0 },
    onSpaceChange: () => {},
    onSelectSession: () => {}, onNewSession: () => {}, onDeleteSession: () => {},
    onPinWorkspace: () => {}, onFollowActiveWorkspace: () => {},
  });
  try {
    const btn = h.findAll(h.render(), (n) => String(n.props?.className || '').split(' ').includes('space-switch-btn'))[1];
    assert.equal(btn.props['aria-label'], 'Agents, 1 agent');
  } finally { h.cleanup(); }
});

test('TopBar History: a live gemini agent keeps an Agents delete row despite its Runs row (#185, #186)', async () => {
  const g = { ...sess('g-live', { origin: 'gemini', agentId: 'claude', title: 'Live agent', lastSource: 'gemini' }) };
  const chat = { ...sess('chat1', { agentId: 'claude', title: 'My chat' }) };
  const closedRunningChat = { ...sess('c-run', { agentId: 'claude', title: 'Closed running chat' }) };
  const h = await mountTopBarHarness({
    sessions: [chat, g, closedRunningChat],
    activeSession: chat,
    workspace,
    backgroundRuns: [{ sessionId: 'g-live', turnId: 't1', agentId: 'claude', source: 'gemini', title: 'Live agent', startedAt: 1 }],
    runs: [
      { sessionId: 'g-live', agentId: 'claude', title: 'Live agent', status: 'running', updatedAt: Date.now() },
      { sessionId: 'c-run', agentId: 'claude', title: 'Closed running chat', status: 'running', updatedAt: Date.now() },
    ],
    closedIds: ['c-run'],
    onSelectSession: () => {}, onNewSession: () => {}, onDeleteSession: () => {},
    onPinWorkspace: () => {}, onFollowActiveWorkspace: () => {},
  });
  try {
    let tree = h.render();
    h.findAll(tree, (n) => n.props?.['aria-label'] === 'All workspace sessions')[0].props.onClick();
    tree = h.render();
    const dialog = h.findAll(tree, (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'Sessions')[0];
    assert.ok(dialog, 'history dialog renders');
    let text = h.textOf(dialog);
    // #186: the default Chats view contains zero delegated-agent clutter.
    assert.ok(!text.includes('Live agent'), 'live gemini agent stays out of the Chats History view (#186)');
    assert.ok(text.includes('My chat'), 'the open chat still lists in the Chats view');
    // control: a closed running CHAT keeps the #154 single-home behavior (Runs only, no Sessions row)
    const chatsInbox = h.findAll(tree, (n) => n.props && Array.isArray(n.props.runs) && 'expandedId' in n.props && 'workspaceName' in n.props)[0];
    assert.deepEqual(chatsInbox.props.runs.map((r) => r.sessionId), ['c-run'], 'Chats RunsInbox carries only the chat-owned run (#186)');
    assert.ok(!text.includes('Closed running chat'), 'closed running chat stays out of the Sessions list');
    // Switch to the Agents History tab: the live agent is owned by RunsInbox (with inline delete) and deduplicated from the bottom list (#187, #192).
    h.findAll(tree, (n) => n.props?.id === 'history-tab-agents')[0].props.onClick();
    tree = h.render();
    const agentsDialog = h.findAll(tree, (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'Sessions')[0];
    text = h.textOf(agentsDialog);
    const agentsAt = text.indexOf('Agents in');
    assert.ok(agentsAt >= 0, 'Agents heading renders in the Agents view (#186)');
    assert.equal(text.indexOf('Live agent', agentsAt), -1, 'live gemini agent is deduplicated from the bottom Agents list (#192)');
    assert.ok(!text.includes('My chat'), 'user chats stay out of the Agents view (#186)');
    const agentsInbox = h.findAll(tree, (n) => n.props && Array.isArray(n.props.runs) && 'expandedId' in n.props && 'workspaceName' in n.props)[0];
    assert.deepEqual(agentsInbox.props.runs.map((r) => r.sessionId), ['g-live'], 'Agents RunsInbox carries the live gemini agent (#192)');
    assert.equal(typeof agentsInbox.props.onDeleteSession, 'function', 'Agents RunsInbox provides the delete handler for the live agent (#187, #192)');
  } finally { h.cleanup(); }
});

// ---- GeminiSpace component: keyboard nav -------------------------------------------

function expand(node) {
  if (Array.isArray(node)) return node.map(expand);
  if (!node || typeof node !== 'object' || !node.props) return node;
  if (typeof node.type === 'function') return expand(node.type(node.props));
  const ch = node.props.children;
  return ch === undefined ? node : { ...node, props: { ...node.props, children: expand(ch) } };
}
const findIn = (node, pred, out = []) => {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach((c) => findIn(c, pred, out)); return out; }
  if (pred(node)) out.push(node);
  if (node.props?.children !== undefined) findIn(node.props.children, pred, out);
  return out;
};
const hasClass = (n, name) => String(n.props?.className || '').split(' ').includes(name);

const agentRows = [
  { sessionId: 'w', agentId: 'codex', title: 'Waiting', status: 'waiting', step: 'Needs approval', startedAt: 3, elapsedMs: 1 },
  { sessionId: 'r', agentId: 'codex', title: 'Running', status: 'running', step: 'Working', startedAt: 2, elapsedMs: 1 },
  { sessionId: 'd', agentId: 'codex', title: 'Done', status: 'done', step: 'Done', startedAt: 1, elapsedMs: 1 },
];

test('agent chips: Arrow/Home/End move selection, Alt+Arrow steps without leaking to Chats (#185)', async () => {
  const selected = [];
  const h = await mountComponentHarness('components/GeminiSpace', 'GeminiSpace', {
    active: true, rows: agentRows, agents: AGENTS, selectedId: 'r', follow: false, wide: false, listOpen: false,
    onToggleList: () => {}, onSelect: (id) => selected.push(id), onCloseAgent: () => {},
    onToggleFollow: () => {}, onClearDone: () => {}, children: 'content',
  });
  try {
    const chips = findIn(expand(h.getTree()), (n) => hasClass(n, 'gs-chips'))[0];
    assert.ok(chips?.props.onKeyDown, 'chip rail handles keyboard navigation');
    const ev = (key, extra = {}) => ({ key, preventDefault() { this.defaultPrevented = true; }, stopPropagation() { this.stopped = true; }, ...extra });
    const e1 = ev('ArrowRight'); chips.props.onKeyDown(e1);
    assert.deepEqual(selected.splice(0), ['d']);
    assert.ok(e1.defaultPrevented);
    const e2 = ev('Home'); chips.props.onKeyDown(e2);
    assert.deepEqual(selected.splice(0), ['w']);
    const e3 = ev('ArrowLeft', { altKey: true }); chips.props.onKeyDown(e3);
    assert.deepEqual(selected.splice(0), ['w'], 'Alt+Left steps agents too (selectedId prop is static in this harness)');
    assert.ok(e3.stopped, 'Alt+Arrow is consumed by the Agents rail, not the Chats tab shortcut');
    chips.props.onKeyDown(ev('Enter'));
    assert.deepEqual(selected, [], 'unrelated keys are ignored');
  } finally { h.cleanup(); }
});

test('wide sidebar rows: Arrow keys move selection too (#185)', async () => {
  const selected = [];
  const h = await mountComponentHarness('components/GeminiSpace', 'GeminiSpace', {
    active: true, rows: agentRows, agents: AGENTS, selectedId: 'w', follow: false, wide: true, listOpen: false,
    onToggleList: () => {}, onSelect: (id) => selected.push(id), onCloseAgent: () => {},
    onToggleFollow: () => {}, onClearDone: () => {}, children: 'content',
  });
  try {
    const side = findIn(expand(h.getTree()), (n) => hasClass(n, 'gs-side'))[0];
    assert.ok(side?.props.onKeyDown, 'wide list handles keyboard navigation');
    side.props.onKeyDown({ key: 'ArrowRight', preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(selected.splice(0), ['r']);
    side.props.onKeyDown({ key: 'End', preventDefault() {}, stopPropagation() {} });
    assert.deepEqual(selected.splice(0), ['d']);
  } finally { h.cleanup(); }
});

// ---- App integration: remote delete fallback + revival + delete pruning ------------

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _m: m };
}
function appSess(id, extra = {}) {
  return {
    sessionId: id, acpSessionId: null, agentId: 'claude', cwd: '/repo', conversationId: 'conv-1', title: `Title ${id}`,
    modelId: null, modeId: 'auto', createdAt: 100, updatedAt: 100, lastSource: 'user', origin: 'user', ...extra,
  };
}

async function mount185({ sessions, openGate, activeSession = null, backgroundRuns = [], storage = memoryStorage() }) {
  globalThis.window = Object.assign(new EventTarget(), { localStorage: storage });
  const pollQueue = [];
  let pollWaiter = null;
  const pushPoll = (res) => { if (pollWaiter) { const r = pollWaiter; pollWaiter = null; r(res); } else pollQueue.push(res); };
  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') {
      return { structuredContent: {
        workspace, agents: AGENTS,
        prefs: { agent: 'claude', mode: 'ask', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
        sessions: [...sessions], activeSession, transcript: [], pendingPermissions: [], backgroundRuns, seq: 1,
      } };
    }
    if (name === 'acp_session_open') {
      await openGate;
      const session = sessions.find((s) => s.sessionId === args.sessionId) || activeSession;
      return { structuredContent: { session, transcript: [] } };
    }
    if (name === 'acp_poll') {
      if (pollQueue.length) return { structuredContent: pollQueue.shift() };
      return new Promise((resolve) => { pollWaiter = (res) => resolve({ structuredContent: res }); });
    }
    return { structuredContent: {} };
  });
  const settle = async () => { await flushMicrotasks(14); app.render(); await flushMicrotasks(14); app.render(); };
  app.render();
  await settle();
  return { app, settle, pushPoll, storage, close: () => { app.unmount(); delete globalThis.window; } };
}

test('App: remotely deleting the active chat falls back to the next chat tab (#185)', async () => {
  const chat1 = appSess('chat1'); const chat2 = appSess('chat2');
  const t = await mount185({ sessions: [chat1, chat2], activeSession: chat1 });
  try {
    assert.equal(t.app.getComposerProps().sessionId, 'chat1');
    t.pushPoll({ seq: 2, events: [{ type: 'session/deleted', payload: { sessionId: 'chat1' } }], backgroundRuns: [] });
    await t.settle();
    assert.equal(t.app.getComposerProps().sessionId, 'chat2', 'no zombie tab; the next chat takes focus');
  } finally { t.close(); }
});

test('App: a cleared agent whose next turn already finished revives via its baseline (#185)', async () => {
  const storage = memoryStorage();
  storage.setItem('acp-agy:space:conv-1', 'gemini');
  storage.setItem('acp-agy:geminiCleared:conv-1', JSON.stringify(['g1']));
  storage.setItem('acp-agy:geminiClearedAt:conv-1', JSON.stringify({ g1: 100 }));
  const g1 = appSess('g1', { origin: 'gemini', lastSource: 'gemini', lastTurn: doneTurn(200) });
  const t = await mount185({ sessions: [g1], storage });
  try {
    assert.deepEqual(t.app.getComponentProps('GeminiSpace').rows.map((r) => r.sessionId), ['g1'], 'turn started after dismissal revives the row even though it is no longer live');
    assert.deepEqual(JSON.parse(storage.getItem('acp-agy:geminiCleared:conv-1')), [], 'revival un-clears persistently');
    assert.deepEqual(JSON.parse(storage.getItem('acp-agy:geminiClearedAt:conv-1') || '{}'), {}, 'baseline dropped on revival');
  } finally { t.close(); }
});

test('App: deleting a cleared agent from History prunes its cleared + baseline entries (#185)', async () => {
  const storage = memoryStorage();
  storage.setItem('acp-agy:geminiCleared:conv-1', JSON.stringify(['g3']));
  storage.setItem('acp-agy:geminiClearedAt:conv-1', JSON.stringify({ g3: 100 }));
  const g3 = appSess('g3', { origin: 'gemini', lastSource: 'gemini', lastTurn: doneTurn(100) });
  const chat = appSess('chat1');
  const t = await mount185({ sessions: [chat, g3], activeSession: chat, storage });
  try {
    await t.app.getComponentProps('TopBar').onDeleteSession('g3');
    await t.settle();
    assert.deepEqual(JSON.parse(storage.getItem('acp-agy:geminiCleared:conv-1')), [], 'deleted id leaves the cleared list');
    assert.deepEqual(JSON.parse(storage.getItem('acp-agy:geminiClearedAt:conv-1') || '{}'), {}, 'deleted id leaves the baselines');
  } finally { t.close(); }
});

// ---- server: store resurrection guard + bind race + stageOnly title -----------------

test('session store: appends after delete never recreate the transcript file (#185)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-185-store-'));
  try {
    const store = createSessionStore(dir);
    const s = store.create({ cwd: dir });
    store.appendItem(s.sessionId, { id: 'i1', kind: 'user', text: 'hello' });
    assert.ok(existsSync(path.join(dir, 'transcripts', `${s.sessionId}.json`)));
    store.delete(s.sessionId);
    assert.ok(!existsSync(path.join(dir, 'transcripts', `${s.sessionId}.json`)));
    // a late turn finally-block appends/completes after deletion
    store.appendItem(s.sessionId, { id: 'err_1', kind: 'error', text: 'late' });
    store.flushTranscript(s.sessionId);
    assert.ok(!existsSync(path.join(dir, 'transcripts', `${s.sessionId}.json`)), 'deleted session transcript must not resurrect');
    assert.equal(store.get(s.sessionId), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('hub: deleting a session while its bind is in flight leaves no runtime or ghost (#185)', async () => {
  const env = makeSlowBindEnv({ loadDelayMs: 250 });
  try {
    const created = await env.hub.createSession({ agentId: 'slow-agent', cwd: env.repo, backgroundBind: true, focus: true });
    const sid = created.session.sessionId;
    await env.hub.deleteSession(sid);
    assert.equal(env.sessionStore.get(sid), null);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(env.hub.getRuntimeModelForTest(sid), null, 'the finished bind must not resurrect runtime state');
    assert.equal(env.sessionStore.get(sid), null, 'bind completion must not resurrect the record');
    assert.ok(!env.hub.bootstrap({ cwd: env.repo }).sessions.some((s) => s.sessionId === sid));
    assert.ok(!existsSync(path.join(env.dataDir, 'transcripts', `${sid}.json`)), 'no transcript ghost');
  } finally { await env.cleanup(); }
});

test('hub: graceful close marks an in-flight turn failed instead of leaving the prior done (#185)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-185-close-'));
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({ agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: ['-e', 'process.exit(0)'] }] }));
  const { createPrefsStore, createWorkspaceStore } = await import('../src/server/stores.mjs');
  const { createAgentRegistry } = await import('../src/server/agent-registry.mjs');
  const { createEventBus } = await import('../src/server/event-bus.mjs');
  const { createAcpHub } = await import('../src/server/acp-hub.mjs');
  let release;
  const gate = new Promise((r) => { release = r; });
  const factory = (opts) => ({
    getStatus: () => ({ agentId: opts.agent.id, state: 'ready', pid: 1, lastError: null }),
    getCapabilities: () => ({}),
    ensureStarted: async () => ({ agentInfo: { name: 'Mock A' }, agentCapabilities: {} }),
    createSession: async ({ localSessionId } = {}) => ({ acpSessionId: 'acp_1', currentModeId: 'auto', currentModelId: 'm1', models: [], modes: [], configOptions: [], effort: null, ...(localSessionId ? { localSessionId } : {}) }),
    loadSession: async () => ({ currentModeId: 'auto', currentModelId: 'm1', models: [], modes: [], configOptions: [], effort: null }),
    setMode: async () => ({}), setModel: async () => ({}), setConfigOption: async () => ({ configOptions: [] }),
    sendPrompt: async () => { await gate; return { stopReason: 'end_turn' }; },
    close: () => {},
  });
  const prefsStore = createPrefsStore(dir); prefsStore.save({ agent: 'mock-a', mode: 'auto' });
  const workspaceStore = createWorkspaceStore(dir, prefsStore, repo);
  const sessionStore = createSessionStore(dir);
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry: createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: dir }), eventBus: createEventBus(), connectionFactory: factory });
  try {
    const created = await hub.createSession({ agentId: 'mock-a', cwd: repo, mode: 'auto', focus: true });
    const sid = created.session.sessionId;
    // a previous completed feel: write a done lastTurn, then start a gated turn
    sessionStore.update(sid, { lastTurn: doneTurn(Date.now() - 10000) });
    await hub.sendUserPrompt({ sessionId: sid, text: 'long turn' });
    assert.equal(sessionStore.get(sid).pendingTurn.pid, process.pid);
    await hub.close();
    release();
    await flushMicrotasks(20);
    assert.equal(sessionStore.get(sid).pendingTurn, undefined);
    assert.equal(sessionStore.get(sid).lastTurn.status, 'failed', 'server exit during a turn records failed, not the stale previous done');
  } finally {
    release();
    await new Promise((r) => setTimeout(r, 50));
    rmSync(dir, { recursive: true, force: true });
  }
});

test('delegation: stageOnly fork titles the new gemini session from the prompt (#185)', async () => {
  const env = makeSlowBindEnv({ loadDelayMs: 1 });
  try {
    // slow-bind factory answers createSession for any agent/model; seed a focused pane
    // session on a different model so the stageOnly drop-off must fork.
    const pane = await env.hub.createSession({ agentId: 'slow-agent', cwd: env.repo, mode: 'ask', modelId: 'm1', focus: true });
    const res = await env.hub.delegatePrompt({ prompt: 'staged blank task here', agent: 'slow-agent', model: 'other-model', stageOnly: true });
    const rec = env.sessionStore.get(res.sessionId);
    assert.equal(rec.origin, 'gemini');
    assert.notEqual(rec.sessionId, pane.session.sessionId);
    assert.equal(rec.title, 'staged blank task here', 'forked staged session carries the prompt title, not New session');
  } finally { await env.cleanup(); }
});

test('a late open cannot restore the last remotely deleted chat (#185)', async () => {
  let release;
  const openGate = new Promise((resolve) => { release = resolve; });
  const t = await mount185({ sessions: [appSess('chat')], openGate });
  try {
    const pending = t.app.getComponentProps('TopBar').onSelectSession('chat');
    await t.settle();
    t.pushPoll({ seq: 2, events: [{ type: 'session/deleted', payload: { sessionId: 'chat' } }] });
    await t.settle();
    release();
    await pending;
    await t.settle();
    assert.ok(!t.app.getComposerProps().sessionId);
  } finally { release(); t.close(); }
});

test('delete drops staged text and running state even without a fresh run snapshot (#185)', () => {
  const before = reducerState({ drafts: { s1: 'private', s2: 'keep' }, backgroundRuns: [{ sessionId: 's1' }] });
  const { state } = RED.reduceEventBatch(before, { events: [{ type: 'session/deleted', payload: { sessionId: 's1' } }] });
  assert.deepEqual(state.drafts, { s2: 'keep' });
  assert.deepEqual(state.backgroundRuns, []);
});

test('deleting a blocking create prevents late session/created and accidental replacement on send (#185)', async () => {
  const env = makeSlowBindEnv({ loadDelayMs: 30 });
  try {
    const creating = env.hub.createSession({ agentId: 'slow-agent', cwd: env.repo });
    const sid = env.sessionStore.list()[0].sessionId;
    await env.hub.deleteSession(sid);
    await assert.rejects(creating, /deleted/);
    assert.ok(!(await env.eventBus.poll(0, 10)).events.some(e => e.type === 'session/created'));
    await assert.rejects(env.hub.sendUserPrompt({ sessionId: sid, text: 'stale' }), /not found/);
    assert.deepEqual(env.sessionStore.list(), []);
  } finally { await env.cleanup(); }
});

test('reload recovers an interrupted turn only when the owning process is gone (#185)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-185-restart-'));
  try {
    const store = createSessionStore(dir);
    const { sessionId } = store.create({ cwd: dir, lastTurn: doneTurn(10) });
    const read = () => createSessionStore(dir).get(sessionId).lastTurn;
    store.update(sessionId, { pendingTurn: { pid: process.pid, startedAt: 50 } });
    assert.deepEqual(read(), doneTurn(10));
    store.update(sessionId, { pendingTurn: { pid: 2147483647, startedAt: 50 } });
    assert.equal(read().status, 'failed');
    assert.equal(read().startedAt, 50);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('scoped badges ignore foreign runs and include local worktrees across reload (#185)', async () => {
  const sessions = [
    appSess('other', { origin: 'gemini', cwd: '/other' }),
    appSess('alien', { origin: 'gemini', conversationId: 'conv-2' }),
    appSess('local', { origin: 'gemini', cwd: '/wt', worktreeRepoRoot: '/repo/' }),
  ];
  const t = await mount185({ sessions, backgroundRuns: sessions.map(({ sessionId }) => ({ sessionId, startedAt: 1 })) });
  try {
    assert.equal(t.app.getComponentProps('TopBar').geminiSummary.running, 1);
    assert.deepEqual(t.app.getComponentProps('GeminiSpace').rows.map(r => r.sessionId), ['local']);
  } finally { t.close(); }
});

test('a reset event cursor reboots the pane instead of retaining stale sessions (#185)', async () => {
  const sessions = [appSess('old', { origin: 'gemini' })];
  const t = await mount185({ sessions });
  try {
    sessions.splice(0, 1, appSess('new', { origin: 'gemini' }));
    const { createEventBus } = await import('../src/server/event-bus.mjs');
    const batch = await createEventBus().poll(1, 50);
    assert.equal(batch.truncated, true);
    t.pushPoll(batch);
    await t.settle();
    assert.deepEqual(t.app.getComponentProps('GeminiSpace').rows.map(r => r.sessionId), ['new']);
  } finally { t.close(); }
});
