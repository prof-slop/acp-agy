// #199: a streamed event batch must not hand fresh-but-equal references to the
// heavy App children, or every 40ms delta re-renders the whole pane.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { build } from 'esbuild';
import { flushMicrotasks, mountAppHarness } from './helpers/app-harness.mjs';

async function loadEntry(entry) {
  const out = await build({ entryPoints: [path.resolve(entry)], bundle: true, format: 'esm', platform: 'node', write: false });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}
const S = await loadEntry('src/ui/stableState.ts');

test('keepIfEqual keeps the previous reference for structurally equal data (#199)', () => {
  const prev = [{ sessionId: 's1', turnId: 't1', step: 'Thinking', cwd: '/ws', nested: { a: [1, 2] } }];
  const same = [{ sessionId: 's1', turnId: 't1', step: 'Thinking', cwd: '/ws', nested: { a: [1, 2] } }];
  assert.equal(S.keepIfEqual(prev, same), prev);

  const changed = [{ sessionId: 's1', turnId: 't1', step: 'Writing reply', cwd: '/ws', nested: { a: [1, 2] } }];
  assert.equal(S.keepIfEqual(prev, changed), changed);
  assert.notEqual(S.keepIfEqual(prev, []), prev);

  // Missing vs undefined keys, different lengths and different types are changes.
  assert.equal(S.sameData({ a: 1 }, { a: 1, b: undefined }), false);
  assert.equal(S.sameData([1, 2], [1, 2, 3]), false);
  assert.equal(S.sameData([1], { 0: 1 }), false);
  assert.equal(S.sameData(null, {}), false);
  assert.equal(S.sameData(Number.NaN, Number.NaN), true);

  // Sets compare by members; functions only by identity.
  assert.equal(S.sameData(new Set(['a', 'b']), new Set(['b', 'a'])), true);
  assert.equal(S.sameData(new Set(['a']), new Set(['a', 'b'])), false);
  const fn = () => {};
  assert.equal(S.sameData({ fn }, { fn }), true);
  assert.equal(S.sameData({ fn }, { fn: () => {} }), false);
});

test('sameData stays safe on cyclic data (#199)', () => {
  const a = { name: 'x' };
  a.self = a;
  const b = { name: 'x' };
  b.self = b;
  assert.equal(S.sameData(a, a), true);
  assert.doesNotThrow(() => S.sameData(a, b));
});

test('sameElements compares arrays element-wise by identity (#199)', () => {
  const t1 = { id: 'tool_1' };
  const t2 = { id: 'tool_2' };
  assert.equal(S.sameElements([t1, t2], [t1, t2]), true);
  assert.equal(S.sameElements([t1, t2], [t1, { ...t2 }]), false);
  assert.equal(S.sameElements([t1], [t1, t2]), false);
});

test('Transcript keeps ToolGroupBlock memoized across rebuilt item arrays (#199)', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');
  // groupItems() rebuilds every tool-group array on each render, so the memo must
  // compare items element-wise instead of by array identity.
  assert.match(src, /ToolGroupBlock = memo\(\s*function ToolGroupBlock[\s\S]*?\},\s*toolGroupPropsEqual\s*,?\s*\)/);
});

function makeApp({ pollQueue, onPollWait }) {
  const agents = [{ id: 'mock', name: 'Mock ACP', builtIn: false, status: 'available' }];
  const session = {
    sessionId: 'sess_live',
    agentId: 'mock',
    cwd: '/tmp/ws',
    title: 'Live',
    createdAt: 1,
    updatedAt: 1,
    lastSource: 'user',
    origin: 'user',
    conversationId: null,
  };
  const run = { sessionId: 'sess_live', turnId: 'turn_1', agentId: 'mock', title: 'Live', startedAt: 1000, cwd: '/tmp/ws', conversationId: null, step: 'Thinking' };
  const permission = { permissionId: 'perm_1', sessionId: 'sess_other', agentId: 'mock', title: 'Run ls', kind: 'execute', detail: '', options: [], createdAt: 5 };
  return mountAppHarness(async ({ name }) => {
    if (name === 'acp_bootstrap') {
      return {
        structuredContent: {
          workspace: { cwd: '/tmp/ws', workspacePaths: ['/tmp/ws'], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
          agents,
          prefs: { agent: 'mock', mode: 'ask', modelsByAgent: {}, cwd: null, pinnedCwd: null },
          sessions: [session],
          activeSession: session,
          transcript: [
            { id: 'u1', kind: 'user', text: 'hi', turnId: 'turn_1' },
            { id: 'tool_a', kind: 'tool', turnId: 'turn_1', title: 'Read a', status: 'completed', toolKind: 'read', files: [] },
            { id: 'tool_b', kind: 'tool', turnId: 'turn_1', title: 'Read b', status: 'completed', toolKind: 'read', files: [] },
          ],
          pendingPermissions: [permission],
          backgroundRuns: [run],
          seq: 1,
        },
      };
    }
    if (name === 'acp_agent_probe') {
      return { structuredContent: { agentId: 'mock', status: 'available', models: [], modes: [], commands: [] } };
    }
    if (name === 'acp_poll') {
      if (pollQueue.length > 0) return pollQueue.shift();
      return new Promise((resolve) => onPollWait(resolve));
    }
    return { structuredContent: {} };
  }).then((app) => ({ app, run, permission }));
}

test('a streamed delta batch leaves heavy App children with identical props (#199)', async () => {
  const pollQueue = [];
  let pollWaiter = null;
  const pushPoll = (res) => {
    if (pollWaiter) {
      const resolve = pollWaiter;
      pollWaiter = null;
      resolve(res);
    } else {
      pollQueue.push(res);
    }
  };
  const { app, run, permission } = await makeApp({ pollQueue, onPollWait: (r) => { pollWaiter = r; } });
  const watched = ['TopBar', 'Composer', 'StatusStrip', 'PermissionBanner', 'ElicitationBanner'];
  try {
    app.render();
    await flushMicrotasks();
    app.render();
    await flushMicrotasks();
    app.render();

    // Same content as bootstrap, but fresh arrays/objects — exactly what every poll/SSE response carries.
    pushPoll({
      structuredContent: {
        seq: 2,
        events: [
          { type: 'session/delta', payload: { sessionId: 'sess_live', id: 'asst_1', turnId: 'turn_1', kind: 'assistant', agentId: 'mock', delta: 'Hel', streaming: true } },
        ],
        pendingPermissions: [{ ...permission, options: [] }],
        pendingElicitations: [],
        backgroundRuns: [{ ...run }],
      },
    });
    await flushMicrotasks();
    app.render();

    // The first reply chunk legitimately flips the run strip to "Writing reply";
    // from then on, further chunks must not touch the heavy children.
    const before = Object.fromEntries(watched.map((n) => [n, app.getComponentProps(n)]));
    for (const n of watched) assert.ok(before[n], `${n} must render`);
    const transcriptBefore = app.getComponentProps('Transcript').items;

    pushPoll({
      structuredContent: {
        seq: 3,
        events: [
          { type: 'session/delta', payload: { sessionId: 'sess_live', id: 'asst_1', turnId: 'turn_1', kind: 'assistant', agentId: 'mock', delta: 'lo', streaming: true } },
        ],
        pendingPermissions: [{ ...permission, options: [] }],
        pendingElicitations: [],
        backgroundRuns: [{ ...run }],
      },
    });
    await flushMicrotasks();
    app.render();

    const transcriptAfter = app.getComponentProps('Transcript').items;
    assert.notEqual(transcriptAfter, transcriptBefore, 'the transcript itself must update');
    assert.equal(transcriptAfter.at(-1).text, 'Hello');

    for (const n of watched) {
      const after = app.getComponentProps(n);
      for (const key of Object.keys({ ...before[n], ...after })) {
        if (key === 'children') continue;
        const a = before[n][key];
        const b = after[key];
        const inner = a && b && typeof a === 'object' && typeof b === 'object'
          ? ` (changed: ${Object.keys({ ...a, ...b }).filter((k) => !Object.is(a[k], b[k])).join(', ')})`
          : '';
        assert.ok(Object.is(a, b), `${n}.${key} must keep its reference across a delta batch${inner}`);
      }
    }

    // A real change still flows through.
    pushPoll({
      structuredContent: {
        seq: 4,
        events: [],
        pendingPermissions: [],
        pendingElicitations: [],
        backgroundRuns: [{ ...run, step: 'Writing reply' }],
      },
    });
    await flushMicrotasks();
    app.render();
    assert.equal(app.getComponentProps('TopBar').backgroundRuns[0].step, 'Writing reply');
    assert.deepEqual(app.getComponentProps('PermissionBanner').permissions, []);
  } finally {
    app.unmount();
  }
});
