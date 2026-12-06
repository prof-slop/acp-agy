import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';

async function loadReducerModule() {
  const { build } = await import('esbuild');
  const out = await build({ entryPoints: [path.resolve('src/ui/sessionEventReducer.ts')], bundle: true, format: 'esm', platform: 'node', write: false });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

const A = { sessionId: 'A', agentId: 'claude', modelId: 'opus', title: 'A', conversationId: 'c', createdAt: 1 };
const B = { sessionId: 'B', agentId: 'codex', modelId: 'gpt', title: 'B', conversationId: 'c', createdAt: 2 };
const state = (over = {}) => ({
  sessions: [A, B], activeSession: A, transcript: [], agentCaps: {}, sessionEffortMap: {}, prefs: {},
  workspace: { cwd: '/w' }, workspaceCwd: '/w', deferredWorkspaceCwd: null, ephemeralCwd: null,
  composerInsert: { seq: 0, text: '' }, drafts: {}, queues: {}, attention: {}, errorBanner: null, crashAgentId: null,
  agents: [], isStreaming: false, ...over,
});
const batch = (...events) => ({ events: events.map(([type, payload]) => ({ type, payload })) });

test('turn/completed marks inactive tabs done/failed and ignores the focused tab and user Stop (#100)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const done = reduceEventBatch(state(), batch(['turn/completed', { sessionId: 'B', status: 'completed' }])).state;
  assert.deepEqual(done.attention, { B: 'done' });
  const failed = reduceEventBatch(done, batch(['turn/completed', { sessionId: 'B', status: 'error', error: 'boom' }])).state;
  assert.deepEqual(failed.attention, { B: 'failed' });
  const exited = reduceEventBatch(state(), batch(['turn/completed', { sessionId: 'B', status: 'server_exited' }])).state;
  assert.deepEqual(exited.attention, { B: 'failed' });
  const blocked = reduceEventBatch(state(), batch(['turn/completed', { sessionId: 'B', status: 'needs_permission' }])).state;
  assert.deepEqual(blocked.attention, { B: 'permission' });
  // Focused tab: transcript already shows it. Cancelled: the user caused it.
  assert.deepEqual(reduceEventBatch(state(), batch(['turn/completed', { sessionId: 'A', status: 'completed' }])).state.attention, {});
  assert.deepEqual(reduceEventBatch(done, batch(['turn/completed', { sessionId: 'B', status: 'cancelled' }])).state.attention, {});
});

test('permission events, new turns and deletes update markers; untouched maps keep identity (#100)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const asked = reduceEventBatch(state(), batch(['permission/requested', { permissionId: 'p', sessionId: 'B' }])).state;
  assert.deepEqual(asked.attention, { B: 'permission' });
  const answered = reduceEventBatch(asked, batch(['permission/resolved', { permissionId: 'p', sessionId: 'B' }])).state;
  assert.deepEqual(answered.attention, {});
  const finished = reduceEventBatch(state(), batch(['turn/completed', { sessionId: 'B', status: 'completed' }])).state;
  // Resolving a permission must not erase an unrelated finished marker.
  assert.deepEqual(reduceEventBatch(finished, batch(['permission/resolved', { sessionId: 'B' }])).state.attention, { B: 'done' });
  assert.deepEqual(reduceEventBatch(finished, batch(['turn/started', { sessionId: 'B' }])).state.attention, {});
  assert.deepEqual(reduceEventBatch(finished, batch(['session/deleted', { sessionId: 'B' }])).state.attention, {});
  const same = reduceEventBatch(finished, batch(['agent/commands', { agentId: 'x', commands: [] }])).state;
  assert.equal(same.attention, finished.attention);
});

test('markers clear automatically when the tab becomes the active one (#100)', async () => {
  const { reduceEventBatch } = await loadReducerModule();
  const marked = state({ attention: { B: 'done' } });
  // Next batch after focusing B (activeSession = B) prunes B's marker even with no events about it.
  const next = reduceEventBatch({ ...marked, activeSession: B }, batch(['agent/commands', { agentId: 'x', commands: [] }])).state;
  assert.deepEqual(next.attention, {});
  // And a completion racing the switch never marks the focused tab.
  const racing = reduceEventBatch({ ...marked, activeSession: B }, batch(['turn/completed', { sessionId: 'B', status: 'error' }])).state;
  assert.deepEqual(racing.attention, {});
  const app = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(app, /\[activeSessionId\]\);/, 'App clears the marker when focus changes');
  assert.match(app, /tabAttention\[p\.sessionId\] = 'permission'/, 'pending permissions keep inactive tabs flagged');
});

test('TopBar renders accessible markers only on inactive, idle tabs (#100)', async () => {
  const h = await mountTopBarHarness({
    sessions: [A, B, { ...B, sessionId: 'C', title: 'C', createdAt: 3 }, { ...B, sessionId: 'D', title: 'D', createdAt: 4 }],
    activeSession: A,
    workspace: { cwd: '/w', workspacePaths: ['/w'], conversationId: 'c', pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
    backgroundRuns: [{ sessionId: 'D', startedAt: 1, title: 'D', agentId: 'codex', turnId: 't' }],
    attention: { A: 'done', B: 'failed', C: 'permission', D: 'done' },
    onSelectSession: () => {}, onNewSession: () => {}, onDeleteSession: () => {}, onPinWorkspace: () => {}, onFollowActiveWorkspace: () => {},
  });
  try {
    const tree = h.render();
    const markers = h.findAll(tree, (n) => typeof n.props?.className === 'string' && n.props.className.startsWith('tab-attention'));
    const summary = markers.map((m) => [m.props.className.split(' ')[1], m.props['aria-label'], h.textOf(m)]);
    assert.deepEqual(summary, [
      ['failed', 'Failed', '✕'],
      ['permission', 'Needs permission', '!'],
    ], 'active tab (A) and running tab (D) must not show markers');
    assert.ok(markers.every((m) => m.props.role === 'img'));
  } finally { h.cleanup(); }
});

test('attention markers are static monochrome glyphs: no motion, toast, banner or accent colors (#100, #45)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const rules = css.match(/\.tab-attention[^{]*\{[^}]*\}/g) || [];
  assert.ok(rules.length >= 2);
  for (const rule of rules) {
    assert.doesNotMatch(rule, /animation|transition|@keyframes|--accent|--warning|--danger|--success|--info|#[0-9a-f]{3,6}/i, rule);
  }
  assert.match(css, /\.tab-attention \{[^}]*flex: 0 0 auto/, 'marker never shrinks off the 360px tab');
  const reducer = readFileSync(path.resolve('src/ui/sessionEventReducer.ts'), 'utf8');
  assert.doesNotMatch(reducer, /toast/i);
  const topbar = readFileSync(path.resolve('src/ui/components/TopBar.tsx'), 'utf8');
  assert.doesNotMatch(topbar, /showToast|toast/i);
});
