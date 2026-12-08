// #128: model + reasoning effort delegation across the three provider config shapes
// (claude: model + `effort`; codex: bare models in configOptions + `reasoning_effort` with
// legacy compound `<model>[<effort>]` IDs; opencode: `provider/model` IDs with model-dependent
// effort that resets on every model switch), bound/cold session sync, queues, run-sets,
// acp_list_agents, the headless runner, and side-pane reducer state.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { createAcpServer } from '../src/server/mcp-server.mjs';
import {
  AcpConnection,
  applyEffortToSession,
  extractSessionMeta,
  normalizeModelSelection,
  splitModelEffortSpec,
} from '../src/server/acp-connection.mjs';
import { parseRunArgs, runHeadlessTurn } from '../scripts/acp-run.mjs';

const MOCK = path.resolve('test/mock-acp-agent.mjs');

function writeAgents(dataDir) {
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [
        { id: 'mock-claude', name: 'Mock Claude', command: process.execPath, args: [MOCK] },
        { id: 'mock-codex', name: 'Mock Codex', command: process.execPath, args: [MOCK, '--shape=codex'] },
        { id: 'mock-opencode', name: 'Mock OpenCode', command: process.execPath, args: [MOCK, '--shape=opencode'] },
      ],
    }),
  );
}

function makeEnv({ withServer = false, gitRepo = false } = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-effort-128-'));
  const repo = path.join(dataDir, 'repo');
  mkdirSync(repo, { recursive: true });
  if (gitRepo) {
    const git = (args) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    git(['init', '-b', 'main']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test User']);
    writeFileSync(path.join(repo, 'README.md'), '# repo\n');
    git(['add', 'README.md']);
    git(['commit', '-m', 'init']);
  }
  writeAgents(dataDir);
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-claude', mode: 'auto' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus });
  return {
    dataDir,
    repo,
    prefsStore,
    workspaceStore,
    sessionStore,
    eventBus,
    hub,
    withServer,
    cleanup: () => {
      hub.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

async function eventsSince(ctx, seq) {
  return (await ctx.hub.poll({ afterSeq: seq, timeoutMs: 60, viewId: 'v-128' })).events;
}

function makeConn(agentId, args) {
  return new AcpConnection({
    agent: { id: agentId, name: agentId, resolvedPath: process.execPath, args: [MOCK, ...args] },
    eventBus: createEventBus(),
    resolveSessionContext: () => ({ sessionId: 'unit', cwd: os.tmpdir(), policy: 'auto' }),
  });
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test('extractSessionMeta prefers bare configOptions models over legacy compound Codex models (#128)', () => {
  const codexRes = {
    models: {
      currentModelId: 'model-a[medium]',
      availableModels: [{ modelId: 'model-a[low]' }, { modelId: 'model-a[medium]' }, { modelId: 'model-b[high]' }],
    },
    configOptions: [
      { id: 'model', category: 'model', currentValue: 'model-a', options: [{ value: 'model-a' }, { value: 'model-b' }] },
      { id: 'reasoning_effort', category: 'thought_level', currentValue: 'medium', options: [{ value: 'low' }, { value: 'medium' }] },
    ],
  };
  const meta = extractSessionMeta(codexRes);
  assert.deepEqual(meta.models.map((m) => m.id), ['model-a', 'model-b']);
  assert.equal(meta.currentModelId, 'model-a');
  assert.equal(meta.effort.configId, 'reasoning_effort');
  assert.equal(meta.effort.currentValue, 'medium');

  // Legacy-only agents (no model config option) still use res.models.
  const legacy = extractSessionMeta({ models: { currentModelId: 'mock-x', availableModels: [{ modelId: 'mock-x' }] } });
  assert.deepEqual(legacy.models.map((m) => m.id), ['mock-x']);
  assert.equal(legacy.currentModelId, 'mock-x');
});

test('splitModelEffortSpec / normalizeModelSelection handle legacy <model>[<effort>] specs (#128)', () => {
  assert.deepEqual(splitModelEffortSpec('model-a[low]'), { model: 'model-a', effort: 'low' });
  assert.deepEqual(splitModelEffortSpec('provider/model-b'), { model: 'provider/model-b', effort: null });
  const bare = [{ id: 'model-a' }, { id: 'model-b' }];
  assert.deepEqual(normalizeModelSelection('model-a[low]', null, bare), { model: 'model-a', effort: 'low', normalized: true });
  // An explicit effort wins over the bracketed suffix.
  assert.deepEqual(normalizeModelSelection('model-a[low]', 'high', bare), { model: 'model-a', effort: 'high', normalized: true });
  // Advertised compound IDs (legacy-only agents) are left untouched.
  assert.deepEqual(normalizeModelSelection('model-a[low]', null, [{ id: 'model-a[low]' }]), {
    model: 'model-a[low]',
    effort: null,
    normalized: false,
  });
  // Unknown bare model is not split.
  assert.equal(normalizeModelSelection('model-z[low]', null, bare).model, 'model-z[low]');
});

test('applyEffortToSession reports unsupported, missing, and rejected effort without throwing (#128)', async () => {
  const effortOpt = { configId: 'effort', name: 'Effort', currentValue: 'low', options: [{ id: 'low' }, { id: 'high' }] };
  const conn = {
    sessionMeta: new Map([['s', { effort: effortOpt, configOptions: [] }]]),
    setConfigOption: async () => {
      throw new Error('Invalid params');
    },
  };
  const unsupported = await applyEffortToSession(conn, 's', 'max', { agentId: 'x' });
  assert.match(unsupported.effortWarning, /"max" is not supported/);
  assert.equal(unsupported.effort.currentValue, 'low');
  const rejected = await applyEffortToSession(conn, 's', 'high', { agentId: 'x' });
  assert.match(rejected.effortWarning, /Failed to apply effort "high".*Invalid params/);
  const none = await applyEffortToSession({ sessionMeta: new Map([['s', { effort: null }]]) }, 's', 'high', { agentId: 'x' });
  assert.match(none.effortWarning, /does not advertise a reasoning effort option/);
});

// ---------------------------------------------------------------------------
// AcpConnection against real mock processes per provider shape
// ---------------------------------------------------------------------------

test('AcpConnection.createSession on Codex shape accepts bare models, splits legacy specs, and applies reasoning_effort (#128)', async () => {
  const conn = makeConn('mock-codex', ['--shape=codex']);
  try {
    const bare = await conn.createSession({ cwd: os.tmpdir(), modelId: 'model-b', effort: 'high' });
    assert.equal(bare.modelWarning, undefined);
    assert.equal(bare.effortWarning, undefined);
    assert.equal(bare.currentModelId, 'model-b');
    assert.equal(bare.effort.currentValue, 'high');

    const legacy = await conn.createSession({ cwd: os.tmpdir(), modelId: 'model-b[low]' });
    assert.equal(legacy.modelWarning, undefined, 'legacy compound spec must not fail with Invalid params');
    assert.equal(legacy.currentModelId, 'model-b');
    assert.equal(legacy.effort.currentValue, 'low');
    assert.equal(legacy.requestedEffort, 'low');

    const override = await conn.createSession({ cwd: os.tmpdir(), modelId: 'model-a[low]', effort: 'high' });
    assert.equal(override.currentModelId, 'model-a');
    assert.equal(override.effort.currentValue, 'high');

    const bad = await conn.createSession({ cwd: os.tmpdir(), modelId: 'model-a', effort: 'ultra' });
    assert.match(bad.effortWarning, /"ultra" is not supported/);
  } finally {
    conn.close();
  }
});

test('AcpConnection applies OpenCode effort after setModel resets it and swaps the options (#128)', async () => {
  const conn = makeConn('mock-opencode', ['--shape=opencode']);
  try {
    const res = await conn.createSession({ cwd: os.tmpdir(), modelId: 'provider/model-b', effort: 'max' });
    assert.equal(res.modelWarning, undefined);
    assert.equal(res.effortWarning, undefined);
    assert.equal(res.currentModelId, 'provider/model-b');
    assert.equal(res.effort.currentValue, 'max');
    assert.deepEqual(res.effort.options.map((o) => o.id), ['default', 'minimal', 'max']);

    // setModel returns the refreshed state (effort reset to "default" with new options).
    const snap = await conn.setModel(res.acpSessionId, 'provider/model-a');
    assert.equal(snap.currentModelId, 'provider/model-a');
    assert.equal(snap.effort.currentValue, 'default');
    assert.deepEqual(snap.effort.options.map((o) => o.id), ['default', 'low', 'high']);

    const wrongForModel = await conn.createSession({ cwd: os.tmpdir(), modelId: 'provider/model-a', effort: 'max' });
    assert.match(wrongForModel.effortWarning, /"max" is not supported/);
    assert.equal(wrongForModel.effort.currentValue, 'default');
  } finally {
    conn.close();
  }
});

// ---------------------------------------------------------------------------
// Hub delegation
// ---------------------------------------------------------------------------

for (const [agent, model, effort] of [
  ['mock-claude', 'mock-opus', 'high'],
  ['mock-codex', 'model-b', 'high'],
  ['mock-opencode', 'provider/model-b', 'max'],
]) {
  test(`delegatePrompt applies model then effort on ${agent}, persists the session, and never mutates prefs (#128, #28)`, async () => {
    const ctx = makeEnv();
    try {
      const prefsBefore = JSON.stringify(ctx.prefsStore.load());
      const res = await ctx.hub.delegatePrompt({ prompt: 'hello', agent, model, effort, newSession: true, waitSec: 5 });
      assert.equal(res.status, 'completed', res.error);
      assert.equal(res.model, model);
      assert.equal(res.effort, effort);
      assert.equal(res.modelWarning, undefined);
      assert.equal(res.effortWarning, undefined);
      const stored = ctx.sessionStore.get(res.sessionId);
      assert.equal(stored.modelId, model);
      assert.equal(stored.effortValue, effort);
      assert.ok(stored.effortConfigId);
      const waited = await ctx.hub.waitForTurn({ sessionId: res.sessionId, turnId: res.turnId, waitSec: 1 });
      assert.equal(waited.effort, effort, 'acp_wait result keeps the resolved effort');
      assert.equal(JSON.stringify(ctx.prefsStore.load()), prefsBefore, 'delegated overrides must not touch prefs (#28)');
    } finally {
      ctx.cleanup();
    }
  });
}

test('delegatePrompt normalizes legacy Codex model[effort] and reports effortWarning for unsupported effort (#128)', async () => {
  const ctx = makeEnv();
  try {
    const legacy = await ctx.hub.delegatePrompt({ prompt: 'legacy', agent: 'mock-codex', model: 'model-b[low]', newSession: true, waitSec: 5 });
    assert.equal(legacy.status, 'completed', legacy.error);
    assert.equal(legacy.model, 'model-b');
    assert.equal(legacy.effort, 'low');
    assert.equal(legacy.modelWarning, undefined);
    assert.equal(ctx.sessionStore.get(legacy.sessionId).modelId, 'model-b');

    const bad = await ctx.hub.delegatePrompt({ prompt: 'bad', agent: 'mock-codex', model: 'model-a', effort: 'ultra', newSession: true, waitSec: 5 });
    assert.equal(bad.status, 'completed');
    assert.match(bad.effortWarning || '', /"ultra" is not supported/);
    assert.equal(bad.effort, 'medium');
  } finally {
    ctx.cleanup();
  }
});

test('delegated model+effort on an already-bound OpenCode tab re-applies effort after the switch and syncs the side pane (#128)', async () => {
  const ctx = makeEnv();
  try {
    const { session } = await ctx.hub.createSession({ agentId: 'mock-opencode', cwd: ctx.repo, modelId: 'provider/model-a', focus: true });
    const seq = ctx.eventBus.getSeq();
    const res = await ctx.hub.delegatePrompt({
      prompt: 'switch',
      sessionId: session.sessionId,
      model: 'provider/model-b',
      effort: 'minimal',
      waitSec: 5,
    });
    assert.equal(res.status, 'completed', res.error);
    assert.equal(res.model, 'provider/model-b');
    assert.equal(res.effort, 'minimal');
    const stored = ctx.sessionStore.get(session.sessionId);
    assert.equal(stored.modelId, 'provider/model-b');
    assert.equal(stored.effortConfigId, 'effort');
    assert.equal(stored.effortValue, 'minimal');

    const evts = await eventsSince(ctx, seq);
    assert.ok(
      evts.some((e) => e.type === 'session/updated' && e.payload.session?.sessionId === session.sessionId && e.payload.session.effortValue === 'minimal' && e.payload.session.modelId === 'provider/model-b'),
      'session/updated must carry the new model/effort',
    );
    const meta = evts.filter((e) => e.type === 'session/meta' && e.payload.sessionId === session.sessionId).at(-1);
    assert.ok(meta, 'session/meta must be emitted for the bound tab');
    assert.equal(meta.payload.currentModelId, 'provider/model-b');
    assert.equal(meta.payload.effort.currentValue, 'minimal');
    assert.deepEqual(meta.payload.effort.options.map((o) => o.id), ['default', 'minimal', 'max']);
    assert.equal(ctx.prefsStore.load().modelsByAgent['mock-opencode'], undefined);
    assert.deepEqual(ctx.prefsStore.load().effortByKey || {}, {}, 'delegated effort never writes prefs.effortByKey (#28)');
  } finally {
    ctx.cleanup();
  }
});

test('cold-bind delegation threads effortOverride over the saved session effort and emits session/updated + session/meta (#128)', async () => {
  const ctx = makeEnv();
  try {
    // A persisted (unbound) Codex tab from an older build with a legacy compound model and saved effort.
    const session = ctx.sessionStore.create({
      agentId: 'mock-codex',
      cwd: ctx.repo,
      title: 'Old codex tab',
      modelId: 'model-a[low]',
      modeId: 'auto',
    });
    ctx.sessionStore.update(session.sessionId, { effortConfigId: 'reasoning_effort', effortValue: 'low' });
    const seq = ctx.eventBus.getSeq();
    const res = await ctx.hub.delegatePrompt({ prompt: 'cold', sessionId: session.sessionId, effort: 'high', waitSec: 5 });
    assert.equal(res.status, 'completed', res.error);
    assert.equal(res.model, 'model-a', 'legacy compound model must normalize to the bare model');
    assert.equal(res.effort, 'high', 'explicit effort beats both the bracket suffix and the saved session effort');
    assert.equal(res.modelWarning, undefined);
    const stored = ctx.sessionStore.get(session.sessionId);
    assert.equal(stored.modelId, 'model-a');
    assert.equal(stored.effortValue, 'high');
    const evts = await eventsSince(ctx, seq);
    assert.ok(evts.some((e) => e.type === 'session/updated' && e.payload.session?.effortValue === 'high'));
    assert.ok(evts.some((e) => e.type === 'session/meta' && e.payload.sessionId === session.sessionId && e.payload.effort?.currentValue === 'high'));
  } finally {
    ctx.cleanup();
  }
});

test('Claude effort persists across a delegated model switch on a bound tab without an effort override (#128)', async () => {
  const ctx = makeEnv();
  try {
    const { session } = await ctx.hub.createSession({ agentId: 'mock-claude', cwd: ctx.repo, modelId: 'mock-sonnet', focus: true });
    const first = await ctx.hub.delegatePrompt({ prompt: 'one', sessionId: session.sessionId, effort: 'high', waitSec: 5 });
    assert.equal(first.effort, 'high');
    const second = await ctx.hub.delegatePrompt({ prompt: 'two', sessionId: session.sessionId, model: 'mock-opus', waitSec: 5 });
    assert.equal(second.model, 'mock-opus');
    assert.equal(second.effort, 'high');
    assert.equal(ctx.sessionStore.get(session.sessionId).effortValue, 'high');
  } finally {
    ctx.cleanup();
  }
});

test('a differing delegated effort forks instead of retuning the focused tab (#128, #28)', async () => {
  const ctx = makeEnv();
  try {
    const { session } = await ctx.hub.createSession({ agentId: 'mock-claude', cwd: ctx.repo, focus: true });
    const res = await ctx.hub.delegatePrompt({ prompt: 'fork me', agent: 'mock-claude', effort: 'low', waitSec: 5 });
    assert.equal(res.status, 'completed');
    assert.notEqual(res.sessionId, session.sessionId);
    assert.equal(res.effort, 'low');
    assert.notEqual(ctx.sessionStore.get(session.sessionId).effortValue, 'low');
  } finally {
    ctx.cleanup();
  }
});

test('queueIfBusy keeps the delegated effort and applies it when the queued turn drains (#128)', async () => {
  const ctx = makeEnv();
  try {
    const { session } = await ctx.hub.createSession({ agentId: 'mock-codex', cwd: ctx.repo, focus: true });
    await ctx.hub.sendUserPrompt({ sessionId: session.sessionId, text: '[slow:600]' });
    const queued = await ctx.hub.delegatePrompt({
      prompt: 'queued with effort',
      sessionId: session.sessionId,
      effort: 'low',
      queueIfBusy: true,
      waitSec: 1,
    });
    assert.equal(queued.status, 'queued');
    assert.equal(queued.effort, 'low');
    const deadline = Date.now() + 5000;
    let done = null;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 100));
      const r = await ctx.hub.waitForTurn({ sessionId: session.sessionId, waitSec: 1 });
      if (r.status === 'completed' && r.responseText.includes('queued with effort')) {
        done = r;
        break;
      }
    }
    assert.ok(done, 'queued turn must drain');
    assert.equal(done.effort, 'low');
    assert.equal(ctx.sessionStore.get(session.sessionId).effortValue, 'low');
  } finally {
    ctx.cleanup();
  }
});

test('acp_run_set threads per-task effort and acp_list_agents lists advertised effort levels (#128)', async () => {
  const ctx = makeEnv({ gitRepo: true });
  const htmlPath = path.join(ctx.dataDir, 'app.html');
  writeFileSync(htmlPath, '<!DOCTYPE html><html><body>ACP</body></html>');
  const server = createAcpServer({ hub: ctx.hub, workspaceStore: ctx.workspaceStore, eventBus: ctx.eventBus, appHtmlPath: htmlPath });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const tools = await client.listTools();
    const delegate = tools.tools.find((t) => t.name === 'acp_delegate');
    assert.ok(delegate.inputSchema.properties.effort, 'acp_delegate exposes effort');
    const runSet = tools.tools.find((t) => t.name === 'acp_run_set');
    assert.ok(runSet.inputSchema.properties.tasks.items.properties.effort, 'acp_run_set tasks expose effort');

    const started = await client.callTool({
      name: 'acp_run_set',
      arguments: { tasks: [{ prompt: 'task one', agent: 'mock-codex', model: 'model-b', effort: 'high' }] },
    });
    const batchId = started.structuredContent.batchId;
    assert.ok(batchId);
    assert.equal(started.structuredContent.tasks[0].effort, 'high');
    let status = null;
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      status = ctx.hub.getRunSetStatus(batchId);
      if (status.terminal) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(status.tasks[0].status, 'completed');
    assert.equal(status.tasks[0].model, 'model-b');
    assert.equal(status.tasks[0].effort, 'high');
    assert.equal(ctx.sessionStore.get(status.tasks[0].sessionId).effortValue, 'high');

    await ctx.hub.probeAgent('mock-opencode', ctx.repo);
    const list = await client.callTool({ name: 'acp_list_agents', arguments: {} });
    const text = list.content[0].text;
    assert.match(text, /mock-codex \(available; models=\[model-a, model-b\]; effort=\[low, medium, high\]\)/);
    assert.match(text, /mock-opencode \(available; models=\[provider\/model-a, provider\/model-b\]; effort=\[default, low, high\]\)/);
  } finally {
    await client.close();
    ctx.cleanup();
  }
});

test('configureSession normalizes a legacy Codex model pick and refreshes OpenCode effort after the switch (#128)', async () => {
  const ctx = makeEnv();
  try {
    const { session: codex } = await ctx.hub.createSession({ agentId: 'mock-codex', cwd: ctx.repo, focus: true });
    const res = await ctx.hub.configureSession({ sessionId: codex.sessionId, modelId: 'model-b[high]' });
    assert.equal(res.session.modelId, 'model-b');
    assert.equal(res.session.effortValue, 'high');
    assert.equal(res.capabilities.currentModelId, 'model-b');

    const { session: oc } = await ctx.hub.createSession({ agentId: 'mock-opencode', cwd: ctx.repo, focus: true });
    const seq = ctx.eventBus.getSeq();
    const ocRes = await ctx.hub.configureSession({ sessionId: oc.sessionId, modelId: 'provider/model-b' });
    assert.equal(ocRes.session.effortValue, 'default');
    assert.deepEqual(ocRes.capabilities.effort.options.map((o) => o.id), ['default', 'minimal', 'max']);
    const evts = await eventsSince(ctx, seq);
    assert.ok(evts.some((e) => e.type === 'session/meta' && e.payload.sessionId === oc.sessionId && e.payload.effort?.options?.some((o) => o.id === 'max')));
    assert.ok(evts.some((e) => e.type === 'session/updated' && e.payload.session?.sessionId === oc.sessionId));
  } finally {
    ctx.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Headless runner + drop ingestion
// ---------------------------------------------------------------------------

test('acp-run --effort parses, applies after the model, and is preserved by ingestHeadlessRuns (#128)', async () => {
  const parsed = parseRunArgs(['--agent', 'codex', '--model', 'model-a', '--effort', 'high', 'do it']);
  assert.equal(parsed.effort, 'high');
  assert.equal(parseRunArgs(['--effort=low', 'x']).effort, 'low');

  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-run-128-'));
  const workDir = path.join(dataDir, 'work');
  mkdirSync(workDir, { recursive: true });
  writeAgents(dataDir);
  try {
    const res = await runHeadlessTurn({
      agentId: 'mock-opencode',
      cwd: workDir,
      mode: 'auto',
      modelId: 'provider/model-b',
      effort: 'max',
      prompt: 'headless effort',
      dataDir,
    });
    assert.equal(res.status, 'completed', res.error);
    assert.equal(res.model, 'provider/model-b');
    assert.equal(res.effort, 'max');
    assert.equal(res.effortWarning, undefined);

    const drops = readdirSync(path.join(dataDir, 'headless-runs')).filter((f) => f.endsWith('.json'));
    const firstDrop = drops.map((f) => JSON.parse(readFileSync(path.join(dataDir, 'headless-runs', f), 'utf8'))).find((d) => d.sessionId === res.localSessionId);
    assert.equal(firstDrop.effortConfigId, 'effort');
    assert.equal(firstDrop.effortValue, 'max');

    const sessionStore = createSessionStore(dataDir);
    sessionStore.ingestHeadlessRuns();
    const created = sessionStore.get(res.localSessionId);
    assert.equal(created.effortConfigId, 'effort');
    assert.equal(created.effortValue, 'max');

    const legacy = await runHeadlessTurn({ agentId: 'mock-codex', cwd: workDir, modelId: 'model-b[low]', prompt: 'legacy', dataDir });
    assert.equal(legacy.model, 'model-b');
    assert.equal(legacy.effort, 'low');
    assert.equal(legacy.modelWarning, undefined);

    const bad = await runHeadlessTurn({ agentId: 'mock-codex', cwd: workDir, effort: 'ultra', prompt: 'bad', dataDir });
    assert.match(bad.effortWarning || '', /"ultra" is not supported/);

    // Resume via session/load applies effort after the model too.
    const resumed = await runHeadlessTurn({
      agentId: 'mock-opencode',
      cwd: workDir,
      sessionId: res.sessionId,
      modelId: 'provider/model-a',
      effort: 'high',
      prompt: 'resume',
      dataDir,
    });
    assert.equal(resumed.model, 'provider/model-a');
    assert.equal(resumed.effort, 'high');
    sessionStore.ingestHeadlessRuns();
    assert.equal(sessionStore.get(res.localSessionId).effortValue, 'high', 'update branch refreshes effort');

    // Update branch: a later drop for the same local session keeps/refreshes effort.
    const again = await runHeadlessTurn({
      agentId: 'mock-opencode',
      cwd: workDir,
      sessionId: res.localSessionId,
      effort: 'low',
      prompt: 'again',
      dataDir,
    });
    assert.equal(again.model, 'provider/model-a');
    assert.equal(again.effort, 'low');
    sessionStore.ingestHeadlessRuns();
    assert.equal(sessionStore.get(res.localSessionId).effortValue, 'low');
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Side-pane UI state
// ---------------------------------------------------------------------------

async function loadUiModule(entry) {
  const { build } = await import('esbuild');
  const out = await build({ entryPoints: [path.resolve(entry)], bundle: true, format: 'esm', platform: 'node', write: false });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('reducer applies delegated session/updated + session/meta to the active tab and effort map; legacy model IDs normalize (#128)', async () => {
  const { reduceEventBatch } = await loadUiModule('src/ui/sessionEventReducer.ts');
  const { normalizeModelId } = await loadUiModule('src/ui/modelSpec.ts');
  const session = {
    sessionId: 's1',
    agentId: 'mock-opencode',
    cwd: '/workspace/acp-agy',
    conversationId: null,
    title: 't',
    modelId: 'provider/model-a',
    modeId: 'auto',
    effortConfigId: 'effort',
    effortValue: 'default',
    createdAt: 1,
    updatedAt: 1,
    usage: null,
  };
  const state = {
    sessions: [session],
    activeSession: session,
    transcript: [],
    agentCaps: {},
    sessionEffortMap: {},
    prefs: { agent: 'mock-opencode', mode: 'auto', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
    workspace: {
      cwd: '/workspace/acp-agy',
      workspacePaths: ['/workspace/acp-agy'],
      conversationId: null,
      pinned: false,
      autoSynced: false,
      hookCwd: null,
      recentWorkspaces: [],
      updatedAt: null,
    },
    workspaceCwd: '/workspace/acp-agy',
    deferredWorkspaceCwd: null,
    ephemeralCwd: null,
    composerInsert: { seq: 0, text: '' },
    drafts: {},
    queues: {},
    attention: {},
    errorBanner: null,
    crashAgentId: null,
    agents: [],
    isStreaming: false,
  };
  const effort = { configId: 'effort', name: 'Variant', currentValue: 'max', options: [{ id: 'default' }, { id: 'minimal' }, { id: 'max' }] };
  const { state: next } = reduceEventBatch(state, {
    events: [
      { seq: 1, type: 'session/updated', payload: { session: { ...session, modelId: 'provider/model-b', effortValue: 'max' } } },
      { seq: 2, type: 'session/meta', payload: { sessionId: 's1', agentId: 'mock-opencode', currentModelId: 'provider/model-b', effort } },
    ],
  });
  assert.equal(next.activeSession.modelId, 'provider/model-b');
  assert.equal(next.activeSession.effortValue, 'max');
  assert.equal(next.sessionEffortMap.s1.currentValue, 'max');

  assert.equal(normalizeModelId('model-a[low]', [{ id: 'model-a' }, { id: 'model-b' }]), 'model-a');
  assert.equal(normalizeModelId('model-a[low]', [{ id: 'model-a[low]' }]), 'model-a[low]');
  assert.equal(normalizeModelId('provider/model-b', [{ id: 'provider/model-b' }]), 'provider/model-b');
  assert.equal(normalizeModelId(null, []), null);
});

test('delegatePrompt targeting an existing cross-agent sessionId with effort only preserves that session model (#128)', async () => {
  const ctx = makeEnv();
  try {
    ctx.prefsStore.save({ agent: 'mock-claude', mode: 'auto', modelsByAgent: { 'mock-claude': 'mock-opus' } });
    const first = await ctx.hub.delegatePrompt({
      agent: 'mock-codex',
      model: 'model-b',
      effort: 'high',
      prompt: 'initial codex turn',
      waitSec: 5,
    });
    assert.equal(first.status, 'completed');
    assert.equal(first.model, 'model-b');
    assert.equal(first.effort, 'high');

    // Follow-up targets the Codex tab by sessionId with only `effort` (no `agent`, no `model`).
    // It must NOT clobber the Codex session with prefs.modelsByAgent['mock-claude'] ('mock-opus').
    const second = await ctx.hub.delegatePrompt({
      sessionId: first.sessionId,
      effort: 'low',
      prompt: 'follow-up with lower effort',
      waitSec: 5,
    });
    assert.equal(second.status, 'completed');
    assert.equal(second.model, 'model-b');
    assert.equal(second.modelWarning, undefined);
    assert.equal(second.effort, 'low');
    assert.equal(second.effortWarning, undefined);
    assert.equal(ctx.sessionStore.get(first.sessionId).modelId, 'model-b');
    assert.equal(ctx.sessionStore.get(first.sessionId).effortValue, 'low');
    assert.equal(ctx.prefsStore.load().modelsByAgent['mock-claude'], 'mock-opus');
  } finally {
    ctx.cleanup();
  }
});
