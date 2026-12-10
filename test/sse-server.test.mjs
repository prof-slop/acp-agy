import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { APP_URI, createAcpServer } from '../src/server/mcp-server.mjs';
import { createSseServer } from '../src/server/sse-server.mjs';

function openSseStream(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      const chunks = [];
      const dataEvents = [];
      let buffer = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        chunks.push(chunk);
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith('data: ')) {
              dataEvents.push(JSON.parse(line.slice(6)));
            }
          }
        }
      });
      resolve({
        req,
        res,
        chunks,
        dataEvents,
        waitForEvent(predicate, timeoutMs = 2000) {
          const deadline = Date.now() + timeoutMs;
          return new Promise((resWait, rejWait) => {
            const check = () => {
              const found = dataEvents.find(predicate);
              if (found) return resWait(found);
              if (Date.now() > deadline) return rejWait(new Error('Timed out waiting for SSE event'));
              setTimeout(check, 15);
            };
            check();
          });
        },
        waitForChunk(predicate, timeoutMs = 2000) {
          const deadline = Date.now() + timeoutMs;
          return new Promise((resWait, rejWait) => {
            const check = () => {
              if (predicate(chunks.join(''))) return resWait(chunks.join(''));
              if (Date.now() > deadline) return rejWait(new Error('Timed out waiting for SSE chunk'));
              setTimeout(check, 15);
            };
            check();
          });
        },
      });
    });
    req.on('error', reject);
  });
}

function sendRawHttpRequest(port, request) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(request));
    let response = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('Timed out waiting for raw HTTP response'));
    }, 2000);
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      response += chunk;
      if (response.includes('0\r\n\r\n')) {
        clearTimeout(timer);
        socket.destroy();
        resolve(response);
      }
    });
    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

function setupHub() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-sse-'));
  const repo = path.join(dir, 'repo');
  const prefsStore = createPrefsStore(dir);
  const workspaceStore = createWorkspaceStore(dir, prefsStore, repo);
  const sessionStore = createSessionStore(dir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: dir });
  const eventBus = createEventBus({ wakeDelayMs: 10 });
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus });
  const htmlPath = path.join(dir, 'app.html');
  writeFileSync(htmlPath, '<!DOCTYPE html><html><body>ACP</body></html>', 'utf8');
  return {
    dir,
    htmlPath,
    workspaceStore,
    eventBus,
    hub,
    cleanup() {
      hub.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('createSseServer binds strictly to 127.0.0.1 and rejects bad/missing tokens with 401 (#30)', async () => {
  const ctx = setupHub();
  const sseServer = createSseServer({ hub: ctx.hub, eventBus: ctx.eventBus, heartbeatMs: 100 });
  try {
    assert.equal(sseServer.getClientConfig(), null, 'null before start');
    assert.throws(() => createSseServer({ hub: ctx.hub, eventBus: ctx.eventBus, host: '0.0.0.0' }));

    const info = await sseServer.start();
    assert.match(info.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal(info.url, `${info.origin}/events`);
    assert.match(info.token, /^[0-9a-f]{48}$/);
    assert.deepEqual(sseServer.getClientConfig(), {
      url: info.url,
      token: info.token,
      origin: info.origin,
    });

    const missingToken = await fetch(`${info.url}`);
    assert.equal(missingToken.status, 401);
    assert.deepEqual(await missingToken.json(), { error: 'Unauthorized' });

    const wrongToken = await fetch(`${info.url}?token=${'0'.repeat(48)}`);
    assert.equal(wrongToken.status, 401);
    assert.deepEqual(await wrongToken.json(), { error: 'Unauthorized' });

    const badPath = await fetch(`${info.origin}/nope?token=${info.token}`);
    assert.equal(badPath.status, 404);
  } finally {
    await sseServer.close();
    assert.equal(sseServer.getClientConfig(), null, 'null after close');
    ctx.cleanup();
  }
});

test('SSE streams live session/item and session/delta events while blocking async work runs and keeps poller alive (#30)', async () => {
  const ctx = setupHub();
  const sseServer = createSseServer({ hub: ctx.hub, eventBus: ctx.eventBus, heartbeatMs: 120 });
  try {
    const { url, token } = await sseServer.start();
    const stream = await openSseStream(`${url}?token=${token}&afterSeq=0&viewId=sse-v1`);
    try {
      assert.equal(stream.res.statusCode, 200);
      assert.equal(stream.res.headers['access-control-allow-origin'], '*');
      assert.equal(stream.res.headers['content-type'], 'text/event-stream');
      assert.equal(stream.res.headers['cache-control'], 'no-cache');

      // Wait for initial handshake / heartbeat and verify UI poller liveness
      await stream.waitForChunk((txt) => txt.includes(':'));
      assert.equal(ctx.eventBus.hasActiveUiPoller(15_000), true);

      // Simulate a blocking foreground call (like acp_delegate/acp_wait) while events arrive
      const blockingTurn = (async () => {
        await new Promise((r) => setTimeout(r, 30));
        ctx.eventBus.push('session/item', {
          sessionId: 's1',
          item: { id: 'tool-1', kind: 'tool', title: 'Read file', status: 'in_progress' },
        });
        await new Promise((r) => setTimeout(r, 30));
        ctx.eventBus.push('session/delta', {
          sessionId: 's1',
          id: 'msg-1',
          kind: 'assistant',
          delta: 'Hello via SSE',
          streaming: true,
        });
        await new Promise((r) => setTimeout(r, 30));
        return 'done';
      })();

      const itemBatch = await stream.waitForEvent((b) =>
        b.events?.some((e) => e.type === 'session/item' && e.payload?.item?.id === 'tool-1'),
      );
      assert.ok(itemBatch.seq >= 1);

      const deltaBatch = await stream.waitForEvent((b) =>
        b.events?.some((e) => e.type === 'session/delta' && e.payload?.delta === 'Hello via SSE'),
      );
      assert.ok(deltaBatch.seq > itemBatch.seq);
      assert.equal(await blockingTurn, 'done');

      // Wait across an idle heartbeat interval and verify : ping heartbeat keeps poller active
      await stream.waitForChunk((txt) => txt.includes(': ping'));
      assert.equal(ctx.eventBus.hasActiveUiPoller(15_000), true);
    } finally {
      stream.req.destroy();
    }
  } finally {
    await sseServer.close();
    ctx.cleanup();
  }
});

test('MCP server exposes connectDomains/frameDomains CSP and acp_bootstrap sse config when SSE is started, and omits them otherwise (#30)', async () => {
  const ctx = setupHub();
  const sseServer = createSseServer({ hub: ctx.hub, eventBus: ctx.eventBus, heartbeatMs: 100 });
  const info = await sseServer.start();

  const serverWithSse = createAcpServer({
    hub: ctx.hub,
    workspaceStore: ctx.workspaceStore,
    eventBus: ctx.eventBus,
    sseServer,
    appHtmlPath: ctx.htmlPath,
  });
  const [cT1, sT1] = InMemoryTransport.createLinkedPair();
  const clientWithSse = new Client({ name: 'sse-test-1', version: '0.1.0' });
  await Promise.all([serverWithSse.connect(sT1), clientWithSse.connect(cT1)]);

  const serverWithoutSse = createAcpServer({
    hub: ctx.hub,
    workspaceStore: ctx.workspaceStore,
    eventBus: ctx.eventBus,
    appHtmlPath: ctx.htmlPath,
  });
  const [cT2, sT2] = InMemoryTransport.createLinkedPair();
  const clientWithoutSse = new Client({ name: 'sse-test-2', version: '0.1.0' });
  await Promise.all([serverWithoutSse.connect(sT2), clientWithoutSse.connect(cT2)]);

  try {
    const listed1 = await clientWithSse.listResources();
    assert.deepEqual(listed1.resources[0]._meta, {
      ui: {
        prefersBorder: false,
        csp: { connectDomains: [info.origin], frameDomains: [info.origin], resourceDomains: ['https://cdn.jsdelivr.net'] },
      },
    });
    const read1 = await clientWithSse.readResource({ uri: APP_URI });
    assert.deepEqual(read1.contents[0]._meta, {
      ui: {
        prefersBorder: false,
        csp: { connectDomains: [info.origin], frameDomains: [info.origin], resourceDomains: ['https://cdn.jsdelivr.net'] },
      },
    });
    const boot1 = await clientWithSse.callTool({ name: 'acp_bootstrap', arguments: {} });
    assert.deepEqual(boot1.structuredContent.sse, { url: info.url, token: info.token });

    const listed2 = await clientWithoutSse.listResources();
    assert.deepEqual(listed2.resources[0]._meta, {
      ui: { prefersBorder: false, csp: { resourceDomains: ['https://cdn.jsdelivr.net'] } },
    });
    const read2 = await clientWithoutSse.readResource({ uri: APP_URI });
    assert.deepEqual(read2.contents[0]._meta, {
      ui: { prefersBorder: false, csp: { resourceDomains: ['https://cdn.jsdelivr.net'] } },
    });
    const boot2 = await clientWithoutSse.callTool({ name: 'acp_bootstrap', arguments: {} });
    assert.equal(boot2.structuredContent.sse, undefined);
  } finally {
    await clientWithSse.close();
    await clientWithoutSse.close();
    await sseServer.close();
    ctx.cleanup();
  }
});

test('UI types and App.tsx wire EventSource SSE with acp_poll fallback (#30)', () => {
  const typesSrc = readFileSync(path.resolve('src/ui/types.ts'), 'utf8');
  assert.match(typesSrc, /sse\?:\s*\{\s*url:\s*string;\s*token:\s*string\s*\}\s*\|\s*null/);

  const appSrc = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(appSrc, /EventSource/);
  assert.match(appSrc, /es\.onerror/);
  assert.match(appSrc, /acp_poll/);
});

test('malformed request target returns 400 JSON and leaves the SSE server healthy (#36)', async () => {
  const ctx = setupHub();
  const sseServer = createSseServer({ hub: ctx.hub, eventBus: ctx.eventBus, heartbeatMs: 100 });
  try {
    const { url } = await sseServer.start();
    const port = Number(new URL(url).port);
    const raw = await sendRawHttpRequest(port, 'GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
    assert.match(raw, /^HTTP\/1\.[01] 400 Bad Request\r\n/);
    assert.match(raw, /\{"error":"Bad request"\}/);

    const subsequent = await fetch(url);
    assert.equal(subsequent.status, 401);
    assert.deepEqual(await subsequent.json(), { error: 'Unauthorized' });
  } finally {
    await sseServer.close();
    ctx.cleanup();
  }
});

test('SSE stream stays open and receives events after the GET request finishes reading (#36)', async () => {
  const serverSrc = readFileSync(path.resolve('src/server/sse-server.mjs'), 'utf8');
  assert.ok(!/req\.on\(['"]close['"]/.test(serverSrc), 'must not close SSE streams on req close');
  assert.ok(/res\.on\(['"]error['"]/.test(serverSrc), 'must close SSE streams on res error');

  const ctx = setupHub();
  const sseServer = createSseServer({ hub: ctx.hub, eventBus: ctx.eventBus, heartbeatMs: 120 });
  try {
    const { url, token } = await sseServer.start();
    const stream = await openSseStream(`${url}?token=${token}&afterSeq=0&viewId=sse-after-read`);
    try {
      assert.equal(stream.res.statusCode, 200);
      await stream.waitForChunk((txt) => txt.includes(': ok'));

      // A completed GET must not tear down the SSE response.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(stream.res.readableEnded, false, 'SSE response ended when the GET request finished reading');

      ctx.eventBus.push('session/item', {
        sessionId: 's1',
        item: { id: 'after-read', kind: 'tool', title: 'Read file', status: 'in_progress' },
      });
      const batch = await stream.waitForEvent((b) =>
        b.events?.some((e) => e.type === 'session/item' && e.payload?.item?.id === 'after-read'),
      );
      assert.ok(batch.seq >= 1);
    } finally {
      stream.req.destroy();
    }
  } finally {
    await sseServer.close();
    ctx.cleanup();
  }
});

test('close() racing with start() leaves the server closed with no client config (#36)', async () => {
  const ctx = setupHub();
  const sseServer = createSseServer({ hub: ctx.hub, eventBus: ctx.eventBus, heartbeatMs: 100 });
  try {
    const starting = sseServer.start();
    await sseServer.close();
    await starting;
    assert.equal(sseServer.getClientConfig(), null);
    await assert.rejects(() => sseServer.start(), /closed/i);
  } finally {
    await sseServer.close();
    ctx.cleanup();
  }
});

test('exceeding maxStreams returns 503 with Too many streams (#36)', async () => {
  const ctx = setupHub();
  const sseServer = createSseServer({
    hub: ctx.hub,
    eventBus: ctx.eventBus,
    heartbeatMs: 120,
    maxStreams: 1,
  });
  try {
    const { url, token } = await sseServer.start();
    const stream = await openSseStream(`${url}?token=${token}&afterSeq=0&viewId=sse-cap`);
    try {
      assert.equal(stream.res.statusCode, 200);
      await stream.waitForChunk((txt) => txt.includes(': ok'));

      const rejected = await fetch(`${url}?token=${token}`);
      assert.equal(rejected.status, 503);
      assert.deepEqual(await rejected.json(), { error: 'Too many streams' });
    } finally {
      stream.req.destroy();
    }
  } finally {
    await sseServer.close();
    ctx.cleanup();
  }
});
