// #179: the Chats empty-state "Recent sessions" list must not include Gemini-delegated sessions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { flushMicrotasks, mountAppHarness } from './helpers/app-harness.mjs';

const workspace = { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv-1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 };
const AGENTS = [{ id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' }];

function sess(id, extra = {}) {
  return {
    sessionId: id, acpSessionId: null, agentId: 'claude', cwd: '/repo', conversationId: 'conv-1', title: `Title ${id}`,
    modelId: null, modeId: 'auto', createdAt: 100, updatedAt: 100, lastSource: 'user', origin: 'user', ...extra,
  };
}

test('Chats recent sessions list excludes gemini-origin sessions (#179)', async () => {
  const store = new Map();
  globalThis.window = { localStorage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) } };
  const sessions = [
    sess('g-new', { origin: 'gemini', lastSource: 'gemini', updatedAt: 500 }),
    sess('u1', { updatedAt: 400 }),
    sess('g-old', { origin: 'gemini', lastSource: 'gemini', updatedAt: 300 }),
    sess('u2', { updatedAt: 200 }),
  ];
  const app = await mountAppHarness(async ({ name }) => {
    if (name === 'acp_bootstrap') {
      return { structuredContent: {
        workspace, agents: AGENTS,
        prefs: { agent: 'claude', mode: 'ask', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
        sessions, activeSession: null, transcript: [], pendingPermissions: [], backgroundRuns: [], seq: 1,
      } };
    }
    if (name === 'acp_poll') return new Promise(() => {});
    return { structuredContent: {} };
  });
  try {
    app.render();
    await flushMicrotasks(14); app.render(); await flushMicrotasks(14); app.render();
    const recent = app.getComponentProps('Transcript').recentSessions;
    assert.deepEqual(recent.map((s) => s.sessionId), ['u1', 'u2']);
  } finally {
    app.unmount();
    delete globalThis.window;
  }
});
