import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { flushMicrotasks, mountAppHarness } from './helpers/app-harness.mjs';

async function loadDraftTab() {
  const out = await build({
    entryPoints: [path.resolve('src/ui/draftTab.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

const REAL = {
  sessionId: 's-1',
  acpSessionId: 'acp-1',
  agentId: 'mock',
  cwd: '/tmp/ws',
  title: 'First',
  modelId: 'mock-a',
  modeId: 'ask',
  createdAt: 1,
  updatedAt: 1,
  lastSource: 'user',
};
const EFFORT = {
  configId: 'thought_level',
  name: 'Effort',
  currentValue: 'low',
  options: [
    { id: 'low', name: 'Low' },
    { id: 'high', name: 'High' },
  ],
};
const CAPS = {
  models: [
    { id: 'mock-a', name: 'A' },
    { id: 'mock-b', name: 'B' },
  ],
  modes: [
    { id: 'ask', name: 'Ask' },
    { id: 'code', name: 'Code' },
  ],
  commands: [],
  effort: EFFORT,
};

async function mount({ sessions = [REAL], active = REAL, calls = [] } = {}) {
  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    calls.push({ name, args });
    if (name === 'acp_bootstrap') {
      return {
        structuredContent: {
          workspace: { cwd: '/tmp/ws', workspacePaths: ['/tmp/ws'], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
          agents: [
            { id: 'mock', name: 'Mock ACP', builtIn: false, status: 'available', capabilities: CAPS },
            { id: 'codex', name: 'Codex', builtIn: true, status: 'available' },
          ],
          prefs: { agent: 'mock', mode: 'ask', modelsByAgent: { mock: 'mock-a' }, cwd: null, pinnedCwd: null },
          sessions,
          activeSession: active,
          transcript: active ? [{ id: 'u1', kind: 'user', text: 'hi' }] : [],
          pendingPermissions: [],
          backgroundRuns: [],
          seq: 1,
        },
      };
    }
    if (name === 'acp_agent_probe') {
      return { structuredContent: { agentId: args.agentId, status: 'available', ...CAPS } };
    }
    if (name === 'acp_session_create') {
      return { structuredContent: { session: { ...REAL, sessionId: 's-new', title: 'New session', agentId: args.agentId, modelId: args.modelId ?? null, modeId: args.mode, createdAt: 5, updatedAt: 5 } } };
    }
    if (name === 'acp_prompt_send') return { structuredContent: { sessionId: args.sessionId, turnId: 't1' } };
    if (name === 'acp_session_open') {
      const hit = [REAL].find((s) => s.sessionId === args.sessionId) || { ...REAL, sessionId: args.sessionId };
      return { structuredContent: { session: hit, transcript: [{ id: 'u1', kind: 'user', text: 'hi' }] } };
    }
    if (name === 'acp_poll') return new Promise(() => {});
    return { structuredContent: {} };
  });
  app.render();
  await flushMicrotasks();
  app.render();
  await flushMicrotasks();
  return app;
}

const serverCalls = (calls) =>
  calls.filter((c) => ['acp_session_create', 'acp_session_delete', 'acp_session_configure', 'acp_prompt_send', 'acp_draft_save'].includes(c.name));

test('+ opens a local draft: no create, not in sessions/History, composer keyed by draft id (#115)', async () => {
  const calls = [];
  const app = await mount({ calls });
  try {
    const before = calls.length;
    await app.getComponentProps('TopBar').onNewSession();
    app.render();
    assert.deepEqual(serverCalls(calls.slice(before)), []);
    const bar = app.getComponentProps('TopBar');
    assert.equal(bar.sessions.length, 1, 'draft is not a persisted session');
    assert.match(bar.draftSession.sessionId, /^draft_/);
    assert.equal(bar.activeSession.sessionId, bar.draftSession.sessionId);
    assert.equal(app.getComposerProps().sessionId, bar.draftSession.sessionId);
    assert.equal(app.getComposerProps().hasMessages, false);
  } finally {
    app.unmount();
  }
});

test('+ twice reuses the one draft tab (#115)', async () => {
  const app = await mount();
  try {
    await app.getComponentProps('TopBar').onNewSession();
    app.render();
    const first = app.getComponentProps('TopBar').draftSession.sessionId;
    await app.getComponentProps('TopBar').onNewSession();
    app.render();
    assert.equal(app.getComponentProps('TopBar').draftSession.sessionId, first);
  } finally {
    app.unmount();
  }
});

test('model, mode, effort and agent changes on a draft stay local (#115)', async () => {
  const calls = [];
  const app = await mount({ calls });
  try {
    await app.getComponentProps('TopBar').onNewSession();
    app.render();
    const before = calls.length;
    await app.getComposerProps().onSelectModel('mock-b');
    await app.getComposerProps().onSelectMode('code');
    await app.getComposerProps().onSelectEffort('thought_level', 'high');
    app.render();
    const c = app.getComposerProps();
    assert.equal(c.selectedModelId, 'mock-b');
    assert.equal(c.selectedMode, 'code');
    assert.equal(c.effort.currentValue, 'high');
    await c.onSelectAgent('codex');
    app.render();
    assert.equal(app.getComposerProps().selectedAgentId, 'codex');
    assert.equal(app.getComponentProps('TopBar').draftSession.agentId, 'codex');
    assert.deepEqual(serverCalls(calls.slice(before)), []);
  } finally {
    app.unmount();
  }
});

test('switching away and back keeps the draft; closing it is local and immediate (#115)', async () => {
  const calls = [];
  const app = await mount({ calls });
  try {
    await app.getComponentProps('TopBar').onNewSession();
    app.render();
    const draftId = app.getComponentProps('TopBar').draftSession.sessionId;
    await app.getComposerProps().onSelectModel('mock-b');
    await app.getComponentProps('TopBar').onSelectSession('s-1');
    app.render();
    assert.equal(app.getComposerProps().sessionId, 's-1');
    assert.equal(app.getComponentProps('TopBar').draftSession.sessionId, draftId, 'draft survives');
    await app.getComponentProps('TopBar').onSelectSession(draftId);
    app.render();
    assert.equal(app.getComposerProps().sessionId, draftId);
    assert.equal(app.getComposerProps().selectedModelId, 'mock-b');

    const before = calls.length;
    await app.getComponentProps('TopBar').onDeleteSession(draftId);
    app.render();
    await flushMicrotasks();
    app.render();
    assert.equal(app.getComponentProps('TopBar').draftSession, null);
    assert.equal(app.getComposerProps().sessionId, 's-1', 'falls back to the remaining tab');
    assert.equal(calls.slice(before).filter((c) => c.name === 'acp_session_delete').length, 0);
  } finally {
    app.unmount();
  }
});

test('draft composer text is never written to the server (#115)', async () => {
  const calls = [];
  const app = await mount({ calls });
  try {
    await app.getComponentProps('TopBar').onNewSession();
    app.render();
    const id = app.getComposerProps().sessionId;
    app.getComposerProps().onDraftChange(id, 'half typed', ['a.txt']);
    app.getComposerProps().onDraftChange('s-1', 'real', []);
    const saves = calls.filter((c) => c.name === 'acp_draft_save');
    assert.deepEqual(saves.map((c) => c.args.sessionId), ['s-1']);
  } finally {
    app.unmount();
  }
});

test('first prompt materializes the session with the draft selections, then sends (#115)', async () => {
  const calls = [];
  const app = await mount({ calls });
  try {
    await app.getComponentProps('TopBar').onNewSession();
    app.render();
    await app.getComposerProps().onSelectModel('mock-b');
    await app.getComposerProps().onSelectMode('code');
    await app.getComposerProps().onSelectEffort('thought_level', 'high');
    app.render();
    const before = calls.length;
    await app.getComposerProps().onSend('hello', []);
    app.render();
    const after = serverCalls(calls.slice(before));
    assert.deepEqual(after.map((c) => c.name), ['acp_session_create', 'acp_session_configure', 'acp_prompt_send']);
    assert.equal(after[0].args.modelId, 'mock-b');
    assert.equal(after[0].args.mode, 'code');
    assert.deepEqual(
      { id: after[1].args.configId, v: after[1].args.value, s: after[1].args.sessionId },
      { id: 'thought_level', v: 'high', s: 's-new' },
    );
    assert.equal(after[2].args.sessionId, 's-new');
    const bar = app.getComponentProps('TopBar');
    assert.equal(bar.draftSession, null);
    assert.equal(bar.activeSession.sessionId, 's-new');
    assert.ok(bar.sessions.some((s) => s.sessionId === 's-new'));
  } finally {
    app.unmount();
  }
});

test('with no sessions at all, + still only creates a draft (#115)', async () => {
  const calls = [];
  const app = await mount({ calls, sessions: [], active: null });
  try {
    await app.getComponentProps('TopBar').onNewSession();
    app.render();
    assert.equal(app.getComponentProps('TopBar').sessions.length, 0);
    assert.ok(app.getComponentProps('TopBar').draftSession);
    assert.deepEqual(serverCalls(calls), []);
  } finally {
    app.unmount();
  }
});

test('draftTab helpers (#115)', async () => {
  const d = await loadDraftTab();
  assert.equal(d.isDraftSessionId('draft_x'), true);
  assert.equal(d.isDraftSessionId('s-1'), false);
  assert.equal(d.isDraftSessionId(null), false);
  const draft = d.newDraftTab({ agentId: 'a', cwd: '/w', mode: 'ask', modelId: 'm', rand: 'z', now: 7 });
  assert.equal(draft.sessionId, 'draft_z');
  assert.equal(draft.acpSessionId, null);
  assert.deepEqual(d.draftCreateArgs(draft, '/w'), { agentId: 'a', cwd: '/w', mode: 'ask', modelId: 'm' });
  const next = d.draftWithAgent({ ...draft, effortValue: 'high', effortConfigId: 'e' }, 'b', null);
  assert.equal(next.agentId, 'b');
  assert.equal(next.modelId, null);
  assert.equal(next.effortValue, null);
  assert.deepEqual(d.draftCreateArgs(next, '/w'), { agentId: 'b', cwd: '/w', mode: 'ask' });
});

test('TopBar closes a draft tab without the Delete? confirmation (#115)', () => {
  const src = readFileSync(path.resolve('src/ui/components/TopBar.tsx'), 'utf8');
  assert.match(src, /if \(isDraft\) onDeleteSession\(tab\.sessionId, keyboard \? options : undefined\)/);
  assert.match(src, /draftSession \? \[\.\.\.chatSessions, draftSession\] : chatSessions/);
  assert.match(src, /isDraftSessionId\(s\.sessionId\) \? 'Close draft' : 'Close tab'/);
});

test('switching workspace or conversation drops a stale draft tab (#115)', async () => {
  let wsState = {
    cwd: '/tmp/ws-a',
    workspacePaths: ['/tmp/ws-a'],
    conversationId: 'conv-a',
    pinned: false,
    autoSynced: false,
    hookCwd: null,
    recentWorkspaces: [],
    updatedAt: null,
  };
  let bootstrapSessions = [{ ...REAL, cwd: '/tmp/ws-a', conversationId: 'conv-a' }];
  let bootstrapActive = bootstrapSessions[0];
  const app = await mountAppHarness(async ({ name }) => {
    if (name === 'acp_bootstrap') {
      return {
        structuredContent: {
          workspace: wsState,
          agents: [{ id: 'mock', name: 'Mock ACP', builtIn: false, status: 'available', capabilities: CAPS }],
          prefs: { agent: 'mock', mode: 'ask', modelsByAgent: { mock: 'mock-a' }, cwd: null, pinnedCwd: null },
          sessions: bootstrapSessions,
          activeSession: bootstrapActive,
          transcript: bootstrapActive ? [{ id: 'u1', kind: 'user', text: 'hi' }] : [],
          pendingPermissions: [],
          backgroundRuns: [],
          seq: 1,
        },
      };
    }
    if (name === 'acp_workspace_set') {
      wsState = { ...wsState, cwd: '/tmp/ws-b', workspacePaths: ['/tmp/ws-b'], conversationId: 'conv-b' };
      bootstrapSessions = [];
      bootstrapActive = null;
      return { structuredContent: { workspace: wsState } };
    }
    if (name === 'acp_agent_probe') return { structuredContent: { agentId: 'mock', status: 'available', ...CAPS } };
    if (name === 'acp_poll') return new Promise(() => {});
    return { structuredContent: {} };
  });
  try {
    app.render();
    await flushMicrotasks();
    app.render();
    await flushMicrotasks();

    await app.getComponentProps('TopBar').onNewSession();
    app.render();
    const staleDraftId = app.getComponentProps('TopBar').draftSession.sessionId;
    assert.equal(app.getComponentProps('TopBar').draftSession.cwd, '/tmp/ws-a');

    // Switching workspace triggers refreshBootstrap and must clear the stale draft.
    await app.getComponentProps('TopBar').onPinWorkspace('/tmp/ws-b');
    app.render();
    await flushMicrotasks();
    app.render();
    assert.equal(app.getComponentProps('TopBar').draftSession, null);
    assert.equal(app.getComponentProps('TopBar').activeSession, null);

    // Pressing + in the new workspace opens a fresh draft scoped to ws-b / conv-b.
    await app.getComponentProps('TopBar').onNewSession();
    app.render();
    const freshDraft = app.getComponentProps('TopBar').draftSession;
    assert.ok(freshDraft);
    assert.notEqual(freshDraft.sessionId, staleDraftId);
    assert.equal(freshDraft.cwd, '/tmp/ws-b');
    assert.equal(freshDraft.conversationId, 'conv-b');
  } finally {
    app.unmount();
  }
});
