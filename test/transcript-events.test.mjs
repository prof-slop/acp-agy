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

test('sessionEventReducer coalesces batched transcript updates via applyTranscriptEvents in one pass (#34, #80)', () => {
  const appSrc = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  const reducerSrc = readFileSync(path.resolve('src/ui/sessionEventReducer.ts'), 'utf8');
  // App consumes the pure reducer; the reducer owns transcript coalescing.
  assert.match(appSrc, /import\s*\{\s*reduceEventBatch\s*\}\s*from\s*'\.\/sessionEventReducer'/);
  assert.match(reducerSrc, /import\s*\{\s*applyTranscriptEvents\s*\}\s*from\s*'\.\/transcriptEvents'/);
  // #125: folds into st.transcript so a same-batch workspace/changed clear is not undone.
  assert.match(reducerSrc, /applyTranscriptEvents\(st\.transcript,\s*events,\s*st\.activeSession\?\.sessionId\s*\|\|\s*null\)/);
  assert.equal(
    (reducerSrc.match(/applyTranscriptEvents\(/g) || []).length,
    1,
    'the reducer must apply the whole batch in a single transcript pass',
  );
  // App applies the reducer's transcript exactly once, after the batch is reduced.
  const batchStart = appSrc.indexOf('const applyEventBatch');
  const batchBody = appSrc.slice(batchStart, appSrc.indexOf('// Live event stream:', batchStart));
  assert.ok(batchBody, 'applyEventBatch body must exist');
  assert.equal(
    (batchBody.match(/setTranscript\(/g) || []).length,
    1,
    'setTranscript should be called at most once per batch, after reduction',
  );
  assert.ok(
    batchBody.indexOf('reduceEventBatch(') < batchBody.indexOf('setTranscript('),
    'the batch must be reduced before the transcript is applied',
  );
});

test('streaming assistant deltas carry the turn model so the label never flips (#135)', async () => {
  const { applyTranscriptEvents } = await loadTranscriptEventsModule();
  const events = [
    { type: 'session/delta', payload: { sessionId: 's1', id: 'a1', turnId: 't1', kind: 'assistant', agentId: 'mock', modelId: 'mock-sonnet', delta: 'chunk-0 ', streaming: true } },
    { type: 'session/delta', payload: { sessionId: 's1', id: 'a1', turnId: 't1', kind: 'assistant', agentId: 'mock', modelId: 'mock-sonnet', delta: 'chunk-1', streaming: true } },
  ];
  const next = applyTranscriptEvents([], events, 's1');
  assert.equal(next.length, 1);
  assert.equal(next[0].modelId, 'mock-sonnet', 'a streaming reply knows its model before the turn ends');
  assert.equal(next[0].text, 'chunk-0 chunk-1');
});
