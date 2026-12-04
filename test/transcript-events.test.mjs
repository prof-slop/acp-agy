import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

async function loadTranscriptEventsModule() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/transcriptEvents.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('applyTranscriptEvents coalesces deltas and items in one pass without mutating prev (#34)', async () => {
  const { applyTranscriptEvents } = await loadTranscriptEventsModule();

  const existingAssistant = {
    id: 'asst_1',
    turnId: 'turn_1',
    kind: 'assistant',
    agentId: 'claude',
    text: 'Hello',
    streaming: true,
  };
  const prev = [
    { id: 'user_1', turnId: 'turn_1', kind: 'user', text: 'Hi' },
    existingAssistant,
  ];

  const events = [
    // New thought created and appended via multiple deltas
    {
      type: 'session/delta',
      payload: {
        sessionId: 'sess_1',
        id: 'thought_1',
        turnId: 'turn_2',
        kind: 'thought',
        delta: 'Think ',
        durationMs: 10,
        streaming: true,
      },
    },
    {
      type: 'session/delta',
      payload: {
        sessionId: 'sess_1',
        id: 'thought_1',
        turnId: 'turn_2',
        kind: 'thought',
        delta: 'more',
        durationMs: 25,
        streaming: true,
      },
    },
    // Other session events must be ignored
    {
      type: 'session/delta',
      payload: {
        sessionId: 'sess_other',
        id: 'asst_other',
        turnId: 'turn_x',
        kind: 'assistant',
        delta: 'Should not appear',
        streaming: true,
      },
    },
    {
      type: 'session/item',
      payload: {
        sessionId: 'sess_other',
        item: { id: 'tool_other', kind: 'tool', title: 'Other tool', status: 'completed' },
      },
    },
    // Existing assistant receives two deltas then is finalized by session/item
    {
      type: 'session/delta',
      payload: {
        sessionId: 'sess_1',
        id: 'asst_1',
        turnId: 'turn_1',
        kind: 'assistant',
        agentId: 'claude',
        delta: ' world',
        streaming: true,
      },
    },
    {
      type: 'session/delta',
      payload: {
        sessionId: 'sess_1',
        id: 'asst_1',
        turnId: 'turn_1',
        kind: 'assistant',
        agentId: 'claude',
        delta: '!',
        streaming: false,
      },
    },
    // New tool item inserted then updated via session/item
    {
      type: 'session/item',
      payload: {
        sessionId: 'sess_1',
        item: { id: 'tool_1', turnId: 'turn_2', kind: 'tool', title: 'Read', status: 'in_progress' },
      },
    },
    {
      type: 'session/item',
      payload: {
        sessionId: 'sess_1',
        item: { id: 'tool_1', turnId: 'turn_2', kind: 'tool', title: 'Read', status: 'completed', output: 'ok' },
      },
    },
    // Non-transcript event in batch is safely skipped
    {
      type: 'session/updated',
      payload: { session: { sessionId: 'sess_1', title: 'Updated' } },
    },
  ];

  const next = applyTranscriptEvents(prev, events, 'sess_1');
  assert.notEqual(next, prev);
  // Original prev and its item must remain unmutated
  assert.equal(prev.length, 2);
  assert.equal(existingAssistant.text, 'Hello');

  assert.equal(next.length, 4);
  assert.equal(next[0], prev[0], 'untouched items preserve identity for React.memo');
  assert.deepEqual(next[1], {
    id: 'asst_1',
    turnId: 'turn_1',
    kind: 'assistant',
    agentId: 'claude',
    text: 'Hello world!',
    streaming: false,
  });
  assert.deepEqual(next[2], {
    id: 'thought_1',
    turnId: 'turn_2',
    kind: 'thought',
    agentId: undefined,
    text: 'Think more',
    durationMs: 25,
    streaming: true,
  });
  assert.deepEqual(next[3], {
    id: 'tool_1',
    turnId: 'turn_2',
    kind: 'tool',
    title: 'Read',
    status: 'completed',
    output: 'ok',
  });
});

test('applyTranscriptEvents returns identical prev reference when no matching transcript events exist (#34)', async () => {
  const { applyTranscriptEvents } = await loadTranscriptEventsModule();
  const prev = [{ id: 'u1', kind: 'user', text: 'hi' }];

  assert.equal(applyTranscriptEvents(prev, [], 'sess_1'), prev);
  assert.equal(
    applyTranscriptEvents(prev, [{ type: 'session/delta', payload: { sessionId: 'sess_1', id: 'a1', delta: 'x' } }], null),
    prev,
  );
  assert.equal(
    applyTranscriptEvents(
      prev,
      [
        { type: 'session/delta', payload: { sessionId: 'other', id: 'a1', delta: 'x' } },
        { type: 'session/item', payload: { sessionId: 'other', item: { id: 't1', kind: 'tool' } } },
        { type: 'session/updated', payload: { session: { sessionId: 'sess_1' } } },
      ],
      'sess_1',
    ),
    prev,
  );
});

test('App.tsx coalesces batched transcript updates via applyTranscriptEvents outside the event loop (#34)', () => {
  const appSrc = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(appSrc, /import\s*\{\s*applyTranscriptEvents\s*\}\s*from\s*'\.\/transcriptEvents'/);
  assert.match(appSrc, /applyTranscriptEvents\(prev,\s*events,\s*activeSessionRef\.current\?\.sessionId\s*\|\|\s*null\)/);
  const loopBody = appSrc.slice(
    appSrc.indexOf('for (const evt of events)'),
    appSrc.indexOf('return false;', appSrc.indexOf('for (const evt of events)')),
  );
  const setTranscriptMatches = loopBody.match(/setTranscript\(/g) || [];
  assert.equal(setTranscriptMatches.length, 1, 'setTranscript should be called at most once after the event loop');
  assert.ok(
    loopBody.indexOf("evt.type === 'session/created'") < loopBody.indexOf('setTranscript('),
    'session/created must update activeSessionRef before setTranscript runs',
  );
});
