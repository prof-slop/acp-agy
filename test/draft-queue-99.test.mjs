import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDraftStore, createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Closing a hub before its agent finished binding would leak a late-spawned child process.
async function settleTurn(env, sessionId, waitSec = 10) {
  await env.hub.waitForTurn({ sessionId, waitSec });
}

function makeHub(dataDir, { widgetStore } = {}) {
  const repo = path.join(dataDir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(dataDir, 'agents.json'), JSON.stringify({
    agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
  }));
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repo);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    ...(widgetStore ? { widgetStore } : {}),
  });
  return { hub, repo, sessionStore, eventBus };
}

test('draft store debounces writes, reads disk only once, and restores drafts (#99, #15)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'draft-store-'));
  try {
    let reads = 0;
    const store = createDraftStore(dir, { flushDelayMs: 40, onDiskRead: () => { reads += 1; } });
    store.setDraft('s1', { text: 'h' });
    store.setDraft('s1', { text: 'he' });
    store.setDraft('s1', { text: 'hello', files: ['a.ts'] });
    assert.equal(existsSync(path.join(dir, 'drafts.json')), false, 'typing must not write synchronously');
    await sleep(120);
    const onDisk = JSON.parse(readFileSync(path.join(dir, 'drafts.json'), 'utf8'));
    assert.deepEqual(onDisk.drafts.s1.files, ['a.ts']);
    assert.equal(onDisk.drafts.s1.text, 'hello');
    for (let i = 0; i < 50; i += 1) store.getDraft('s1');
    assert.equal(reads, 0, 'no disk reads on the fast path');

    store.setDraft('s2', { text: 'pending' });
    store.flush();
    const reloaded = createDraftStore(dir, { onDiskRead: () => { reads += 1; } });
    assert.equal(reads, 1, 'exactly one load at creation');
    assert.equal(reloaded.getDraft('s1').text, 'hello');
    assert.equal(reloaded.getDraft('s2').text, 'pending');
    reloaded.setDraft('s1', { text: '', files: [] }, { immediate: true });
    assert.equal(createDraftStore(dir).getDraft('s1'), null, 'an emptied draft is removed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('queued prompts survive a restart as PAUSED and never auto-fire; Resume runs them, Clear drops them (#99)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'queue-restart-'));
  const seed = (sessionId, text) => createDraftStore(dir).setQueue(
    sessionId,
    [{ queueId: 'queue_seed', text, source: 'gemini', mode: 'ask', modelId: null, queuedAt: Date.now() }],
    false,
  );
  try {
    // Live hub: queue writes reach disk immediately (a crash right after "queued" must not lose it).
    const live = makeHub(dir);
    const { session } = await live.hub.createSession({ agentId: 'mock-a', cwd: live.repo, focus: true });
    const sid = session.sessionId;
    await live.hub.sendUserPrompt({ sessionId: sid, text: '[slow:1500]' });
    const queued = await live.hub.delegatePrompt({ prompt: 'durable', sessionId: sid, queueIfBusy: true });
    assert.equal(queued.status, 'queued');
    assert.equal(live.hub.getQueueState(sid).paused, false);
    assert.equal(createDraftStore(dir).getQueue(sid).items[0].text, 'durable');
    await live.hub.waitForTurn({ sessionId: sid, waitSec: 10 }); // drains normally while the server stays up
    await live.hub.waitForTurn({ sessionId: sid, waitSec: 10 });
    assert.equal(createDraftStore(dir).getQueue(sid), null, 'a drained queue is removed from disk');
    live.hub.close();

    // Restart with a surviving queue: restored paused, never auto-fired.
    seed(sid, 'survive the restart');
    const second = makeHub(dir);
    const state = second.hub.getQueueState(sid);
    assert.equal(state.count, 1);
    assert.equal(state.paused, true, 'restored queues must be paused');
    assert.deepEqual(state.previews, ['survive the restart']);
    assert.equal(second.hub.bootstrap().queues[sid].paused, true);
    // Even a finished turn on that tab must not drain a paused queue.
    await sleep(900);
    const sent = () => second.sessionStore.readTranscript(sid).some((i) => i.kind === 'user' && i.text === 'survive the restart');
    assert.equal(sent(), false, 'a restored queue must not auto-fire');

    const resumed = second.hub.resumeQueue(sid);
    assert.equal(resumed.ok, true);
    await settleTurn(second, sid);
    assert.equal(sent(), true, 'Resume must run the queued prompt');
    assert.equal(second.hub.getQueueState(sid).count, 0);
    second.hub.close();

    // Explicit Clear is durable.
    seed(sid, 'to be cleared');
    const third = makeHub(dir);
    assert.equal(third.hub.getQueueState(sid).count, 1);
    third.hub.clearQueue(sid);
    assert.equal(third.hub.getQueueState(sid).count, 0);
    const evt = (await third.hub.poll({ afterSeq: 0, timeoutMs: 30 })).events.filter((e) => e.type === 'session/queue').pop();
    assert.equal(evt.payload.count, 0);
    third.hub.close();
    assert.equal(createDraftStore(dir).getQueue(sid), null, 'clear is durable');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session/queue events carry count, paused flag and previews; deleting a session drops its queue + draft (#99)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'queue-events-'));
  try {
    const env = makeHub(dir);
    const { session } = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, focus: true });
    await env.hub.sendUserPrompt({ sessionId: session.sessionId, text: '[slow:1500]' });
    await env.hub.delegatePrompt({ prompt: 'one', sessionId: session.sessionId, queueIfBusy: true });
    await env.hub.delegatePrompt({ prompt: 'two', sessionId: session.sessionId, queueIfBusy: true });
    env.hub.saveDraft({ sessionId: session.sessionId, text: 'half typed', files: ['x.ts'] });
    const evts = (await env.hub.poll({ afterSeq: 0, timeoutMs: 30 })).events.filter((e) => e.type === 'session/queue');
    const last = evts[evts.length - 1].payload;
    assert.equal(last.count, 2);
    assert.equal(last.paused, false);
    assert.deepEqual(last.previews, ['one', 'two']);
    await env.hub.deleteSession(session.sessionId, { localOnly: true });
    const store = createDraftStore(dir);
    assert.equal(store.getQueue(session.sessionId), null);
    assert.equal(store.getDraft(session.sessionId), null);
    env.hub.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('stageOnly shares the tab draft: persisted, merged below user text, cleared when the user edits or sends (#99, #66)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'stage-draft-'));
  try {
    const env = makeHub(dir);
    const { session } = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, focus: true });
    const sid = session.sessionId;
    await env.hub.delegatePrompt({ prompt: 'staged note', sessionId: sid, stageOnly: true });
    assert.equal(env.hub.bootstrap().stagedDraft, 'staged note');
    assert.equal(env.hub.bootstrap().drafts[sid].text, 'staged note');

    // A user edit supersedes the staged marker: no replay of the stale drop-off.
    env.hub.saveDraft({ sessionId: sid, text: 'staged note, edited', files: ['a.ts'] });
    assert.equal(env.hub.bootstrap().stagedDraft, null);
    assert.equal(env.hub.bootstrap().drafts[sid].text, 'staged note, edited');

    // A new drop-off is appended below what the user typed, never discarding it.
    await env.hub.delegatePrompt({ prompt: 'second drop', sessionId: sid, stageOnly: true });
    const events = (await env.hub.poll({ afterSeq: 0, timeoutMs: 30 })).events.filter((e) => e.type === 'session/draft');
    assert.equal(events.pop().payload.text, 'staged note, edited\n\nsecond drop');
    assert.deepEqual(env.hub.bootstrap().drafts[sid].files, ['a.ts']);

    env.hub.close();
    const restarted = makeHub(dir);
    assert.equal(restarted.hub.bootstrap().drafts[sid].text, 'staged note, edited\n\nsecond drop', 'drafts persist across restarts');
    assert.equal(restarted.hub.bootstrap().stagedDraft, 'staged note, edited\n\nsecond drop');

    await restarted.hub.sendUserPrompt({ sessionId: sid, text: 'go' });
    assert.equal(restarted.hub.bootstrap().drafts[sid], undefined, 'sending consumes the draft');
    await settleTurn(restarted, sid);
    restarted.hub.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('deleting a session calls widgetStore.deleteForSession for normal and localOnly deletes (#163)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'widget-delete-hub-'));
  const calls = [];
  let shouldThrow = false;
  const widgetStore = {
    deleteForSession(sessionId) {
      calls.push(sessionId);
      if (shouldThrow) throw new Error('widget cleanup failed');
      return 0;
    },
  };
  try {
    const env = makeHub(dir, { widgetStore });
    const { session: s1 } = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, focus: true });
    await env.hub.deleteSession(s1.sessionId, { localOnly: true });
    assert.deepEqual(calls, [s1.sessionId], 'localOnly delete invokes deleteForSession with the session id');

    const { session: s2 } = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, focus: true });
    await env.hub.deleteSession(s2.sessionId);
    assert.deepEqual(calls, [s1.sessionId, s2.sessionId], 'normal delete invokes deleteForSession with the session id');

    // A widget cleanup failure must never fail session deletion.
    shouldThrow = true;
    const { session: s3 } = await env.hub.createSession({ agentId: 'mock-a', cwd: env.repo, focus: true });
    const res = await env.hub.deleteSession(s3.sessionId, { localOnly: true });
    assert.equal(res.ok, true, 'session deletion succeeds even when widget cleanup throws');
    assert.equal(calls.at(-1), s3.sessionId);
    env.hub.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
