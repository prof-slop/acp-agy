import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createTurnStream } from '../src/server/turn-stream.mjs';
import { createSessionStore } from '../src/server/stores.mjs';

// #201: in-progress tool/plan/thought updates must use the debounced transcript
// flush; only terminal tool states (and turn end) persist synchronously.
function setup() {
  const syncWrites = [];
  const sessionStore = {
    appendItem(sessionId, item, opts = {}) {
      if (opts.flush !== false) syncWrites.push({ id: item.id, kind: item.kind, status: item.status ?? null });
      return item;
    },
    get: () => ({ sessionId: 's1', cwd: os.tmpdir(), acpSessionId: 'acp1', agentId: 'claude' }),
    update: () => null,
    flushTranscript: () => {},
  };
  const eventBus = { push: () => {} };
  const activeTurns = new Map();
  const turn = {
    sessionId: 's1',
    turnId: 'turn1',
    agentId: 'claude',
    idPrefix: 'p',
    seq: 1,
    startedAt: Date.now(),
    acceptingUpdates: true,
    thoughtText: '',
    thoughtClosed: false,
    currentThoughtId: null,
    currentAssistantId: null,
    currentAssistantText: '',
    currentPlanId: null,
    responseText: '',
    tools: new Map(),
    touchedFiles: new Map(),
  };
  activeTurns.set('s1', turn);
  const stream = createTurnStream({
    sessionStore,
    eventBus,
    agentMetaCache: new Map(),
    agentRateLimits: new Map(),
    codexHome: null,
    activeTurns,
    loadingSessions: new Set(),
    backgroundStreams: new Map(),
    sessionRuntime: new Map(),
  });
  const send = (update) => stream.handleSessionUpdate({ localSessionId: 's1', agentId: 'claude', update });
  return { send, syncWrites, turn };
}

test('#201 in-progress tool, plan and thought updates do not rewrite the transcript synchronously', () => {
  const { send, syncWrites, turn } = setup();
  send({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
  send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } });
  send({ sessionUpdate: 'plan', entries: [{ content: 'step one', status: 'pending' }] });
  send({ sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Read file', kind: 'read', status: 'pending' });
  send({ sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'in_progress', content: [{ type: 'text', text: 'partial' }] });
  send({ sessionUpdate: 'tool_call_update', toolCallId: 'tc1', content: [{ type: 'text', text: 'more output' }] });
  assert.deepEqual(syncWrites, []);
  clearTimeout(turn.stepTimer);
});

test('#201 terminal tool states still persist immediately', () => {
  const { send, syncWrites, turn } = setup();
  send({ sessionUpdate: 'tool_call', toolCallId: 'tc1', title: 'Run tests', kind: 'execute', status: 'in_progress' });
  send({ sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed' });
  send({ sessionUpdate: 'tool_call', toolCallId: 'tc2', title: 'Run lint', kind: 'execute', status: 'in_progress' });
  send({ sessionUpdate: 'tool_call_update', toolCallId: 'tc2', status: 'failed' });
  assert.deepEqual(
    syncWrites.map((w) => w.status),
    ['completed', 'failed'],
  );
  clearTimeout(turn.stepTimer);
});

test('#201 transcripts are written as compact JSON', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-201-'));
  try {
    const sessions = createSessionStore(dir);
    const s = sessions.create({ agentId: 'claude', cwd: dir });
    sessions.appendItem(s.sessionId, { id: 'u1', kind: 'user', text: 'hello' });
    const file = path.join(dir, 'transcripts', `${s.sessionId}.json`);
    const raw = readFileSync(file, 'utf8');
    assert.equal(raw.includes('\n  '), false, 'transcript JSON should not be indented');
    assert.equal(JSON.parse(raw).items[0].text, 'hello');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
