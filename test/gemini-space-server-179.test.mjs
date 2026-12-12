// #179 (server): stable session `origin`, `lastTurn` summary, and live `step` on background runs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { createStepReporter, describeToolStep } from '../src/server/run-step.mjs';

function makeEnv({ script } = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-179-'));
  const repo = path.join(dataDir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({ agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: ['-e', 'process.exit(0)'] }] }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'auto' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  let seq = 0;
  const ctl = { script: script || (async () => 'end_turn') };
  const factory = (opts) => {
    const sessionMeta = new Map();
    const acpToLocalSession = new Map();
    const meta = { currentModeId: 'auto', currentModelId: 'm1', models: [{ id: 'm1', name: 'M1' }], modes: [{ id: 'auto', name: 'Auto' }], configOptions: [], effort: null };
    return {
      sessionMeta,
      acpToLocalSession,
      getStatus: () => ({ agentId: opts.agent.id, state: 'ready', pid: 1, lastError: null }),
      getCapabilities: () => ({}),
      ensureStarted: async () => ({ agentInfo: { name: 'Mock A' }, agentCapabilities: {} }),
      createSession: async ({ localSessionId } = {}) => {
        const acpSessionId = `acp_${++seq}`;
        if (localSessionId) acpToLocalSession.set(acpSessionId, localSessionId);
        sessionMeta.set(acpSessionId, { ...meta });
        return { acpSessionId, ...meta };
      },
      loadSession: async () => ({ ...meta }),
      setMode: async () => ({ ok: true }),
      setModel: async () => ({ ok: true }),
      setConfigOption: async () => ({ configOptions: [] }),
      sendPrompt: async ({ acpSessionId }) => {
        const localSessionId = acpToLocalSession.get(acpSessionId);
        const push = (update) => opts.onSessionUpdate({ acpSessionId, localSessionId, agentId: opts.agent.id, update });
        const stopReason = await ctl.script({ push, localSessionId });
        return { stopReason };
      },
      close: () => {},
    };
  };
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus, connectionFactory: factory });
  return {
    dataDir, repo, sessionStore, eventBus, hub, ctl,
    cleanup: async () => { await hub.close(); rmSync(dataDir, { recursive: true, force: true }); },
  };
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return Boolean(await predicate());
}

test('origin: delegated new sessions are gemini, pane-created sessions are user', async () => {
  const env = makeEnv();
  try {
    const pane = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, mode: 'auto', focus: true });
    assert.equal(pane.session.origin, 'user');
    const res = await env.hub.delegatePrompt({ prompt: 'stage', agent: 'mock-a', newSession: true, stageOnly: true });
    assert.equal(env.sessionStore.get(res.sessionId).origin, 'gemini');
    assert.equal(env.hub.bootstrap({ cwd: env.repo }).sessions.find((s) => s.sessionId === res.sessionId).origin, 'gemini');
  } finally {
    await env.cleanup();
  }
});

test('origin: a user prompt on a gemini session (lastSource flips to user) keeps origin gemini', async () => {
  const env = makeEnv();
  try {
    const res = await env.hub.delegatePrompt({ prompt: 'stage', agent: 'mock-a', newSession: true, stageOnly: true });
    await env.hub.sendUserPrompt({ sessionId: res.sessionId, text: 'follow up' });
    await waitFor(() => env.sessionStore.get(res.sessionId).lastTurn);
    const rec = env.sessionStore.get(res.sessionId);
    assert.equal(rec.lastSource, 'user');
    assert.equal(rec.origin, 'gemini');
  } finally {
    await env.cleanup();
  }
});

test('origin: legacy records derive it from lastSource; updates never change it', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-179-store-'));
  try {
    writeFileSync(
      path.join(dir, 'sessions.json'),
      JSON.stringify({
        sessions: [
          { sessionId: 'a', agentId: 'x', cwd: dir, lastSource: 'gemini', createdAt: 1, updatedAt: 1 },
          { sessionId: 'b', agentId: 'x', cwd: dir, lastSource: 'headless', createdAt: 1, updatedAt: 1 },
          { sessionId: 'c', agentId: 'x', cwd: dir, createdAt: 1, updatedAt: 1 },
        ],
      }),
    );
    const store = createSessionStore(dir);
    assert.equal(store.get('a').origin, 'gemini');
    assert.equal(store.get('b').origin, 'user');
    assert.equal(store.get('c').origin, 'user');
    assert.equal(store.get('a').lastTurn, null);
    store.update('a', { lastSource: 'user', title: 'renamed' });
    store.update('c', { lastSource: 'gemini' });
    assert.equal(store.get('a').origin, 'gemini');
    assert.equal(store.get('c').origin, 'user');
    assert.equal(store.create({ cwd: dir }).origin, 'user');
    assert.equal(store.create({ cwd: dir, origin: 'gemini' }).origin, 'gemini');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lastTurn is written when a turn finishes (done, cancelled, failed)', async () => {
  const env = makeEnv();
  try {
    const created = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, mode: 'auto', focus: true });
    const sid = created.session.sessionId;
    assert.equal(env.sessionStore.get(sid).lastTurn, null);

    env.ctl.script = async ({ push }) => {
      push({
        sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Edit a.ts', kind: 'edit', status: 'completed',
        content: [{ type: 'diff', path: path.join(env.repo, 'a.ts'), oldText: 'a', newText: 'b' }],
      });
      push({
        sessionUpdate: 'tool_call', toolCallId: 't2', title: 'Edit b.ts', kind: 'edit', status: 'completed',
        content: [{ type: 'diff', path: path.join(env.repo, 'b.ts'), oldText: 'a', newText: 'b' }],
      });
      return 'end_turn';
    };
    const before = Date.now();
    await env.hub.sendUserPrompt({ sessionId: sid, text: 'go' });
    assert.equal(await waitFor(() => env.sessionStore.get(sid).lastTurn), true);
    let lt = env.sessionStore.get(sid).lastTurn;
    assert.equal(lt.status, 'done');
    assert.equal(lt.filesEdited, 2);
    assert.ok(lt.startedAt >= before && lt.endedAt >= lt.startedAt);

    env.ctl.script = async () => 'cancelled';
    await env.hub.sendUserPrompt({ sessionId: sid, text: 'again' });
    assert.equal(await waitFor(() => env.sessionStore.get(sid).lastTurn.status === 'cancelled'), true);
    assert.equal(env.sessionStore.get(sid).lastTurn.filesEdited, 0);

    env.ctl.script = async () => { throw new Error('boom'); };
    await env.hub.sendUserPrompt({ sessionId: sid, text: 'fail' });
    assert.equal(await waitFor(() => env.sessionStore.get(sid).lastTurn.status === 'failed'), true);
  } finally {
    await env.cleanup();
  }
});

test('describeToolStep maps tool kinds to short labels with cwd-relative paths', () => {
  const cwd = path.resolve(os.tmpdir(), 'ws-179');
  assert.equal(describeToolStep({ title: 'npm test', toolKind: 'execute', rawInput: { command: 'npm test' } }, cwd), 'Running npm test');
  assert.equal(describeToolStep({ title: 'Running npm test', toolKind: 'execute' }, cwd), 'Running npm test');
  assert.equal(describeToolStep({ title: 'Edit', toolKind: 'edit', files: [path.join(cwd, 'src', 'a.ts')] }, cwd), `Editing ${path.join('src', 'a.ts')}`);
  assert.equal(describeToolStep({ title: 'Read', toolKind: 'read', files: ['README.md'] }, cwd), 'Reading README.md');
  assert.equal(describeToolStep({ title: 'grep', toolKind: 'search', rawInput: { pattern: 'foo' } }, cwd), 'Searching foo');
  assert.equal(describeToolStep({ title: 'https://x.dev', toolKind: 'fetch' }, cwd), 'Fetching https://x.dev');
  assert.equal(describeToolStep({ title: 'Plan the work', toolKind: 'think' }, cwd), 'Plan the work');
  const long = describeToolStep({ title: 'x', toolKind: 'execute', rawInput: { command: 'echo ' + 'y'.repeat(200) } }, cwd);
  assert.ok(long.length <= 60);
});

test('step reporter throttles broadcasts but always delivers the latest label', async () => {
  const pushed = [];
  const reporter = createStepReporter({ eventBus: { push: (type, p) => pushed.push([type, p]) }, throttleMs: 60 });
  const turn = { sessionId: 's', turnId: 't', step: null };
  for (let i = 0; i < 20; i += 1) reporter.set(turn, `Running step ${i}`);
  assert.equal(pushed.length, 1, 'only the first change goes out immediately');
  assert.equal(pushed[0][0], 'turn/step');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(pushed.length, 2);
  assert.equal(pushed[1][1].step, 'Running step 19');
  reporter.set(turn, 'Writing reply');
  reporter.flush(turn);
  assert.equal(pushed[pushed.length - 1][1].step, 'Writing reply', 'flush delivers a pending label');
});

test('background runs expose a live step from streamed updates', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const env = makeEnv();
  env.ctl.script = async ({ push }) => {
    push({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'npm test', kind: 'execute', status: 'in_progress', rawInput: { command: 'npm test' } });
    await gate;
    return 'end_turn';
  };
  try {
    const created = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, mode: 'auto', focus: true });
    const sid = created.session.sessionId;
    await env.hub.sendUserPrompt({ sessionId: sid, text: 'go' });
    const stepOf = () => env.hub.bootstrap({ cwd: env.repo }).backgroundRuns.find((r) => r.sessionId === sid)?.step;
    assert.equal(await waitFor(() => stepOf() === 'Running npm test'), true);
    const polled = await env.eventBus.poll(0, 50);
    const stepEvents = polled.events.filter((e) => e.type === 'turn/step' && e.payload.sessionId === sid);
    assert.equal(stepEvents[0].payload.step, 'Running npm test');
    release();
    assert.equal(await waitFor(() => env.sessionStore.get(sid).lastTurn), true);
    assert.equal(env.hub.bootstrap({ cwd: env.repo }).backgroundRuns.length, 0);
  } finally {
    release();
    await env.cleanup();
  }
});

test('delegation without sessionId starts a fresh gemini session instead of reusing the focused tab (#179)', async () => {
  const env = makeEnv();
  try {
    const pane = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, mode: 'auto', focus: true });
    const res = await env.hub.delegatePrompt({ prompt: 'delegated work', agent: 'mock-a', waitSec: 5 });
    assert.notEqual(res.sessionId, pane.session.sessionId);
    assert.equal(env.sessionStore.get(res.sessionId).origin, 'gemini');
    assert.equal(env.sessionStore.get(pane.session.sessionId).origin, 'user');
    const again = await env.hub.delegatePrompt({ prompt: 'another', agent: 'mock-a', waitSec: 5 });
    assert.notEqual(again.sessionId, res.sessionId);
  } finally {
    await env.cleanup();
  }
});

test('delegation with an explicit sessionId continues that session (#179)', async () => {
  const env = makeEnv();
  try {
    const res = await env.hub.delegatePrompt({ prompt: 'first', agent: 'mock-a', waitSec: 5 });
    const next = await env.hub.delegatePrompt({ prompt: 'follow up', sessionId: res.sessionId, waitSec: 5 });
    assert.equal(next.sessionId, res.sessionId);
    assert.equal(env.sessionStore.get(res.sessionId).origin, 'gemini');
  } finally {
    await env.cleanup();
  }
});
