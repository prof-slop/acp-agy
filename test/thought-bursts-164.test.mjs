import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';

// #164: opencode/DeepSeek streams short reasoning bursts between tool calls. A
// progress update for a tool that is already on screen must not split the
// thought that is streaming below it into a second card.
function makeConnectionFactory(script) {
  let seq = 1;
  const meta = () => ({
    currentModeId: 'default',
    currentModelId: 'mock-sonnet',
    modes: [{ id: 'default', name: 'Ask' }],
    models: [{ id: 'mock-sonnet', name: 'Mock Sonnet' }],
    configOptions: [],
  });
  return (opts) => {
    const acpToLocal = new Map();
    const connection = {
      sessionMeta: new Map(),
      acpToLocalSession: acpToLocal,
      getStatus: () => ({ agentId: opts.agent.id, state: 'ready', pid: 1234, lastError: null }),
      getCapabilities: () => ({ loadSession: true, sessionCapabilities: {} }),
      ensureStarted: async () => ({ agentInfo: { name: 'Mock' }, agentCapabilities: { loadSession: true } }),
      createSession: async ({ localSessionId } = {}) => {
        const acpSessionId = `acp_${seq++}`;
        if (localSessionId) acpToLocal.set(acpSessionId, localSessionId);
        connection.sessionMeta.set(acpSessionId, meta());
        return { acpSessionId, ...meta() };
      },
      setMode: async () => ({ ok: true }),
      setModel: async () => ({ ok: true }),
      sendPrompt: async ({ acpSessionId }) => {
        const localSessionId = acpToLocal.get(acpSessionId);
        for (const update of script) {
          opts.onSessionUpdate({ acpSessionId, localSessionId, agentId: opts.agent.id, update });
        }
        return { stopReason: 'end_turn' };
      },
      close: () => {},
    };
    return connection;
  };
}

function makeEnv(script) {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-thought-164-'));
  const repo = path.join(dataDir, 'repo');
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({ agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: ['noop'] }] }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus: createEventBus(),
    connectionFactory: makeConnectionFactory(script),
  });
  return { dataDir, hub, sessionStore };
}

const thought = (text) => ({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } });

test('a progress update for a known tool does not split the streaming thought (#164)', async () => {
  const env = makeEnv([
    thought('Three files.'),
    { sessionUpdate: 'tool_call', toolCallId: 'tc_1', title: 'read', kind: 'read', status: 'in_progress' },
    thought('Reading them '),
    { sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', status: 'completed' },
    thought('all at once.'),
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } },
  ]);
  try {
    const res = await env.hub.delegatePrompt({ prompt: 'look around', waitSec: 5 });
    assert.equal(res.status, 'completed');
    const items = env.sessionStore.readTranscript(res.sessionId).filter((i) => i.kind !== 'user');
    assert.deepEqual(
      items.map((i) => i.kind),
      ['thought', 'tool', 'thought', 'assistant'],
      'only the new tool_call splits the thought; its later progress update does not',
    );
    const thoughts = items.filter((i) => i.kind === 'thought');
    assert.equal(thoughts[0].text, 'Three files.');
    assert.equal(thoughts[1].text, 'Reading them all at once.');
    assert.ok(thoughts.every((t) => t.streaming === false), 'every thought is closed at the end of the turn');
  } finally {
    await env.hub.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

test('an update for an unknown tool still closes the open thought (#164)', async () => {
  const env = makeEnv([
    thought('Before.'),
    { sessionUpdate: 'tool_call_update', toolCallId: 'tc_new', title: 'read', kind: 'read', status: 'completed' },
    thought('After.'),
  ]);
  try {
    const res = await env.hub.delegatePrompt({ prompt: 'look around', waitSec: 5 });
    const kinds = env.sessionStore.readTranscript(res.sessionId).filter((i) => i.kind !== 'user').map((i) => i.kind);
    assert.deepEqual(kinds, ['thought', 'tool', 'thought']);
  } finally {
    await env.hub.close();
    rmSync(env.dataDir, { recursive: true, force: true });
  }
});

// UI half of #164. ThoughtRow's live viewport pins scroll with rAF; run it synchronously.
globalThis.requestAnimationFrame ??= (fn) => { fn(); return 0; };
globalThis.cancelAnimationFrame ??= () => {};

const hasClass = (name) => (n) => String(n.props?.className || '').split(/\s+/).includes(name);
const LONG = 'First I will map the request onto the transcript pipeline.\n\nThen I will weigh a small patch against a broader refactor before replying.';

test('a finished thought stays open while its turn runs, then folds away when the turn ends (#164)', async () => {
  const { mountTranscriptExportHarness } = await import('./helpers/transcript-harness.mjs');
  const h = await mountTranscriptExportHarness('ThoughtRow');
  try {
    const el = { scrollTop: 0, scrollHeight: 20, clientHeight: 82 };
    let tree = h.render({ item: { id: 't1', kind: 'thought', text: LONG, streaming: true, durationMs: 500 }, settled: false }, el);
    assert.equal(h.findAll(tree, hasClass('thought-viewport')).length, 1, 'open while streaming');
    tree = h.render({ item: { id: 't1', kind: 'thought', text: LONG, streaming: false, durationMs: 4000 }, settled: false }, el);
    assert.equal(h.findAll(tree, hasClass('thought-viewport')).length, 1, '#131: no height jump while the turn is still running');
    tree = h.render({ item: { id: 't1', kind: 'thought', text: LONG, streaming: false, durationMs: 4000 }, settled: true }, el);
    assert.equal(h.findAll(tree, hasClass('thought-viewport')).length, 0, 'folded away once the turn ends');
    assert.match(h.textOf(tree), /Thought for 4s/);
  } finally {
    h.cleanup();
  }
});

test('a thought the user expanded stays open after it finishes (#164)', async () => {
  const { mountTranscriptExportHarness } = await import('./helpers/transcript-harness.mjs');
  const h = await mountTranscriptExportHarness('ThoughtRow');
  try {
    const el = { scrollTop: 0, scrollHeight: 300, clientHeight: 82 };
    let tree = h.render({ item: { id: 't2', kind: 'thought', text: LONG, streaming: true, durationMs: 500 } }, el);
    h.findAll(tree, hasClass('thought-expand-btn'))[0].props.onClick({ stopPropagation() {} });
    tree = h.render({ item: { id: 't2', kind: 'thought', text: LONG, streaming: false, durationMs: 4000 }, settled: true }, el);
    assert.equal(h.findAll(tree, hasClass('thought-viewport')).length, 1, 'user choice wins');
  } finally {
    h.cleanup();
  }
});

test('a short finished thought renders as one quiet line without a fake duration (#164)', async () => {
  const { mountTranscriptExportHarness } = await import('./helpers/transcript-harness.mjs');
  const h = await mountTranscriptExportHarness('ThoughtRow');
  try {
    const tree = h.render({ item: { id: 't3', kind: 'thought', text: 'Three files. **Read** them all.\n', streaming: false, durationMs: 0 } });
    assert.equal(h.findAll(tree, hasClass('thought-brief')).length, 1);
    assert.equal(h.findAll(tree, hasClass('thought-card')).length, 0);
    const text = h.textOf(tree);
    assert.match(text, /Three files\. Read them all\./);
    assert.doesNotMatch(text, /Thought for/);
  } finally {
    h.cleanup();
  }
});

test('a short thought is one line while streaming too, so finishing it keeps the height (#164)', async () => {
  const { mountTranscriptExportHarness } = await import('./helpers/transcript-harness.mjs');
  const h = await mountTranscriptExportHarness('ThoughtRow');
  try {
    let tree = h.render({ item: { id: 't4', kind: 'thought', text: 'Three files.', streaming: true, durationMs: 100 }, settled: false });
    assert.equal(h.findAll(tree, hasClass('thought-card')).length, 0);
    const line = h.findAll(tree, hasClass('thought-brief'))[0];
    assert.ok(line && line.props.className.includes('streaming'), 'streaming one-liner shows as a live quiet line');
    tree = h.render({ item: { id: 't4', kind: 'thought', text: LONG, streaming: true, durationMs: 900 }, settled: false });
    assert.equal(h.findAll(tree, hasClass('thought-viewport')).length, 1, 'grows into the live card once it needs more than one line');
  } finally {
    h.cleanup();
  }
});
