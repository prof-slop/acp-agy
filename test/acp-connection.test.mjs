import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import * as acpConn from '../src/server/acp-connection.mjs';
const { AcpConnection, extractSessionMeta } = acpConn;
import { createEventBus } from '../src/server/event-bus.mjs';
import { resolveModeForAgent } from '../src/server/agent-registry.mjs';

const MOCK_AGENT = {
  id: 'mock',
  name: 'Mock Agent',
  command: process.execPath,
  args: [path.resolve('test/mock-acp-agent.mjs')],
  resolvedPath: process.execPath,
  status: 'available',
};

test('AcpConnection completes handshake, streams thoughts/tools/text, and advertises commands', async () => {
  const bus = createEventBus();
  const updates = [];
  const conn = new AcpConnection({
    agent: MOCK_AGENT,
    env: process.env,
    eventBus: bus,
    resolveSessionContext: () => ({ sessionId: 'local-1', cwd: os.tmpdir(), workspacePaths: [os.tmpdir()], policy: 'ask', isDelegated: false }),
    resolveMode: resolveModeForAgent,
    onSessionUpdate: (u) => updates.push(u),
  });

  try {
    await conn.ensureStarted();
    const created = await conn.createSession({ cwd: os.tmpdir(), localSessionId: 'local-1', mode: 'ask' });
    assert.ok(created.acpSessionId);
    assert.ok(created.modes.length >= 3);
    assert.ok(created.models.length >= 2);

    const res = await conn.sendPrompt({
      acpSessionId: created.acpSessionId,
      promptBlocks: [{ type: 'text', text: 'hello world' }],
    });
    assert.equal(res.stopReason, 'end_turn');
    assert.ok(updates.some((u) => u.update?.sessionUpdate === 'agent_thought_chunk'));
    assert.ok(updates.some((u) => u.update?.sessionUpdate === 'tool_call'));
    assert.ok(updates.some((u) => u.update?.sessionUpdate === 'available_commands_update'));
    assert.ok(updates.some((u) => u.update?.sessionUpdate === 'agent_message_chunk' && u.update.content?.text?.includes('hello world')));
  } finally {
    conn.close();
  }
});

test('AcpConnection handles Ask interactive permission and Auto auto-approval', async () => {
  const bus = createEventBus();
  bus.markPollerSeen('ui-1');
  let policy = 'ask';
  const updates = [];

  const conn = new AcpConnection({
    agent: MOCK_AGENT,
    env: process.env,
    eventBus: bus,
    resolveSessionContext: () => ({ sessionId: 'local-perm', cwd: os.tmpdir(), workspacePaths: [os.tmpdir()], policy, isDelegated: false }),
    resolveMode: resolveModeForAgent,
    onSessionUpdate: (u) => updates.push(u),
  });

  try {
    const created = await conn.createSession({ cwd: os.tmpdir(), localSessionId: 'local-perm', mode: 'ask' });
    const cursorBeforeAsk = bus.getSeq();

    const askPromise = conn.sendPrompt({
      acpSessionId: created.acpSessionId,
      promptBlocks: [{ type: 'text', text: '[ask]' }],
    });

    // Wait for permission to appear on the bus
    const polled = await bus.poll(cursorBeforeAsk, 2000, 'ui-1');
    const req = polled.pendingPermissions[0];
    assert.ok(req, 'Expected pending permission in Ask mode');
    bus.respondPermission(req.permissionId, { outcome: 'selected', optionId: 'allow_once' });
    await askPromise;
    assert.ok(updates.some((u) => u.update?.content?.text?.includes('Approved via allow_once')));

    // Switch to Auto: must resolve without queuing a permission
    policy = 'auto';
    updates.length = 0;
    await conn.sendPrompt({
      acpSessionId: created.acpSessionId,
      promptBlocks: [{ type: 'text', text: '[ask]' }],
    });
    assert.equal(bus.listPendingPermissions().length, 0);
    assert.ok(updates.some((u) => u.update?.content?.text?.includes('Approved via allow_always')));
  } finally {
    conn.close();
  }
});

test('AcpConnection recovers cleanly from mid-turn child crash and clears pending permissions', async () => {
  const bus = createEventBus();
  const conn = new AcpConnection({
    agent: MOCK_AGENT,
    env: process.env,
    eventBus: bus,
    resolveSessionContext: () => ({ sessionId: 'local-crash', cwd: os.tmpdir(), workspacePaths: [os.tmpdir()], policy: 'ask', isDelegated: false }),
    resolveMode: resolveModeForAgent,
  });

  try {
    const created = await conn.createSession({ cwd: os.tmpdir(), localSessionId: 'local-crash', mode: 'ask' });
    await assert.rejects(() =>
      conn.sendPrompt({
        acpSessionId: created.acpSessionId,
        promptBlocks: [{ type: 'text', text: '[crash]' }],
      }),
    );
    assert.equal(conn.getStatus().state, 'error');

    // Transparent respawn on next session
    const recovered = await conn.createSession({ cwd: os.tmpdir(), localSessionId: 'local-crash', mode: 'ask' });
    const res = await conn.sendPrompt({
      acpSessionId: recovered.acpSessionId,
      promptBlocks: [{ type: 'text', text: 'back alive' }],
    });
    assert.equal(res.stopReason, 'end_turn');
  } finally {
    conn.close();
  }
});

test('AcpConnection cancels slow turn cleanly', async () => {
  const bus = createEventBus();
  const conn = new AcpConnection({
    agent: MOCK_AGENT,
    env: process.env,
    eventBus: bus,
    resolveSessionContext: () => ({ sessionId: 'local-slow', cwd: os.tmpdir(), workspacePaths: [os.tmpdir()], policy: 'ask', isDelegated: false }),
    resolveMode: resolveModeForAgent,
  });

  try {
    const created = await conn.createSession({ cwd: os.tmpdir(), localSessionId: 'local-slow', mode: 'ask' });
    const promptPromise = conn.sendPrompt({
      acpSessionId: created.acpSessionId,
      promptBlocks: [{ type: 'text', text: '[slow:4000]' }],
    });
    await new Promise((r) => setTimeout(r, 120));
    await conn.cancel(created.acpSessionId);
    const res = await promptPromise;
    assert.equal(res.stopReason, 'cancelled');
  } finally {
    conn.close();
  }
});

test('extractSessionMeta flattens grouped SessionConfigSelectGroup options and setConfigOption preserves modes/models', async () => {
  const meta = extractSessionMeta({
    configOptions: [
      {
        id: 'mode',
        name: 'Mode',
        category: 'mode',
        type: 'select',
        currentValue: 'workspace-write',
        options: [
          {
            group: 'sandbox',
            name: 'Sandbox Modes',
            options: [
              { value: 'read-only', name: 'Read-only' },
              { value: 'workspace-write', name: 'Workspace access' },
            ],
          },
        ],
      },
    ],
  });
  assert.deepEqual(
    meta.modes.map((m) => m.id),
    ['read-only', 'workspace-write'],
  );

  const bus = createEventBus();
  const conn = new AcpConnection({
    agent: MOCK_AGENT,
    env: process.env,
    eventBus: bus,
    resolveSessionContext: () => ({ sessionId: 'local-cfg', cwd: os.tmpdir(), workspacePaths: [os.tmpdir()], policy: 'ask', isDelegated: false }),
    resolveMode: resolveModeForAgent,
  });
  try {
    const created = await conn.createSession({ cwd: os.tmpdir(), localSessionId: 'local-cfg', mode: 'ask' });
    // Simulate a partial configOptions update that omits mode/model categories
    const prev = conn.sessionMeta.get(created.acpSessionId);
    assert.ok(prev.modes.length >= 3);
    conn.mergeConfigOptions(created.acpSessionId, [{ id: 'reasoning', name: 'Reasoning', type: 'select', currentValue: 'high', options: [{ value: 'high', name: 'High' }] }]);
    const after = conn.sessionMeta.get(created.acpSessionId);
    assert.ok(after.modes.length >= 3, 'Existing modes should not be clobbered');
    assert.ok(after.models.length >= 2, 'Existing models should not be clobbered');
  } finally {
    conn.close();
  }
});

test('extractEffortOption and extractSessionMeta parse thought_level category and id fallbacks (#43)', () => {
  assert.equal(typeof acpConn.extractEffortOption, 'function');

  // 1. category === 'thought_level' with grouped options
  const grouped = extractSessionMeta({
    configOptions: [
      {
        id: 'thinking',
        name: 'Thinking Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          {
            group: 'levels',
            name: 'Levels',
            options: [
              { value: 'low', name: 'Low', description: 'Fast' },
              { value: 'high', name: 'High', description: 'Deep' },
            ],
          },
        ],
      },
    ],
  });
  assert.deepEqual(grouped.effort, {
    configId: 'thinking',
    name: 'Thinking Effort',
    currentValue: 'high',
    options: [
      { id: 'low', name: 'Low', description: 'Fast' },
      { id: 'high', name: 'High', description: 'Deep' },
    ],
  });

  // 2. fallback id === 'reasoning_effort'
  const byReasoningId = acpConn.extractEffortOption([
    {
      id: 'reasoning_effort',
      name: 'Reasoning',
      type: 'select',
      currentValue: 'medium',
      options: [{ value: 'medium', name: 'Medium' }],
    },
  ]);
  assert.equal(byReasoningId?.configId, 'reasoning_effort');
  assert.equal(byReasoningId?.currentValue, 'medium');

  // 3. fallback id === 'effort'
  const byEffortId = acpConn.extractEffortOption([
    {
      id: 'effort',
      name: 'Effort',
      type: 'select',
      currentValue: 'max',
      options: [{ value: 'max', name: 'Max' }],
    },
  ]);
  assert.equal(byEffortId?.configId, 'effort');
  assert.equal(byEffortId?.currentValue, 'max');

  // 4. unrelated configOption -> null
  assert.equal(
    acpConn.extractEffortOption([
      { id: 'temperature', name: 'Temp', type: 'select', currentValue: '0.5', options: [{ value: '0.5', name: '0.5' }] },
    ]),
    null,
  );

  // 5. mergeConfigOptions refreshes effort when configOptions update (including clearing when new model lacks effort)
  const bus = createEventBus();
  const conn = new AcpConnection({ agent: MOCK_AGENT, eventBus: bus });
  conn.mergeConfigOptions('acp_1', [
    {
      id: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      currentValue: 'low',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
  ]);
  assert.equal(conn.sessionMeta.get('acp_1').effort?.currentValue, 'low');

  conn.mergeConfigOptions('acp_1', [
    {
      id: 'thought_level',
      name: 'Effort',
      category: 'thought_level',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
  ]);
  assert.equal(conn.sessionMeta.get('acp_1').effort?.currentValue, 'high');

  conn.mergeConfigOptions('acp_1', [
    { id: 'model', category: 'model', currentValue: 'no-effort-model', options: [{ value: 'no-effort-model', name: 'No Effort' }] },
  ]);
  assert.equal(conn.sessionMeta.get('acp_1').effort, null);
});

test('AcpConnection updates sessionMeta when config_option_update notification arrives (#43 review)', async () => {
  const bus = createEventBus();
  const seen = [];
  const conn = new AcpConnection({
    agent: MOCK_AGENT,
    eventBus: bus,
    onSessionUpdate: (u) => seen.push(u),
  });
  conn.acpToLocalSession.set('acp_notif', 'local_notif');
  const clientApp = conn.buildClientApp();
  // Drive the registered CLIENT_METHODS.session_update notification handler directly via a tiny in-memory stream
  const { PassThrough } = await import('node:stream');
  const { Readable, Writable } = await import('node:stream');
  const { ndJsonStream } = await import('@agentclientprotocol/sdk');
  const toClient = new PassThrough();
  const fromClient = new PassThrough();
  const stream = ndJsonStream(Writable.toWeb(fromClient), Readable.toWeb(toClient));
  const rpcConn = clientApp.connect(stream);
  try {
    toClient.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: 'acp_notif',
          update: {
            sessionUpdate: 'config_option_update',
            configOptions: [
              {
                id: 'thought_level',
                name: 'Effort',
                category: 'thought_level',
                type: 'select',
                currentValue: 'max',
                options: [
                  { value: 'low', name: 'Low' },
                  { value: 'max', name: 'Max' },
                ],
              },
            ],
          },
        },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(seen.length, 1);
    assert.equal(conn.sessionMeta.get('acp_notif')?.effort?.currentValue, 'max');
  } finally {
    try {
      rpcConn.close();
    } catch {
      // Ignore
    }
    toClient.end();
    fromClient.end();
  }
});
