import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';

function startMock() {
  const child = spawn(process.execPath, [path.resolve('test/mock-acp-agent.mjs')], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const pending = new Map();
  const notes = [];
  const elicitations = [];
  let id = 0;
  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.method === 'elicitation/create') {
      // #156: the [question] trigger elicits; answer like a user picking an option.
      elicitations.push(msg);
      child.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content: { pm: 'bun' } } }) + '\n',
      );
    } else if (msg.id !== undefined && pending.has(msg.id) && !msg.method) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    } else if (msg.method === 'session/update') {
      notes.push(msg.params.update);
    }
  });
  const call = (method, params) =>
    new Promise((resolve) => {
      const i = ++id;
      pending.set(i, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: i, method, params }) + '\n');
    });
  return { child, call, notes, elicitations };
}

async function setup() {
  const m = startMock();
  await m.call('initialize', { protocolVersion: 1 });
  const res = await m.call('session/new', { cwd: process.cwd(), mcpServers: [] });
  return { ...m, sessionId: res.result.sessionId, session: res.result };
}

test('mock agent advertises and honours the effort thought_level option', async () => {
  const m = await setup();
  try {
    const effort = m.session.configOptions.find((o) => o.category === 'thought_level');
    assert.equal(effort.id, 'effort');
    assert.equal(effort.currentValue, 'medium');
    assert.deepEqual(effort.options.map((o) => o.value), ['low', 'medium', 'high']);
    const res = await m.call('session/set_config_option', {
      sessionId: m.sessionId,
      configId: 'effort',
      value: 'high',
    });
    assert.equal(res.result.configOptions.find((o) => o.id === 'effort').currentValue, 'high');
  } finally {
    m.child.kill();
  }
});

test('[longtool:<lines>:<chunks>] streams one growing tool output and honours [fail]', async () => {
  const m = await setup();
  try {
    await m.call('session/prompt', {
      sessionId: m.sessionId,
      prompt: [{ type: 'text', text: '[longtool:120:6] [fail]' }],
    });
    const calls = m.notes.filter((u) => u.sessionUpdate === 'tool_call' && u.toolCallId === 'tc_long_1');
    const updates = m.notes.filter(
      (u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId === 'tc_long_1',
    );
    assert.equal(calls.length, 1, 'one long tool call');
    assert.equal(updates.length, 7, '6 growing chunks plus the closing status update');

    const textOf = (u) => u.content?.[0]?.content?.text || '';
    const lineCounts = updates.map((u) => textOf(u).split('\n').length);
    for (let i = 1; i < lineCounts.length; i += 1) {
      assert.ok(lineCounts[i] >= lineCounts[i - 1], `output must only grow (chunk ${i}: ${lineCounts[i - 1]} -> ${lineCounts[i]})`);
    }
    assert.equal(lineCounts[lineCounts.length - 1], 120, 'the final update carries every line');
    assert.equal(updates[updates.length - 1].status, 'failed', '[fail] ends the tool call failed');
    assert.ok(m.notes.some((u) => u.sessionUpdate === 'agent_message_chunk'));
  } finally {
    m.child.kill();
  }
});

test('[question] sends an elicitation/create form and the reply carries the answer (#156)', async () => {
  const m = await setup();
  try {
    const res = await m.call('session/prompt', {
      sessionId: m.sessionId,
      prompt: [{ type: 'text', text: '[question]' }],
    });
    assert.equal(res.result.stopReason, 'end_turn');
    assert.equal(m.elicitations.length, 1, 'one elicitation request');
    const params = m.elicitations[0].params;
    assert.equal(params.mode, 'form');
    assert.equal(params.sessionId, m.sessionId);
    assert.equal(params.toolCallId, 'tc_question_1');
    assert.ok(
      params.requestedSchema.properties.pm.oneOf.some((o) => o.const === 'bun'),
      'pm offers bun as a oneOf option',
    );
    assert.equal(params.requestedSchema.properties.pm_custom.type, 'string', 'custom-answer companion field present');
    assert.deepEqual(params.requestedSchema.required, ['pm']);
    const text = m.notes
      .filter((u) => u.sessionUpdate === 'agent_message_chunk')
      .map((u) => u.content?.text || '')
      .join('');
    assert.ok(text.includes('"pm":"bun"'), `reply carries the accepted answer, got: ${text}`);
  } finally {
    m.child.kill();
  }
});

test('[tools:N] [fail] emits N tool pairs with a failed one; [think:long] streams many chunks', async () => {
  const m = await setup();
  try {
    await m.call('session/prompt', {
      sessionId: m.sessionId,
      prompt: [{ type: 'text', text: 'go [tools:5] [fail]' }],
    });
    const calls = m.notes.filter((u) => u.sessionUpdate === 'tool_call' && u.toolCallId.startsWith('tc_burst_'));
    const updates = m.notes.filter(
      (u) => u.sessionUpdate === 'tool_call_update' && u.toolCallId.startsWith('tc_burst_'),
    );
    assert.equal(calls.length, 5);
    assert.equal(updates.length, 5);
    assert.ok(new Set(calls.map((c) => c.kind)).size >= 3);
    assert.equal(updates.filter((u) => u.status === 'failed').length, 1);
    assert.ok(m.notes.some((u) => u.sessionUpdate === 'agent_message_chunk'));

    m.notes.length = 0;
    const t0 = Date.now();
    await m.call('session/prompt', {
      sessionId: m.sessionId,
      prompt: [{ type: 'text', text: '[think:long]' }],
    });
    const thoughts = m.notes.filter((u) => u.sessionUpdate === 'agent_thought_chunk');
    assert.ok(thoughts.length > 20, `got ${thoughts.length} thought chunks`);
    assert.ok(Date.now() - t0 >= 2500);
  } finally {
    m.child.kill();
  }
});
