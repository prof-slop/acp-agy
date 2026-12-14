import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';

// #136: the × on a tab used to open a "Delete session?" confirm. Users expect × to close
// a tab, not destroy history. × now hides the tab (remembered in localStorage), the
// session stays in History and reopens from there, and Delete lives only in History.
const s1 = { sessionId: 's1', conversationId: 'c1', createdAt: 100, updatedAt: 500, agentId: 'claude', modelId: 'opus', title: 'First task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
const s2 = { sessionId: 's2', conversationId: 'c1', createdAt: 200, updatedAt: 400, agentId: 'codex', modelId: null, title: 'Second task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
const workspace = { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'c1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 };
const byClass = (h, node, name) => h.findAll(node, (n) => String(n.props?.className || '').split(' ').includes(name));

async function mount(extra = {}) {
  const calls = { closed: [], deleted: [], selected: [] };
  const h = await mountTopBarHarness({
    sessions: [s1, s2],
    activeSession: s1,
    workspace,
    backgroundRuns: [],
    onSelectSession: (id) => calls.selected.push(id),
    onNewSession: () => {},
    onDeleteSession: (id) => calls.deleted.push(id),
    onCloseTab: (id) => calls.closed.push(id),
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
    ...extra,
  });
  return { h, calls };
}

test('tab × closes the tab immediately without deleting (#136)', async () => {
  const { h, calls } = await mount();
  try {
    let tree = h.render();
    const btn = byClass(h, tree, 'tab-close-btn')[1];
    assert.equal(btn.props.title, 'Close tab');
    assert.equal(btn.props['aria-label'], 'Close tab Second task');
    assert.equal(btn.props['aria-haspopup'], undefined, 'no confirmation dialog');
    btn.props.onClick({ currentTarget: null });
    tree = h.render();
    assert.deepEqual(calls.closed, ['s2']);
    assert.deepEqual(calls.deleted, [], 'closing a tab never deletes the session');
    assert.equal(byClass(h, tree, 'tab-delete-popover').length, 0);
  } finally {
    h.cleanup();
  }
});

test('closed tabs leave the strip but stay in History (#136)', async () => {
  const { h } = await mount({ closedIds: ['s2'] });
  try {
    const tree = h.render();
    const tabs = h.findAll(tree, (n) => n.props?.role === 'tab').map((t) => h.textOf(t));
    assert.equal(tabs.length, 1, 'closed s2 is hidden from the strip');
    assert.match(tabs[0], /First task/);
    const { selectVisibleTabs } = h.mod;
    // The active session is always shown, even if it was closed earlier.
    assert.deepEqual(selectVisibleTabs([s1, s2], s2, 'c1', undefined, undefined, ['s2']).map((s) => s.sessionId), ['s1', 's2']);
    assert.deepEqual(selectVisibleTabs([s1, s2], s1, 'c1', undefined, undefined, ['s2']).map((s) => s.sessionId), ['s1']);
  } finally {
    h.cleanup();
  }
});

test('closedTabs helpers dedupe, cap, and reopen (#136)', async () => {
  const { build } = await import('esbuild');
  const out = await build({ entryPoints: [path.resolve('src/ui/closedTabs.ts')], bundle: true, format: 'esm', platform: 'node', write: false });
  const m = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
  assert.deepEqual(m.addClosedTab(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(m.addClosedTab(['a', 'b'], 'a'), ['b', 'a'], 're-closing moves to the newest end');
  assert.equal(m.addClosedTab(Array.from({ length: m.MAX_CLOSED_TABS }, (_, i) => `x${i}`), 'new').length, m.MAX_CLOSED_TABS);
  assert.deepEqual(m.reopenClosedTab(['a', 'b'], 'a'), ['b']);
  const same = ['a'];
  assert.equal(m.reopenClosedTab(same, 'z'), same, 'no-op keeps identity');
});

test('App wires close, reopen-on-activate, and persistence (#136)', () => {
  const app = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  // #199: handlers reach the memoized TopBar through stable wrappers.
  assert.match(app, /onCloseTab=\{stableCloseTab\}/);
  assert.match(app, /stableCloseTab = useStableCallback\(handleCloseTab\)/);
  assert.match(app, /closedIds=\{closedTabIds\}/);
  assert.match(app, /saveClosedTabs\(/);
  // Becoming active (History pick or delegated focus) brings a closed tab back.
  assert.match(app, /reopenClosedTab\(prev, openedSessionId\)/);
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  assert.doesNotMatch(css, /\.tab-delete-popover/, 'the tab delete popover is gone');
});
