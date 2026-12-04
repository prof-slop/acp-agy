import assert from 'node:assert/strict';
import os from 'node:os';
import { CodexBridge } from '../codex-bridge.mjs';
import { buildSandboxPolicy } from '../server.mjs';

const bridge = new CodexBridge();

try {
  console.log('1. Starting real codex app-server --stdio...');
  const { appServerInfo } = await bridge.ensureStarted();
  console.log('   Initialized:', JSON.stringify(appServerInfo));

  console.log('2. Fetching account, rate limits, models, threads...');
  const [account, rateLimits, modelsRes, threadsRes] = await Promise.all([
    bridge.request('account/read', { refreshToken: false }),
    bridge.request('account/rateLimits/read', {}),
    bridge.request('model/list', { limit: 50 }),
    bridge.request('thread/list', { limit: 10, archived: false }),
  ]);

  const models = (modelsRes?.data || []).filter((m) => !m.hidden);
  console.log('   Account:', account?.account?.email || account?.account?.type || 'unknown');
  console.log('   RateLimits primary used%:', rateLimits?.rateLimits?.primary?.usedPercent ?? 'n/a');
  console.log('   Models:', models.map((m) => m.model || m.id).slice(0, 6).join(', '));
  console.log('   Recent threads:', (threadsRes?.data || []).length);

  console.log('3. Running ephemeral read-only test turn...');
  const startSeq = bridge.getStatus().seq;
  const started = await bridge.request('thread/start', {
    cwd: os.tmpdir(),
    sandbox: 'read-only',
    approvalPolicy: 'never',
    ephemeral: true,
  });
  const threadId = started?.thread?.id;
  assert.ok(threadId, 'Expected threadId from thread/start');

  await bridge.request('turn/start', {
    threadId,
    cwd: os.tmpdir(),
    input: [{ type: 'text', text: 'Reply with only the word OK.', text_elements: [] }],
    sandboxPolicy: buildSandboxPolicy('read-only', os.tmpdir()),
    approvalPolicy: 'never',
  });

  let cursor = startSeq;
  let streamedText = '';
  let completed = false;
  const deadline = Date.now() + 45_000;

  while (!completed && Date.now() < deadline) {
    const res = await bridge.poll(cursor, 5000);
    cursor = res.seq;
    for (const ev of res.events) {
      if (ev.method === 'item/agentMessage/delta' && ev.params?.threadId === threadId) {
        streamedText += ev.params.delta || '';
      }
      if (ev.method === 'turn/completed' && ev.params?.threadId === threadId) {
        completed = true;
      }
    }
  }

  assert.equal(completed, true, 'Expected live turn/completed event');
  assert.match(streamedText, /ok/i, `Expected OK in streamed text, got: ${JSON.stringify(streamedText)}`);
  console.log('   Streamed reply:', JSON.stringify(streamedText.trim()));
  console.log('LIVE SMOKE TEST PASSED!');
} finally {
  bridge.close();
}
