import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createDraftStore,
  createPrefsStore,
  createSessionStore,
  createWorkspaceStore,
} from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { createAcpServer } from '../src/server/mcp-server.mjs';

// #151: editable queued prompts. Every mutation is addressed by the stable
// `queueId`, so a stale editor can never edit/remove the prompt that started,
// nor shift the next one.

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function writeAgentConfig(dir) {
  writeFileSync(
    path.join(dir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
}

function makeHub(dataDir) {
  const repo = path.join(dataDir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeAgentConfig(dataDir);
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus });
  return { hub, repo, sessionStore, eventBus };
}

async function setupMcp() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-queue-mcp-'));
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, 'hello.ts'), 'export const x = 1;\n');
  writeFileSync(path.join(dir, 'app.html'), '<!DOCTYPE html><html><body>ACP</body></html>', 'utf8');
  writeAgentConfig(dir);
  const prefsStore = createPrefsStore(dir);
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dir, prefsStore, repo);
  const sessionStore = createSessionStore(dir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: dir });
  const eventBus = createEventBus();
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus });
  const server = createAcpServer({ hub, workspaceStore, eventBus, appHtmlPath: path.join(dir, 'app.html') });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    hub,
    sessionStore,
    client,
    cleanup: async () => {
      await client.close();
      hub.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('editing, reordering and removing queued prompts preserves metadata and survives a restart (#151)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'queue-edit-'));
  const hubs = [];
  try {
    const env = makeHub(dir);
    hubs.push(env.hub);
    const { session } = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, focus: true });
    const sid = session.sessionId;
    // Keep the tab busy for the whole test so the queued items stay waiting.
    await env.hub.sendUserPrompt({ sessionId: sid, text: '[slow:5000]' });
    await env.hub.sendUserPrompt({
      sessionId: sid,
      text: 'first prompt',
      files: ['a.ts', 'b.ts'],
      mode: 'plan',
      modelId: 'mock-opus',
    });
    await env.hub.delegatePrompt({ prompt: 'second prompt', sessionId: sid, queueIfBusy: true, mode: 'ask', model: 'mock-sonnet', effort: 'high' });
    await env.hub.sendUserPrompt({
      sessionId: sid,
      text: 'third prompt',
      files: ['c.ts'],
      mode: 'auto',
      modelId: 'mock-opus',
    });

    const listed = env.hub.getQueueDetails(sid);
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.items.map((i) => i.text), ['first prompt', 'second prompt', 'third prompt']);
    const [first, second, third] = listed.items;
    assert.deepEqual(first.files, ['a.ts', 'b.ts']);
    assert.equal(first.mode, 'plan');
    assert.equal(first.modelId, 'mock-opus');
    assert.deepEqual(third.files, ['c.ts']);

    // Edit keeps position, attachments, mode/model and queuedAt; text is trimmed.
    const edited = env.hub.updateQueueItem({ sessionId: sid, queueId: second.queueId, text: '  second edited  ' });
    assert.equal(edited.ok, true);
    assert.equal(edited.changed, true);
    assert.deepEqual(edited.items.map((i) => i.queueId), [first.queueId, second.queueId, third.queueId]);
    assert.equal(edited.items[1].text, 'second edited');
    assert.equal(edited.items[1].mode, 'ask');
    assert.equal(edited.items[1].modelId, 'mock-sonnet');
    assert.equal(edited.items[1].effort, 'high');
    assert.equal(edited.items[1].queuedAt, second.queuedAt);

    // Moving changes only order; metadata travels with the item.
    const moved = env.hub.moveQueueItem({ sessionId: sid, queueId: third.queueId, direction: 'earlier' });
    assert.equal(moved.ok, true);
    assert.deepEqual(moved.items.map((i) => i.queueId), [first.queueId, third.queueId, second.queueId]);
    assert.deepEqual(moved.items[1].files, ['c.ts']);
    assert.equal(moved.items[1].mode, 'auto');
    assert.equal(moved.items[2].effort, 'high');

    // Edge moves are a documented no-op, not a failure.
    const boundary = env.hub.moveQueueItem({ sessionId: sid, queueId: first.queueId, direction: 'earlier' });
    assert.equal(boundary.ok, true);
    assert.equal(boundary.changed, false);
    assert.equal(boundary.reason, 'boundary');
    assert.deepEqual(boundary.items.map((i) => i.queueId), [first.queueId, third.queueId, second.queueId]);

    const removed = env.hub.removeQueueItem({ sessionId: sid, queueId: first.queueId });
    assert.equal(removed.ok, true);
    assert.deepEqual(removed.items.map((i) => i.queueId), [third.queueId, second.queueId]);
    assert.equal(createDraftStore(dir).getQueue(sid).items.length, 2, 'edits are durable immediately');

    env.hub.close();

    // Restart restores the edited order paused; edits while paused keep it paused.
    const restarted = makeHub(dir);
    hubs.push(restarted.hub);
    const restored = restarted.hub.getQueueDetails(sid);
    assert.equal(restored.queue.paused, true);
    assert.deepEqual(restored.items.map((i) => i.queueId), [third.queueId, second.queueId]);
    assert.deepEqual(restored.items[0].files, ['c.ts']);
    assert.equal(restored.items[0].mode, 'auto');
    assert.equal(restored.items[1].text, 'second edited');
    assert.equal(restored.items[1].effort, 'high');

    const pausedEdit = restarted.hub.updateQueueItem({ sessionId: sid, queueId: second.queueId, text: 'paused edit' });
    assert.equal(pausedEdit.queue.paused, true, 'editing must not resume a paused queue');
    await sleep(500);
    assert.equal(
      restarted.sessionStore.readTranscript(sid).some((item) => item.kind === 'user' && item.text === 'paused edit'),
      false,
      'a paused queue must never auto-fire, even after an edit',
    );

    // Resume drains FIFO with the preserved attachments and edited text.
    restarted.hub.resumeQueue(sid);
    await restarted.hub.waitForTurn({ sessionId: sid, waitSec: 10 });
    const users = restarted.sessionStore.readTranscript(sid).filter((item) => item.kind === 'user');
    assert.ok(
      users.some((item) => item.text === 'third prompt' && Array.isArray(item.files) && item.files.includes('c.ts')),
      'the first queued prompt keeps its attachment when it runs',
    );
    await sleep(100);
    await restarted.hub.waitForTurn({ sessionId: sid, waitSec: 10 });
    assert.ok(
      restarted.sessionStore.readTranscript(sid).some((item) => item.kind === 'user' && item.text === 'paused edit'),
      'the edited prompt runs with its new text',
    );
    assert.equal(createDraftStore(dir).getQueue(sid), null, 'a drained queue is removed from disk');
  } finally {
    for (const hub of hubs) {
      try {
        hub.close();
      } catch {
        // Already closed on the happy path.
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('queue mutations validate input and stale queueIds cannot touch the next prompt (#151)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'queue-race-'));
  let env = null;
  try {
    env = makeHub(dir);
    const { session } = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, focus: true });
    const sid = session.sessionId;
    await env.hub.sendUserPrompt({ sessionId: sid, text: '[slow:600]' });
    await env.hub.sendUserPrompt({ sessionId: sid, text: '[slow:1500]', files: ['head.ts'], mode: 'plan', modelId: 'mock-opus' });
    await env.hub.sendUserPrompt({ sessionId: sid, text: 'tail', files: ['tail.ts'], mode: 'ask', modelId: 'mock-sonnet' });

    const before = env.hub.getQueueDetails(sid);
    const head = before.items[0];
    const tail = before.items[1];

    const blank = env.hub.updateQueueItem({ sessionId: sid, queueId: head.queueId, text: '   ' });
    assert.equal(blank.ok, false);
    assert.equal(blank.reason, 'invalid_text');
    const badDirection = env.hub.moveQueueItem({ sessionId: sid, queueId: head.queueId, direction: 'sideways' });
    assert.equal(badDirection.ok, false);
    assert.equal(badDirection.reason, 'invalid_direction');
    const missing = env.hub.updateQueueItem({ sessionId: sid, queueId: 'queue_missing', text: 'hijack' });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'item_not_found');
    assert.deepEqual(missing.items.map((i) => i.text), ['[slow:1500]', 'tail'], 'a missing id is a pure no-op');
    const noSession = env.hub.removeQueueItem({ sessionId: 'sess_missing', queueId: head.queueId });
    assert.equal(noSession.ok, false);
    assert.equal(noSession.reason, 'session_not_found');

    const tailEarlier = env.hub.moveQueueItem({ sessionId: sid, queueId: tail.queueId, direction: 'earlier' });
    assert.equal(tailEarlier.ok, true);
    assert.deepEqual(tailEarlier.items.map((i) => i.queueId), [tail.queueId, head.queueId]);
    // Put the FIFO order back before the race check.
    env.hub.moveQueueItem({ sessionId: sid, queueId: tail.queueId, direction: 'later' });
    assert.deepEqual(env.hub.getQueueDetails(sid).items.map((i) => i.queueId), [head.queueId, tail.queueId]);

    // The first turn ends; the head prompt shifts into a running turn.
    await env.hub.waitForTurn({ sessionId: sid, waitSec: 10 });
    await sleep(150);
    const racing = env.hub.getQueueDetails(sid);
    assert.deepEqual(racing.items.map((i) => i.queueId), [tail.queueId], 'the head item left the queue to start');

    // A stale editor still pointing at the started item must not edit/remove/shift the next one.
    const staleEdit = env.hub.updateQueueItem({ sessionId: sid, queueId: head.queueId, text: 'hijacked' });
    assert.equal(staleEdit.ok, false);
    assert.equal(staleEdit.reason, 'item_not_found');
    const staleRemove = env.hub.removeQueueItem({ sessionId: sid, queueId: head.queueId });
    assert.equal(staleRemove.ok, false);
    assert.equal(staleRemove.reason, 'item_not_found');
    const staleMove = env.hub.moveQueueItem({ sessionId: sid, queueId: head.queueId, direction: 'earlier' });
    assert.equal(staleMove.ok, false);
    assert.equal(staleMove.reason, 'item_not_found');

    const unchanged = env.hub.getQueueDetails(sid);
    assert.deepEqual(unchanged.items.map((i) => i.queueId), [tail.queueId]);
    assert.equal(unchanged.items[0].text, 'tail');
    assert.deepEqual(unchanged.items[0].files, ['tail.ts']);
    assert.equal(unchanged.items[0].mode, 'ask');
    assert.equal(unchanged.items[0].modelId, 'mock-sonnet');
  } finally {
    try {
      env?.hub.close();
    } catch {
      // Already closed on the happy path.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('app-only queue list/update/move/remove tools mutate by queueId (#151)', async () => {
  const ctx = await setupMcp();
  try {
    const first = await ctx.client.callTool({ name: 'acp_delegate', arguments: { prompt: '[slow:3000]', waitSec: 0 } });
    const sid = first.structuredContent.sessionId;
    await ctx.client.callTool({ name: 'acp_delegate', arguments: { prompt: 'one', sessionId: sid, queueIfBusy: true, waitSec: 0 } });
    await ctx.client.callTool({ name: 'acp_delegate', arguments: { prompt: 'two', sessionId: sid, queueIfBusy: true, waitSec: 0 } });

    const listed = await ctx.client.callTool({ name: 'acp_queue_list', arguments: { sessionId: sid } });
    assert.equal(listed.structuredContent.items.length, 2);
    const [one, two] = listed.structuredContent.items;

    const edited = await ctx.client.callTool({
      name: 'acp_queue_update',
      arguments: { sessionId: sid, queueId: two.queueId, text: 'two edited' },
    });
    assert.equal(edited.structuredContent.ok, true);
    assert.equal(edited.structuredContent.items[1].text, 'two edited');

    const moved = await ctx.client.callTool({
      name: 'acp_queue_move',
      arguments: { sessionId: sid, queueId: two.queueId, direction: 'earlier' },
    });
    assert.deepEqual(moved.structuredContent.items.map((i) => i.queueId), [two.queueId, one.queueId]);

    const removed = await ctx.client.callTool({
      name: 'acp_queue_remove',
      arguments: { sessionId: sid, queueId: one.queueId },
    });
    assert.equal(removed.structuredContent.items.length, 1);

    // Acting again on the removed id is a quiet no-op (isError is reserved for real failures).
    const stale = await ctx.client.callTool({
      name: 'acp_queue_remove',
      arguments: { sessionId: sid, queueId: one.queueId },
    });
    assert.equal(stale.isError, undefined);
    assert.equal(stale.structuredContent.ok, false);
    assert.equal(stale.structuredContent.reason, 'item_not_found');
    assert.equal(stale.structuredContent.items.length, 1);
    assert.equal(stale.structuredContent.items[0].queueId, two.queueId);
  } finally {
    await ctx.cleanup();
  }
});
