import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
    eventBus,
    workspaceStore,
    sessionStore,
    client,
    cleanup: async () => {
      await client.close();
      hub.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('MCP server exposes 7 model-visible tools, 25 app-only tools, and single UI entrypoint on open_acp', async () => {
  const ctx = await setupServer();
  try {
    const { tools } = await ctx.client.listTools();
    const modelTools = tools.filter((t) => !t._meta?.ui?.visibility?.includes('app') || t._meta?.ui?.visibility?.includes('model'));
    const appOnlyTools = tools.filter((t) => Array.isArray(t._meta?.ui?.visibility) && t._meta.ui.visibility.length === 1 && t._meta.ui.visibility[0] === 'app');

    assert.deepEqual(
      modelTools.map((t) => t.name).sort(),
      ['acp_delegate', 'acp_list_agents', 'acp_read_session', 'acp_run_set', 'acp_run_set_status', 'acp_wait', 'open_acp'],
    );
    assert.match(tools.find((t) => t.name === 'acp_wait').inputSchema.properties.waitSec.description, /max 300/);
    assert.equal(appOnlyTools.length, 25);
    assert.ok(appOnlyTools.some((t) => t.name === 'acp_elicitation_respond'));
    assert.ok(appOnlyTools.some((t) => t.name === 'acp_workspace_widgets'));
    assert.ok(appOnlyTools.some((t) => t.name === 'acp_session_changeset'));
    assert.ok(appOnlyTools.some((t) => t.name === 'acp_run_set_list'));
    assert.ok(appOnlyTools.some((t) => t.name === 'acp_run_set_delete'));
    assert.ok(appOnlyTools.some((t) => t.name === 'acp_queue_list'));
    assert.ok(appOnlyTools.some((t) => t.name === 'acp_queue_update'));
    assert.ok(appOnlyTools.some((t) => t.name === 'acp_queue_move'));
    assert.ok(appOnlyTools.some((t) => t.name === 'acp_queue_remove'));
    assert.ok(appOnlyTools.some((t) => t.name === 'acp_workspace_presets'));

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

test('acp_run_set_list returns workspace-scoped Run-Sets for the History inbox (#151)', async () => {
  const ctx = await setupServer();
  try {
    const result = await ctx.client.callTool({ name: 'acp_run_set_list', arguments: {} });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, { runSets: [], runs: [] });
    assert.match(result.content?.[0]?.text || '', /0 Run-Sets/);
  } finally {
    await ctx.cleanup();
  }
});

test('acp_delegate reports terminal headless-blocked needs_permission without a dead waiter command (#69)', async () => {
  const ctx = await setupServer();
  try {
    const result = await ctx.client.callTool({ name: 'acp_delegate', arguments: { prompt: '[ask]', waitSec: 5 } });
    assert.equal(result.structuredContent.status, 'needs_permission');
    // The turn already ended, so no stateFile/waitCmd for a dead waiter may be returned.
    assert.equal(result.structuredContent.stateFile, undefined);
    assert.equal(result.structuredContent.waitCmd, undefined);
    const text = result.content[0].text;
    assert.doesNotMatch(text, /Waiter:/);
    // Actionable guidance instead of a "run the waiter again" dead end.
    assert.match(text, /ACP pane/i);
    assert.match(text, /Auto/i);
  } finally { await ctx.cleanup(); }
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
    assert.ok(fireRes.structuredContent.stateFile.startsWith(path.join(ctx.dir, 'turns')));
    assert.match(fireRes.structuredContent.waitCmd, /acp-wait\.mjs/);
    assert.match(fireRes.content[0].text, new RegExp(fireRes.structuredContent.stateFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(fireRes.content[0].text, /Waiter: node/);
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

test('acp_wait exposes exact waiter paths and after-seq command for pending permissions', async () => {
  const ctx = await setupServer();
  try {
    ctx.eventBus.markPollerSeen('permission-wait-test');
    const first = await ctx.client.callTool({ name: 'acp_delegate', arguments: { prompt: '[ask]', waitSec: 0 } });
    assert.equal(first.structuredContent.status, 'running');
    let permission;
    for (let i = 0; i < 50 && !permission; i += 1) {
      permission = ctx.eventBus.listPendingPermissions()[0];
      if (!permission) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(permission);
    const pending = await ctx.client.callTool({
      name: 'acp_wait',
      arguments: { sessionId: first.structuredContent.sessionId, turnId: first.structuredContent.turnId, waitSec: 0 },
    });
    assert.equal(pending.structuredContent.status, 'needs_permission');
    assert.ok(pending.structuredContent.stateFile.startsWith(path.join(ctx.dir, 'turns')));
    assert.match(pending.structuredContent.waitCmd, new RegExp(`--after-seq ${pending.structuredContent.seq}`));
    assert.match(pending.content[0].text, /Waiter: node/);
    ctx.eventBus.respondPermission(permission.permissionId, { outcome: 'selected', optionId: 'allow_once' });
    const resumed = await ctx.client.callTool({
      name: 'acp_wait',
      arguments: { sessionId: first.structuredContent.sessionId, turnId: first.structuredContent.turnId, waitSec: 5 },
    });
    assert.equal(resumed.structuredContent.status, 'completed');
  } finally { await ctx.cleanup(); }
});

test('acp_list_agents reports Open tabs with sessionId, status, title, and Other workspace sessions (#65)', async () => {
  const ctx = await setupServer();
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    // Seed sessions across two conversations; createdAt ascends with each create.
    const sessA = ctx.sessionStore.create({ sessionId: 'sess_tab_old', agentId: 'mock', cwd: ctx.repo });
    await sleep(6);
    const sessB = ctx.sessionStore.create({ sessionId: 'sess_tab_mid', agentId: 'mock', cwd: ctx.repo });
    await sleep(6);
    const sessC = ctx.sessionStore.create({ sessionId: 'sess_tab_run', agentId: 'mock', cwd: ctx.repo });
    await sleep(6);
    const sessD = ctx.sessionStore.create({ sessionId: 'sess_other_convo', agentId: 'claude', cwd: ctx.repo });
    await sleep(6);
    const sessE = ctx.sessionStore.create({ sessionId: 'sess_no_convo', agentId: 'codex', cwd: ctx.repo });

    const convoId = 'conv_tab_test';
    ctx.sessionStore.update(sessA.sessionId, { conversationId: convoId, title: 'Refactor parser' });
    ctx.sessionStore.update(sessC.sessionId, { conversationId: convoId, title: 'Draft release notes' });
    // sessB updated last so it is the newest conversation session -> active tab.
    ctx.sessionStore.update(sessB.sessionId, {
      conversationId: convoId,
      title: 'Fix flaky test',
      modelId: 'mock-sonnet',
    });
    ctx.sessionStore.update(sessD.sessionId, { conversationId: 'conv_other', title: 'Older convo' });
    ctx.sessionStore.update(sessE.sessionId, { title: 'No convo' });

    // Point the workspace hook at the conversation so boot.workspace.conversationId is set.
    writeFileSync(
      path.join(ctx.dir, 'active-workspace.json'),
      JSON.stringify({ cwd: ctx.repo, workspacePaths: [ctx.repo], conversationId: convoId, updatedAt: Date.now() }),
    );

    // Fire-and-forget turn on sess_tab_run so it shows as `running`.
    const fireRes = await ctx.client.callTool({
      name: 'acp_delegate',
      arguments: { sessionId: sessC.sessionId, prompt: '[slow:2000]', waitSec: 0 },
    });
    assert.equal(fireRes.structuredContent.status, 'running');

    // Re-apply titles (delegation may rename the session from the prompt). The delegated
    // (running) session must be the newest-updated conversation session so it is the
    // [active] tab — update it last so the ordering does not depend on same-ms ties.
    ctx.sessionStore.update(sessA.sessionId, { title: 'Refactor parser' });
    ctx.sessionStore.update(sessD.sessionId, { title: 'Older convo' });
    ctx.sessionStore.update(sessE.sessionId, { title: 'No convo' });
    ctx.sessionStore.update(sessB.sessionId, { title: 'Fix flaky test' });
    ctx.sessionStore.update(sessC.sessionId, { title: 'Draft release notes' });

    const res = await ctx.client.callTool({ name: 'acp_list_agents', arguments: {} });
    const text = res.content?.[0]?.text || '';

    assert.match(text, /Open tabs: /);
    // The delegated (running) session is also the focused/active tab.
    assert.match(text, /\[active\] sess_tab_run \(mock, running, "Draft release notes"\)/);
    assert.match(text, /sess_tab_old \(mock, idle, "Refactor parser"\)/);
    assert.match(text, /sess_tab_mid \(mock\/mock-sonnet, idle, "Fix flaky test"\)/);
    assert.ok(!text.includes('[active] sess_tab_mid'), 'only one tab may carry the [active] marker');
    // Tab order follows TopBar: createdAt ascending.
    assert.ok(text.indexOf('sess_tab_old') < text.indexOf('sess_tab_mid'));
    assert.ok(text.indexOf('sess_tab_mid') < text.indexOf('sess_tab_run'));
    // Sessions outside the current conversation show up separately.
    assert.match(text, /Other workspace sessions: .*sess_other_convo \(claude, idle, "Older convo"\)/);
    assert.match(text, /sess_no_convo \(codex, idle, "No convo"\)/);
    assert.ok(text.indexOf('Other workspace sessions:') > text.indexOf('Open tabs:'));

    assert.equal(res.structuredContent.activeSessionId, 'sess_tab_run');
    assert.deepEqual(res.structuredContent.runningSessionIds, ['sess_tab_run']);
  } finally {
    await ctx.cleanup();
  }
});

test('acp_list_agents prints "Open tabs: none." when no sessions exist (#65)', async () => {
  const ctx = await setupServer();
  try {
    const res = await ctx.client.callTool({ name: 'acp_list_agents', arguments: {} });
    assert.match(res.content?.[0]?.text || '', /Open tabs: none\./);
    assert.equal(res.structuredContent.activeSessionId, null);
    assert.deepEqual(res.structuredContent.runningSessionIds, []);
  } finally {
    await ctx.cleanup();
  }
});

test('rules/AGENTS.md documents tab routing, drop-offs, and headless background runs (#65)', async () => {
  const md = readFileSync(path.resolve('rules/AGENTS.md'), 'utf8');
  // Open-tab sessionId matching before routing to a named tab.
  assert.match(md, /`Open tabs:`/);
  assert.match(md, /sessionId`?\s+to\s+`acp_delegate`/);
  assert.match(md, /reuse the active idle tab/);
  assert.match(md, /`newSession: true`/);
  // Fire-and-forget drop-offs: waitSec: 0 without acp_wait.
  assert.match(md, /`waitSec: 0` and do NOT call `acp_wait`/);
  assert.match(md, /drop this off to X/);
  // Headless background routing.
  assert.match(md, /`scripts\/acp-run\.mjs`/);
  assert.match(md, /`acp-headless`/);
  assert.match(md, /run it in background/);
});

test('acp_delegate exposes stageOnly/queueIfBusy and formats staged + queued drop-offs (#66)', async () => {
  const ctx = await setupServer();
  try {
    const { tools } = await ctx.client.listTools();
    const delegateTool = tools.find((t) => t.name === 'acp_delegate');
    assert.equal(delegateTool.inputSchema.properties.stageOnly?.type, 'boolean');
    assert.equal(delegateTool.inputSchema.properties.queueIfBusy?.type, 'boolean');

    const created = await ctx.client.callTool({
      name: 'acp_session_create',
      arguments: { agentId: 'mock', cwd: ctx.repo },
    });
    const sessionId = created.structuredContent.session.sessionId;

    // stageOnly -> a composer draft, no turn started.
    const staged = await ctx.client.callTool({
      name: 'acp_delegate',
      arguments: { prompt: 'draft this in the tab', sessionId, stageOnly: true },
    });
    assert.equal(staged.isError, undefined);
    assert.equal(staged.structuredContent.status, 'staged');
    assert.equal(staged.structuredContent.sessionId, sessionId);
    assert.equal(staged.structuredContent.stagedText, 'draft this in the tab');
    assert.match(
      staged.content?.[0]?.text || '',
      new RegExp(`Staged draft in composer for session ${sessionId} \\(no turn started\\)\\.`),
    );

    const opened = await ctx.hub.openSession(sessionId);
    assert.equal(opened.stagedDraft, 'draft this in the tab');

    // queueIfBusy -> queued follow-up on a busy tab.
    const running = await ctx.client.callTool({
      name: 'acp_delegate',
      arguments: { sessionId, prompt: '[slow:1500]', waitSec: 0 },
    });
    assert.equal(running.structuredContent.status, 'running');

    const queued = await ctx.client.callTool({
      name: 'acp_delegate',
      arguments: { prompt: 'queued follow-up', sessionId, queueIfBusy: true },
    });
    assert.equal(queued.isError, undefined);
    assert.equal(queued.structuredContent.status, 'queued');
    assert.equal(queued.structuredContent.queuePosition, 1);
    assert.match(
      queued.content?.[0]?.text || '',
      new RegExp(
        `Queued follow-up #1 on busy session ${sessionId}; it will start automatically when the active turn finishes\\.`,
      ),
    );

    // Without queueIfBusy the busy session still errors out as before.
    const busy = await ctx.client.callTool({
      name: 'acp_delegate',
      arguments: { prompt: 'collide', sessionId },
    });
    assert.equal(busy.isError, true);
    assert.match(busy.content?.[0]?.text || '', /busy/i);

    // The agent-facing rules document both drop-off primitives.
    const rules = readFileSync(path.resolve('rules/AGENTS.md'), 'utf8');
    assert.match(rules, /`queueIfBusy: true`/);
    assert.match(rules, /`stageOnly: true`/);
  } finally {
    await ctx.cleanup();
  }
});

test('acp_delegate and acp_wait return a bounded summary for completed, failed-tool and needs_permission turns (#98)', async () => {
  const ctx = await setupServer();
  try {
    const failed = await ctx.client.callTool({ name: 'acp_delegate', arguments: { prompt: '[tools:3][fail]', waitSec: 20 } });
    const sc = failed.structuredContent;
    assert.equal(sc.status, 'completed');
    assert.ok(sc.summary.toolFailures.count >= 1);
    assert.ok(sc.summary.toolFailures.labels.length >= 1);
    assert.ok(sc.summary.lastAssistantExcerpt.length <= 1500);
    assert.ok(Array.isArray(sc.touchedFiles), 'touchedFiles stays backward compatible');
    assert.ok(Array.isArray(sc.summary.filesTouched));
    const again = await ctx.client.callTool({ name: 'acp_wait', arguments: { sessionId: sc.sessionId, turnId: sc.turnId, waitSec: 0 } });
    assert.deepEqual(again.structuredContent.summary, sc.summary);

    const blocked = await ctx.client.callTool({ name: 'acp_delegate', arguments: { prompt: '[ask]', waitSec: 5 } });
    assert.equal(blocked.structuredContent.status, 'needs_permission');
    assert.ok(blocked.structuredContent.summary.pendingPermission, 'paused turns summarize the pending permission');
  } finally { await ctx.cleanup(); }
});

test('acp_list_agents exposes queue state; app-only draft/queue tools work (#99)', async () => {
  const ctx = await setupServer();
  try {
    const first = await ctx.client.callTool({ name: 'acp_delegate', arguments: { prompt: '[slow:1500]', waitSec: 0 } });
    const sid = first.structuredContent.sessionId;
    const queued = await ctx.client.callTool({ name: 'acp_delegate', arguments: { prompt: 'later', sessionId: sid, queueIfBusy: true, waitSec: 0 } });
    assert.equal(queued.structuredContent.status, 'queued');
    const list = await ctx.client.callTool({ name: 'acp_list_agents', arguments: {} });
    assert.deepEqual(list.structuredContent.queues[sid], { count: 1, paused: false, previews: ['later'] });
    assert.match(list.content[0].text, /running, 1 queued/);

    const saved = await ctx.client.callTool({ name: 'acp_draft_save', arguments: { sessionId: sid, text: 'wip', files: ['a.ts'] } });
    assert.equal(saved.structuredContent.ok, true);
    const missing = await ctx.client.callTool({ name: 'acp_draft_save', arguments: { sessionId: 'nope', text: 'x' } });
    assert.equal(missing.isError, true);

    const cleared = await ctx.client.callTool({ name: 'acp_queue_clear', arguments: { sessionId: sid } });
    assert.equal(cleared.structuredContent.queue.count, 0);
    await ctx.client.callTool({ name: 'acp_wait', arguments: { sessionId: sid, waitSec: 10 } });
  } finally { await ctx.cleanup(); }
});
