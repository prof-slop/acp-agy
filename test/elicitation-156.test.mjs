// #156: ACP form elicitation — the pane advertises elicitation.form, relays
// elicitation/create requests to the UI as pending prompts (mirroring the
// permission queue), and settles them as accept/decline/cancel. Delegated
// sessions without a UI poller cancel immediately instead of hanging.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { ndJsonStream } from '@agentclientprotocol/sdk';
import { createEventBus } from '../src/server/event-bus.mjs';
import { AcpConnection } from '../src/server/acp-connection.mjs';

const MOCK_AGENT = {
  id: 'mock',
  name: 'Mock Agent',
  command: process.execPath,
  args: [path.resolve('test/mock-acp-agent.mjs')],
  resolvedPath: process.execPath,
  status: 'available',
};

const QUESTION_SCHEMA = {
  type: 'object',
  properties: {
    pm: {
      type: 'string',
      oneOf: [
        { const: 'bun', title: 'Bun' },
        { const: 'npm', title: 'npm' },
      ],
    },
    pm_custom: { type: 'string' },
  },
  required: ['pm'],
};

test('event bus queues, lists, polls, responds to, and cancels elicitations (#156)', async () => {
  const bus = createEventBus();
  const { elicitationId, promise } = bus.enqueueElicitation({
    sessionId: 'sess_1',
    agentId: 'opencode',
    toolCallId: 'call_1',
    message: 'Which package manager?',
    requestedSchema: QUESTION_SCHEMA,
  });
  assert.ok(elicitationId);

  const pending = bus.listPendingElicitations();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].elicitationId, elicitationId);
  assert.equal(pending[0].sessionId, 'sess_1');
  assert.equal(pending[0].agentId, 'opencode');
  assert.equal(pending[0].toolCallId, 'call_1');
  assert.equal(pending[0].message, 'Which package manager?');
  assert.deepEqual(pending[0].requestedSchema, QUESTION_SCHEMA);
  assert.equal(pending[0].resolve, undefined, 'listed entries never expose the resolver');

  const polled = await bus.poll(0, 50);
  assert.deepEqual(polled.pendingElicitations.map((e) => e.elicitationId), [elicitationId]);

  const unknown = bus.respondElicitation('elicit_nope', { action: 'cancel' });
  assert.equal(unknown.ok, false);

  const accepted = bus.respondElicitation(elicitationId, { action: 'accept', content: { pm: 'bun' } });
  assert.equal(accepted.ok, true);
  assert.deepEqual(await promise, { action: 'accept', content: { pm: 'bun' } });
  assert.equal(bus.listPendingElicitations().length, 0);

  // Cancelling a session settles its pending elicitations as cancel.
  const second = bus.enqueueElicitation({
    sessionId: 'sess_2',
    agentId: 'opencode',
    message: 'Pick one',
    requestedSchema: QUESTION_SCHEMA,
  });
  bus.cancelSessionElicitations('sess_2', 'turn cancelled');
  assert.deepEqual(await second.promise, { action: 'cancel' });
  assert.equal(bus.listPendingElicitations().length, 0);
});

async function startClientApp(conn) {
  const toClient = new PassThrough();
  const fromClient = new PassThrough();
  fromClient.setEncoding('utf8');
  const lines = [];
  const waiters = [];
  let buffer = '';
  fromClient.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      lines.push(msg);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].pred(msg)) {
          waiters[i].resolve(msg);
          waiters.splice(i, 1);
        }
      }
    }
  });
  const rpcConn = conn.buildClientApp().connect(ndJsonStream(Writable.toWeb(fromClient), Readable.toWeb(toClient)));
  const waitFor = (pred, ms = 3000) =>
    new Promise((resolve, reject) => {
      const hit = lines.find(pred);
      if (hit) return resolve(hit);
      const timer = setTimeout(() => reject(new Error(`timed out waiting for RPC response; got ${JSON.stringify(lines)}`)), ms);
      waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(timer);
          resolve(m);
        },
      });
    });
  return {
    send: (msg) => toClient.write(`${JSON.stringify(msg)}\n`),
    waitFor,
    close: () => {
      try {
        rpcConn.close();
      } catch {
        // Ignore
      }
      toClient.end();
      fromClient.end();
    },
  };
}

const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));

test('AcpConnection relays elicitation/create to the bus and returns the UI answer (#156)', async () => {
  const src = readFileSync(path.resolve('src/server/acp-connection.mjs'), 'utf8');
  assert.match(src, /elicitation:\s*\{\s*form:\s*\{\s*\}\s*\}/, 'initialize advertises elicitation.form');

  const bus = createEventBus();
  bus.markPollerSeen('ui-1');
  const conn = new AcpConnection({
    agent: MOCK_AGENT,
    eventBus: bus,
    resolveSessionContext: () => ({ sessionId: 'local_q', cwd: process.cwd(), workspacePaths: [process.cwd()], policy: 'ask', isDelegated: false }),
  });
  conn.acpToLocalSession.set('acp_q', 'local_q');
  const app = await startClientApp(conn);
  try {
    app.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'elicitation/create',
      params: {
        mode: 'form',
        sessionId: 'acp_q',
        toolCallId: 'call_1',
        message: 'Which package manager?',
        requestedSchema: QUESTION_SCHEMA,
      },
    });
    await tick();
    const pending = bus.listPendingElicitations();
    assert.equal(pending.length, 1, 'the question reaches the UI queue');
    assert.equal(pending[0].sessionId, 'local_q');
    assert.equal(pending[0].toolCallId, 'call_1');
    assert.equal(pending[0].message, 'Which package manager?');

    bus.respondElicitation(pending[0].elicitationId, { action: 'accept', content: { pm: 'bun' } });
    const res = await app.waitFor((m) => m.id === 1);
    assert.deepEqual(res.result, { action: 'accept', content: { pm: 'bun' } });

    // URL mode is not advertised; answer cancel instead of hanging.
    app.send({
      jsonrpc: '2.0',
      id: 2,
      method: 'elicitation/create',
      params: {
        mode: 'url',
        sessionId: 'acp_q',
        elicitationId: 'el_1',
        url: 'https://example.com/auth',
        message: 'Sign in',
      },
    });
    const res2 = await app.waitFor((m) => m.id === 2);
    assert.deepEqual(res2.result, { action: 'cancel' });
    assert.equal(bus.listPendingElicitations().length, 0);
  } finally {
    app.close();
  }
});

test('delegated elicitation without a UI poller cancels instead of hanging (#156)', async () => {
  const bus = createEventBus(); // no poller marked seen
  const conn = new AcpConnection({
    agent: MOCK_AGENT,
    eventBus: bus,
    resolveSessionContext: () => ({ sessionId: 'local_headless', cwd: process.cwd(), workspacePaths: [process.cwd()], policy: 'auto', isDelegated: true }),
  });
  conn.acpToLocalSession.set('acp_h', 'local_headless');
  const app = await startClientApp(conn);
  try {
    app.send({
      jsonrpc: '2.0',
      id: 7,
      method: 'elicitation/create',
      params: {
        mode: 'form',
        sessionId: 'acp_h',
        message: 'Which package manager?',
        requestedSchema: QUESTION_SCHEMA,
      },
    });
    const res = await app.waitFor((m) => m.id === 7);
    assert.deepEqual(res.result, { action: 'cancel' });
    assert.equal(bus.listPendingElicitations().length, 0, 'nothing is left pending for a headless session');
  } finally {
    app.close();
  }
});

async function loadBanner() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/components/ElicitationBanner.tsx')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('collectElicitationContent builds accept content and flags missing required fields (#156)', async () => {
  const { collectElicitationContent } = await loadBanner();
  assert.equal(typeof collectElicitationContent, 'function');

  // Required single-choice unanswered -> missing, no content.
  let out = collectElicitationContent(QUESTION_SCHEMA, {});
  assert.deepEqual(out.missing, ['pm']);
  assert.deepEqual(out.content, {});

  // Selected option.
  out = collectElicitationContent(QUESTION_SCHEMA, { pm: 'bun' });
  assert.deepEqual(out.content, { pm: 'bun' });
  assert.deepEqual(out.missing, []);

  // Custom free text satisfies the required field (OpenCode semantics: a
  // non-empty <key>_custom replaces the selected option for single choice).
  out = collectElicitationContent(QUESTION_SCHEMA, { pm_custom: 'yarn' });
  assert.deepEqual(out.content, { pm_custom: 'yarn' });
  assert.deepEqual(out.missing, []);
  out = collectElicitationContent(QUESTION_SCHEMA, { pm: 'bun', pm_custom: 'yarn' });
  assert.deepEqual(out.content, { pm: 'bun', pm_custom: 'yarn' });

  const mixed = {
    type: 'object',
    properties: {
      count: { type: 'integer' },
      ratio: { type: 'number' },
      agree: { type: 'boolean' },
      tags: { type: 'array', items: { enum: ['a', 'b', 'c'] } },
      note: { type: 'string' },
    },
    required: ['count'],
  };
  out = collectElicitationContent(mixed, { count: '3', ratio: '1.5', agree: true, tags: ['a', 'c'], note: '' });
  assert.deepEqual(out.content, { count: 3, ratio: 1.5, agree: true, tags: ['a', 'c'] });
  assert.deepEqual(out.missing, []);
  out = collectElicitationContent(mixed, { count: '' });
  assert.deepEqual(out.missing, ['count']);
});
