import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { buildResumeCommand } from '../src/server/resume-command.mjs';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { AcpConnection, extractSessionMeta } from '../src/server/acp-connection.mjs';

test('agent-registry registers built-in agy provider with ACP_AGY_NESTED=1', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-reg-'));
  try {
    const reg = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: dir });
    const agy = reg.getAgent('agy');
    assert.ok(agy, 'agy built-in agent must be registered');
    assert.equal(agy.id, 'agy');
    assert.equal(agy.name, 'Antigravity');
    assert.equal(agy.command, 'agy');
    assert.deepEqual(agy.args, ['acp', '--stdio']);
    assert.deepEqual(agy.env, { ACP_AGY_NESTED: '1' });
    assert.equal(agy.builtIn, true);
    assert.equal(agy.hint, 'Install Antigravity CLI (`agy`) to enable.');

    const spawnEnv = reg.getSpawnEnv('agy');
    assert.equal(spawnEnv.ACP_AGY_NESTED, '1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp-server tool descriptions enumerate agy alongside claude, codex, opencode', async () => {
  const src = readFileSync(path.resolve('src/server/mcp-server.mjs'), 'utf8');
  assert.match(src, /claude,\s*codex,\s*opencode,\s*agy,\s*or custom/);
});

test('buildResumeCommand supports agy native TUI resume command', () => {
  assert.equal(buildResumeCommand('agy', 'conv-123'), 'agy --conversation conv-123');
  assert.equal(buildResumeCommand('agy', 'conv 123'), "agy --conversation 'conv 123'");
  assert.equal(buildResumeCommand('agy', ''), null);
});

test('agy cleanup helper validates session IDs and invokes execFile without shell', async () => {
  const { cleanAgyConversation, isValidAgySessionId } = await import('../src/server/agy-cleanup.mjs');

  assert.equal(isValidAgySessionId('conv-123_abc.1'), true);
  assert.equal(isValidAgySessionId(''), false);
  assert.equal(isValidAgySessionId('../etc/passwd'), false);
  assert.equal(isValidAgySessionId('conv;rm -rf /'), false);
  assert.equal(isValidAgySessionId('conv$(id)'), false);
  assert.equal(isValidAgySessionId('.hidden'), false);
  assert.equal(isValidAgySessionId('a'.repeat(129)), false);

  await assert.rejects(() => cleanAgyConversation('../bad'), /invalid/i);

  const calls = [];
  const fakeExecFile = (file, args, opts, cb) => {
    calls.push({ file, args, opts });
    cb(null, '', '');
  };
  const fakeRegistry = {
    getAgent: (id) => (id === 'agy' ? { id: 'agy', resolvedPath: '/usr/local/bin/agy' } : null),
  };

  await cleanAgyConversation('conv-42', { agentRegistry: fakeRegistry, execFileFn: fakeExecFile });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, '/usr/local/bin/agy');
  assert.deepEqual(calls[0].args, ['conversations', 'clean', '-y', 'conv-42']);
  assert.equal(calls[0].opts.timeout, 10_000);
});

function makeAgyHubEnv({ closeSessionResult = { ok: true }, cleanAgyConversation } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-hub-'));
  const repo = path.join(dir, 'repo');
  const binDir = path.join(dir, 'bin');
  const prefsStore = createPrefsStore(dir);
  const workspaceStore = createWorkspaceStore(dir, prefsStore, repo);
  const sessionStore = createSessionStore(dir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: dir, extraSearchDirs: [binDir] });
  // Make agy appear available without needing real agy binary on PATH
  const origGetAgent = agentRegistry.getAgent.bind(agentRegistry);
  agentRegistry.getAgent = (id) => {
    const a = origGetAgent(id);
    if (a && a.id === 'agy') return { ...a, status: 'available', resolvedPath: '/mock/agy' };
    return a;
  };
  const eventBus = createEventBus();

  let seq = 1;
  const closedCalls = [];
  const connectionFactory = (opts) => {
    const acpToLocal = new Map();
    const conn = {
      sessionMeta: new Map(),
      acpToLocalSession: acpToLocal,
      getStatus: () => ({ agentId: opts.agent.id, state: 'ready', pid: 4321, lastError: null }),
      getCapabilities: () => ({ loadSession: true, sessionCapabilities: { close: {} } }),
      ensureStarted: async () => ({ agentInfo: { name: 'Antigravity' }, agentCapabilities: { loadSession: true } }),
      createSession: async ({ localSessionId } = {}) => {
        const acpSessionId = `agy-conv-${seq++}`;
        if (localSessionId) acpToLocal.set(acpSessionId, localSessionId);
        const meta = {
          currentModeId: 'ask',
          currentModelId: 'gemini-4-hydrogen-medium',
          modes: [{ id: 'ask', name: 'Ask' }],
          models: [{ id: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' }],
          configOptions: [],
        };
        conn.sessionMeta.set(acpSessionId, meta);
        return { acpSessionId, ...meta };
      },
      closeSession: async (acpSessionId) => {
        closedCalls.push(acpSessionId);
        return closeSessionResult;
      },
      setMode: async () => ({ ok: true }),
      setModel: async () => ({ ok: true }),
      sendPrompt: async () => ({ stopReason: 'end_turn' }),
      close: () => {},
    };
    return conn;
  };

  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    connectionFactory,
    dataDir: dir,
    cleanAgyConversation,
  });

  return {
    dir,
    repo,
    hub,
    sessionStore,
    closedCalls,
    cleanup: () => {
      hub.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('deleteSession and probeAgent invoke cleanAgyConversation for agy and handle localOnly/errors', async () => {
  const cleaned = [];
  const env = makeAgyHubEnv({
    cleanAgyConversation: async (id) => {
      cleaned.push(id);
    },
  });
  try {
    // 1. probeAgent cleans up probe session
    const probed = await env.hub.probeAgent('agy', env.repo);
    assert.equal(probed.status, 'available');
    assert.deepEqual(cleaned, ['agy-conv-1']);
    assert.deepEqual(env.closedCalls, ['agy-conv-1']);

    // 2. deleteSession cleans up agy conversation and reports agentDeleted: true
    const s1 = env.sessionStore.create({
      agentId: 'agy',
      cwd: env.repo,
      acpSessionId: 'agy-conv-del-1',
    });
    const del1 = await env.hub.deleteSession(s1.sessionId);
    assert.equal(del1.ok, true);
    assert.equal(del1.agentDeleted, true);
    assert.equal(del1.warning, undefined);
    assert.deepEqual(cleaned, ['agy-conv-1', 'agy-conv-del-1']);

    // 3. localOnly: true skips cleanup
    const s2 = env.sessionStore.create({
      agentId: 'agy',
      cwd: env.repo,
      acpSessionId: 'agy-conv-local-only',
    });
    const del2 = await env.hub.deleteSession(s2.sessionId, { localOnly: true });
    assert.equal(del2.ok, true);
    assert.equal(del2.agentDeleted, false);
    assert.deepEqual(cleaned, ['agy-conv-1', 'agy-conv-del-1']);
  } finally {
    env.cleanup();
  }

  // 4. Cleanup failure is non-fatal on deleteSession and probeAgent
  const failingEnv = makeAgyHubEnv({
    cleanAgyConversation: async () => {
      throw new Error('agy clean failed');
    },
  });
  try {
    const probed = await failingEnv.hub.probeAgent('agy', failingEnv.repo);
    assert.equal(probed.status, 'available');

    const s3 = failingEnv.sessionStore.create({
      agentId: 'agy',
      cwd: failingEnv.repo,
      acpSessionId: 'agy-conv-fail',
    });
    const del3 = await failingEnv.hub.deleteSession(s3.sessionId);
    assert.equal(del3.ok, true);
    assert.equal(del3.agentDeleted, false);
    assert.equal(del3.agentClosed, true);
    assert.match(del3.warning || '', /agy clean failed/);
  } finally {
    failingEnv.cleanup();
  }
});

test('nested MCP guard (ACP_AGY_NESTED=1) serves empty tools and writes zero files to ACP_AGY_DATA_DIR', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'agy-nested-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.resolve('src/server/index.mjs')],
    env: { ...process.env, ACP_AGY_NESTED: '1', ACP_AGY_DATA_DIR: dataDir },
  });
  const client = new Client({ name: 'nested-test', version: '0.1.0' });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools, []);

    const callRes = await client.callTool({ name: 'open_acp', arguments: {} });
    assert.equal(callRes.isError, true);
    assert.match(callRes.content?.[0]?.text || '', /nested/i);

    assert.deepEqual(readdirSync(dataDir), [], 'nested guard must not create any files in ACP_AGY_DATA_DIR');
  } finally {
    await client.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('ProviderIcon supports agy and styles.css defines .dot.agy without animation/transition', async () => {
  const { build } = await import('esbuild');
  const { renderToStaticMarkup } = await import('react-dom/server');
  const React = (await import('react')).default;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agy-icon-'));
  const outfile = path.join(dir, 'out.mjs');
  try {
    await build({
      entryPoints: [path.resolve('src/ui/components/ProviderIcon.tsx')],
      outfile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
    });
    const mod = await import(pathToFileURL(outfile).href);
    assert.equal(mod.hasAgentIcon('agy'), true);
    const html = renderToStaticMarkup(React.createElement(mod.AgentIcon, { agentId: 'agy', label: 'Antigravity' }));
    assert.match(html, /<svg[^>]*data-agent="agy"/);
    assert.match(html, /aria-hidden="true"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const dotMatch = css.match(/\.dot\.agy\s*\{[^}]*\}/);
  assert.ok(dotMatch, 'styles.css must define .dot.agy');
  assert.doesNotMatch(dotMatch[0], /animation|transition/i);
});

test('extractSessionMeta and mergeConfigOptions keep agy models and thought_level in sync', async () => {
  const agyNewResponse = {
    models: {
      currentModelId: 'gemini-4-hydrogen-medium',
      availableModels: [
        { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
        { modelId: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
      ],
    },
    configOptions: [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-hydrogen-medium',
        options: [
          { value: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
          { value: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
        ],
      },
      {
        id: 'thought_level',
        name: 'Thought Level',
        category: 'thought_level',
        type: 'select',
        currentValue: 'medium',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
        ],
      },
    ],
  };

  const meta = extractSessionMeta(agyNewResponse);
  assert.equal(meta.currentModelId, 'gemini-4-hydrogen-medium');
  assert.equal(meta.models.length, 2);
  assert.equal(meta.effort?.configId, 'thought_level');
  assert.equal(meta.effort?.currentValue, 'medium');

  // Verify mergeConfigOptions on AcpConnection keeps both intact on partial config_option_update
  const bus = createEventBus();
  const conn = new AcpConnection({
    agent: { id: 'agy', command: process.execPath, args: [] },
    env: process.env,
    eventBus: bus,
  });
  conn.sessionMeta.set('agy-s1', meta);
  conn.mergeConfigOptions('agy-s1', [
    {
      id: 'thought_level',
      name: 'Thought Level',
      category: 'thought_level',
      type: 'select',
      currentValue: 'high',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
  ]);
  const updated = conn.sessionMeta.get('agy-s1');
  assert.equal(updated.currentModelId, 'gemini-4-hydrogen-medium');
  assert.equal(updated.models.length, 2);
  assert.equal(updated.effort?.currentValue, 'high');
});
