import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
import { normalizeToolCallMessage } from '../src/server/index.mjs';

async function setupServer() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-mcp-'));
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(path.join(repo, 'hello.ts'), 'export const x = 1;\n');
  const htmlPath = path.join(dir, 'app.html');
  writeFileSync(htmlPath, '<!DOCTYPE html><html><body>ACP</body></html>', 'utf8');
  writeFileSync(
    path.join(dir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock', name: 'Mock', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );

  const prefsStore = createPrefsStore(dir);
  prefsStore.save({ agent: 'mock', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dir, prefsStore, repo);
  const sessionStore = createSessionStore(dir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: dir });
  const eventBus = createEventBus();
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus });
  const server = createAcpServer({ hub, workspaceStore, eventBus, appHtmlPath: htmlPath });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    dir,
    repo,
    hub,
    workspaceStore,
    client,
    cleanup: async () => {
      await client.close();
      hub.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('MCP server exposes 5 model-visible tools, 12 app-only tools, and single UI entrypoint on open_acp', async () => {
  const ctx = await setupServer();
  try {
    const { tools } = await ctx.client.listTools();
    const modelTools = tools.filter((t) => !t._meta?.ui?.visibility?.includes('app') || t._meta?.ui?.visibility?.includes('model'));
    const appOnlyTools = tools.filter((t) => Array.isArray(t._meta?.ui?.visibility) && t._meta.ui.visibility.length === 1 && t._meta.ui.visibility[0] === 'app');

    assert.deepEqual(
      modelTools.map((t) => t.name).sort(),
      ['acp_delegate', 'acp_list_agents', 'acp_read_session', 'acp_wait', 'open_acp'],
    );
    assert.equal(appOnlyTools.length, 12);

    const uiTools = tools.filter((t) => t._meta?.ui?.resourceUri);
    assert.deepEqual(uiTools.map((t) => t.name), ['open_acp']);
    assert.equal(uiTools[0]._meta.ui.resourceUri, APP_URI);
    assert.deepEqual(uiTools[0]._meta['com.google.antigravity/ui'].entrypoints, [
      { type: 'aux_pane', title: 'ACP' },
      { type: 'global', title: 'ACP' },
    ]);

    const res = await ctx.client.readResource({ uri: APP_URI });
    assert.equal(res.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.match(res.contents[0].text, /<!DOCTYPE html>/);
  } finally {
    await ctx.cleanup();
  }
});

test('MCP server tools handle open_acp, delegation, file search, poll, and CoercingStdioServerTransport helper', async () => {
  const ctx = await setupServer();
  try {
    const openEmpty = await ctx.client.callTool({ name: 'open_acp', arguments: {} });
    assert.equal(openEmpty.isError, undefined);
    assert.equal(openEmpty.structuredContent.workspace.cwd, ctx.repo);

    const openWithCwd = await ctx.client.callTool({ name: 'open_acp', arguments: { cwd: '/tmp' } });
    assert.equal(openWithCwd.structuredContent.initialCwd, '/tmp');
    assert.equal(ctx.workspaceStore.getActiveState().pinned, false);

    const agentsRes = await ctx.client.callTool({ name: 'acp_list_agents', arguments: {} });
    assert.ok(agentsRes.structuredContent.agents.some((a) => a.id === 'mock'));

    const delRes = await ctx.client.callTool({ name: 'acp_delegate', arguments: { prompt: 'ping mcp', waitSec: 5 } });
    assert.equal(delRes.structuredContent.status, 'completed');
    assert.match(delRes.structuredContent.responseText, /ping mcp/);

    const readRes = await ctx.client.callTool({ name: 'acp_read_session', arguments: { sessionId: delRes.structuredContent.sessionId } });
    assert.ok(readRes.structuredContent.turns.length >= 2);

    const filesRes = await ctx.client.callTool({ name: 'acp_workspace_files', arguments: { cwd: ctx.repo, query: 'hel' } });
    assert.deepEqual(filesRes.structuredContent.files, ['hello.ts']);

    const delSessRes = await ctx.client.callTool({
      name: 'acp_session_delete',
      arguments: { sessionId: delRes.structuredContent.sessionId },
    });
    assert.equal(delSessRes.structuredContent.ok, true);
    assert.equal(delSessRes.structuredContent.agentDeleted, true);
    assert.equal(delSessRes.structuredContent.agentClosed, false);

    const pollRes = await ctx.client.callTool({ name: 'acp_poll', arguments: { afterSeq: 0, timeoutMs: 60, viewId: 'test-v' } });
    assert.ok(Array.isArray(pollRes.structuredContent.events));

    const coerced = normalizeToolCallMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'open_acp', arguments: '{"cwd":"/tmp"}' },
    });
    assert.deepEqual(coerced.params.arguments, { cwd: '/tmp' });
  } finally {
    await ctx.cleanup();
  }
});

test('src/server/index.mjs starts and answers MCP initialize when invoked via symlinked plugin path', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-sym-srv-'));
  const linkedRepo = path.join(dir, 'acp-agy');
  symlinkSync(path.resolve('.'), linkedRepo, 'dir');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(linkedRepo, 'src', 'server', 'index.mjs')],
    env: { ...process.env, ACP_AGY_DATA_DIR: dir },
  });
  const client = new Client({ name: 'sym-test', version: '0.1.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.ok(tools.some((t) => t.name === 'open_acp'));
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acp_list_agents exposes prefs.modelsByAgent defaults and cached model IDs in text summary (#28)', async () => {
  const ctx = await setupServer();
  try {
    await ctx.hub.probeAgent('mock', ctx.repo);
    await ctx.client.callTool({
      name: 'acp_session_configure',
      arguments: { agentId: 'mock', modelId: 'mock-opus' },
    });

    const agentsRes = await ctx.client.callTool({ name: 'acp_list_agents', arguments: {} });
    const text = agentsRes.content?.[0]?.text || '';
    assert.match(text, /mock-opus/);
    assert.match(text, /mock-sonnet/);
    assert.equal(agentsRes.structuredContent.prefs.modelsByAgent.mock, 'mock-opus');
    assert.ok(
      agentsRes.structuredContent.agents
        .find((a) => a.id === 'mock')
        ?.capabilities?.models?.some((m) => m.id === 'mock-sonnet'),
    );
  } finally {
    await ctx.cleanup();
  }
});

test('acp_delegate and acp_wait do not emit noisy progress notifications and support waitSec: 0 (#32)', async () => {
  const ctx = await setupServer();
  try {
    // Warm up session so waitSec: 0 measures immediate return without spawn overhead
    await ctx.client.callTool({ name: 'acp_session_create', arguments: { agentId: 'mock', cwd: ctx.repo } });

    const delegateProgress = [];
    const started = Date.now();
    const fireRes = await ctx.client.callTool(
      { name: 'acp_delegate', arguments: { prompt: '[slow:700]', waitSec: 0 } },
      undefined,
      { onprogress: (p) => delegateProgress.push(p) },
    );
    const elapsed = Date.now() - started;
    assert.equal(fireRes.structuredContent.status, 'running');
    assert.ok(fireRes.structuredContent.sessionId);
    assert.ok(fireRes.structuredContent.turnId);
    assert.ok(elapsed < 250, `Expected immediate return for waitSec: 0, took ${elapsed}ms`);
    assert.equal(delegateProgress.length, 0, 'acp_delegate must not emit noisy notifications/progress');

    const waitProgress = [];
    const waitRes = await ctx.client.callTool(
      {
        name: 'acp_wait',
        arguments: {
          sessionId: fireRes.structuredContent.sessionId,
          turnId: fireRes.structuredContent.turnId,
          waitSec: 5,
        },
      },
      undefined,
      { onprogress: (p) => waitProgress.push(p) },
    );
    assert.equal(waitRes.structuredContent.status, 'completed');
    assert.match(waitRes.structuredContent.responseText, /chunk-0/);
    assert.equal(waitProgress.length, 0, 'acp_wait must not emit noisy notifications/progress');

    // Also verify a waiting acp_delegate call with progressToken emits zero progress notifications
    const blockingProgress = [];
    const blockingRes = await ctx.client.callTool(
      { name: 'acp_delegate', arguments: { prompt: '[slow:250]', waitSec: 5 } },
      undefined,
      { onprogress: (p) => blockingProgress.push(p) },
    );
    assert.equal(blockingRes.structuredContent.status, 'completed');
    assert.equal(blockingProgress.length, 0, 'waiting acp_delegate must not emit noisy notifications/progress');
  } finally {
    await ctx.cleanup();
  }
});
