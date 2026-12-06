import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';

// Scripted ACP connection for the #75 plan tests.
// `planUpdates` are pushed while the turn is active; `planOnLoad` is replayed
// during `session/load` (the historical window that must stay suppressed);
// `emitRef` pushes updates after the turn resolved (post-turn background path).
function makeScriptedAgent({ planUpdates = [], planOnLoad = null } = {}) {
  const emitRef = { current: null };
  let seq = 1;
  const meta = () => ({
    currentModeId: 'default',
    currentModelId: 'mock-sonnet',
    modes: [{ id: 'default', name: 'Ask' }],
    models: [{ id: 'mock-sonnet', name: 'Mock Sonnet' }],
    configOptions: [],
  });
  const factory = (opts) => {
    const acpToLocal = new Map();
    const push = (acpSessionId, update) =>
      opts.onSessionUpdate({
        acpSessionId,
        localSessionId: acpToLocal.get(acpSessionId),
        agentId: opts.agent.id,
        update,
      });
    const connection = {
      sessionMeta: new Map(),
      acpToLocalSession: acpToLocal,
      getStatus: () => ({ agentId: opts.agent.id, state: 'ready', pid: 4321, lastError: null }),
      getCapabilities: () => ({ loadSession: true, sessionCapabilities: {} }),
      ensureStarted: async () => ({ agentInfo: { name: 'Mock' }, agentCapabilities: { loadSession: true } }),
      createSession: async ({ localSessionId } = {}) => {
        const acpSessionId = `acp_${seq++}`;
        if (localSessionId) acpToLocal.set(acpSessionId, localSessionId);
        connection.sessionMeta.set(acpSessionId, meta());
        return { acpSessionId, ...meta() };
      },
      loadSession: async ({ acpSessionId, localSessionId } = {}) => {
        if (localSessionId) acpToLocal.set(acpSessionId, localSessionId);
        connection.sessionMeta.set(acpSessionId, meta());
        if (planOnLoad) push(acpSessionId, { sessionUpdate: 'plan', entries: planOnLoad });
        return { acpSessionId, ...meta() };
      },
      setMode: async () => ({ ok: true }),
      setModel: async () => ({ ok: true }),
      sendPrompt: async ({ acpSessionId }) => {
        emitRef.current = (update) => push(acpSessionId, update);
        push(acpSessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working on it' } });
        for (const entries of planUpdates) {
          push(acpSessionId, { sessionUpdate: 'plan', entries });
        }
        return { stopReason: 'end_turn' };
      },
      close: () => {},
    };
    return connection;
  };
  return { factory, emitRef };
}

function makeEnv(options = {}) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-plan-'));
  const repo = path.join(dataDir, 'repo');
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const scripted = makeScriptedAgent(options);
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory: scripted.factory,
  });
  return {
    dataDir,
    repo,
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    hub,
    emitRef: scripted.emitRef,
    connectionFactory: scripted.factory,
  };
}

async function bundleCjs(contents) {
  const { build } = await import('esbuild');
  const out = await build({
    stdin: { contents, resolveDir: path.resolve('src/ui'), loader: 'tsx' },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    write: false,
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  return mod.exports;
}

test('plan updates persist one live checklist item and emit session/item (#75)', async () => {
  const env = makeEnv({
    planUpdates: [[{ content: 'Read the failing test', priority: 'high', status: 'completed' }]],
  });
  const { hub, eventBus, sessionStore } = env;
  try {
    const seqBefore = eventBus.getSeq();
    const res = await hub.delegatePrompt({ prompt: 'plan this', waitSec: 5 });
    assert.equal(res.status, 'completed');

    const plans = sessionStore.readTranscript(res.sessionId).filter((item) => item.kind === 'plan');
    assert.equal(plans.length, 1, 'a plan update must persist exactly one checklist item');
    assert.deepEqual(plans[0].entries, [
      { content: 'Read the failing test', priority: 'high', status: 'completed' },
    ]);
    assert.ok(plans[0].id, 'a plan item needs a stable id so later updates replace it');
    assert.equal(plans[0].turnId, res.turnId ?? plans[0].turnId);

    const events = (await hub.poll({ afterSeq: seqBefore, timeoutMs: 60, viewId: 'plan' })).events;
    const planEvents = events.filter((e) => e.type === 'session/item' && e.payload?.item?.kind === 'plan');
    assert.equal(planEvents.length, 1, 'a plan update must emit one session/item event');
    assert.equal(planEvents[0].payload.sessionId, res.sessionId);
    assert.equal(planEvents[0].payload.item.id, plans[0].id);
    assert.deepEqual(planEvents[0].payload.item.entries, plans[0].entries);
  } finally {
    await hub.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('repeated plan updates replace the card in place instead of stacking (#75)', async () => {
  const env = makeEnv({
    planUpdates: [
      [{ content: 'Step one', priority: 'high', status: 'pending' }],
      [
        { content: 'Step one', priority: 'high', status: 'completed' },
        { content: 'Step two', priority: 'medium', status: 'in_progress' },
      ],
    ],
  });
  const { hub, eventBus, sessionStore } = env;
  try {
    const seqBefore = eventBus.getSeq();
    const res = await hub.delegatePrompt({ prompt: 'plan twice', waitSec: 5 });
    assert.equal(res.status, 'completed');

    const plans = sessionStore.readTranscript(res.sessionId).filter((item) => item.kind === 'plan');
    assert.equal(plans.length, 1, 'plan updates must not append duplicate checklist cards');
    assert.equal(plans[0].entries.length, 2, 'the latest plan snapshot wins');
    assert.equal(plans[0].entries[0].status, 'completed');
    assert.equal(plans[0].entries[1].status, 'in_progress');

    const events = (await hub.poll({ afterSeq: seqBefore, timeoutMs: 60, viewId: 'plan' })).events;
    const planEvents = events.filter((e) => e.type === 'session/item' && e.payload?.item?.kind === 'plan');
    assert.equal(planEvents.length, 2, 'both plan snapshots must reach the UI');
    assert.equal(
      planEvents[0].payload.item.id,
      planEvents[1].payload.item.id,
      'every plan update of a turn must reuse the same item id',
    );
  } finally {
    await hub.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('malformed plan entries are dropped and empty plans are ignored (#75)', async () => {
  const env = makeEnv({
    planUpdates: [
      [null, 'not an object', { content: '   ' }, { status: 'pending' }],
      [
        { content: 'Valid step', priority: 'bogus', status: 'weird' },
        { content: 'Second step', priority: 'low', status: 'in_progress' },
      ],
    ],
  });
  const { hub, sessionStore } = env;
  try {
    const res = await hub.delegatePrompt({ prompt: 'broken plan', waitSec: 5 });
    assert.equal(res.status, 'completed');

    const plans = sessionStore.readTranscript(res.sessionId).filter((item) => item.kind === 'plan');
    assert.equal(plans.length, 1, 'a plan without usable entries must not create a card');
    assert.deepEqual(plans[0].entries, [
      { content: 'Valid step', priority: 'medium', status: 'pending' },
      { content: 'Second step', priority: 'low', status: 'in_progress' },
    ]);
  } finally {
    await hub.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('a plan replayed during session/load never reaches the transcript (#75)', async () => {
  const env = makeEnv({
    planOnLoad: [{ content: 'Historical step', priority: 'low', status: 'pending' }],
  });
  const { hub, sessionStore } = env;
  let hub2 = null;
  try {
    const first = await hub.delegatePrompt({ prompt: 'first turn', waitSec: 5 });
    assert.equal(first.status, 'completed');
    await hub.close();

    // A fresh hub resumes the session through `session/load`; the replayed plan
    // is historical and must stay suppressed.
    hub2 = createAcpHub({
      prefsStore: env.prefsStore,
      workspaceStore: env.workspaceStore,
      sessionStore: env.sessionStore,
      agentRegistry: env.agentRegistry,
      eventBus: env.eventBus,
      connectionFactory: env.connectionFactory,
    });
    await hub2.openSession(first.sessionId, { focus: true });
    await new Promise((r) => setTimeout(r, 30));

    const plans = sessionStore.readTranscript(first.sessionId).filter((item) => item.kind === 'plan');
    assert.equal(plans.length, 0, 'a plan replayed while session/load is in flight must be ignored');
  } finally {
    if (hub2) await hub2.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('post-turn plan updates are recorded for bound sessions (#75)', async () => {
  const env = makeEnv();
  const { hub, sessionStore, emitRef } = env;
  try {
    const res = await hub.delegatePrompt({ prompt: 'go', waitSec: 5 });
    assert.equal(res.status, 'completed');
    assert.ok(emitRef.current, 'sendPrompt should expose a session/update emitter');

    emitRef.current({
      sessionUpdate: 'plan',
      entries: [{ content: 'Background step', priority: 'medium', status: 'in_progress' }],
    });

    const plans = sessionStore.readTranscript(res.sessionId).filter((item) => item.kind === 'plan');
    assert.equal(plans.length, 1, 'a post-turn plan must still reach the transcript');
    assert.equal(plans[0].entries[0].content, 'Background step');
    assert.equal(plans[0].turnId, null, 'a background plan has no turn');
  } finally {
    await hub.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('PlanRow renders a checklist header and one row per status (#75)', async () => {
  const { renderPlan, renderTranscript } = await bundleCjs(
    `import { createElement } from 'react';
     import { renderToStaticMarkup } from 'react-dom/server';
     import { PlanRow, Transcript } from './components/Transcript';
     export const renderPlan = (item) => renderToStaticMarkup(createElement(PlanRow, { item }));
     export const renderTranscript = (items) => renderToStaticMarkup(createElement(Transcript, { items, activeAgentName: 'Mock Agent' }));`,
  );

  const html = renderPlan({
    id: 'plan_1',
    turnId: 't1',
    kind: 'plan',
    entries: [
      { content: 'Read the failing test', priority: 'high', status: 'completed' },
      { content: 'Fix the guard', priority: 'high', status: 'in_progress' },
      { content: 'Ship it', priority: 'medium', status: 'pending' },
    ],
  });

  assert.match(html, /class="plan-card"/);
  assert.match(html, /class="plan-title">Plan</);
  assert.match(html, /class="plan-count">1\/3</, 'the header shows completed/total');
  assert.match(html, /data-plan-completed="1"/);
  assert.match(html, /data-plan-total="3"/);

  assert.match(html, /class="plan-step plan-step--completed" data-status="completed"/);
  assert.match(html, /class="plan-step plan-step--in_progress" data-status="in_progress"/);
  assert.match(html, /class="plan-step plan-step--pending" data-status="pending"/);
  assert.match(html, /class="plan-marker plan-marker--completed"/);
  assert.match(html, /class="plan-marker plan-marker--in_progress"/);
  assert.match(html, /class="plan-marker plan-marker--pending"/);
  assert.match(html, /Read the failing test/);
  assert.match(html, /Fix the guard/);
  assert.match(html, /Ship it/);

  // The transcript renders the plan card in place.
  const inTranscript = renderTranscript([
    { id: 'u1', turnId: 't1', kind: 'user', text: 'hi' },
    { id: 'p1', turnId: 't1', kind: 'plan', entries: [{ content: 'Only step', priority: 'high', status: 'pending' }] },
  ]);
  assert.match(inTranscript, /class="plan-card"/);
  assert.match(inTranscript, /class="plan-count">0\/1</);
});

test('plan card styles use neutral semantic tokens and stay reduced-motion safe (#75)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

  const cardRule = css.match(/\.plan-card \{[^}]*\}/)?.[0] || '';
  assert.ok(cardRule, '.plan-card rule must exist');
  assert.match(cardRule, /background: var\(--surface-subtle\);/, 'card must use the neutral elevated surface');
  assert.match(cardRule, /border: 1px solid var\(--border-card\);/, 'card must use the neutral card border');

  const titleRule = css.match(/\.plan-title \{[^}]*\}/)?.[0] || '';
  assert.match(titleRule, /color: var\(--fg-2\);/);

  const countRule = css.match(/\.plan-count \{[^}]*\}/)?.[0] || '';
  assert.match(countRule, /color: var\(--fg-3\);/);

  const completedRule = css.match(/\.plan-marker--completed \{[^}]*\}/)?.[0] || '';
  assert.match(completedRule, /background: var\(--success\);/, 'completed steps need a clear filled marker');

  const inProgressRule = css.match(/\.plan-marker--in_progress \{[^}]*\}/)?.[0] || '';
  assert.match(inProgressRule, /animation:/, 'the running step pulses while the plan is live');

  const reduced = css.match(/@media \(prefers-reduced-motion: reduce\) \{\s*\.plan-marker--in_progress \{[^}]*\}/)?.[0] || '';
  assert.ok(reduced, 'the plan pulse must be disabled under prefers-reduced-motion');
  assert.match(reduced, /animation: none;/);

  // The plan card must not reach for bright brand chrome.
  const planRules = css.match(/\.plan-[^{]*\{[^}]*\}/g) || [];
  assert.ok(planRules.length >= 6, 'plan rules must exist');
  for (const rule of planRules) {
    assert.ok(!rule.includes('var(--accent)'), `plan rule must not use --accent: ${rule}`);
    assert.ok(!rule.includes('var(--warning'), `plan rule must not use warning tokens: ${rule}`);
  }
});

test('plan card markup is memoized like the other transcript rows (#75)', () => {
  const src = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');
  assert.match(src, /const PlanRow = memo\(/, 'PlanRow must be wrapped in React.memo');
  assert.match(src, /item\.kind === 'plan'/, 'the transcript must render the plan card');
});
