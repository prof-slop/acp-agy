// #179 (UI): Chats | Gemini switch, agent rail / list, follow mode, clear done, live steps.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';
import { mountComponentHarness } from './helpers/component-harness.mjs';
import { flushMicrotasks, mountAppHarness } from './helpers/app-harness.mjs';

const workspace = { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv-1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 };
const AGENTS = [
  { id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' },
  { id: 'codex', name: 'Codex', builtIn: true, status: 'available' },
];

function sess(id, extra = {}) {
  return {
    sessionId: id, acpSessionId: null, agentId: 'codex', cwd: '/repo', conversationId: 'conv-1', title: `Title ${id}`,
    modelId: null, modeId: 'auto', createdAt: 100, updatedAt: 100, lastSource: 'user', origin: 'user', ...extra,
  };
}
// The harness renders one component level; expand nested stateless function components too.
function expand(node) {
  if (Array.isArray(node)) return node.map(expand);
  if (!node || typeof node !== 'object' || !node.props) return node;
  if (typeof node.type === 'function') return expand(node.type(node.props));
  const ch = node.props.children;
  return ch === undefined ? node : { ...node, props: { ...node.props, children: expand(ch) } };
}
function findIn(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) { node.forEach((c) => findIn(c, pred, out)); return out; }
  if (pred(node)) out.push(node);
  if (node.props?.children !== undefined) findIn(node.props.children, pred, out);
  return out;
}
const textIn = (node) => (node == null || typeof node === 'boolean' ? '' : typeof node !== 'object' ? String(node) : Array.isArray(node) ? node.map(textIn).join('') : textIn(node.props?.children));
const hasClass = (n, name) => String(n.props?.className || '').split(' ').includes(name);
const byClass = (h, node, name) => findIn(expand(node), (n) => hasClass(n, name));

// ---- TopBar ---------------------------------------------------------------------------

async function mountBar(extra = {}) {
  const calls = { space: [] };
  const chat1 = sess('chat1', { title: 'My chat', agentId: 'claude' });
  const g1 = sess('g1', { origin: 'gemini', lastSource: 'gemini', title: 'Delegated one' });
  const h = await mountTopBarHarness({
    sessions: [chat1, g1],
    activeSession: chat1,
    workspace,
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
    space: 'chats',
    onSpaceChange: (s) => calls.space.push(s),
    geminiSummary: { total: 3, running: 1, waiting: 2 },
    ...extra,
  });
  return { h, calls };
}

test('TopBar shows a Chats | Agents switch with count, dot and waiting badge (#179)', async () => {
  const { h, calls } = await mountBar();
  try {
    const tree = h.render();
    const sw = byClass(h, tree, 'space-switch')[0];
    assert.ok(sw, 'switch renders');
    const [chats, gemini] = byClass(h, sw, 'space-switch-btn');
    assert.equal(textIn(chats), 'Chats');
    assert.equal(textIn(gemini), 'Agents32');
    assert.equal(gemini.props['aria-label'], 'Agents, 3 agents, 2 waiting for you');
    assert.equal(textIn(byClass(h, gemini, 'space-switch-count')[0]), '3');
    assert.equal(textIn(byClass(h, gemini, 'space-switch-badge')[0]), '2', 'amber badge counts agents waiting on the user');
    assert.ok(byClass(h, gemini, 'gs-dot')[0].props.className.includes('waiting'), 'amber dot while any agent waits');
    gemini.props.onClick();
    assert.deepEqual(calls.space, ['gemini']);
  } finally {
    h.cleanup();
  }
});

test('TopBar switch dot is pulsing blue while running, green when all done, no badge at 0 (#179)', async () => {
  const dotOf = async (summary) => {
    const { h } = await mountBar({ geminiSummary: summary });
    try {
      const tree = h.render();
      const gemini = byClass(h, tree, 'space-switch-btn')[1];
      return { cls: byClass(h, gemini, 'gs-dot')[0].props.className, badge: byClass(h, gemini, 'space-switch-badge').length };
    } finally {
      h.cleanup();
    }
  };
  const running = await dotOf({ total: 2, running: 1, waiting: 0 });
  assert.match(running.cls, /running/);
  assert.equal(running.badge, 0);
  assert.match((await dotOf({ total: 2, running: 0, waiting: 0 })).cls, /done/);
});

test('Chats tab strip lists only chat sessions; Gemini space hides the strip (#179)', async () => {
  const { h } = await mountBar();
  try {
    let tree = h.render();
    const tabs = h.findAll(tree, (n) => n.props?.role === 'tab').map((t) => h.textOf(t));
    assert.equal(tabs.length, 1, 'the delegated session gets no Chats tab');
    assert.match(tabs[0], /My chat/);
    assert.ok(!byClass(h, tree, 'topbar-left')[0].props.className.includes('is-gemini'));

    tree = h.render({ space: 'gemini', activeSession: sess('g1', { origin: 'gemini', title: 'Delegated one' }) });
    assert.ok(byClass(h, tree, 'topbar-left')[0].props.className.includes('is-gemini'), 'strip is hidden in Gemini');
    const tabsInGemini = h.findAll(tree, (n) => n.props?.role === 'tab').map((t) => h.textOf(t));
    assert.equal(tabsInGemini.some((t) => /Delegated one/.test(t)), false, 'a delegated session never becomes a tab');
  } finally {
    h.cleanup();
  }
});

test('space buttons dismiss History even on reselect (#179)', async () => {
  const { h } = await mountBar();
  try {
    for (const index of [0, 1]) {
      byClass(h, h.render(), 'history-trigger')[0].props.onClick();
      const tree = h.render();
      assert.equal(byClass(h, tree, 'history-popover').length, 1);
      byClass(h, tree, 'space-switch-btn')[index].props.onClick();
      assert.equal(byClass(h, h.render(), 'history-popover').length, 0);
    }
  } finally { h.cleanup(); }
});

// ---- GeminiSpace component ----------------------------------------------------------------

function row(id, status, extra = {}) {
  return { sessionId: id, agentId: 'codex', title: `Title ${id}`, status, step: status === 'waiting' ? 'Needs approval · npm i' : 'Running tests', startedAt: 1, elapsedMs: 65_000, ...extra };
}

const comp = (h, pred) => findIn(expand(h.getTree()), pred);

async function mountSpace(extra = {}) {
  const calls = { select: [], follow: 0, clear: 0, list: 0 };
  const h = await mountComponentHarness('components/GeminiSpace', 'GeminiSpace', {
    active: true,
    rows: [row('g2', 'waiting'), row('g1', 'running'), row('g3', 'done')],
    agents: AGENTS,
    selectedId: 'g1',
    follow: true,
    wide: false,
    listOpen: false,
    onToggleList: () => { calls.list += 1; },
    onSelect: (id) => calls.select.push(id),
    onToggleFollow: () => { calls.follow += 1; },
    onClearDone: () => { calls.clear += 1; },
    children: 'content',
    ...extra,
  });
  return { h, calls };
}

test('agent rail: chips with status dots, selected chip shows its title, All opens the overlay (#179)', async () => {
  const { h, calls } = await mountSpace();
  try {
    let tree = h.getTree();
    const chips = comp(h, (n) => hasClass(n, 'gs-chip'));
    assert.equal(chips.length, 3);
    assert.equal(comp(h, (n) => hasClass(n, 'gs-chips'))[0].props['aria-label'], 'Agents');
    assert.match(textIn(chips[1]), /Title g1/, 'chip label is the job title');
    assert.doesNotMatch(textIn(chips[1]), /Codex/, 'chip label no longer repeats the agent name');
    assert.match(textIn(chips[0]), /Title g2/, 'unselected chips show their title too');
    assert.equal(chips[1].props.title, 'Codex · Title g1 · Running tests');
    assert.equal(chips[1].props['aria-label'], 'Codex · Title g1 · Running tests');
    assert.match(chips[0].props['aria-label'], /^Codex · Title g2 · Needs approval/);
    assert.equal(findIn(expand(chips[1]), (n) => hasClass(n, 'gs-chip-title')).length, 1);
    assert.equal(findIn(expand(chips[1]), (n) => hasClass(n, 'gs-chip-avatar')).length, 1, 'small agent icon / initial');
    assert.ok(chips[0].props.className.includes('waiting'));
    chips[2].props.onClick();
    assert.deepEqual(calls.select, ['g3']);

    assert.equal(comp(h, (n) => n.props?.className === 'gs-overlay').length, 0, 'overlay closed');
    comp(h, (n) => n.props?.className === 'gs-all')[0].props.onClick();
    assert.equal(calls.list, 1);
    tree = h.render({ listOpen: true });
    assert.equal(comp(h, (n) => n.props?.className === 'gs-overlay').length, 1);
    const rows = comp(h, (n) => hasClass(n, 'gs-row'));
    assert.equal(rows.length, 3);
    const waitingStep = comp(h, (n) => hasClass(n, 'gs-row-step') && hasClass(n, 'warn'));
    assert.equal(waitingStep.length, 1, 'the waiting step text is amber');
    rows[2].props.onClick();
    assert.deepEqual(calls.select, ['g3', 'g3']);
  } finally {
    h.cleanup();
  }
});

test('rail, overlay and sidebar close only non-live agents without selecting (#181)', async () => {
  const closed = [];
  const inactive = ['idle', 'failed', 'stopped', 'done'];
  const rows = ['running', 'waiting', ...inactive].map((s) => row(s, s));
  const { h, calls } = await mountSpace({ rows, listOpen: true, onCloseAgent: (id) => closed.push(id) });
  try {
    for (const [wide, kind] of [[false, 'chip'], [false, 'row'], [true, 'row']]) {
      h.render({ wide });
      const buttons = comp(h, (n) => hasClass(n, `gs-${kind}-close`));
      assert.deepEqual(buttons.map((b) => b.props['aria-label']), inactive.map((s) => `Close Title ${s}`));
      buttons[0].props.onClick();
      const items = comp(h, (n) => hasClass(n, `gs-${kind}`));
      for (const item of items.slice(0, 3)) item.props.onKeyDown?.({ key: 'Delete', preventDefault() {} });
      assert.deepEqual(closed.splice(0), ['idle', 'idle']);
      assert.deepEqual(calls.select, []);
    }
  } finally { h.cleanup(); }
});

test('agent list header counts agents and running, and Clear done is offered only with finished agents (#179)', async () => {
  const { h, calls } = await mountSpace({ listOpen: true });
  try {
    const head = comp(h, (n) => n.props?.className === 'gs-list-head')[0];
    assert.match(textIn(head), /3 agents · 1 waiting · 1 running/);
    assert.equal(comp(h, (n) => n.props?.className === 'gs-list')[0].props['aria-label'], 'Agents');
    const clear = comp(h, (n) => n.props?.className === 'gs-clear')[0];
    clear.props.onClick();
    assert.equal(calls.clear, 1);
    h.render({ rows: [row('g1', 'running')] });
    assert.equal(comp(h, (n) => n.props?.className === 'gs-clear').length, 0);
  } finally {
    h.cleanup();
  }
});

test('live header shows agent and elapsed with a Following live / Follow live toggle (#179)', async () => {
  const { h, calls } = await mountSpace();
  try {
    const label = comp(h, (n) => n.props?.className === 'gs-live-label')[0];
    assert.equal(textIn(label), '✦ From Gemini · Codex · 1m');
    const btn = comp(h, (n) => hasClass(n, 'gs-follow'))[0];
    assert.equal(textIn(btn), 'Following live');
    btn.props.onClick();
    assert.equal(calls.follow, 1);
    h.render({ follow: false });
    const off = comp(h, (n) => hasClass(n, 'gs-follow'))[0];
    assert.equal(textIn(off), 'Follow live');
  } finally {
    h.cleanup();
  }
});

test('wide layout shows the list column and no rail; narrow shows the rail (#179)', async () => {
  const { h } = await mountSpace({ wide: true });
  try {
    assert.equal(comp(h, (n) => n.props?.className === 'gs-side').length, 1);
    assert.equal(comp(h, (n) => n.props?.className === 'gs-rail').length, 0);
    assert.equal(comp(h, (n) => n.props?.className === 'gs-all').length, 0);
    h.render({ wide: false });
    assert.equal(comp(h, (n) => n.props?.className === 'gs-side').length, 0);
    assert.equal(comp(h, (n) => n.props?.className === 'gs-rail').length, 1);
  } finally {
    h.cleanup();
  }
});

test('empty state explains where delegated agents appear; Chats renders children untouched (#179)', async () => {
  const { h } = await mountSpace({ rows: [], selectedId: null });
  try {
    const empty = comp(h, (n) => n.props?.className === 'gs-empty')[0];
    assert.ok(empty);
    assert.equal(textIn(empty), 'No agents yet — when Gemini sends work to an agent, it shows up here live.');
    h.render({ active: false, rows: [row('g1', 'running')] });
    assert.equal(comp(h, (n) => n.props?.className === 'gs-empty').length, 0);
    assert.equal(comp(h, (n) => n.props?.className === 'gs-rail').length, 0, 'no rail in Chats');
    assert.equal(comp(h, (n) => hasClass(n, 'gs-live-head')).length, 0);
  } finally {
    h.cleanup();
  }
});

// ---- App integration ------------------------------------------------------------------

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), _m: m };
}

async function mountApp({ sessions, activeSession = null, backgroundRuns = [], pendingPermissions = [], storage = memoryStorage() } = {}) {
  globalThis.window = Object.assign(new EventTarget(), { localStorage: storage });
  const pollQueue = [];
  let pollWaiter = null;
  const pushPoll = (res) => {
    if (pollWaiter) { const r = pollWaiter; pollWaiter = null; r(res); } else pollQueue.push(res);
  };
  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') {
      return { structuredContent: {
        workspace, agents: AGENTS,
        prefs: { agent: 'claude', mode: 'ask', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
        sessions, activeSession, transcript: [], pendingPermissions, backgroundRuns, seq: 1,
      } };
    }
    if (name === 'acp_session_open') {
      const session = sessions.find((s) => s.sessionId === args.sessionId);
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

const chat = sess('chat1', { agentId: 'claude', title: 'My chat' });
const g1 = sess('g1', { origin: 'gemini', lastSource: 'gemini', createdAt: 200, title: 'Add tests' });
const g2 = sess('g2', { origin: 'gemini', lastSource: 'gemini', createdAt: 150, title: 'Migrate store' });
const g3 = sess('g3', { origin: 'gemini', lastSource: 'gemini', createdAt: 100, title: 'Old work', lastTurn: { status: 'done', startedAt: 1000, endedAt: 31_000, filesEdited: 2 } });
const run = (sessionId, extra = {}) => ({ sessionId, turnId: `t-${sessionId}`, agentId: 'codex', source: 'gemini', title: 'x', startedAt: Date.now() - 5000, cwd: '/repo', conversationId: 'conv-1', ...extra });
const perm = (sessionId) => ({ permissionId: `p-${sessionId}`, sessionId, agentId: 'codex', title: 'npm install x', options: [] });

function space(app) { return app.getComponentProps('GeminiSpace'); }

test('App: Chats stays the default; the switch summarises agents and delegations do not steal the pane (#179)', async () => {
  const t = await mountApp({
    sessions: [chat, g1, g2, g3], activeSession: chat,
    backgroundRuns: [run('g1', { step: 'Running npm test' })], pendingPermissions: [perm('g2')],
  });
  try {
    const bar = t.app.getComponentProps('TopBar');
    assert.equal(bar.space, 'chats');
    assert.deepEqual(bar.geminiSummary, { total: 3, running: 1, waiting: 1, failed: 0, done: 1 });
    assert.equal(space(t.app).active, false);
    assert.equal(t.app.getComposerProps().sessionId, 'chat1', 'chat stays focused while Gemini works');
    assert.deepEqual(space(t.app).rows.map((r) => [r.sessionId, r.status]), [['g2', 'waiting'], ['g1', 'running'], ['g3', 'done']]);
    assert.deepEqual(t.app.getComponentProps('PermissionBanner').permissions, [], 'Gemini approvals are not shown over Chats');
  } finally {
    t.close();
  }
});

test('App: a delegated session created while the pane is empty is not adopted into Chats (#179)', async () => {
  const t = await mountApp({ sessions: [], activeSession: null });
  try {
    t.pushPoll({ seq: 2, events: [{ type: 'session/created', payload: { session: g1 } }], backgroundRuns: [run('g1')] });
    await t.settle();
    assert.equal(t.app.getComposerProps().sessionId, null, 'no Chats focus steal');
    assert.equal(t.app.getComponentProps('TopBar').geminiSummary.total, 1);
    assert.equal(t.app.getComponentProps('TopBar').geminiSummary.running, 1);
  } finally {
    t.close();
  }
});

test('App: entering Gemini follows the waiting agent; picking turns follow off; the toggle re-targets (#179)', async () => {
  const t = await mountApp({
    sessions: [chat, g1, g2, g3], activeSession: chat,
    backgroundRuns: [run('g1')], pendingPermissions: [perm('g2')],
  });
  try {
    t.app.getComponentProps('TopBar').onSpaceChange('gemini');
    await t.settle();
    assert.equal(t.app.getComponentProps('TopBar').space, 'gemini');
    assert.equal(space(t.app).follow, true);
    assert.equal(space(t.app).selectedId, 'g2', 'the waiting agent wins');
    assert.equal(t.app.getComposerProps().sessionId, 'g2');

    space(t.app).onSelect('g3');
    await t.settle();
    assert.equal(space(t.app).follow, false, 'picking a chip/row turns follow off');
    assert.equal(space(t.app).selectedId, 'g3');
    assert.equal(t.app.getComposerProps().sessionId, 'g3');

    space(t.app).onToggleFollow();
    await t.settle();
    assert.equal(space(t.app).follow, true);
    assert.equal(space(t.app).selectedId, 'g2', 'turning follow on re-targets the agent that needs you');

    t.app.getComponentProps('TopBar').onSpaceChange('chats');
    await t.settle();
    assert.equal(t.app.getComposerProps().sessionId, 'chat1', 'back in Chats on the previous tab');
    assert.equal(space(t.app).active, false);
  } finally {
    t.close();
  }
});

test('App: follow moves to a waiting agent and picks the next running one when the followed agent finishes (#179)', async () => {
  const t = await mountApp({ sessions: [g1, g2], activeSession: null, backgroundRuns: [run('g1', { startedAt: 2000 })] });
  try {
    t.app.getComponentProps('TopBar').onSpaceChange('gemini');
    await t.settle();
    assert.equal(space(t.app).selectedId, 'g1');
    t.pushPoll({ seq: 2, events: [{ type: 'permission/requested', payload: { sessionId: 'g2' } }], pendingPermissions: [perm('g2')], backgroundRuns: [run('g1', { startedAt: 2000 })] });
    await t.settle();
    assert.equal(space(t.app).selectedId, 'g2', 'follow jumps to the agent that starts waiting');
    t.pushPoll({ seq: 3, events: [], pendingPermissions: [], backgroundRuns: [run('g1', { startedAt: 2000 })] });
    await t.settle();
    assert.equal(space(t.app).selectedId, 'g1', 'once the followed agent stops needing you, follow moves on to the running one');
  } finally {
    t.close();
  }
});

test('App: close persists, preserves History and selection, then advances or empties (#181)', async () => {
  const t = await mountApp({ sessions: [g1, g2, g3] });
  const view = () => space(t.app);
  const bar = () => t.app.getComponentProps('TopBar');
  const saved = () => JSON.parse(t.storage.getItem('acp-agy:geminiCleared:conv-1'));
  try {
    bar().onSpaceChange('gemini');
    await t.settle();
    view().onSelect('g2');
    await t.settle();
    view().onCloseAgent('g3');
    await t.settle();
    assert.deepEqual(saved(), ['g3']);
    assert.equal(view().selectedId, 'g2');
    assert.equal(view().follow, false);
    assert.ok(bar().sessions.some((s) => s.sessionId === 'g3'));
    view().onCloseAgent('g2');
    await t.settle();
    assert.equal(view().selectedId, 'g1');
    view().onCloseAgent('g1');
    await t.settle();
    assert.deepEqual(view().rows, []);
    assert.equal(view().selectedId, null);
    bar().onSelectSession('g3');
    await t.settle();
    assert.equal(view().selectedId, 'g3');
    assert.ok(!saved().includes('g3'));
    t.pushPoll({ seq: 2, events: [], backgroundRuns: [run('g1')], pendingPermissions: [perm('g2')] });
    await t.settle();
    assert.equal(view().rows.length, 3);
    for (const id of ['g1', 'g2']) {
      view().onCloseAgent(id);
      await t.settle();
      assert.ok(!saved()?.length);
    }
  } finally { t.close(); }
});

test('App: Clear done includes idle agents but preserves live agents (#181)', async () => {
  const t = await mountApp({ sessions: [g1, g2, g3], backgroundRuns: [run('g1')], pendingPermissions: [perm('g3')] });
  try {
    t.app.getComponentProps('TopBar').onSpaceChange('gemini');
    await t.settle();
    space(t.app).onClearDone();
    await t.settle();
    assert.deepEqual(space(t.app).rows.map((r) => r.status), ['waiting', 'running']);
  } finally { t.close(); }
});

test('App: Clear done hides finished agents for this conversation and persists it (#179)', async () => {
  const t = await mountApp({ sessions: [chat, g1, g3], activeSession: chat, backgroundRuns: [run('g1')] });
  try {
    t.app.getComponentProps('TopBar').onSpaceChange('gemini');
    await t.settle();
    assert.deepEqual(space(t.app).rows.map((r) => r.sessionId), ['g1', 'g3']);
    space(t.app).onClearDone();
    await t.settle();
    assert.deepEqual(space(t.app).rows.map((r) => r.sessionId), ['g1'], 'done rows leave the space');
    assert.equal(t.app.getComponentProps('TopBar').geminiSummary.total, 1);
    assert.deepEqual(JSON.parse(t.storage.getItem('acp-agy:geminiCleared:conv-1')), ['g3']);
    assert.equal(t.storage.getItem('acp-agy:space:conv-1'), 'gemini', 'the chosen space is remembered per conversation');
  } finally {
    t.close();
  }
});

test('App: a remembered space and cleared agents are restored for the conversation (#179)', async () => {
  const storage = memoryStorage();
  storage.setItem('acp-agy:space:conv-1', 'gemini');
  storage.setItem('acp-agy:geminiCleared:conv-1', JSON.stringify(['g3']));
  const t = await mountApp({ sessions: [chat, g1, g3], activeSession: chat, backgroundRuns: [run('g1')], storage });
  try {
    assert.equal(t.app.getComponentProps('TopBar').space, 'gemini');
    assert.deepEqual(space(t.app).rows.map((r) => r.sessionId), ['g1']);
    assert.equal(t.app.getComposerProps().sessionId, 'g1', 'a chat session is not shown in the Gemini space');
  } finally {
    t.close();
  }
});

test('App: Gemini composer steers a running agent and follows up with a finished one (#179)', async () => {
  const t = await mountApp({ sessions: [g1, g3], activeSession: null, backgroundRuns: [run('g1')] });
  try {
    t.app.getComponentProps('TopBar').onSpaceChange('gemini');
    await t.settle();
    assert.equal(t.app.getComposerProps().placeholder, 'Steer Codex… (Gemini sees this)');
    space(t.app).onSelect('g3');
    await t.settle();
    assert.equal(t.app.getComposerProps().placeholder, 'Follow up with Codex…');
  } finally {
    t.close();
  }
});

test('review targets exclude active chat and delegated sessions (#179)', async () => {
  const t = await mountApp({ sessions: [chat, g1, g3, sess('other')], activeSession: chat });
  try {
    const { siblingSessions } = t.app.getComponentProps('TopBar').changes;
    assert.deepEqual(siblingSessions.map(s => s.sessionId), ['other']);
  } finally { t.close(); }
});

test('All closes on Escape and leaving Gemini (#179)', async () => {
  const t = await mountApp({ sessions: [g1] });
  try {
    t.app.getComponentProps('TopBar').onSpaceChange('gemini');
    await t.settle();
    for (const action of ['escape', 'leave']) {
      space(t.app).onToggleList();
      await t.settle();
      assert.equal(space(t.app).listOpen, true);
      if (action === 'escape') window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
      else t.app.getComponentProps('TopBar').onSpaceChange('chats');
      await t.settle();
      assert.equal(space(t.app).listOpen, false);
    }
  } finally { t.close(); }
});

test('App: wide pane switches to the list column, narrow to the rail (#179)', async () => {
  const t = await mountApp({ sessions: [g1], activeSession: null, backgroundRuns: [run('g1')] });
  try {
    const shell = t.app.findAll((n) => n.props?.className === 'acp-shell')[0];
    t.app.getComponentProps('TopBar').onSpaceChange('gemini');
    await t.settle();
    space(t.app).onToggleList();
    await t.settle();
    assert.equal(space(t.app).listOpen, true);
    shell.props.ref({ clientWidth: 560 });
    await t.settle();
    assert.equal(space(t.app).wide, true);
    shell.props.ref({ clientWidth: 420, getBoundingClientRect: () => ({ width: 420 }) });
    await t.settle();
    assert.equal(space(t.app).wide, false);
    assert.equal(space(t.app).listOpen, false);
  } finally {
    t.close();
  }
});

// ---- live step events ---------------------------------------------------------------------

async function loadReducer() {
  const { build } = await import('esbuild');
  const out = await build({ entryPoints: [path.resolve('src/ui/sessionEventReducer.ts')], bundle: true, format: 'esm', platform: 'node', write: false });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('reducer: turn/step updates the run step and turn/completed clears it (#179)', async () => {
  const { reduceEventBatch } = await loadReducer();
  const state = {
    sessions: [], activeSession: null, transcript: [], agentCaps: {}, sessionEffortMap: {}, prefs: {}, workspace: { cwd: '/repo' },
    workspaceCwd: '/repo', deferredWorkspaceCwd: null, ephemeralCwd: null, composerInsert: { seq: 0, text: '' }, drafts: {}, queues: {},
    attention: {}, errorBanner: null, crashAgentId: null, agents: [], isStreaming: false,
    backgroundRuns: [run('g1'), run('g2')],
  };
  const { state: s1 } = reduceEventBatch(state, { events: [{ type: 'turn/step', payload: { sessionId: 'g1', turnId: 't-g1', step: 'Running npm test' } }] });
  assert.equal(s1.backgroundRuns[0].step, 'Running npm test');
  assert.equal(s1.backgroundRuns[1], state.backgroundRuns[1], 'other runs keep their reference');
  const { state: s2 } = reduceEventBatch(s1, { events: [{ type: 'turn/completed', payload: { sessionId: 'g1', turnId: 't-g1', status: 'completed' } }] });
  assert.equal(s2.backgroundRuns[0].step, null, 'the step clears when the turn completes');
  const { state: s3 } = reduceEventBatch(s2, { events: [{ type: 'turn/step', payload: { sessionId: 'gone', turnId: 'x', step: 'Late' } }] });
  assert.equal(s3.backgroundRuns, s2.backgroundRuns, 'a step for a finished run is ignored');
  const created = sess('g9', { origin: 'gemini', lastSource: 'gemini' });
  const { state: s4 } = reduceEventBatch(state, { events: [{ type: 'session/created', payload: { session: created } }] });
  assert.equal(s4.activeSession, null, 'a delegated session is never adopted as the active tab');
  assert.equal(s4.sessions[0].sessionId, 'g9');
});

test('App: live step reaches the agent row via turn/step events and clears on completion (#179)', async () => {
  const t = await mountApp({ sessions: [g1], activeSession: null, backgroundRuns: [run('g1')] });
  try {
    assert.equal(space(t.app).rows[0].step, 'Working');
    t.pushPoll({ seq: 2, events: [{ type: 'turn/step', payload: { sessionId: 'g1', turnId: 't-g1', step: 'Running npm test' } }] });
    await t.settle();
    assert.equal(space(t.app).rows[0].step, 'Running npm test');
    t.pushPoll({ seq: 3, events: [{ type: 'turn/completed', payload: { sessionId: 'g1', turnId: 't-g1', status: 'completed' } }] });
    await t.settle();
    assert.equal(space(t.app).rows[0].step, 'Working', 'the live step is cleared on turn/completed');
  } finally {
    t.close();
  }
});

test('Gemini space CSS: list column 210px, chip fade, hidden strip, transparent wrappers in Chats (#179)', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  assert.match(css, /\.gs-side \{[^}]*width: 210px;/);
  assert.match(css, /\.gs-chips \{[^}]*mask-image: linear-gradient\(90deg/);
  assert.match(css, /\.topbar-left\.is-gemini > \.tab-strip,/);
  assert.match(css, /\.gs-body, \.gs-view, \.gs-content \{ display: contents; \}/);
  assert.match(css, /\.gs-follow\.on \{[^}]*var\(--accent\)/);
  assert.match(css, /\.gs-chip-title \{[^}]*max-width: 14ch;[^}]*text-overflow: ellipsis;/);
  assert.match(css, /\.gs-chip\.on \.gs-chip-title \{[^}]*max-width: 26ch;/);
  assert.match(css, /\.gs-row-step\.warn \{ color: var\(--warning\); \}/);
});
