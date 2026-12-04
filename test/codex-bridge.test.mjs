import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CodexBridge } from '../codex-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, 'mock-app-server.mjs');

function makeBridge() {
  return new CodexBridge({
    codexBin: process.execPath,
    spawnArgs: [MOCK_SERVER],
  });
}

test('test_handshake_and_request_correlation', async () => {
  const bridge = makeBridge();
  try {
    const { appServerInfo } = await bridge.ensureStarted();
    assert.equal(appServerInfo.userAgent, 'mock-codex/0.172.0');

    const [models, threads] = await Promise.all([
      bridge.request('model/list', {}),
      bridge.request('thread/list', {}),
    ]);
    assert.equal(models.data[0].id, 'gpt-5.4');
    assert.equal(models.sawInitializedNotif, true);
    assert.equal(threads.data[0].id, 'thr_1');
  } finally {
    bridge.close();
  }
});

test('test_chunked_streaming_and_non_json_noise', async () => {
  const bridge = makeBridge();
  try {
    await bridge.ensureStarted();
    const startSeq = bridge.getStatus().seq;

    const pollPromise = bridge.poll(startSeq, 3000);
    await bridge.request('turn/start', {
      threadId: 'thr_1',
      input: [{ type: 'text', text: '__CHUNK_NOISE__', text_elements: [] }],
    });

    const collected = [];
    let cursor = startSeq;
    const first = await pollPromise;
    collected.push(...first.events);
    cursor = first.seq;

    while (collected.filter((e) => e.method === 'item/agentMessage/delta').length < 2) {
      const next = await bridge.poll(cursor, 2000);
      collected.push(...next.events);
      cursor = next.seq;
    }

    const deltas = collected
      .filter((e) => e.method === 'item/agentMessage/delta')
      .map((e) => e.params.delta);
    assert.deepEqual(deltas, ['Hel', 'lo!']);
  } finally {
    bridge.close();
  }
});

test('test_approval_queue_and_duplicate_reply', async () => {
  const bridge = makeBridge();
  try {
    await bridge.ensureStarted();
    const startSeq = bridge.getStatus().seq;

    await bridge.request('turn/start', {
      threadId: 'thr_1',
      input: [{ type: 'text', text: '__APPROVAL__', text_elements: [] }],
    });

    const polled = await bridge.poll(startSeq, 3000);
    assert.equal(polled.pendingApprovals.length, 1);
    const approval = polled.pendingApprovals[0];
    assert.equal(approval.method, 'item/commandExecution/requestApproval');
    assert.equal(approval.params.command, 'npm test');

    const okRes = bridge.respondApproval(approval.approvalId, 'accept');
    assert.equal(okRes.ok, true);

    const dupRes = bridge.respondApproval(approval.approvalId, 'decline');
    assert.equal(dupRes.ok, false);
    assert.match(dupRes.error || '', /not found|already/i);

    let cursor = polled.seq;
    let echoEvent = null;
    for (let i = 0; i < 5 && !echoEvent; i++) {
      const next = await bridge.poll(cursor, 2000);
      cursor = next.seq;
      echoEvent = next.events.find((e) => e.method === 'test/approvalEcho');
    }
    assert.ok(echoEvent, 'Expected mock server to receive approval reply');
    assert.deepEqual(echoEvent.params.reply.result, { decision: 'accept' });
  } finally {
    bridge.close();
  }
});

test('test_unsupported_server_request_does_not_hang', async () => {
  const bridge = makeBridge();
  try {
    await bridge.ensureStarted();
    const startSeq = bridge.getStatus().seq;

    await bridge.request('turn/start', {
      threadId: 'thr_1',
      input: [{ type: 'text', text: '__UNSUPPORTED_REQ__', text_elements: [] }],
    });

    let cursor = startSeq;
    let echoEvent = null;
    for (let i = 0; i < 5 && !echoEvent; i++) {
      const next = await bridge.poll(cursor, 2000);
      cursor = next.seq;
      echoEvent = next.events.find((e) => e.method === 'test/unsupportedEcho');
    }
    assert.ok(echoEvent, 'Expected bridge to reject unsupported server request promptly');
    assert.equal(echoEvent.params.reply.error.code, -32601);
  } finally {
    bridge.close();
  }
});

test('test_child_crash_wakes_poll_and_recovers', async () => {
  const bridge = makeBridge();
  try {
    await bridge.ensureStarted();
    const startSeq = bridge.getStatus().seq;
    const pollPromise = bridge.poll(startSeq, 5000);

    await assert.rejects(
      () =>
        bridge.request('turn/start', {
          threadId: 'thr_1',
          input: [{ type: 'text', text: '__CRASH__', text_elements: [] }],
        }),
      /exit|closed|crash/i,
    );

    const woken = await pollPromise;
    assert.ok(
      woken.events.some((e) => e.method === 'bridge/status' && e.params.state === 'error'),
      'Expected poll to wake with bridge/status error event',
    );

    // Subsequent request must auto-restart and succeed cleanly
    const models = await bridge.request('model/list', {});
    assert.equal(models.data[0].id, 'gpt-5.4');
  } finally {
    bridge.close();
  }
});

test('test_missing_binary_does_not_crash_on_stdin_error', async () => {
  const bridge = new CodexBridge({
    codexBin: '/nonexistent/codex-binary-does-not-exist',
    spawnArgs: [],
  });
  try {
    await assert.rejects(() => bridge.ensureStarted(), /ENOENT|exited|spawn/i);
    assert.equal(bridge.getStatus().state, 'error');
  } finally {
    bridge.close();
  }
});

test('test_server_request_resolved_clears_pending_approval', async () => {
  const bridge = makeBridge();
  try {
    await bridge.ensureStarted();
    const startSeq = bridge.getStatus().seq;
    await bridge.request('turn/start', {
      threadId: 'thr_1',
      input: [{ type: 'text', text: '__APPROVAL_RESOLVED_BY_SERVER__', text_elements: [] }],
    });

    let cursor = startSeq;
    let sawResolved = false;
    for (let i = 0; i < 6 && !sawResolved; i++) {
      const res = await bridge.poll(cursor, 1000);
      cursor = res.seq;
      if (res.events.some((e) => e.method === 'serverRequest/resolved')) {
        sawResolved = true;
        assert.equal(res.pendingApprovals.length, 0);
      }
    }
    assert.equal(sawResolved, true, 'Expected serverRequest/resolved event');
    assert.equal(bridge.getStatus().pendingApprovals.length, 0);
  } finally {
    bridge.close();
  }
});

test('test_initialize_timeout_kills_hung_child', async () => {
  const bridge = new CodexBridge({
    codexBin: process.execPath,
    spawnArgs: [MOCK_SERVER],
    spawnEnv: { ...process.env, MOCK_MODE: 'hang-init' },
    initTimeoutMs: 150,
  });
  try {
    await assert.rejects(() => bridge.ensureStarted(), /timeout/i);
    assert.equal(bridge.getStatus().pid, null, 'Expected hung child to be killed and cleared after init timeout');
  } finally {
    bridge.close();
  }
});
