import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { build } from 'esbuild';

async function load() {
  const out = await build({
    entryPoints: [path.resolve('src/ui/geminiSpace.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}
const G = await load();

test('only non-live agents can be dismissed (#181)', () => {
  for (const status of ['done', 'failed', 'stopped', 'idle']) assert.equal(G.isFinishedStatus(status), true, status);
  for (const status of ['running', 'waiting']) assert.equal(G.isFinishedStatus(status), false, status);
});

const S = (id, extra = {}) => ({
  sessionId: id, agentId: 'mock', title: id, createdAt: 100, lastSource: 'user', ...extra,
});
const run = (id, startedAt, extra = {}) => ({ sessionId: id, turnId: 't', agentId: 'mock', source: 'gemini', title: 'run-' + id, startedAt, ...extra });

test('sessionOrigin: explicit wins, legacy derives from lastSource', () => {
  assert.equal(G.sessionOrigin(S('a', { origin: 'gemini' })), 'gemini');
  assert.equal(G.sessionOrigin(S('a', { origin: 'user', lastSource: 'gemini' })), 'user');
  assert.equal(G.sessionOrigin(S('a', { lastSource: 'gemini' })), 'gemini');
  assert.equal(G.sessionOrigin(S('a', { lastSource: 'user' })), 'user');
  assert.equal(G.sessionOrigin(S('a', { lastSource: 'weird' })), 'user');
});

test('selectChatSessions keeps user sessions in order', () => {
  const list = [S('a'), S('b', { origin: 'gemini' }), S('c', { lastSource: 'gemini' }), S('d')];
  assert.deepEqual(G.selectChatSessions(list).map((s) => s.sessionId), ['a', 'd']);
});

test('selectGeminiSessions: scoping and cleared ids', () => {
  const list = [
    S('a', { origin: 'gemini', conversationId: 'c1' }),
    S('b', { origin: 'gemini', conversationId: 'c2' }),
    S('c', { lastSource: 'gemini' }),
    S('u'),
  ];
  const ids = (o) => G.selectGeminiSessions(list, o).map((s) => s.sessionId);
  assert.deepEqual(ids({ conversationId: null, clearedIds: [] }), ['a', 'b', 'c']);
  assert.deepEqual(ids({ conversationId: '', clearedIds: [] }), ['a', 'b', 'c']);
  assert.deepEqual(ids({ conversationId: 'c1', clearedIds: [] }), ['a']);
  assert.deepEqual(ids({ conversationId: null, clearedIds: new Set(['b']) }), ['a', 'c']);
  assert.deepEqual(ids({ conversationId: 'c1', clearedIds: ['a'] }), []);
});

test('agentStatus precedence', () => {
  const ctx = { runs: [run('r', 1)], waitingSessionIds: new Set(['w', 'r']) };
  assert.equal(G.agentStatus(S('w'), ctx), 'waiting');
  assert.equal(G.agentStatus(S('r'), ctx), 'waiting');
  const ctx2 = { runs: [run('r', 1)], waitingSessionIds: ['x'] };
  assert.equal(G.agentStatus(S('r'), ctx2), 'running');
  assert.equal(G.agentStatus(S('x'), ctx2), 'waiting');
  const lt = (status) => S('q', { lastTurn: { status, startedAt: 1, endedAt: 2, filesEdited: 0 } });
  assert.equal(G.agentStatus(lt('done'), ctx2), 'done');
  assert.equal(G.agentStatus(lt('failed'), ctx2), 'failed');
  assert.equal(G.agentStatus(lt('cancelled'), ctx2), 'stopped');
  assert.equal(G.agentStatus(S('q'), ctx2), 'idle');
  assert.equal(G.agentStatus(S('q', { lastTurn: null }), ctx2), 'idle');
});

test('buildAgentRows: ordering, steps, elapsed, titles', () => {
  const done = (id, startedAt, endedAt, filesEdited) => S(id, { lastTurn: { status: 'done', startedAt, endedAt, filesEdited } });
  const sessions = [
    done('old', 10, 20, 0),
    done('new', 50, 90, 1),
    done('many', 40, 45, 3),
    S('runA'),
    S('runB'),
    S('wait'),
    S('fail', { lastTurn: { status: 'failed', startedAt: 60, endedAt: 70, filesEdited: 2 } }),
    S('stop', { lastTurn: { status: 'cancelled', startedAt: 5, endedAt: 6, filesEdited: 0 } }),
    S('idle', { createdAt: 1 }),
    S('notitle', { title: '' }),
  ];
  const rows = G.buildAgentRows(sessions, {
    runs: [run('runA', 1000, { step: 'Running npm test' }), run('runB', 2000), run('notitle', 5)],
    waitingSessionIds: new Set(['wait']),
    now: 5000,
  });
  const byId = Object.fromEntries(rows.map((r) => [r.sessionId, r]));
  assert.deepEqual(rows.map((r) => r.status).slice(0, 4), ['waiting', 'running', 'running', 'running']);
  assert.deepEqual(rows.slice(1, 4).map((r) => r.sessionId), ['runB', 'runA', 'notitle']);
  // finished group: newest startedAt first
  const fin = rows.slice(4);
  for (let i = 1; i < fin.length; i++) assert.ok(fin[i - 1].startedAt >= fin[i].startedAt);
  assert.equal(byId.runA.step, 'Running npm test');
  assert.equal(byId.runB.step, 'Working');
  assert.equal(byId.wait.step, 'Needs approval');
  assert.equal(byId.new.step, 'Done · 1 file edited');
  assert.equal(byId.many.step, 'Done · 3 files edited');
  assert.equal(byId.old.step, 'Done');
  assert.equal(byId.fail.step, 'Failed');
  assert.equal(byId.stop.step, 'Stopped');
  assert.equal(byId.idle.step, 'Idle');
  assert.equal(byId.runA.elapsedMs, 4000);
  assert.equal(byId.new.elapsedMs, 40);
  assert.equal(byId.wait.startedAt, 100);
  assert.equal(byId.wait.elapsedMs, 4900);
  assert.equal(byId.idle.elapsedMs, 4999);
  assert.equal(byId.notitle.title, 'run-notitle');
  const bare = G.buildAgentRows([S('z', { title: '' })], { runs: [], waitingSessionIds: [], now: 1 });
  assert.equal(bare[0].title, 'mock');
});

test('buildAgentRows clamps negative elapsed', () => {
  const rows = G.buildAgentRows([S('a')], { runs: [run('a', 9000)], waitingSessionIds: [], now: 1000 });
  assert.equal(rows[0].elapsedMs, 0);
});

test('formatElapsed', () => {
  assert.equal(G.formatElapsed(0), '0s');
  assert.equal(G.formatElapsed(59999), '59s');
  assert.equal(G.formatElapsed(60000), '1m');
  assert.equal(G.formatElapsed(3599999), '59m');
  assert.equal(G.formatElapsed(3600000), '1h');
  assert.equal(G.formatElapsed(-5), '0s');
});

test('spaceSummary counts failures and prioritizes waiting, running, failed, done, none', () => {
  const rows = [{ status: 'running' }, { status: 'waiting' }, { status: 'done' }, { status: 'running' }];
  assert.deepEqual(G.spaceSummary(rows), { total: 4, running: 2, waiting: 1, failed: 0, done: 1 });
  const status = (...states) => G.summaryStatus(G.spaceSummary(states.map(status => ({ status }))));
  assert.equal(status('failed', 'running', 'waiting'), 'waiting');
  assert.equal(status('failed', 'running'), 'running');
  assert.equal(status('failed', 'done'), 'failed');
  assert.equal(status('failed'), 'failed');
  assert.equal(G.summaryStatus({ total: 1, running: 0, waiting: 0 }), 'done');
  assert.equal(status(), 'none');
});

test('nextFollowTarget branches', () => {
  const R = (id, status, startedAt = 0) => ({ sessionId: id, status, startedAt });
  const rows = [R('w', 'waiting'), R('r1', 'running', 5), R('r2', 'running', 9), R('d', 'done')];
  // follow off
  assert.equal(G.nextFollowTarget(rows, 'd', false), 'd');
  assert.equal(G.nextFollowTarget(rows, null, false), 'w');
  assert.equal(G.nextFollowTarget(rows, 'gone', false), 'w');
  assert.equal(G.nextFollowTarget([], null, false), null);
  // follow on
  assert.equal(G.nextFollowTarget(rows, 'r1', true), 'w');
  const noWait = rows.slice(1);
  assert.equal(G.nextFollowTarget(noWait, 'r1', true), 'r1');
  assert.equal(G.nextFollowTarget(noWait, 'd', true), 'r2');
  assert.equal(G.nextFollowTarget(noWait, null, true), 'r2');
  const idle = [R('d1', 'done'), R('d2', 'failed')];
  assert.equal(G.nextFollowTarget(idle, 'd2', true), 'd2');
  assert.equal(G.nextFollowTarget(idle, 'gone', true), 'd1');
  assert.equal(G.nextFollowTarget([], 'x', true), null);
});

test('shouldWideLayout threshold', () => {
  assert.equal(G.WIDE_LAYOUT_MIN_WIDTH, 540);
  assert.equal(G.shouldWideLayout(539), false);
  assert.equal(G.shouldWideLayout(540), true);
  assert.equal(G.shouldWideLayout(558), true);
});
