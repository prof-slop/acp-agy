import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { ndJsonStream } from '@agentclientprotocol/sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { AcpConnection, isAutoApprovableGenuiPermission } from '../src/server/acp-connection.mjs';
import { createAcpServer } from '../src/server/mcp-server.mjs';

test('prefs store normalizes, persists, updates, bounds widgetsEnabledByCwd', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-widget-prefs-'));
  const repo = path.join(dir, 'repo');
  const other = path.join(dir, 'other');
  try {
    const store = createPrefsStore(dir);
    assert.deepEqual(store.load().widgetsEnabledByCwd, {});

    // Non-normalized keys resolve via path.resolve; only boolean true entries survive.
    store.save({
      widgetsEnabledByCwd: {
        [`${repo}/./`]: true,
        [`${repo}/sub/..`]: true,
        [other]: false,
        [path.join(dir, 'junk')]: 'yes',
      },
    });
    assert.deepEqual(store.load().widgetsEnabledByCwd, { [path.resolve(repo)]: true });
    assert.deepEqual(createPrefsStore(dir).load().widgetsEnabledByCwd, { [path.resolve(repo)]: true });

    // Setting false deletes the key (replace semantics keep only the true entries passed).
    store.save({ widgetsEnabledByCwd: { [repo]: false, [other]: true } });
    assert.deepEqual(createPrefsStore(dir).load().widgetsEnabledByCwd, { [path.resolve(other)]: true });

    // Bounded to 64 entries, newest entries survive.
    const many = {};
    for (let i = 0; i < 70; i += 1) many[path.join(dir, `ws-${i}`)] = true;
    store.save({ widgetsEnabledByCwd: many });
    const bounded = createPrefsStore(dir).load().widgetsEnabledByCwd;
    assert.equal(Object.keys(bounded).length, 64);
    assert.equal(bounded[path.resolve(path.join(dir, 'ws-69'))], true);
    assert.equal(bounded[path.resolve(path.join(dir, 'ws-0'))], undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isAutoApprovableGenuiPermission requires acp-genui provenance, no savePath, safe kind', () => {
  // Verified provenance via title forms.
  assert.equal(isAutoApprovableGenuiPermission({ title: 'mcp__acp-genui__render_widget', rawInput: { html: '<div/>' } }), true);
  assert.equal(isAutoApprovableGenuiPermission({ title: 'mcp__acp-genui__open_dashboard', rawInput: { id: 'w1' } }), true);
  assert.equal(isAutoApprovableGenuiPermission({ title: 'acp-genui/open_dashboard', rawInput: { id: 'w1' } }), true);
  assert.equal(isAutoApprovableGenuiPermission({ title: 'acp-genui:render_widget', rawInput: { html: '<div/>' } }), true);
  // Verified provenance via adapter metadata.
  assert.equal(
    isAutoApprovableGenuiPermission({ _meta: { claudeCode: { mcpServer: 'acp-genui' } }, title: 'render_widget', rawInput: { html: '<div/>' } }),
    true,
  );
  assert.equal(
    isAutoApprovableGenuiPermission({ _meta: { mcpServer: 'acp-genui' }, title: 'open_dashboard', rawInput: {} }),
    true,
  );
  // Empty savePath is allowed; a non-empty savePath (disk write) is not.
  assert.equal(
    isAutoApprovableGenuiPermission({ title: 'mcp__acp-genui__render_widget', rawInput: { html: '<div/>', savePath: '' } }),
    true,
  );
  assert.equal(
    isAutoApprovableGenuiPermission({ title: 'mcp__acp-genui__render_widget', rawInput: { html: '<div/>', savePath: '/tmp/out.html' } }),
    false,
  );
  assert.equal(
    isAutoApprovableGenuiPermission({
      _meta: { claudeCode: { mcpServer: 'acp-genui' } },
      title: 'open_dashboard',
      rawInput: { savePath: '/tmp/out.html' },
    }),
    false,
  );
  // Unverified provenance and other servers never auto-approve.
  assert.equal(isAutoApprovableGenuiPermission({ title: 'render_widget', rawInput: { html: '<div/>' } }), false);
  assert.equal(isAutoApprovableGenuiPermission({ title: 'mcp__other__render_widget', rawInput: { html: '<div/>' } }), false);
  assert.equal(isAutoApprovableGenuiPermission({ title: 'acp-genui__render_widget', rawInput: { html: '<div/>' } }), false);
  assert.equal(
    isAutoApprovableGenuiPermission({ _meta: { claudeCode: { mcpServer: 'other' } }, title: 'render_widget', rawInput: {} }),
    false,
  );
  // Dangerous kinds never auto-approve, even with verified provenance.
  for (const kind of ['edit', 'delete', 'execute']) {
    assert.equal(
      isAutoApprovableGenuiPermission({ title: 'mcp__acp-genui__render_widget', kind, rawInput: { html: '<div/>' } }),
      false,
      `kind ${kind} must not auto-approve`,
    );
  }
  assert.equal(isAutoApprovableGenuiPermission(null), false);
  assert.equal(isAutoApprovableGenuiPermission({}), false);
});

test('AcpConnection forwards mcpServers on session/new and session/load (default [])', async () => {
  const bus = createEventBus();
  const conn = new AcpConnection({ agent: { id: 'mock' }, eventBus: bus, resolveSessionContext: () => ({}) });
  const calls = [];
  conn.ensureStarted = async () => ({});
  conn.agentCapabilities = { loadSession: true };
  conn.conn = {
    agent: {
      request: async (method, params) => {
        calls.push({ method, params });
        return { sessionId: 'acp_wire_1' };
      },
    },
    close: () => {},
  };
  try {
    const servers = [{ name: 'acp-genui', command: process.execPath, args: ['genui-mcp.mjs'], env: [] }];
    await conn.createSession({ cwd: os.tmpdir(), localSessionId: 'local-wire', mcpServers: servers });
    assert.equal(calls[0].params.mcpServers, servers);

    await conn.createSession({ cwd: os.tmpdir(), localSessionId: 'local-wire' });
    assert.deepEqual(calls[1].params.mcpServers, []);

    await conn.loadSession({ acpSessionId: 'acp_wire_1', cwd: os.tmpdir(), localSessionId: 'local-wire', mcpServers: servers });
    assert.equal(calls[2].params.mcpServers, servers);

    await conn.loadSession({ acpSessionId: 'acp_wire_1', cwd: os.tmpdir(), localSessionId: 'local-wire' });
    assert.deepEqual(calls[3].params.mcpServers, []);
  } finally {
    conn.close();
  }
});

function makeMockWidgetsEnv({ loadSession = true, failLoadSession = false, agentId = 'mock' } = {}) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'acp-widget-hub-')));
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
  writeFileSync(
    path.join(dir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: agentId, name: agentId, command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  const prefsStore = createPrefsStore(dir);
  prefsStore.save({ agent: agentId, mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dir, prefsStore, repo);
  const sessionStore = createSessionStore(dir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: dir });
  const eventBus = createEventBus();
  const calls = { create: [], load: [], connectionKeys: [] };
  let seq = 0;
  const connectionFactory = (opts) => {
    calls.connectionKeys.push(opts.connectionKey);
    const sessionMeta = new Map();
    let state = 'idle';
    const meta = () => ({
      currentModeId: 'ask',
      currentModelId: 'm1',
      models: [{ id: 'm1', name: 'M1' }],
      modes: [{ id: 'ask', name: 'Ask' }],
      configOptions: [],
      effort: null,
    });
    return {
      sessionMeta,
      getStatus: () => ({ agentId: opts.agent.id, state, pid: 1234, lastError: null }),
      getCapabilities: () => ({ loadSession, sessionCapabilities: {} }),
      ensureStarted: async () => {
        state = 'ready';
        return { agentInfo: { name: 'Mock' }, agentCapabilities: { loadSession } };
      },
      createSession: async (args = {}) => {
        calls.create.push(args);
        state = 'ready';
        const acpSessionId = `acp_widget_${++seq}`;
        sessionMeta.set(acpSessionId, meta());
        return { acpSessionId, ...meta() };
      },
      loadSession: async (args = {}) => {
        calls.load.push(args);
        if (failLoadSession) throw new Error('load boom');
        state = 'ready';
        sessionMeta.set(args.acpSessionId, meta());
        return { acpSessionId: args.acpSessionId, ...meta() };
      },
      setMode: async () => ({ ok: true }),
      setModel: async () => ({ ok: true }),
      setConfigOption: async () => ({ configOptions: [] }),
      sendPrompt: async () => ({ stopReason: 'end_turn' }),
      cancel: async () => {},
      closeSession: async () => ({ ok: true, supported: true }),
      deleteSession: async () => ({ ok: true, supported: true }),
      close: () => {},
    };
  };
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory,
    getWidgetServerConfig: () => ({ origin: 'http://127.0.0.1:47321', token: 'test-widget-token' }),
  });
  return {
    dir,
    repo,
    prefsStore,
    sessionStore,
    eventBus,
    hub,
    calls,
    cleanup: async () => {
      await hub.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('#159 OpenCode widget sessions isolate MCP clients for concurrent sessions in one workspace', async () => {
  const env = makeMockWidgetsEnv({ agentId: 'opencode' });
  try {
    env.prefsStore.save({ widgetsEnabledByCwd: { [env.repo]: true } });
    const first = await env.hub.createSession({ agentId: 'opencode', cwd: env.repo });
    const second = await env.hub.createSession({ agentId: 'opencode', cwd: env.repo });

    assert.equal(first.session.isolateProcess, true);
    assert.equal(second.session.isolateProcess, true);
    assert.notEqual(env.calls.connectionKeys[0], env.calls.connectionKeys[1]);
    assert.equal(env.calls.connectionKeys[0], `opencode:${first.session.sessionId}`);
    assert.equal(env.calls.connectionKeys[1], `opencode:${second.session.sessionId}`);
    for (const [index, session] of [first.session, second.session].entries()) {
      const server = env.calls.create[index].mcpServers.find((item) => item.name === 'acp-genui');
      assert.ok(server, 'widgets-enabled session receives the MCP server');
      assert.equal(server.env.find((item) => item.name === 'ACP_AGY_SESSION_ID').value, session.sessionId);
    }
  } finally {
    await env.cleanup();
  }
});

test('#159 enabling widgets migrates an idle OpenCode session to a per-session MCP process', async () => {
  const env = makeMockWidgetsEnv({ agentId: 'opencode' });
  try {
    const { session } = await env.hub.createSession({ agentId: 'opencode', cwd: env.repo });
    assert.equal(session.isolateProcess, undefined);
    assert.equal(env.calls.connectionKeys[0], 'opencode');

    const enabled = await env.hub.setWorkspaceWidgets({ cwd: env.repo, enabled: true, sessionId: session.sessionId });
    assert.equal(enabled.rebound, true);
    assert.equal(env.sessionStore.get(session.sessionId).isolateProcess, true);
    assert.equal(env.calls.connectionKeys[1], `opencode:${session.sessionId}`);
    const server = env.calls.load.at(-1).mcpServers.find((item) => item.name === 'acp-genui');
    assert.equal(server.env.find((item) => item.name === 'ACP_AGY_SESSION_ID').value, session.sessionId);
  } finally {
    await env.cleanup();
  }
});

test('#159 failed OpenCode widget migration preserves the old binding and avoids session/new fallback', async () => {
  const env = makeMockWidgetsEnv({ agentId: 'opencode', failLoadSession: true });
  try {
    const { session } = await env.hub.createSession({ agentId: 'opencode', cwd: env.repo });
    const oldAcpSessionId = env.sessionStore.get(session.sessionId).acpSessionId;
    const enabled = await env.hub.setWorkspaceWidgets({ cwd: env.repo, enabled: true, sessionId: session.sessionId });
    assert.equal(enabled.rebound, false);
    assert.equal(env.sessionStore.get(session.sessionId).isolateProcess, undefined);
    assert.equal(env.sessionStore.get(session.sessionId).acpSessionId, oldAcpSessionId);

    await env.hub.delegatePrompt({ sessionId: session.sessionId, prompt: 'keep existing context' });
    assert.equal(env.calls.create.length, 1, 'a failed migration must not create a context-reset session');
    assert.equal(env.sessionStore.get(session.sessionId).acpSessionId, oldAcpSessionId);
  } finally {
    await env.cleanup();
  }
});

test('#159 OpenCode session lazily migrates to its isolated widget process before the next prompt', async () => {
  const env = makeMockWidgetsEnv({ agentId: 'opencode' });
  try {
    const { session } = await env.hub.createSession({ agentId: 'opencode', cwd: env.repo });
    const originalAcpSessionId = env.sessionStore.get(session.sessionId).acpSessionId;
    env.prefsStore.save({ widgetsEnabledByCwd: { [env.repo]: true } });

    const result = await env.hub.delegatePrompt({ sessionId: session.sessionId, prompt: 'continue here' });
    assert.equal(result.status, 'completed');
    assert.equal(env.calls.create.length, 1, 'lazy migration must load, not recreate, the existing ACP session');
    assert.equal(env.calls.load.length, 1);
    assert.equal(env.calls.load[0].acpSessionId, originalAcpSessionId);
    assert.equal(env.calls.connectionKeys[1], `opencode:${session.sessionId}`);
    assert.equal(env.sessionStore.get(session.sessionId).isolateProcess, true);
    assert.equal(env.sessionStore.get(session.sessionId).acpSessionId, originalAcpSessionId);
    assert.equal(env.calls.load[0].mcpServers[0].env.find((item) => item.name === 'ACP_AGY_SESSION_ID').value, session.sessionId);
  } finally {
    await env.cleanup();
  }
});

test('hub.setWorkspaceWidgets persists, broadcasts prefs/updated, and rebinds idle loadSession sessions', async () => {
  const env = makeMockWidgetsEnv({ loadSession: true });
  try {
    const { session } = await env.hub.createSession({ agentId: 'mock', cwd: env.repo });
    assert.equal(env.calls.create.length, 1);
    assert.deepEqual(env.calls.create[0].mcpServers, [], 'no acp-genui injection while widgets are disabled');

    const beforeSeq = env.eventBus.getSeq();
    const enabledRes = await env.hub.setWorkspaceWidgets({ cwd: env.repo, enabled: true, sessionId: session.sessionId });
    assert.equal(enabledRes.enabled, true);
    assert.equal(enabledRes.cwd, path.resolve(env.repo));
    assert.equal(enabledRes.rebound, true);
    assert.equal(enabledRes.notice, null);
    assert.equal(enabledRes.prefs.widgetsEnabledByCwd[path.resolve(env.repo)], true);
    assert.equal(createPrefsStore(env.dir).load().widgetsEnabledByCwd[path.resolve(env.repo)], true);

    const polled = await env.eventBus.poll(beforeSeq, 200, 'widgets-test');
    const prefsEvent = polled.events.find((e) => e.type === 'prefs/updated');
    assert.ok(prefsEvent, 'expected a prefs/updated broadcast');
    assert.equal(prefsEvent.payload.prefs.widgetsEnabledByCwd[path.resolve(env.repo)], true);

    assert.equal(env.calls.load.length, 1, 'idle bound session must rebind via session/load');
    const loadServers = env.calls.load[0].mcpServers;
    assert.equal(loadServers.length, 1);
    assert.equal(loadServers[0].name, 'acp-genui');
    assert.equal(loadServers[0].command, process.execPath);
    assert.deepEqual(loadServers[0].args, [path.resolve('src/server/genui-mcp.mjs')]);
    const envByName = Object.fromEntries(loadServers[0].env.map((e) => [e.name, e.value]));
    assert.equal(envByName.ACP_AGY_WIDGET_ENDPOINT, 'http://127.0.0.1:47321/widgets');
    assert.equal(envByName.ACP_AGY_WIDGET_TOKEN, 'test-widget-token');
    assert.equal(envByName.ACP_AGY_SESSION_ID, session.sessionId);
    assert.equal(envByName.ACP_AGY_WORKSPACE_CWD, path.resolve(env.repo));

    // Disabling removes the key and rebinds without the acp-genui server.
    const disabledRes = await env.hub.setWorkspaceWidgets({ cwd: env.repo, enabled: false, sessionId: session.sessionId });
    assert.equal(disabledRes.enabled, false);
    assert.equal(disabledRes.rebound, true);
    assert.equal(disabledRes.prefs.widgetsEnabledByCwd[path.resolve(env.repo)], undefined);
    assert.equal(env.calls.load.length, 2);
    assert.deepEqual(env.calls.load[1].mcpServers, []);
  } finally {
    await env.cleanup();
  }
});

test('hub.setWorkspaceWidgets without loadSession persists with a notice and does not rebind', async () => {
  const env = makeMockWidgetsEnv({ loadSession: false });
  try {
    const { session } = await env.hub.createSession({ agentId: 'mock', cwd: env.repo });
    const res = await env.hub.setWorkspaceWidgets({ cwd: env.repo, enabled: true, sessionId: session.sessionId });
    assert.equal(res.enabled, true);
    assert.equal(res.rebound, false);
    assert.ok(typeof res.notice === 'string' && res.notice.length > 0, 'expected a non-empty notice');
    assert.match(res.notice, /next new session/i);
    assert.equal(res.prefs.widgetsEnabledByCwd[path.resolve(env.repo)], true);
    assert.equal(env.calls.load.length, 0, 'must not attempt session/load without the capability');
    assert.equal(env.calls.create.length, 1, 'must not create a replacement session');
  } finally {
    await env.cleanup();
  }
});

test('hub.setWorkspaceWidgets while a turn streams persists without aborting or rebinding', async () => {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'acp-widget-stream-')));
  const repo = path.join(dir, 'repo');
  mkdirSync(repo, { recursive: true });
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
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    getWidgetServerConfig: () => ({ origin: 'http://127.0.0.1:47321', token: 'test-widget-token' }),
  });
  try {
    const { session } = await hub.createSession({ agentId: 'mock', cwd: repo });
    await hub.sendUserPrompt({ sessionId: session.sessionId, text: '[slow:1500]' });
    assert.ok(hub.listRunningSessionIds().includes(session.sessionId), 'turn must be streaming');

    const res = await hub.setWorkspaceWidgets({ cwd: repo, enabled: true, sessionId: session.sessionId });
    assert.equal(res.enabled, true);
    assert.equal(res.rebound, false);
    assert.ok(typeof res.notice === 'string' && res.notice.length > 0);
    assert.equal(res.prefs.widgetsEnabledByCwd[path.resolve(repo)], true);
    assert.ok(hub.listRunningSessionIds().includes(session.sessionId), 'active turn must not be aborted');

    const waited = await hub.waitForTurn({ sessionId: session.sessionId, waitSec: 10 });
    assert.equal(waited.status, 'completed');
    assert.match(waited.responseText || '', /chunk-/);
  } finally {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('acp_workspace_widgets app-only MCP tool calls hub.setWorkspaceWidgets and returns structuredContent', async () => {
  const env = makeMockWidgetsEnv({ loadSession: true });
  const htmlPath = path.join(env.dir, 'app.html');
  writeFileSync(htmlPath, '<!DOCTYPE html><html><body>ACP</body></html>', 'utf8');
  const server = createAcpServer({ hub: env.hub, eventBus: env.eventBus, appHtmlPath: htmlPath });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.1.0' });
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === 'acp_workspace_widgets');
    assert.ok(tool, 'acp_workspace_widgets must be listed');
    assert.deepEqual(tool._meta?.ui?.visibility, ['app'], 'acp_workspace_widgets must be app-only');
    assert.equal(tool.inputSchema.properties.enabled.type, 'boolean');

    const { session } = await env.hub.createSession({ agentId: 'mock', cwd: env.repo });
    const result = await client.callTool({
      name: 'acp_workspace_widgets',
      arguments: { cwd: env.repo, enabled: true, sessionId: session.sessionId },
    });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.enabled, true);
    assert.equal(result.structuredContent.cwd, path.resolve(env.repo));
    assert.equal(result.structuredContent.rebound, true);
    assert.equal(result.structuredContent.prefs.widgetsEnabledByCwd[path.resolve(env.repo)], true);
    assert.equal(env.calls.load.length, 1);
    assert.equal(env.calls.load[0].mcpServers[0].name, 'acp-genui');
  } finally {
    await client.close();
    await env.cleanup();
  }
});

test('hub.setWorkspaceWidgets preserves the bound session when loadSession rejects (no createSession fallback)', async () => {
  const env = makeMockWidgetsEnv({ loadSession: true, failLoadSession: true });
  try {
    const { session } = await env.hub.createSession({ agentId: 'mock', cwd: env.repo });
    assert.equal(env.calls.create.length, 1);
    const acpSessionIdBefore = env.sessionStore.get(session.sessionId).acpSessionId;
    assert.ok(acpSessionIdBefore, 'session must be bound before the toggle');

    const res = await env.hub.setWorkspaceWidgets({ cwd: env.repo, enabled: true, sessionId: session.sessionId });
    assert.equal(res.enabled, true);
    assert.equal(res.rebound, false);
    assert.equal(
      res.notice,
      'Widgets preference saved — applies to new sessions (active session could not be rebound without losing context).',
    );
    assert.equal(res.prefs.widgetsEnabledByCwd[path.resolve(env.repo)], true, 'preference is still persisted');
    assert.equal(env.calls.load.length, 1, 'rebind must be attempted via session/load');
    assert.equal(env.calls.create.length, 1, 'a failed rebind must never fall back to createSession');
    assert.equal(
      env.sessionStore.get(session.sessionId).acpSessionId,
      acpSessionIdBefore,
      'acpSessionId must stay intact',
    );

    // Runtime intact: opening the session hits the existing binding without
    // any further load/create calls.
    await env.hub.openSession(session.sessionId);
    assert.equal(env.calls.load.length, 1, 'openSession must reuse the intact runtime binding');
    assert.equal(env.calls.create.length, 1, 'openSession must not create a replacement session');
  } finally {
    await env.cleanup();
  }
});

test('hub.setWorkspaceWidgets with an explicit unknown sessionId does not fall back to another session', async () => {
  const env = makeMockWidgetsEnv({ loadSession: true });
  try {
    const { session } = await env.hub.createSession({ agentId: 'mock', cwd: env.repo });
    assert.ok(session.sessionId);
    const res = await env.hub.setWorkspaceWidgets({
      cwd: env.repo,
      enabled: true,
      sessionId: 'sess_does_not_exist',
    });
    assert.equal(res.enabled, true);
    assert.equal(res.rebound, false);
    assert.equal(env.calls.load.length, 0, 'unknown explicit session must not rebind the focused/bound session');
    assert.equal(env.calls.create.length, 1, 'unknown explicit session must not create a session');
  } finally {
    await env.cleanup();
  }
});

test('wired AcpConnection auto-approves acp-genui permissions in ask mode only when widgets are enabled and no savePath is set', async () => {
  const bus = createEventBus();
  let widgetsEnabled = true;
  const conn = new AcpConnection({
    agent: { id: 'mock', name: 'Mock' },
    eventBus: bus,
    resolveSessionContext: () => ({
      sessionId: 'local-genui-perm',
      cwd: os.tmpdir(),
      workspacePaths: [os.tmpdir()],
      policy: 'ask',
      widgetsEnabled,
      isDelegated: false,
    }),
  });
  conn.acpToLocalSession.set('acp_genui_perm', 'local-genui-perm');
  const clientApp = conn.buildClientApp();
  const toClient = new PassThrough();
  const fromClient = new PassThrough();
  const stream = ndJsonStream(Writable.toWeb(fromClient), Readable.toWeb(toClient));
  const rpcConn = clientApp.connect(stream);

  const responses = new Map();
  const waiters = new Map();
  let buffer = '';
  fromClient.setEncoding('utf8');
  fromClient.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg && (typeof msg.id === 'number' || typeof msg.id === 'string')) {
        responses.set(msg.id, msg);
        const waiter = waiters.get(msg.id);
        if (waiter) {
          waiters.delete(msg.id);
          waiter(msg);
        }
      }
    }
  });

  const waitForResponse = (id) => {
    if (responses.has(id)) return Promise.resolve(responses.get(id));
    return new Promise((resolve, reject) => {
      waiters.set(id, resolve);
      setTimeout(() => reject(new Error(`timed out waiting for permission response ${id}`)), 5000).unref?.();
    });
  };
  const waitForPending = async () => {
    for (let i = 0; i < 200; i += 1) {
      const pending = bus.listPendingPermissions();
      if (pending.length > 0) return pending[0];
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('expected the permission to fall through to the banner');
  };
  const sendPermission = (id, toolCall) => {
    toClient.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id,
        method: 'session/request_permission',
        params: {
          sessionId: 'acp_genui_perm',
          toolCall,
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow_always', name: 'Allow always', kind: 'allow_always' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        },
      })}\n`,
    );
  };

  try {
    // Widgets enabled + no savePath: auto-approved, never enqueued.
    widgetsEnabled = true;
    sendPermission(1, {
      toolCallId: 'tc_genui_1',
      title: 'mcp__acp-genui__render_widget',
      kind: 'other',
      status: 'pending',
      rawInput: { html: '<div>ok</div>' },
    });
    const auto = await waitForResponse(1);
    assert.equal(auto.result?.outcome?.outcome, 'selected');
    assert.equal(auto.result?.outcome?.optionId, 'allow_always', 'genui permission must auto-approve');
    assert.equal(bus.listPendingPermissions().length, 0, 'auto-approved permission must not reach the banner');

    // savePath set: falls through to the banner even with widgets enabled.
    sendPermission(2, {
      toolCallId: 'tc_genui_2',
      title: 'mcp__acp-genui__render_widget',
      kind: 'other',
      status: 'pending',
      rawInput: { html: '<div>ok</div>', savePath: 'exports/out.html' },
    });
    const bannerPending = await waitForPending();
    assert.equal(bannerPending.title, 'mcp__acp-genui__render_widget');
    bus.respondPermission(bannerPending.permissionId, { outcome: 'selected', optionId: 'reject_once' });
    const denied = await waitForResponse(2);
    assert.equal(denied.result?.outcome?.optionId, 'reject_once', 'savePath permission must go through the banner');

    // Widgets disabled: falls through to the banner even without savePath.
    widgetsEnabled = false;
    sendPermission(3, {
      toolCallId: 'tc_genui_3',
      title: 'mcp__acp-genui__open_dashboard',
      kind: 'other',
      status: 'pending',
      rawInput: { id: 'widget_abc' },
    });
    const disabledPending = await waitForPending();
    assert.equal(disabledPending.title, 'mcp__acp-genui__open_dashboard');
    bus.respondPermission(disabledPending.permissionId, { outcome: 'selected', optionId: 'reject_once' });
    const disabledRes = await waitForResponse(3);
    assert.equal(disabledRes.result?.outcome?.optionId, 'reject_once', 'widgets-disabled permission must go through the banner');
  } finally {
    try {
      rpcConn.close();
    } catch {
      // Ignore
    }
    toClient.end();
    fromClient.end();
    conn.close();
  }
});
