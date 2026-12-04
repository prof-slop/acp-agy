import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';

test('AgentRegistry discovers built-ins, merges custom agents.json, and survives corrupt agents.json', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-reg-'));
  try {
    writeFileSync(path.join(dir, 'agents.json'), JSON.stringify({
      agents: [{ id: 'custom-node', name: 'Custom', command: process.execPath, args: ['-v'] }],
    }));
    const reg = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: dir });
    const agents = reg.listAgents();
    assert.ok(agents.some((a) => a.id === 'claude' && a.status === 'available'));
    assert.ok(agents.some((a) => a.id === 'codex' && a.status === 'available'));
    assert.ok(agents.some((a) => a.id === 'custom-node' && a.status === 'available'));

    const mapped = reg.resolveModeForAgent('auto', [
      { id: 'default', name: 'Default' },
      { id: 'bypassPermissions', name: 'Bypass' },
      { id: 'plan', name: 'Plan' },
    ]);
    assert.deepEqual(mapped, { nativeModeId: 'bypassPermissions', policy: 'auto' });

    // Real codex-acp native modes must map ask -> workspace-write and auto -> agent-full-access (not "Auto review")
    const codexModes = [
      { id: 'read-only', name: 'Read-only' },
      { id: 'workspace-write', name: 'Workspace access' },
      { id: 'agent', name: 'Auto review' },
      { id: 'agent-full-access', name: 'Full access' },
    ];
    assert.deepEqual(reg.resolveModeForAgent('ask', codexModes), { nativeModeId: 'workspace-write', policy: 'ask' });
    assert.deepEqual(reg.resolveModeForAgent('auto', codexModes), { nativeModeId: 'agent-full-access', policy: 'auto' });
    assert.deepEqual(reg.resolveModeForAgent('plan', codexModes), { nativeModeId: 'read-only', policy: 'plan' });

    writeFileSync(path.join(dir, 'agents.json'), '{bad json');
    assert.ok(reg.listAgents().length >= 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('EventBus streams events to long-pollers, tracks UI liveness, and resolves/cancels permissions', async () => {
  const bus = createEventBus({ maxEvents: 50 });
  assert.equal(bus.hasActiveUiPoller(15_000), false);

  const pollPromise = bus.poll(0, 500, 'view-1');
  assert.equal(bus.hasActiveUiPoller(15_000), true);
  bus.push('session/delta', { sessionId: 's1', text: 'hi' });
  const polled = await pollPromise;
  assert.equal(polled.events.length, 1);
  assert.equal(polled.events[0].type, 'session/delta');

  const { permissionId, promise } = bus.enqueuePermission({
    sessionId: 's1', agentId: 'claude', title: 'Run test', options: [{ optionId: 'allow_once', name: 'Allow' }],
  });
  assert.equal(bus.listPendingPermissions().length, 1);
  assert.equal(bus.respondPermission(permissionId, { outcome: 'selected', optionId: 'allow_once' }).ok, true);
  assert.deepEqual(await promise, { outcome: 'selected', optionId: 'allow_once' });

  const p2 = bus.enqueuePermission({ sessionId: 's2', agentId: 'codex', title: 'Edit', options: [] });
  bus.cancelSessionPermissions('s2', 'child exited');
  assert.equal((await p2.promise).outcome, 'cancelled');

  // Event-ring truncation detection (#2)
  const smallBus = createEventBus({ maxEvents: 5 });
  for (let i = 0; i < 12; i++) smallBus.push('tick', { i });
  const gapPoll = await smallBus.poll(2, 50, 'v-gap');
  assert.equal(gapPoll.oldestSeq, 8);
  assert.equal(gapPoll.truncated, true);
  const cleanPoll = await smallBus.poll(7, 50, 'v-gap');
  assert.equal(cleanPoll.truncated, false);
});

test('EventBus coalesces rapid streaming pushes into one poll wakeup (#13)', async () => {
  const bus = createEventBus({ wakeDelayMs: 40 });
  const pollPromise = bus.poll(0, 2000, 'v-batch');
  const started = Date.now();
  for (let i = 0; i < 25; i++) bus.push('session/delta', { sessionId: 's1', text: String(i) });
  const polled = await pollPromise;
  assert.equal(polled.events.length, 25);
  assert.ok(Date.now() - started >= 25, 'wake should be delayed to batch events');
  assert.equal(bus.getSeq(), 25);
});

test('EventBus wakes pollers immediately for permission, status, and turn events (#13)', async () => {
  const bus = createEventBus({ wakeDelayMs: 500 });
  for (const type of ['permission/requested', 'permission/resolved', 'agent/status', 'turn/completed']) {
    const cursor = bus.getSeq();
    const pollPromise = bus.poll(cursor, 5000, 'v-fast');
    const started = Date.now();
    bus.push(type, {});
    const polled = await pollPromise;
    assert.equal(polled.events[0].type, type);
    assert.ok(Date.now() - started < 200, `${type} should wake immediately`);
  }
  // A pending delayed wake is flushed early by an urgent event.
  const cursor = bus.getSeq();
  const pollPromise = bus.poll(cursor, 5000, 'v-fast');
  const started = Date.now();
  bus.push('session/delta', { text: 'a' });
  bus.push('turn/completed', {});
  const polled = await pollPromise;
  assert.deepEqual(polled.events.map((e) => e.type), ['session/delta', 'turn/completed']);
  assert.ok(Date.now() - started < 200);
});

test('EventBus poll timeout still resolves with no events when wake delay is set (#13)', async () => {
  const bus = createEventBus({ wakeDelayMs: 40 });
  const polled = await bus.poll(0, 60, 'v-timeout');
  assert.equal(polled.events.length, 0);
});

test('EventBus prunes stale entries from pollerLastSeen after pollerTtlMs (#10)', async () => {
  const bus = createEventBus({ pollerTtlMs: 120 });
  bus.markPollerSeen('stale-view-1');
  bus.markPollerSeen('stale-view-2');
  assert.equal(bus.getPollerCount(), 2);

  await new Promise((r) => setTimeout(r, 160));
  bus.markPollerSeen('fresh-view');
  assert.equal(bus.getPollerCount(), 1);

  await new Promise((r) => setTimeout(r, 160));
  assert.equal(bus.hasActiveUiPoller(50), false);
  assert.equal(bus.getPollerCount(), 0);
});
