import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CodexBridge } from '../codex-bridge.mjs';
import { createCodexPanelServer } from '../server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MOCK_SERVER = path.join(__dirname, 'mock-app-server.mjs');
const DIST_HTML = path.join(__dirname, '..', 'dist', 'app.html');

async function createTestHarness() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'codex-panel-test-'));
  const bridge = new CodexBridge({
    codexBin: process.execPath,
    spawnArgs: [MOCK_SERVER],
  });
  const server = createCodexPanelServer({
    bridge,
    dataDir,
    appHtmlPath: DIST_HTML,
    defaultCwd: '/tmp/default-ws',
  });
  const client = new Client({ name: 'test-client', version: '0.1.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    bridge,
    dataDir,
    async cleanup() {
      await client.close();
      await server.close();
      bridge.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('test_lists_entrypoint_and_app_only_tools', async () => {
  const h = await createTestHarness();
  try {
    const { tools } = await h.client.listTools();
    const openTool = tools.find((t) => t.name === 'open_codex');
    assert.ok(openTool, 'open_codex tool must exist');
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://codex-panel/app.html');
    assert.deepEqual(openTool._meta?.['com.google.antigravity/ui']?.entrypoints, [
      { type: 'aux_pane', title: 'Codex' },
      { type: 'global', title: 'Codex' },
    ]);

    const appTools = tools.filter((t) => t.name.startsWith('codex_'));
    const expectedAppNames = [
      'codex_bootstrap',
      'codex_prefs_save',
      'codex_thread_start',
      'codex_thread_open',
      'codex_turn_start',
      'codex_turn_interrupt',
      'codex_approval_respond',
      'codex_poll',
    ];
    for (const name of expectedAppNames) {
      const tool = appTools.find((t) => t.name === name);
      assert.ok(tool, `Expected app-only tool ${name}`);
      assert.deepEqual(tool._meta?.ui?.visibility, ['app']);
    }
  } finally {
    await h.cleanup();
  }
});

test('test_open_codex_with_empty_args_and_resource_read', async () => {
  const h = await createTestHarness();
  try {
    const res = await h.client.callTool({ name: 'open_codex', arguments: {} });
    assert.equal(res.isError, undefined);
    assert.equal(res.structuredContent.prefs.cwd, '/tmp/default-ws');
    assert.equal(res.structuredContent.prefs.sandbox, 'workspace-write');
    assert.equal(res.structuredContent.prefs.approvalPolicy, 'on-request');

    const { resources } = await h.client.listResources();
    assert.equal(resources.length, 1);
    assert.equal(resources[0].uri, 'ui://codex-panel/app.html');
    assert.equal(resources[0].mimeType, 'text/html;profile=mcp-app');

    const read = await h.client.readResource({ uri: 'ui://codex-panel/app.html' });
    assert.equal(read.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.match(read.contents[0].text, /<!DOCTYPE html>/i);
  } finally {
    await h.cleanup();
  }
});

test('test_bootstrap_thread_turn_and_prefs_persistence', async () => {
  const h = await createTestHarness();
  try {
    const boot = await h.client.callTool({ name: 'codex_bootstrap', arguments: {} });
    const sc = boot.structuredContent;
    assert.equal(sc.account.account.email, 'test@example.com');
    assert.equal(sc.models[0].id, 'gpt-5.4');
    assert.equal(sc.threads[0].id, 'thr_1');
    assert.equal(sc.rateLimits.rateLimits.primary.usedPercent, 12);

    const started = await h.client.callTool({
      name: 'codex_thread_start',
      arguments: { cwd: '/tmp/my-repo', model: 'gpt-5.4', sandbox: 'read-only', approvalPolicy: 'on-request' },
    });
    assert.equal(started.structuredContent.thread.id, 'thr_new');

    const savedPrefs = JSON.parse(readFileSync(path.join(h.dataDir, 'prefs.json'), 'utf8'));
    assert.equal(savedPrefs.cwd, '/tmp/my-repo');
    assert.equal(savedPrefs.sandbox, 'read-only');

    const turnRes = await h.client.callTool({
      name: 'codex_turn_start',
      arguments: {
        threadId: 'thr_new',
        text: 'Hello world',
        cwd: '/tmp/my-repo',
        model: 'gpt-5.4',
        effort: 'high',
        sandbox: 'workspace-write',
        approvalPolicy: 'on-request',
      },
    });
    const echo = turnRes.structuredContent.turn.echoParams;
    assert.deepEqual(echo.input, [{ type: 'text', text: 'Hello world', text_elements: [] }]);
    assert.deepEqual(echo.sandboxPolicy, {
      type: 'workspaceWrite',
      writableRoots: ['/tmp/my-repo'],
      networkAccess: false,
      excludeTmpdirEnvVar: false,
      excludeSlashTmp: false,
    });
    assert.equal(echo.effort, 'high');

    const opened = await h.client.callTool({
      name: 'codex_thread_open',
      arguments: { threadId: 'thr_1' },
    });
    assert.equal(opened.structuredContent.thread.id, 'thr_1');
    assert.equal(opened.structuredContent.items.length, 2);
    assert.equal(opened.structuredContent.items[1].text, 'Hello from Codex!');

    const polled = await h.client.callTool({
      name: 'codex_poll',
      arguments: { afterSeq: 0, timeoutMs: 200 },
    });
    assert.ok(polled.structuredContent.events.length > 0);
  } finally {
    await h.cleanup();
  }
});

test('test_invalid_approval_returns_non_crashing_error', async () => {
  const h = await createTestHarness();
  try {
    const res = await h.client.callTool({
      name: 'codex_approval_respond',
      arguments: { approvalId: 'missing-999', decision: 'accept' },
    });
    assert.equal(res.structuredContent.ok, false);
    assert.match(res.structuredContent.error, /not found|already/i);
  } finally {
    await h.cleanup();
  }
});

test('test_turn_start_auto_resumes_after_child_crash', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'codex-panel-crash-'));
  const bridge = new CodexBridge({
    codexBin: process.execPath,
    spawnArgs: [MOCK_SERVER],
    spawnEnv: { ...process.env, MOCK_MODE: 'require-loaded' },
  });
  const server = createCodexPanelServer({
    bridge,
    dataDir,
    appHtmlPath: DIST_HTML,
    defaultCwd: '/tmp/default-ws',
  });
  const client = new Client({ name: 'test-client', version: '0.1.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const started = await client.callTool({ name: 'codex_thread_start', arguments: { cwd: '/tmp/proj' } });
    const threadId = started.structuredContent.thread.id;

    // Trigger crash mid-turn
    await assert.rejects(() =>
      client.callTool({
        name: 'codex_turn_start',
        arguments: { threadId, text: '__CRASH__' },
      }),
    );

    // Next turn on the same threadId must auto-resume on the restarted child
    const recovered = await client.callTool({
      name: 'codex_turn_start',
      arguments: { threadId, text: 'After crash' },
    });
    assert.equal(recovered.isError, undefined);
    assert.equal(recovered.structuredContent.turn.id, 'turn_live_1');
  } finally {
    await client.close();
    await server.close();
    bridge.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('test_bootstrap_surfaces_error_when_bridge_crashes_mid_bootstrap', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'codex-panel-booterr-'));
  const bridge = new CodexBridge({
    codexBin: process.execPath,
    spawnArgs: [MOCK_SERVER],
    spawnEnv: { ...process.env, MOCK_MODE: 'crash-after-init' },
  });
  const server = createCodexPanelServer({
    bridge,
    dataDir,
    appHtmlPath: DIST_HTML,
    defaultCwd: '/tmp/default-ws',
  });
  const client = new Client({ name: 'test-client', version: '0.1.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    const res = await client.callTool({ name: 'codex_bootstrap', arguments: {} });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /exited|error/i);
  } finally {
    await client.close();
    await server.close();
    bridge.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('test_approval_respond_and_turn_interrupt_end_to_end', async () => {
  const h = await createTestHarness();
  try {
    const boot = await h.client.callTool({ name: 'codex_bootstrap', arguments: {} });
    const startSeq = boot.structuredContent.seq;
    await h.client.callTool({
      name: 'codex_turn_start',
      arguments: { threadId: 'thr_1', text: '__APPROVAL__' },
    });

    const polled = await h.client.callTool({
      name: 'codex_poll',
      arguments: { afterSeq: startSeq, timeoutMs: 2000 },
    });
    assert.equal(polled.structuredContent.pendingApprovals.length, 1);
    const approvalId = polled.structuredContent.pendingApprovals[0].approvalId;

    const reply = await h.client.callTool({
      name: 'codex_approval_respond',
      arguments: { approvalId, decision: 'accept' },
    });
    assert.equal(reply.structuredContent.ok, true);

    const interrupted = await h.client.callTool({
      name: 'codex_turn_interrupt',
      arguments: { threadId: 'thr_1', turnId: 'turn_live_1' },
    });
    assert.equal(interrupted.structuredContent.ok, true);
  } finally {
    await h.cleanup();
  }
});
