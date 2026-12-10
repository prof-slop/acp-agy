import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { APP_URI, createAcpServer } from '../src/server/mcp-server.mjs';
import { createSseServer } from '../src/server/sse-server.mjs';
import {
  WIDGET_CSP_HEADER,
  createWidgetStore,
  resolveValidatedSavePath,
  safeWidgetId,
} from '../src/server/widget-store.mjs';

function setupWidgetEnv() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-genui-'));
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, 'hello.ts'), 'export const x = 1;\n');
  writeFileSync(
    path.join(dir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock', name: 'Mock', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  const htmlPath = path.join(dir, 'app.html');
  writeFileSync(htmlPath, '<!DOCTYPE html><html><body>ACP</body></html>', 'utf8');

  const prefsStore = createPrefsStore(dir);
  prefsStore.save({ agent: 'mock', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dir, prefsStore, repo);
  const sessionStore = createSessionStore(dir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: dir });
  const eventBus = createEventBus({ wakeDelayMs: 10 });
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus, dataDir: dir });
  const widgetStore = createWidgetStore(dir);
  const created = [];
  const sseServer = createSseServer({
    hub,
    eventBus,
    heartbeatMs: 100,
    widgetStore,
    onWidgetCreated: (record) => {
      created.push(record);
      return hub.recordWidget(record);
    },
    getWorkspaceRoots: () => [repo],
  });

  return {
    dir,
    repo,
    htmlPath,
    prefsStore,
    workspaceStore,
    sessionStore,
    eventBus,
    hub,
    widgetStore,
    sseServer,
    created,
    async cleanup() {
      await sseServer.close();
      await hub.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function postWidget(origin, token, body, headers) {
  return fetch(`${origin}/widgets`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { 'X-ACP-Token': token } : {}),
      ...(headers || {}),
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

function parseViewerPayload(html) {
  const match = html.match(/<script id="acp-widget-payload" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(match, 'viewer must embed the JSON payload');
  return JSON.parse(match[1]);
}

test('#157 POST /widgets authenticates, persists, emits transcript item, and serves the CSP viewer', async () => {
  const env = setupWidgetEnv();
  try {
    const session = env.sessionStore.create({ sessionId: 'sess_widget_main', agentId: 'mock', cwd: env.repo });
    const info = await env.sseServer.start();
    const wrongToken = '0'.repeat(info.token.length);

    const missing = await postWidget(info.origin, null, { sessionId: session.sessionId, title: 'Nope', html: '<div>no</div>' });
    assert.equal(missing.status, 401);
    const bad = await postWidget(info.origin, wrongToken, { sessionId: session.sessionId, title: 'Nope', html: '<div>no</div>' });
    assert.equal(bad.status, 401);
    assert.equal(env.created.length, 0, 'rejected posts must not invoke onWidgetCreated');

    const ok = await postWidget(info.origin, info.token, {
      sessionId: session.sessionId,
      title: 'Parabola',
      html: '<div>ok</div>',
      libraries: ['jsxgraph'],
      height: 360,
    });
    assert.equal(ok.status, 200);
    const okBody = await ok.json();
    assert.equal(okBody.ok, true);
    const widget = okBody.widget;
    assert.equal(safeWidgetId(widget.id), widget.id);
    assert.equal(widget.mode, 'inline');
    assert.equal(widget.title, 'Parabola');
    assert.deepEqual(widget.libraries, ['jsxgraph']);
    assert.equal(widget.height, 360);
    assert.equal(typeof widget.createdAt, 'number');
    assert.equal(widget.mirroredPath, undefined);

    const stored = env.widgetStore.get(widget.id);
    assert.ok(stored, 'widget must be persisted in the widget store');
    assert.equal(stored.html, '<div>ok</div>');
    assert.equal(stored.sessionId, session.sessionId);
    assert.equal(env.created.length, 1);
    assert.equal(env.created[0].id, widget.id);

    const transcript = env.sessionStore.readTranscript(session.sessionId);
    const item = transcript.find((entry) => entry.kind === 'widget');
    assert.ok(item, 'idle recordWidget must append a widget transcript item');
    assert.equal(item.widgetId, widget.id);
    assert.equal(item.widgetMode, 'inline');
    assert.equal(item.title, 'Parabola');
    assert.deepEqual(item.libraries, ['jsxgraph']);
    assert.equal(item.height, 360);
    assert.equal(item.createdAt, widget.createdAt);
    assert.equal(item.turnId, null);

    // GET /widgets/:id accepts the header token or ?token=.
    const byHeader = await fetch(`${info.origin}/widgets/${widget.id}`, { headers: { 'X-ACP-Token': info.token } });
    assert.equal(byHeader.status, 200);
    assert.equal((await byHeader.json()).widget.html, '<div>ok</div>');
    const byQuery = await fetch(`${info.origin}/widgets/${widget.id}?token=${info.token}`);
    assert.equal(byQuery.status, 200);
    const unauthenticated = await fetch(`${info.origin}/widgets/${widget.id}`);
    assert.equal(unauthenticated.status, 401);
    const missingWidget = await fetch(`${info.origin}/widgets/does-not-exist?token=${info.token}`);
    assert.equal(missingWidget.status, 404);

    // GET /widget/:id viewer: exact CSP, no-store, escaped payload.
    const viewer = await fetch(`${info.origin}/widget/${widget.id}?token=${info.token}`);
    assert.equal(viewer.status, 200);
    assert.equal(viewer.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(viewer.headers.get('content-security-policy'), WIDGET_CSP_HEADER);
    assert.equal(viewer.headers.get('cache-control'), 'no-store');
    const viewerHtml = await viewer.text();
    assert.equal(parseViewerPayload(viewerHtml).html, '<div>ok</div>');
    assert.ok(viewerHtml.includes('data-mode="inline"'), 'inline records default to inline viewer mode');
    assert.ok(viewerHtml.includes('window.askAgent'), 'viewer runtime must bridge askAgent');

    const darkExpanded = await fetch(`${info.origin}/widget/${widget.id}?token=${info.token}&theme=dark&mode=expanded`);
    const darkHtml = await darkExpanded.text();
    assert.ok(darkHtml.includes('data-theme="dark"'));
    assert.ok(darkHtml.includes('data-mode="expanded"'));

    const badTokenViewer = await fetch(`${info.origin}/widget/${widget.id}?token=${wrongToken}`);
    assert.equal(badTokenViewer.status, 401);

    const pruned = await fetch(`${info.origin}/widget/pruned-widget-1?token=${info.token}`);
    assert.equal(pruned.status, 404);
    assert.equal(pruned.headers.get('content-security-policy'), WIDGET_CSP_HEADER);
    assert.equal(pruned.headers.get('cache-control'), 'no-store');
    assert.match(pruned.headers.get('content-type') || '', /^text\/html/);
    assert.match(await pruned.text(), /Widget no longer cached/);

    // Invalid JSON and invalid ids are 400s, oversize bodies are 413s.
    const invalidJson = await postWidget(info.origin, info.token, '{nope');
    assert.equal(invalidJson.status, 400);
    const invalidId = await postWidget(info.origin, info.token, {
      id: '../bad',
      sessionId: session.sessionId,
      html: '<div>x</div>',
    });
    assert.equal(invalidId.status, 400);
    const oversize = await postWidget(info.origin, info.token, {
      sessionId: session.sessionId,
      title: 'Huge',
      html: `<div>${'x'.repeat(1_700_000)}</div>`,
    });
    assert.equal(oversize.status, 413);
  } finally {
    await env.cleanup();
  }
});

test('#157 POST /widgets reopens pane widgets by id/latest and mirrors savePath inside the workspace only', async () => {
  const env = setupWidgetEnv();
  try {
    const session = env.sessionStore.create({ sessionId: 'sess_widget_pane', agentId: 'mock', cwd: env.repo });
    const info = await env.sseServer.start();

    const first = await (
      await postWidget(info.origin, info.token, {
        sessionId: session.sessionId,
        title: 'First',
        html: '<div>first</div>',
        libraries: ['jsxgraph'],
        height: 300,
      })
    ).json();
    const firstId = first.widget.id;

    // Pane records default the viewer to expanded mode.
    const paneCreate = await (
      await postWidget(info.origin, info.token, {
        sessionId: session.sessionId,
        mode: 'pane',
        title: 'Dashboard',
        html: '<div>dash</div>',
        height: 500,
      })
    ).json();
    assert.equal(paneCreate.widget.mode, 'pane');
    const paneViewer = await (await fetch(`${info.origin}/widget/${paneCreate.widget.id}?token=${info.token}`)).text();
    assert.ok(paneViewer.includes('data-mode="expanded"'), 'pane records default to expanded viewer mode');

    const createdBefore = env.created.length;
    const reopened = await postWidget(info.origin, info.token, { id: firstId, sessionId: session.sessionId, mode: 'pane' });
    assert.equal(reopened.status, 200);
    const reopenedBody = await reopened.json();
    assert.equal(reopenedBody.widget.id, firstId);
    assert.equal(reopenedBody.widget.mode, 'pane');
    assert.equal(reopenedBody.widget.title, 'First');
    assert.equal(env.created.length, createdBefore + 1);
    assert.equal(env.created.at(-1).mode, 'pane');
    assert.equal(env.widgetStore.get(firstId).mode, 'pane');

    let transcript = env.sessionStore.readTranscript(session.sessionId);
    const firstItems = transcript.filter((entry) => entry.kind === 'widget' && entry.widgetId === firstId);
    assert.equal(firstItems.length, 2, 'reopen appends a new transcript item instead of replacing the inline one');
    assert.notEqual(firstItems[0].id, firstItems[1].id);
    assert.equal(firstItems[1].widgetMode, 'pane');

    // Latest-for-session reopen needs neither id nor html (open_dashboard({}) parity).
    // Reopens preserve createdAt, so "latest" is still the most recently created widget.
    const latest = await postWidget(info.origin, info.token, { sessionId: session.sessionId, mode: 'pane' });
    assert.equal(latest.status, 200);
    assert.equal((await latest.json()).widget.id, paneCreate.widget.id, 'latest is the newest created widget for the session');

    const unknownSession = await postWidget(info.origin, info.token, { sessionId: 'sess-no-widgets', mode: 'pane' });
    assert.equal(unknownSession.status, 404);

    // savePath re-export inside the workspace writes a standalone document.
    const mirrored = await postWidget(info.origin, info.token, {
      id: firstId,
      sessionId: session.sessionId,
      mode: 'pane',
      savePath: 'exports/dashboard.html',
    });
    assert.equal(mirrored.status, 200);
    const mirroredBody = await mirrored.json();
    const expectedPath = path.join(env.repo, 'exports', 'dashboard.html');
    assert.equal(mirroredBody.widget.mirroredPath, expectedPath);
    assert.ok(existsSync(expectedPath));
    const standalone = readFileSync(expectedPath, 'utf8');
    assert.match(standalone, /^<!DOCTYPE html>/i);
    assert.ok(standalone.includes('<div>first</div>'));
    assert.ok(standalone.includes('https://cdn.jsdelivr.net/npm/jsxgraph/distrib/jsxgraphcore.js'));

    // Escapes and non-.html paths are rejected before anything is written.
    const outsidePath = path.join(env.dir, 'outside-widget.html');
    const escape = await postWidget(info.origin, info.token, {
      id: firstId,
      sessionId: session.sessionId,
      mode: 'pane',
      savePath: outsidePath,
    });
    assert.equal(escape.status, 400);
    assert.match((await escape.json()).error || '', /outside/i);
    assert.ok(!existsSync(outsidePath));

    const wrongExt = await postWidget(info.origin, info.token, {
      id: firstId,
      sessionId: session.sessionId,
      mode: 'pane',
      savePath: path.join(env.repo, 'notes.txt'),
    });
    assert.equal(wrongExt.status, 400);
    assert.ok(!existsSync(path.join(env.repo, 'notes.txt')));

    transcript = env.sessionStore.readTranscript(session.sessionId);
    assert.ok(transcript.some((entry) => entry.kind === 'widget' && entry.widgetMode === 'pane'));
  } finally {
    await env.cleanup();
  }
});

test('#157 MCP app resource meta advertises frameDomains alongside connect/resource domains', async () => {
  const env = setupWidgetEnv();
  const server = createAcpServer({
    hub: env.hub,
    workspaceStore: env.workspaceStore,
    eventBus: env.eventBus,
    sseServer: env.sseServer,
    appHtmlPath: env.htmlPath,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'genui-meta-test', version: '0.1.0' });
  try {
    const info = await env.sseServer.start();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const expectedMeta = {
      ui: {
        prefersBorder: false,
        csp: {
          connectDomains: [info.origin],
          frameDomains: [info.origin],
          resourceDomains: ['https://cdn.jsdelivr.net'],
        },
      },
    };
    const listed = await client.listResources();
    assert.deepEqual(listed.resources[0]._meta, expectedMeta);
    const read = await client.readResource({ uri: APP_URI });
    assert.deepEqual(read.contents[0]._meta, expectedMeta);
  } finally {
    await client.close();
    await env.cleanup();
  }
});

test('#157 hub.recordWidget finalizes the streaming assistant bubble first and keeps prose in order', async () => {
  const env = setupWidgetEnv();
  try {
    const { session } = await env.hub.createSession({ agentId: 'mock', cwd: env.repo });
    const started = await env.hub.sendUserPrompt({ sessionId: session.sessionId, text: '[slow:1200]' });
    assert.ok(started.turnId);

    // Wait until the assistant bubble is visibly streaming, then emit the widget mid-turn.
    let beforeWidget = null;
    for (let i = 0; i < 200 && !beforeWidget; i += 1) {
      const items = env.sessionStore.readTranscript(session.sessionId);
      beforeWidget = items.find((entry) => entry.kind === 'assistant' && entry.streaming && /chunk-0/.test(entry.text || ''));
      if (!beforeWidget) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(beforeWidget, 'assistant bubble must be streaming before the widget lands');

    const seqBefore = env.eventBus.getSeq();
    const record = env.widgetStore.save({
      sessionId: session.sessionId,
      mode: 'inline',
      title: 'Live chart',
      html: '<div>live</div>',
      libraries: ['d3'],
      height: 320,
    });
    const item = env.hub.recordWidget(record);
    assert.ok(item, 'recordWidget must return the transcript item');
    assert.equal(item.kind, 'widget');
    assert.equal(item.widgetId, record.id);
    assert.equal(item.widgetMode, 'inline');
    assert.equal(item.turnId, started.turnId, 'mid-turn widgets attach to the active turn');

    const polled = await env.eventBus.poll(seqBefore, 300, 'genui-record-test');
    assert.ok(
      polled.events.some(
        (evt) => evt.type === 'session/item' && evt.payload?.sessionId === session.sessionId && evt.payload?.item?.kind === 'widget',
      ),
      'recordWidget must broadcast session/item',
    );

    const waited = await env.hub.waitForTurn({ sessionId: session.sessionId, turnId: started.turnId, waitSec: 10 });
    assert.equal(waited.status, 'completed');

    const transcript = env.sessionStore.readTranscript(session.sessionId);
    const widgetIndex = transcript.findIndex((entry) => entry.kind === 'widget' && entry.widgetId === record.id);
    assert.ok(widgetIndex > 0, 'widget must appear after the pre-widget prose');
    const preWidget = transcript[widgetIndex - 1];
    assert.equal(preWidget.kind, 'assistant');
    assert.equal(preWidget.streaming, false, 'the open assistant bubble must be finalized before the widget');
    assert.match(preWidget.text || '', /chunk-0/);
    const postWidgetItem = transcript[widgetIndex + 1];
    assert.ok(postWidgetItem, 'prose after the widget must start a fresh item below it');
    assert.equal(postWidgetItem.kind, 'assistant');
    assert.notEqual(postWidgetItem.id, preWidget.id);
    assert.match(postWidgetItem.text || '', /chunk-9/, 'later chunks land in the post-widget bubble');

    // Idle sessions record cleanly too (no active turn to finalize).
    const idleRecord = env.widgetStore.save({
      sessionId: session.sessionId,
      mode: 'pane',
      title: 'After turn',
      html: '<div>after</div>',
      libraries: [],
      height: 400,
    });
    const idleItem = env.hub.recordWidget(idleRecord);
    assert.equal(idleItem.widgetMode, 'pane');
    assert.equal(idleItem.turnId, null);
    assert.deepEqual(env.sessionStore.readTranscript(session.sessionId).at(-1), idleItem);
  } finally {
    await env.cleanup();
  }
});

test('#157 acp-genui stdio MCP server advertises guarded instructions and forwards widgets to the loopback host', async () => {
  const env = setupWidgetEnv();
  let client = null;
  try {
    const session = env.sessionStore.create({ sessionId: 'sess_genui_stdio', agentId: 'mock', cwd: env.repo });
    const info = await env.sseServer.start();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve('src/server/genui-mcp.mjs')],
      env: {
        ...process.env,
        ACP_AGY_WIDGET_ENDPOINT: `${info.origin}/widgets`,
        ACP_AGY_WIDGET_TOKEN: info.token,
        ACP_AGY_SESSION_ID: session.sessionId,
        ACP_AGY_WORKSPACE_CWD: env.repo,
      },
    });
    client = new Client({ name: 'genui-stdio-test', version: '0.1.0' });
    await client.connect(transport);

    assert.equal(client.getServerVersion()?.name, 'acp-genui');
    const instructions = client.getInstructions() || '';
    assert.match(instructions, /no eval/i);
    assert.match(instructions, /curve/);
    assert.match(instructions, /functiongraph/);
    assert.match(instructions, /<= 430px/);
    assert.match(instructions, /fetch\(\)/);
    assert.match(instructions, /--background/);
    assert.match(instructions, /window\.askAgent/);
    assert.match(instructions, /window\.updateModelContext/);
    assert.match(instructions, /__GENUI_CLEANUP__/);
    for (const preset of ['jsxgraph', 'plotly', 'three', 'chartjs', 'jstat', 'mermaid', 'd3', 'katex', 'tailwind']) {
      assert.ok(instructions.includes(preset), `instructions must name the ${preset} preset`);
    }

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ['open_dashboard', 'render_widget', 'widget_guide']);
    const renderTool = tools.find((t) => t.name === 'render_widget');
    assert.deepEqual(renderTool.inputSchema.required, ['html']);
    const dashboardTool = tools.find((t) => t.name === 'open_dashboard');
    assert.ok(dashboardTool.inputSchema.properties.id, 'open_dashboard must accept an id');

    const rendered = await client.callTool({
      name: 'render_widget',
      arguments: { title: 'Parabola', html: '<div>ok</div>', libraries: ['jsxgraph'], height: 360 },
    });
    assert.equal(rendered.isError, undefined);
    const renderedText = rendered.content?.[0]?.text || '';
    const renderedMatch = renderedText.match(/Rendered "Parabola" \(([^)]+)\) inline\./);
    assert.ok(renderedMatch, `unexpected render confirmation: ${renderedText}`);
    const widgetId = renderedMatch[1];
    assert.equal(env.created.length, 1, 'render_widget must trigger onWidgetCreated via the loopback host');
    assert.equal(env.created[0].id, widgetId);
    assert.equal(env.created[0].mode, 'inline');
    assert.equal(env.created[0].sessionId, session.sessionId);
    assert.deepEqual(env.widgetStore.get(widgetId)?.libraries, ['jsxgraph']);
    assert.equal(env.widgetStore.get(widgetId)?.height, 360);

    const opened = await client.callTool({ name: 'open_dashboard', arguments: { id: widgetId } });
    assert.equal(opened.isError, undefined);
    assert.match(opened.content?.[0]?.text || '', new RegExp(`Opened "Parabola" \\(${widgetId}\\) in expanded view\\.`));
    assert.equal(env.created.at(-1).mode, 'pane');
    assert.equal(env.widgetStore.get(widgetId)?.mode, 'pane', 'open_dashboard reopens the stored widget as pane');

    const openedLatest = await client.callTool({ name: 'open_dashboard', arguments: {} });
    assert.equal(openedLatest.isError, undefined);
    assert.match(openedLatest.content?.[0]?.text || '', /in expanded view\./);

    // Empty/whitespace html counts as omitted: reopen by id, never overwrite.
    const openedEmpty = await client.callTool({ name: 'open_dashboard', arguments: { id: widgetId, html: '' } });
    assert.equal(openedEmpty.isError, undefined);
    assert.match(openedEmpty.content?.[0]?.text || '', new RegExp(`Opened "Parabola" \\(${widgetId}\\) in expanded view\\.`));
    assert.equal(env.widgetStore.get(widgetId).html, '<div>ok</div>', 'empty html must not overwrite the stored widget');

    const openedWhitespace = await client.callTool({ name: 'open_dashboard', arguments: { id: widgetId, html: '   ' } });
    assert.equal(openedWhitespace.isError, undefined);
    assert.equal(env.widgetStore.get(widgetId).html, '<div>ok</div>', 'whitespace html must not overwrite the stored widget');
    assert.equal(env.widgetStore.get(widgetId).mode, 'pane');

    const missingHtml = await client.callTool({ name: 'render_widget', arguments: { title: 'Broken' } });
    assert.equal(missingHtml.isError, true);
    assert.match(missingHtml.content?.[0]?.text || '', /html/i);
  } finally {
    if (client) await client.close().catch(() => {});
    await env.cleanup();
  }
});

test('#157 src/server/index.mjs wires the widget store, SSE endpoints, and hub.recordWidget end to end', async () => {
  const indexSrc = readFileSync(path.resolve('src/server/index.mjs'), 'utf8');
  assert.match(indexSrc, /createWidgetStore\(dataDir\)/);
  assert.match(indexSrc, /getWidgetServerConfig/);
  assert.match(indexSrc, /onWidgetCreated/);
  assert.match(indexSrc, /recordWidget/);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-genui-index-'));
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(dir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock', name: 'Mock', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve('src/server/index.mjs')],
    env: { ...process.env, ACP_AGY_DATA_DIR: dir },
  });
  const client = new Client({ name: 'genui-index-test', version: '0.1.0' });
  try {
    await client.connect(transport);
    const createdSession = await client.callTool({
      name: 'acp_session_create',
      arguments: { agentId: 'mock', cwd: repo },
    });
    const sessionId = createdSession.structuredContent.session.sessionId;
    await client.callTool({
      name: 'acp_workspace_widgets',
      arguments: { cwd: repo, enabled: true, sessionId },
    });
    const boot = await client.callTool({ name: 'acp_bootstrap', arguments: {} });
    const sse = boot.structuredContent.sse;
    assert.ok(sse?.url && sse?.token, 'bootstrap must expose the live SSE/widget endpoint config');
    const origin = new URL(sse.url).origin;

    const posted = await postWidget(origin, sse.token, {
      sessionId,
      title: 'Index widget',
      html: '<div>from index</div>',
      libraries: ['katex'],
      height: 280,
    });
    assert.equal(posted.status, 200);
    const widgetId = (await posted.json()).widget.id;

    const viewer = await fetch(`${origin}/widget/${widgetId}?token=${sse.token}`);
    assert.equal(viewer.status, 200);
    assert.equal(viewer.headers.get('content-security-policy'), WIDGET_CSP_HEADER);

    const read = await client.callTool({ name: 'acp_read_session', arguments: { sessionId } });
    const widgetItem = read.structuredContent.turns.find((entry) => entry.kind === 'widget');
    assert.ok(widgetItem, 'index-wired POST must append a widget transcript item');
    assert.equal(widgetItem.widgetId, widgetId);
    assert.equal(widgetItem.widgetMode, 'inline');

    await client.callTool({
      name: 'acp_workspace_widgets',
      arguments: { cwd: repo, enabled: false, sessionId },
    });
    const stalePost = await postWidget(origin, sse.token, {
      sessionId,
      title: 'Stale widget',
      html: '<div>should be rejected</div>',
    });
    assert.equal(stalePost.status, 409, 'disabled session bindings cannot persist stale widget calls');
  } finally {
    await client.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#157 POST /widgets treats empty/whitespace html as omitted and reopens the stored widget', async () => {
  const env = setupWidgetEnv();
  try {
    const session = env.sessionStore.create({ sessionId: 'sess_widget_empty', agentId: 'mock', cwd: env.repo });
    const info = await env.sseServer.start();
    const createdRes = await postWidget(info.origin, info.token, {
      sessionId: session.sessionId,
      title: 'Keep me',
      html: '<div>original</div>',
    });
    assert.equal(createdRes.status, 200);
    const widgetId = (await createdRes.json()).widget.id;

    for (const html of ['', '   ']) {
      const reopened = await postWidget(info.origin, info.token, {
        id: widgetId,
        sessionId: session.sessionId,
        mode: 'pane',
        html,
      });
      assert.equal(reopened.status, 200);
      const body = await reopened.json();
      assert.equal(body.widget.id, widgetId);
      assert.equal(body.widget.mode, 'pane');
      assert.equal(env.widgetStore.get(widgetId).html, '<div>original</div>', 'empty html must not overwrite the stored widget');
    }
  } finally {
    await env.cleanup();
  }
});

test('#157 host getWorkspaceRoots returning [] rejects savePath even when body.workspaceCwd is provided', async () => {
  for (const getWorkspaceRoots of [() => [], () => { throw new Error('roots boom'); }]) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-genui-roots-'));
    const repo = path.join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    const widgetStore = createWidgetStore(dir);
    const created = [];
    const sseServer = createSseServer({
      hub: {},
      eventBus: createEventBus({ wakeDelayMs: 10 }),
      heartbeatMs: 100,
      widgetStore,
      onWidgetCreated: (record) => created.push(record),
      getWorkspaceRoots,
    });
    try {
      const info = await sseServer.start();
      const saveTarget = path.join(repo, 'exports', 'dashboard.html');
      const res = await postWidget(info.origin, info.token, {
        sessionId: 'sess_roots',
        workspaceCwd: repo,
        cwd: repo,
        title: 'Confined',
        html: '<div>confined</div>',
        savePath: 'exports/dashboard.html',
      });
      assert.equal(res.status, 400, 'body workspaceCwd must not widen confinement when the host returned no roots');
      assert.ok(!existsSync(saveTarget), 'no standalone file may be written');
      assert.equal(created.length, 0, 'a rejected savePath must not persist or emit a widget');
    } finally {
      await sseServer.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('#157 savePath is validated before save and the file is written only after the store accepts the payload', async () => {
  const env = setupWidgetEnv();
  try {
    const session = env.sessionStore.create({ sessionId: 'sess_widget_order', agentId: 'mock', cwd: env.repo });
    const info = await env.sseServer.start();

    // resolveValidatedSavePath is pure: it resolves inside the roots and
    // creates nothing on disk.
    const resolvedTarget = resolveValidatedSavePath({
      savePath: 'exports/validated.html',
      workspaceRoots: [env.repo],
    });
    assert.equal(resolvedTarget, path.join(env.repo, 'exports', 'validated.html'));
    assert.ok(!existsSync(resolvedTarget), 'validation alone must not create the file');
    assert.throws(
      () => resolveValidatedSavePath({ savePath: path.join(env.dir, 'outside.html'), workspaceRoots: [env.repo] }),
      /outside/i,
    );

    // An invalid savePath must not persist the widget either.
    const first = await postWidget(info.origin, info.token, {
      sessionId: session.sessionId,
      title: 'Original',
      html: '<div>original</div>',
    });
    assert.equal(first.status, 200);
    const widgetId = (await first.json()).widget.id;
    const createdBefore = env.created.length;
    const badSave = await postWidget(info.origin, info.token, {
      id: widgetId,
      sessionId: session.sessionId,
      mode: 'pane',
      savePath: path.join(env.dir, 'escape.html'),
    });
    assert.equal(badSave.status, 400);
    assert.equal(env.widgetStore.get(widgetId).mode, 'inline', 'invalid savePath must not persist the update');
    assert.equal(env.created.length, createdBefore, 'invalid savePath must not emit a transcript widget');

    // An oversize payload (> store maxBytes, under the raw body cap) with a
    // valid savePath returns 400 and leaves NO .html file on disk.
    const hugeTarget = path.join(env.repo, 'exports', 'huge.html');
    const huge = await postWidget(info.origin, info.token, {
      sessionId: session.sessionId,
      title: 'Huge',
      html: `<div>${'x'.repeat(1_580_000)}</div>`,
      savePath: 'exports/huge.html',
    });
    assert.equal(huge.status, 400);
    assert.match((await huge.json()).error || '', /too large|maxBytes/i);
    assert.ok(!existsSync(hugeTarget), 'oversize payload must not leave an orphaned .html file');
    assert.equal(env.created.length, createdBefore, 'oversize payload must not emit a transcript widget');
  } finally {
    await env.cleanup();
  }
});

test('#157 src/server/index.mjs scopes getWorkspaceRoots strictly to the known session', () => {
  const indexSrc = readFileSync(path.resolve('src/server/index.mjs'), 'utf8');
  assert.match(indexSrc, /const session = sessionId \? sessionStore\.get\(sessionId\) : null;/);
  assert.match(indexSrc, /if \(session\) \{[\s\S]*?add\(session\.cwd\);/);
  assert.match(
    indexSrc,
    /session\.conversationId && active\.conversationId === session\.conversationId/,
    'conversation paths are added only when the active workspace is that session conversation',
  );
  assert.ok(
    !indexSrc.includes('add(sessionId ? sessionStore.get(sessionId)?.cwd : null)'),
    'the active workspace must not be appended unconditionally alongside a session cwd',
  );
});
