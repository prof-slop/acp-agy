// #186: History Chats | Agents tabs — classification, contextual default,
// zero agent clutter in Chats, live search counts + cross-tab hint, and a
// two-step Clear-finished bulk delete that never touches chats or live agents.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';
import { flushMicrotasks, mountAppHarness } from './helpers/app-harness.mjs';
import { makeSlowBindEnv } from './helpers/slow-bind-env.mjs';
import { createSessionStore } from '../src/server/stores.mjs';

async function loadEntry(entry) {
  const out = await build({ entryPoints: [path.resolve(entry)], bundle: true, format: 'esm', platform: 'node', write: false });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}
const G = await loadEntry('src/ui/geminiSpace.ts');
const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

const sess = (id, extra = {}) => ({
  sessionId: id, acpSessionId: null, agentId: 'claude', modelId: 'opus', modeId: 'auto',
  cwd: '/repo', conversationId: 'conv-1', title: id, createdAt: 100, updatedAt: 100,
  lastSource: 'user', origin: 'user', ...extra,
});

// ---- pure helpers ---------------------------------------------------------------

test('isAgenticHistorySession: delegated gemini + headless are agents, chats are not (#186)', () => {
  assert.equal(G.isAgenticHistorySession(sess('u')), false);
  assert.equal(G.isAgenticHistorySession(sess('g', { origin: 'gemini' })), true);
  assert.equal(G.isAgenticHistorySession(sess('legacy', { origin: undefined, lastSource: 'gemini' })), true, 'legacy gemini records classify by lastSource');
  assert.equal(G.isAgenticHistorySession(sess('hl', { source: 'headless', lastSource: 'headless' })), true, 'headless counts as agentic even with origin user');
  assert.equal(G.isAgenticHistorySession(sess('hl-notabs', { source: 'headless', origin: 'user' })), true, 'an origin-user headless record that can sit in visibleTabs is still an agent in History');
});

test('partitionHistorySessions splits chats/agents and honors a search predicate (#186)', () => {
  const all = [
    sess('chat-1', { title: 'Alpha chat' }),
    sess('agent-1', { title: 'Gamma agent', origin: 'gemini' }),
    sess('chat-2', { title: 'Beta chat' }),
    sess('headless-1', { title: 'Zeta headless', source: 'headless', lastSource: 'headless' }),
  ];
  const whole = G.partitionHistorySessions(all);
  assert.deepEqual(whole.chats.map((s) => s.sessionId), ['chat-1', 'chat-2']);
  assert.deepEqual(whole.agents.map((s) => s.sessionId), ['agent-1', 'headless-1']);
  const matching = G.partitionHistorySessions(all, (s) => s.title.toLowerCase().includes('gamma'));
  assert.deepEqual(matching.chats, []);
  assert.deepEqual(matching.agents.map((s) => s.sessionId), ['agent-1'], 'counts come from the same predicate the lists use');
});

test('defaultHistoryTab + crossTabHintTarget encode the contextual default and hint rule (#186)', () => {
  assert.equal(G.defaultHistoryTab('gemini'), 'agents');
  assert.equal(G.defaultHistoryTab('chats'), 'chats');
  assert.equal(G.defaultHistoryTab(null), 'chats');
  assert.equal(G.crossTabHintTarget('chats', { chats: 0, agents: 2 }, 'gamma'), 'agents');
  assert.equal(G.crossTabHintTarget('agents', { chats: 1, agents: 0 }, 'beta'), 'chats');
  assert.equal(G.crossTabHintTarget('chats', { chats: 1, agents: 2 }, 'a'), null, 'no hint while the active tab has matches');
  assert.equal(G.crossTabHintTarget('chats', { chats: 0, agents: 0 }, 'zzz'), null, 'no hint when neither side matches');
  assert.equal(G.crossTabHintTarget('chats', { chats: 0, agents: 2 }, ''), null, 'no hint without a search');
  assert.equal(G.crossTabHintTarget('chats', { chats: 0, agents: 2 }, '  '), null, 'whitespace-only search is not a search');
});

test('isFinishedAgentSession: idle/done/failed agents only — never chats, running, or waiting (#186)', () => {
  const doneTurn = { status: 'done', startedAt: 1, endedAt: 2, filesEdited: 0 };
  const done = sess('done', { origin: 'gemini', lastTurn: doneTurn });
  const idle = sess('idle', { origin: 'gemini', lastTurn: null });
  const failed = sess('failed', { origin: 'gemini', lastTurn: { ...doneTurn, status: 'failed' } });
  const headlessDone = sess('hl', { source: 'headless', lastSource: 'headless', lastTurn: doneTurn });
  const chat = sess('chat', { lastTurn: doneTurn });
  assert.equal(G.isFinishedAgentSession(done), true);
  assert.equal(G.isFinishedAgentSession(idle), true, 'never-run staged agents are finished/idle');
  assert.equal(G.isFinishedAgentSession(failed), true);
  assert.equal(G.isFinishedAgentSession(headlessDone), true);
  assert.equal(G.isFinishedAgentSession(chat), false, 'user chats are never finished agents');

  assert.equal(G.isFinishedAgentSession(done, { runningIds: ['done'] }), false, 'runningIds block');
  assert.equal(G.isFinishedAgentSession(done, { backgroundRuns: [{ sessionId: 'done' }] }), false, 'background runs block');
  assert.equal(G.isFinishedAgentSession(done, { waitingSessionIds: new Set(['done']) }), false, 'waiting (permission/elicitation) blocks');
  assert.equal(G.isFinishedAgentSession(done, { runs: [{ sessionId: 'done', status: 'running' }] }), false, 'live run activity blocks');
  assert.equal(G.isFinishedAgentSession(done, { runs: [{ sessionId: 'done', status: 'needs_permission' }] }), false, 'needs-approval run activity blocks');
  assert.equal(G.isFinishedAgentSession(done, { runs: [{ sessionId: 'done', status: 'blocked' }] }), false, 'blocked run activity blocks');
  assert.equal(G.isFinishedAgentSession(done, { runs: [{ sessionId: 'done', status: 'completed', pendingPermission: { id: 'p' } }] }), false, 'a recorded pending permission blocks');
  assert.equal(G.isFinishedAgentSession(done, { runs: [{ sessionId: 'done', status: 'completed' }] }), true, 'finished run activity does not block');
  assert.deepEqual(
    G.finishedAgentSessionIds([chat, done, idle, headlessDone], { waitingSessionIds: ['idle'] }),
    ['done', 'hl'],
    'bulk set is exactly the finished agents, in input order',
  );
});

// ---- TopBar History component -----------------------------------------------------

const workspace = { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv-1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 };
const FIXTURE = [
  sess('chat-open', { title: 'Alpha chat' }),
  sess('chat-beta', { title: 'Beta chat' }),
  sess('chat-run', { title: 'Eta chat running' }),
  sess('agent-done', { title: 'Gamma agent done', origin: 'gemini', lastSource: 'gemini', lastTurn: { status: 'done', startedAt: 1, endedAt: 2, filesEdited: 1 } }),
  sess('agent-run', { title: 'Delta agent running', origin: 'gemini', lastSource: 'gemini' }),
  sess('agent-wait', { title: 'Epsilon agent waiting', origin: 'gemini', lastSource: 'gemini' }),
  sess('headless-done', { title: 'Zeta headless done', source: 'headless', lastSource: 'headless', resumeCommand: 'claude --resume z1', lastTurn: { status: 'done', startedAt: 1, endedAt: 2, filesEdited: 0 } }),
];
const RUN_SET = { batchId: 'batch186abc', status: 'running', terminal: false, maxParallel: 1, baseRef: 'HEAD', cwd: '/repo', createdAt: 1, updatedAt: 2, tasks: [] };

function fixtureProps(over = {}) {
  return {
    sessions: FIXTURE.map((s) => ({ ...s })),
    activeSession: FIXTURE[0],
    workspace,
    backgroundRuns: [{ sessionId: 'agent-run', turnId: 't1', agentId: 'claude', source: 'gemini', title: 'Delta agent running', startedAt: 1 }],
    runs: [
      { sessionId: 'agent-run', agentId: 'claude', title: 'Delta agent running', status: 'running', updatedAt: Date.now() },
      { sessionId: 'agent-wait', agentId: 'claude', title: 'Epsilon agent waiting', status: 'needs_permission', permissionTitle: 'Run shell command', updatedAt: Date.now() },
      { sessionId: 'chat-run', agentId: 'claude', title: 'Eta chat running', status: 'running', updatedAt: Date.now() },
    ],
    runSets: [RUN_SET],
    waitingSessionIds: ['agent-wait'],
    closedIds: ['chat-beta', 'chat-run'],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
    ...over,
  };
}

const byIdprop = (h, tree, id) => h.findAll(tree, (n) => n.props?.id === id)[0];
const dialogOf = (h, tree) => h.findAll(tree, (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'Sessions')[0];
const inboxOf = (h, tree) => h.findAll(tree, (n) => n.props && Array.isArray(n.props.runs) && 'expandedId' in n.props && 'workspaceName' in n.props)[0];
const countOf = (h, btn) => h.textOf(h.findAll(btn, (n) => String(n.props?.className || '').split(' ').includes('history-tab-count'))[0]);
const openHistory = async (props) => {
  const h = await mountTopBarHarness(props);
  let tree = h.render();
  h.findAll(tree, (n) => n.props?.['aria-label'] === 'All workspace sessions')[0].props.onClick();
  tree = h.render();
  return { h, tree: () => h.render() };
};
const searchInput = (h, tree) => h.findAll(tree, (n) => n.type === 'input' && n.props?.['aria-label'] === 'Search sessions')[0];

test('History Chats view: zero agent clutter, chat-only runs, search-aware counts + waiting dot (#186)', async () => {
  const { h } = await openHistory(fixtureProps());
  try {
    let tree = h.render();
    const dialog = dialogOf(h, tree);
    assert.ok(dialog, 'history dialog renders');
    const text = h.textOf(dialog);
    assert.match(text, /Alpha chat/, 'open chat tab lists');
    assert.match(text, /Beta chat/, 'closed chat lists under Sessions');
    for (const title of ['Gamma agent done', 'Delta agent running', 'Epsilon agent waiting', 'Zeta headless done']) {
      assert.ok(!text.includes(title), `${title} stays out of the Chats view`);
    }
    assert.match(text, /Sessions in repo/);
    // Counts: 3 chats (incl. the closed running one), 5 agents (4 standalone + 1 Run-Set).
    assert.equal(countOf(h, byIdprop(h, tree, 'history-tab-chats')), '3');
    assert.equal(countOf(h, byIdprop(h, tree, 'history-tab-agents')), '5');
    // Waiting agent -> amber (waiting) dot on the Agents tab.
    const dot = h.findAll(byIdprop(h, tree, 'history-tab-agents'), (n) => n.props?.status === 'waiting')[0];
    assert.ok(dot, 'Agents tab shows the waiting status dot');
    // Chats RunsInbox: chat-owned standalone run only, no Run-Sets.
    const inbox = inboxOf(h, tree);
    assert.deepEqual(inbox.props.runSets, [], 'no Run-Sets in the Chats view');
    assert.deepEqual(inbox.props.runs.map((r) => r.sessionId), ['chat-run'], 'only the chat-owned standalone run surfaces in Chats');
  } finally { h.cleanup(); }
});

test('a headless session may sit in visibleTabs yet stays in Agents History, never orphaned (#186)', async () => {
  const h = await mountTopBarHarness(fixtureProps());
  try {
    const tree = h.render();
    const stripTabs = h.findAll(tree, (n) => n.props?.role === 'tab');
    assert.ok(stripTabs.some((t) => h.textOf(t).includes('Zeta headless done')), 'headless origin-user session renders in the tab strip (pre-existing)');
  } finally { h.cleanup(); }

  const opened = await openHistory(fixtureProps());
  try {
    const h2 = opened.h;
    let tree = h2.render();
    byIdprop(h2, tree, 'history-tab-agents').props.onClick();
    tree = h2.render();
    const text = h2.textOf(dialogOf(h2, tree));
    assert.match(text, /Zeta headless done/, 'the tabbed headless session is openable/deletable from the Agents list');
    assert.ok(h2.findAll(tree, (n) => n.props?.['aria-label'] === 'Delete session Zeta headless done').length === 1);
  } finally { opened.h.cleanup(); }
});

test('History Agents view: RunsInbox + agents list, badges, individual two-step delete (#186)', async () => {
  const deleted = [];
  const { h } = await openHistory(fixtureProps({ onDeleteSession: (id) => deleted.push(id) }));
  try {
    let tree = h.render();
    byIdprop(h, tree, 'history-tab-agents').props.onClick();
    tree = h.render();
    const dialog = dialogOf(h, tree);
    const text = h.textOf(dialog);
    assert.match(text, /Agents in repo/);
    for (const title of ['Gamma agent done', 'Zeta headless done']) {
      assert.ok(text.includes(title), `${title} lists in the Agents view`);
    }
    for (const title of ['Delta agent running', 'Epsilon agent waiting']) {
      assert.ok(!text.includes(title), `${title} is deduplicated from the bottom Agents list because RunsInbox renders it (#192)`);
    }
    for (const title of ['Alpha chat', 'Beta chat']) {
      assert.ok(!text.includes(title), `${title} stays out of the Agents view`);
    }
    const inbox = inboxOf(h, tree);
    assert.deepEqual(inbox.props.runSets.map((r) => r.batchId), ['batch186abc'], 'Run-Sets surface in the Agents view');
    assert.deepEqual(inbox.props.runs.map((r) => r.sessionId).sort(), ['agent-run', 'agent-wait'], 'live agent runs surface in the Agents view');
    assert.equal(typeof inbox.props.onDeleteSession, 'function', 'RunsInbox receives onDeleteSession for active standalone runs (#187, #192)');
    const badges = h.findAll(dialog, (n) => String(n.props?.className || '').split(' ').includes('popover-badge-bg')).map((b) => h.textOf(b).trim());
    assert.equal(badges.filter((b) => b === 'delegated').length, 1, 'delegated badge on non-deduped gemini agent row');
    assert.equal(badges.filter((b) => b === 'bg').length, 1, 'bg badge on the headless row');
    // Individual two-step delete works on the bottom list and RunsInbox handles live run deletion (#185, #187, #192).
    h.findAll(tree, (n) => n.props?.['aria-label'] === 'Delete session Gamma agent done')[0].props.onClick();
    tree = h.render();
    const confirm = h.findAll(tree, (n) => String(n.props?.className || '').includes('popover-delete-confirm'))[0];
    assert.ok(confirm, 'two-step delete confirm appears for the agent row');
    confirm.props.onClick();
    inbox.props.onDeleteSession('agent-run');
    assert.deepEqual(deleted, ['agent-done', 'agent-run']);
  } finally { h.cleanup(); }
});

test('Clear finished: two-step confirm deletes only finished/idle agents, resets on query/close (#186)', async () => {
  const batchCalls = [];
  const { h } = await openHistory(fixtureProps({ onDeleteSessions: (ids) => batchCalls.push([...ids]) }));
  try {
    const clearBtn = (tree) => h.findAll(tree, (n) => n.type === 'button' && h.textOf(n).trim() === 'Clear finished')[0];
    let tree = h.render();
    byIdprop(h, tree, 'history-tab-agents').props.onClick();
    tree = h.render();
    assert.ok(clearBtn(tree), 'Clear finished renders when finished agents exist');
    clearBtn(tree).props.onClick();
    tree = h.render();
    assert.match(h.textOf(dialogOf(h, tree)), /Clear 2 finished\?/, 'confirm names the finished count (done gemini + done headless)');
    // Cancel path: nothing deleted, confirm collapses.
    const cancel = h.findAll(tree, (n) => String(n.props?.className || '').includes('popover-delete-cancel') && h.textOf(n).trim() === 'Cancel')[0];
    cancel.props.onClick();
    tree = h.render();
    assert.deepEqual(batchCalls, [], 'cancel deletes nothing');
    assert.ok(!h.textOf(dialogOf(h, tree)).includes('finished?'), 'confirm collapses after cancel');
    // Query change resets the confirm.
    clearBtn(tree).props.onClick();
    tree = h.render();
    assert.ok(h.textOf(dialogOf(h, tree)).includes('finished?'));
    searchInput(h, tree).props.onChange({ currentTarget: { value: 'Gamma' } });
    tree = h.render();
    assert.ok(!h.textOf(dialogOf(h, tree)).includes('finished?'), 'typing a search resets the confirm');
    // Close/reopen resets the confirm (and re-defaults the tab to chats).
    searchInput(h, tree).props.onChange({ currentTarget: { value: '' } });
    tree = h.render();
    clearBtn(tree).props.onClick();
    tree = h.render();
    assert.ok(clearBtn(tree) === undefined || h.textOf(dialogOf(h, tree)).includes('finished?'));
    h.findAll(tree, (n) => n.props?.['aria-label'] === 'All workspace sessions')[0].props.onClick();
    tree = h.render();
    assert.equal(dialogOf(h, tree), undefined, 'history closed');
    h.findAll(tree, (n) => n.props?.['aria-label'] === 'All workspace sessions')[0].props.onClick();
    tree = h.render();
    assert.equal(byIdprop(h, tree, 'history-tab-chats').props['aria-selected'], true, 'reopen defaults back to Chats in the chats space');
    assert.ok(!h.textOf(dialogOf(h, tree)).includes('finished?'), 'confirm does not survive close/reopen');
    // Confirm path: exactly the finished agents, never chats/running/waiting.
    byIdprop(h, tree, 'history-tab-agents').props.onClick();
    tree = h.render();
    clearBtn(tree).props.onClick();
    tree = h.render();
    const confirmBtn = h.findAll(tree, (n) => String(n.props?.className || '').includes('popover-delete-confirm') && h.textOf(n).trim() === 'Clear finished')[0];
    assert.ok(confirmBtn, 'confirm button appears');
    confirmBtn.props.onClick();
    assert.deepEqual(batchCalls, [['agent-done', 'headless-done']], 'batch delete receives only finished/idle agent ids');
  } finally { h.cleanup(); }
});

test('Clear finished requires eligible agents and a guarded batch handler (#186)', async () => {
  const { h: h1 } = await openHistory(fixtureProps({
    sessions: FIXTURE.map((s) => ({ ...s })),
    onDeleteSessions: () => {},
    backgroundRuns: [
      { sessionId: 'agent-done', turnId: 't', agentId: 'claude', source: 'gemini', title: 'x', startedAt: 1 },
      { sessionId: 'agent-run', turnId: 't', agentId: 'claude', source: 'gemini', title: 'x', startedAt: 1 },
      { sessionId: 'headless-done', turnId: 't', agentId: 'claude', source: 'headless', title: 'x', startedAt: 1 },
    ],
  }));
  try {
    let tree = h1.render();
    byIdprop(h1, tree, 'history-tab-agents').props.onClick();
    tree = h1.render();
    assert.equal(h1.findAll(tree, (n) => n.type === 'button' && h1.textOf(n).trim() === 'Clear finished').length, 0, 'waiting agent also blocks; nothing finished -> no Clear finished');
  } finally { h1.cleanup(); }

  const { h: h2 } = await openHistory(fixtureProps());
  try {
    let tree = h2.render();
    byIdprop(h2, tree, 'history-tab-agents').props.onClick();
    tree = h2.render();
    assert.equal(h2.findAll(tree, (n) => n.props?.className === 'history-clear-btn').length, 0);
  } finally { h2.cleanup(); }
});

test('confirmation drops newly busy agents and never adds newly eligible agents (#186)', async () => {
  const calls = [];
  const props = fixtureProps({ onDeleteSessions: (ids) => calls.push(ids) });
  const { h } = await openHistory(props);
  try {
    let tree = h.render();
    byIdprop(h, tree, 'history-tab-agents').props.onClick();
    tree = h.render();
    h.findAll(tree, (n) => n.props?.className === 'history-clear-btn')[0].props.onClick();
    tree = h.render({
      ...props,
      backgroundRuns: [],
      runs: props.runs.filter((run) => run.sessionId !== 'agent-run'),
      waitingSessionIds: ['agent-wait', 'agent-done'],
    });
    assert.match(h.textOf(dialogOf(h, tree)), /Clear 1 finished/);
    await h.findAll(tree, (n) => n.props?.title === 'Confirm clear finished agents')[0].props.onClick();
    assert.deepEqual(calls, [['headless-done']]);
  } finally { h.cleanup(); }
});

test('History scopes results to its workspace and counts text shown in run rows (#186)', async () => {
  const { h } = await openHistory(fixtureProps({
    sessions: [
      ...FIXTURE,
      sess('other', { title: 'Foreign agent', cwd: '/another-repo', origin: 'gemini' }),
      sess('worktree', { title: 'Worktree agent', cwd: '/worktrees/task', worktreeRepoRoot: '/repo', origin: 'gemini' }),
    ],
    runs: [{ sessionId: 'chat-run', agentId: 'claude', title: 'Updated task name', status: 'running', updatedAt: 1 }],
  }));
  try {
    let tree = h.render();
    assert.equal(countOf(h, byIdprop(h, tree, 'history-tab-agents')), '6');
    searchInput(h, tree).props.onChange({ currentTarget: { value: 'Updated task' } });
    tree = h.render();
    assert.equal(countOf(h, byIdprop(h, tree, 'history-tab-chats')), '1');
    assert.equal(inboxOf(h, tree).props.runs[0].sessionId, 'chat-run');
    searchInput(h, tree).props.onChange({ currentTarget: { value: 'Eta chat running' } });
    tree = h.render();
    assert.equal(countOf(h, byIdprop(h, tree, 'history-tab-chats')), '1');
    assert.match(h.textOf(dialogOf(h, tree)), /Eta chat running/);
  } finally { h.cleanup(); }
});

test('search counts are live and the cross-tab hint switches tabs keeping the query (#186)', async () => {
  const { h } = await openHistory(fixtureProps());
  try {
    let tree = h.render();
    searchInput(h, tree).props.onChange({ currentTarget: { value: 'Gamma' } });
    tree = h.render();
    assert.equal(countOf(h, byIdprop(h, tree, 'history-tab-chats')), '0', 'chat count follows the search');
    assert.equal(countOf(h, byIdprop(h, tree, 'history-tab-agents')), '1', 'agent count follows the search');
    const hint = h.findAll(tree, (n) => String(n.props?.className || '').includes('history-cross-tab-hint'))[0];
    assert.ok(hint, 'cross-tab hint renders when the active tab has no matches');
    assert.match(h.textOf(hint), /Show 1 matching agent$/);
    hint.props.onClick();
    tree = h.render();
    assert.equal(byIdprop(h, tree, 'history-tab-agents').props['aria-selected'], true, 'hint switches to the Agents tab');
    assert.equal(searchInput(h, tree).props.value, 'Gamma', 'the search query survives the switch');
    assert.match(h.textOf(dialogOf(h, tree)), /Gamma agent done/);
    assert.equal(h.findAll(tree, (n) => String(n.props?.className || '').includes('history-cross-tab-hint')).length, 0, 'hint clears once the matching tab is active');
    // Reverse direction.
    searchInput(h, tree).props.onChange({ currentTarget: { value: 'Beta' } });
    tree = h.render();
    const back = h.findAll(tree, (n) => String(n.props?.className || '').includes('history-cross-tab-hint'))[0];
    assert.match(h.textOf(back), /Show 1 matching chat$/);
    back.props.onClick();
    tree = h.render();
    assert.equal(byIdprop(h, tree, 'history-tab-chats').props['aria-selected'], true);
    assert.match(h.textOf(dialogOf(h, tree)), /Beta chat/);
    // No hint while the active tab also matches.
    searchInput(h, tree).props.onChange({ currentTarget: { value: 'a' } });
    tree = h.render();
    assert.equal(h.findAll(tree, (n) => String(n.props?.className || '').includes('history-cross-tab-hint')).length, 0, 'no hint when the active tab has matches');
  } finally { h.cleanup(); }
});

test('contextual default: opening History from the Agents space lands on Agents (#186)', async () => {
  const { h } = await openHistory(fixtureProps({ space: 'gemini', onSpaceChange: () => {} }));
  try {
    const tree = h.render();
    assert.equal(byIdprop(h, tree, 'history-tab-agents').props['aria-selected'], true, 'Agents tab is selected on open');
    assert.equal(byIdprop(h, tree, 'history-tab-chats').props['aria-selected'], false);
    const panel = byIdprop(h, tree, 'history-panel-agents');
    assert.ok(panel, 'agents panel renders');
    assert.equal(panel.props.role, 'tabpanel');
    assert.match(h.textOf(dialogOf(h, tree)), /Gamma agent done/);
    assert.ok(!h.textOf(dialogOf(h, tree)).includes('Beta chat'), 'chats panel is not mounted');
  } finally { h.cleanup(); }
});

test('History tabs a11y: tablist/tab roles, roving tabindex, Arrow/Home/End, Escape closes (#186)', async () => {
  const { h } = await openHistory(fixtureProps());
  try {
    let tree = h.render();
    const tablist = h.findAll(tree, (n) => n.props?.role === 'tablist' && n.props?.['aria-label'] === 'History sections')[0];
    assert.ok(tablist, 'History tablist renders');
    const chatsBtn = byIdprop(h, tree, 'history-tab-chats');
    const agentsBtn = byIdprop(h, tree, 'history-tab-agents');
    assert.equal(chatsBtn.props.role, 'tab');
    assert.equal(agentsBtn.props.role, 'tab');
    assert.equal(chatsBtn.props.tabIndex, 0, 'selected tab is tabbable');
    assert.equal(agentsBtn.props.tabIndex, -1, 'unselected tab uses roving tabindex');
    assert.equal(chatsBtn.props['aria-controls'], 'history-panel-chats');
    assert.equal(agentsBtn.props['aria-controls'], 'history-panel-agents');
    const focused = [];
    agentsBtn.focus = () => focused.push('agents');
    chatsBtn.focus = () => focused.push('chats');
    const fakeTabs = { querySelectorAll: () => [chatsBtn, agentsBtn] };
    const key = (k, target) => ({ key: k, altKey: false, ctrlKey: false, metaKey: false, preventDefault() {}, target, currentTarget: fakeTabs });
    tablist.props.onKeyDown(key('ArrowRight', chatsBtn));
    tree = h.render();
    assert.equal(byIdprop(h, tree, 'history-tab-agents').props['aria-selected'], true, 'ArrowRight switches to Agents');
    assert.deepEqual(focused, ['agents'], 'focus follows the selected tab');
    tablist.props.onKeyDown(key('ArrowRight', agentsBtn));
    tree = h.render();
    assert.equal(byIdprop(h, tree, 'history-tab-chats').props['aria-selected'], true, 'ArrowRight wraps to Chats');
    tablist.props.onKeyDown(key('End', chatsBtn));
    tree = h.render();
    assert.equal(byIdprop(h, tree, 'history-tab-agents').props['aria-selected'], true, 'End lands on Agents');
    tablist.props.onKeyDown(key('Home', agentsBtn));
    tree = h.render();
    assert.equal(byIdprop(h, tree, 'history-tab-chats').props['aria-selected'], true, 'Home lands on Chats');
    tablist.props.onKeyDown(key('Enter', chatsBtn));
    tree = h.render();
    assert.equal(byIdprop(h, tree, 'history-tab-chats').props['aria-selected'], true, 'unrelated keys are ignored');
    // Escape dismissal comes from useMenuKeyboard (registered while open).
    h.dispatchDocument('keydown', { key: 'Escape' });
    tree = h.render();
    assert.equal(dialogOf(h, tree), undefined, 'Escape closes the History popover');
  } finally { h.cleanup(); }
});

test('styles: history tabs fit the narrow popover and match the space switch (#186)', () => {
  assert.match(css, /\.history-tabs\s*\{[^}]*display:\s*flex/);
  assert.match(css, /\.history-tab-btn\s*\{[^}]*flex:\s*1 1 0/, 'tabs share the segmented control width at ~360px');
  assert.match(css, /\.history-clear-btn\s*\{/, 'Clear finished button is styled');
  assert.match(css, /\.history-cross-tab-hint\s*\{/, 'cross-tab hint is styled');
  assert.match(css, /\.history-agents-heading\s*\{[^}]*justify-content:\s*space-between/, 'Agents heading carries the clear action');
});

// ---- App batch delete ---------------------------------------------------------------

function memoryStorage() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
}

test('App onDeleteSessions re-checks eligibility: deletes only finished agents via the server path (#186)', async () => {
  globalThis.window = Object.assign(new EventTarget(), { localStorage: memoryStorage() });
  const deleteCalls = [];
  const sessions = [
    sess('chat1'),
    sess('g-done', { origin: 'gemini', lastSource: 'gemini', lastTurn: { status: 'done', startedAt: 1, endedAt: 2, filesEdited: 0 } }),
    sess('g-run', { origin: 'gemini', lastSource: 'gemini' }),
    sess('g-wait', { origin: 'gemini', lastSource: 'gemini' }),
    sess('hl-done', { source: 'headless', lastSource: 'headless', lastTurn: { status: 'done', startedAt: 1, endedAt: 2, filesEdited: 0 } }),
  ];
  let pollWaiter = null;
  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') {
      return { structuredContent: {
        workspace, agents: [{ id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' }],
        prefs: { agent: 'claude', mode: 'ask', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
        sessions, activeSession: sessions[0], transcript: [],
        pendingPermissions: [{ permissionId: 'p1', sessionId: 'g-wait', agentId: 'claude', title: 'Run?', options: [], createdAt: 1 }],
        backgroundRuns: [{ sessionId: 'g-run', turnId: 't1', agentId: 'claude', source: 'gemini', title: 'Running', startedAt: 1 }],
        seq: 1,
      } };
    }
    if (name === 'acp_session_delete') {
      assert.equal(args.finishedAgentOnly, true);
      deleteCalls.push(args.sessionId);
      return { structuredContent: { ok: true } };
    }
    if (name === 'acp_poll') return new Promise((resolve) => { pollWaiter = (res) => resolve({ structuredContent: res }); });
    return { structuredContent: {} };
  });
  try {
    const settle = async () => { await flushMicrotasks(14); app.render(); await flushMicrotasks(14); app.render(); };
    app.render();
    await settle();
    // A stale/buggy caller list mixing a chat, live agents, and a duplicate:
    // App must still delete exactly the finished agents, once each.
    await app.getComponentProps('TopBar').onDeleteSessions(['chat1', 'g-done', 'g-run', 'g-wait', 'hl-done', 'g-done']);
    await settle();
    assert.deepEqual(deleteCalls, ['g-done', 'hl-done'], 'server deletion happens only for finished agents');
    assert.deepEqual(
      app.getComponentProps('TopBar').sessions.map((s) => s.sessionId),
      ['chat1', 'g-run', 'g-wait'],
      'chats and live agents remain; finished agents are permanently gone',
    );
    // TopBar now receives the waiting set + batch handler from App.
    assert.deepEqual([...app.getComponentProps('TopBar').waitingSessionIds], ['g-wait']);
    assert.equal(typeof app.getComponentProps('TopBar').onDeleteSessions, 'function');
  } finally {
    app.unmount();
    delete globalThis.window;
  }
});

test('guarded server delete spares chats and work that started during a clear batch (#186)', async () => {
  const env = makeSlowBindEnv({ loadDelayMs: 150 });
  try {
    const create = (sessionId, props) => env.sessionStore.create({
      sessionId, cwd: env.repo, agentId: 'slow-agent', bindDeferred: true, ...props,
    });
    const chat = create('chat', {});
    const first = create('finished', { origin: 'gemini', acpSessionId: 'provider-finished' });
    const started = create('started', { source: 'headless' });
    const waiting = create('waiting', { origin: 'gemini' });
    const question = create('question', { origin: 'gemini' });
    const opts = { finishedAgentOnly: true };
    const firstDelete = env.hub.deleteSession(first.sessionId, opts);
    await env.hub.sendUserPrompt({ sessionId: started.sessionId, text: 'new work' });
    env.eventBus.enqueuePermission({ sessionId: waiting.sessionId, title: 'Approve?' });
    env.eventBus.enqueueElicitation({ sessionId: question.sessionId, message: 'Which option?', requestedSchema: {} });
    for (const session of [chat, started, waiting, question]) {
      assert.equal((await env.hub.deleteSession(session.sessionId, opts)).reason, 'not_finished_agent');
      assert.ok(env.sessionStore.get(session.sessionId));
    }
    assert.equal((await firstDelete).ok, true);
    assert.equal(createSessionStore(env.dataDir).get(first.sessionId), null);
    await new Promise((resolve) => setTimeout(resolve, 200));
  } finally { await env.cleanup(); }
});
