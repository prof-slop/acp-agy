import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { deferred, flushMicrotasks, mountAppHarness } from './helpers/app-harness.mjs';

function extractCssRuleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return match ? match[1] : null;
}

async function loadAgentErrors() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/agentErrors.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}


test('error-banner CSS provides opaque surface, bottom separation, and button alignment (#40)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const bannerRule = extractCssRuleBody(css, '.error-banner');
  assert.ok(bannerRule, '.error-banner rule must exist');
  assert.match(bannerRule, /margin:\s*8px\s+12px\s+6px\s*;/, '.error-banner must have bottom margin');
  assert.match(bannerRule, /background:\s*var\(--danger-bg\)\s*;/, 'must keep --danger-bg fallback');
  assert.match(
    bannerRule,
    /background:\s*color-mix\(in srgb,\s*var\(--danger\)\s+\d+%,\s*var\(--bg\)\)\s*;/,
    'must layer opaque color-mix over --bg',
  );
  assert.match(bannerRule, /border:\s*1px solid var\(--danger-border\)\s*;/);

  const btnRule = extractCssRuleBody(css, '.error-banner button');
  assert.ok(btnRule, '.error-banner button rule must exist');
  assert.match(btnRule, /flex:\s*0\s+0\s+auto\s*;/);
  assert.match(btnRule, /line-height:\s*1\s*;/);
  assert.match(btnRule, /padding:\s*2px\s+4px\s*;/);
});

test('formatAgentErrorBanner tailors recovery hints per agent and avoids hardcoded Claude/Codex hint (#40)', async () => {
  const { formatAgentErrorBanner } = await loadAgentErrors();
  const agents = [
    { id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' },
    { id: 'codex', name: 'Codex', builtIn: true, status: 'available' },
    { id: 'opencode', name: 'OpenCode', builtIn: true, status: 'available' },
    { id: 'mock', name: 'Mock ACP', builtIn: false, status: 'available' },
    { id: 'custom-cli', name: 'Custom CLI', builtIn: false, status: 'available', hint: 'Run `custom-cli auth` to sign in.' },
  ];

  const claudeMsg = formatAgentErrorBanner({ agentId: 'claude', error: 'ACP agent "claude" exited (code 1)' }, agents);
  assert.match(claudeMsg, /claude login/);
  assert.doesNotMatch(claudeMsg, /codex login/);

  const codexMsg = formatAgentErrorBanner({ agentId: 'codex', error: 'ACP agent "codex" exited (code 1).' }, agents);
  assert.match(codexMsg, /codex login/);
  assert.doesNotMatch(codexMsg, /claude login/);
  assert.doesNotMatch(codexMsg, /\.\./, 'must not double trailing periods');

  const opencodeMsg = formatAgentErrorBanner({ agentId: 'opencode', error: 'ACP agent "opencode" exited (code 1)' }, agents);
  assert.match(opencodeMsg, /OpenCode provider\/auth config \(`opencode`\)/);
  assert.doesNotMatch(opencodeMsg, /claude login|codex login/);

  const mockMsg = formatAgentErrorBanner({ agentId: 'mock', error: 'ACP agent "mock" exited (code 1)' }, agents);
  assert.equal(mockMsg, 'ACP agent "mock" exited (code 1)');
  assert.doesNotMatch(mockMsg, /claude login|codex login/);

  const customMsg = formatAgentErrorBanner({ agentId: 'custom-cli', error: 'Auth failed' }, agents);
  assert.equal(customMsg, 'Auth failed. Run `custom-cli auth` to sign in.');

  const emptyMsg = formatAgentErrorBanner({}, agents);
  assert.equal(emptyMsg, 'ACP agent exited unexpectedly.');
  assert.doesNotMatch(emptyMsg, /claude login|codex login/);

  // #80: the agent/status banner dedup call moved into sessionEventReducer.
  const appSrc = readFileSync(path.resolve('src/ui/sessionEventReducer.ts'), 'utf8');
  assert.match(appSrc, /formatAgentErrorBanner\(evt\.payload,\s*state\.agents\)/);
  assert.doesNotMatch(appSrc, /run `claude login` or `codex login` in terminal/);
});

test('App renders tailored error banner from agent/status events without Claude/Codex bleed (#40)', async () => {
  const pollQueue = [];
  let pollWaiter = null;
  const pushPoll = (res) => {
    if (pollWaiter) {
      const resolve = pollWaiter;
      pollWaiter = null;
      resolve(res);
    } else {
      pollQueue.push(res);
    }
  };
  let seq = 1;
  const agents = [
    { id: 'mock', name: 'Mock ACP', builtIn: false, status: 'available' },
    { id: 'opencode', name: 'OpenCode', builtIn: true, status: 'available' },
    { id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' },
  ];

  const app = await mountAppHarness(async ({ name }) => {
    if (name === 'acp_bootstrap') {
      return {
        structuredContent: {
          workspace: { cwd: '/tmp/ws', workspacePaths: ['/tmp/ws'], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
          agents,
          prefs: { agent: 'mock', mode: 'ask', modelsByAgent: {}, cwd: null, pinnedCwd: null },
          sessions: [],
          activeSession: null,
          transcript: [],
          pendingPermissions: [],
          backgroundRuns: [],
          seq: 1,
        },
      };
    }
    if (name === 'acp_agent_probe') {
      return { structuredContent: { agentId: 'mock', status: 'available', models: [], modes: [], commands: [] } };
    }
    if (name === 'acp_poll') {
      if (pollQueue.length > 0) return pollQueue.shift();
      return new Promise((resolve) => {
        pollWaiter = resolve;
      });
    }
    return { structuredContent: {} };
  });

  try {
    app.render();
    await flushMicrotasks();
    app.render();
    await flushMicrotasks();

    pushPoll({
      structuredContent: {
        seq: ++seq,
        events: [{ type: 'agent/status', payload: { agentId: 'mock', state: 'error', error: 'ACP agent "mock" exited (crash)' } }],
      },
    });
    await flushMicrotasks();
    app.render();
    assert.equal(app.getErrorBannerText(), 'ACP agent "mock" exited (crash)');

    pushPoll({
      structuredContent: {
        seq: ++seq,
        events: [{ type: 'agent/status', payload: { agentId: 'opencode', state: 'error', error: 'ACP agent "opencode" exited (code 1)' } }],
      },
    });
    await flushMicrotasks();
    app.render();
    assert.match(app.getErrorBannerText(), /OpenCode provider\/auth config/);
    assert.doesNotMatch(app.getErrorBannerText(), /claude login|codex login/);
  } finally {
    app.unmount();
  }
});

test('App optimistically updates selectedAgentId, clears stale models while probing, and preserves order on rapid switches (#41)', async () => {
  const agents = [
    {
      id: 'mock',
      name: 'Mock ACP',
      builtIn: false,
      status: 'available',
      capabilities: {
        models: [
          { id: 'mock-sonnet', name: 'Mock Sonnet' },
          { id: 'mock-opus', name: 'Mock Opus' },
        ],
        modes: [{ id: 'ask', name: 'Ask' }],
        commands: [{ name: 'mock-cmd', description: 'Mock command' }],
      },
    },
    { id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' },
    {
      id: 'codex',
      name: 'Codex',
      builtIn: true,
      status: 'available',
      capabilities: {
        models: [{ id: 'gpt-5-codex', name: 'GPT-5 Codex' }],
        modes: [{ id: 'ask', name: 'Ask' }],
        commands: [{ name: 'codex-cmd', description: 'Codex command' }],
      },
    },
  ];

  const probeDeferred = {};
  const createDeferred = [];
  const toolCalls = [];

  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    toolCalls.push({ name, args });
    if (name === 'acp_bootstrap') {
      return {
        structuredContent: {
          workspace: { cwd: '/tmp/ws', workspacePaths: ['/tmp/ws'], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
          agents,
          prefs: { agent: 'mock', mode: 'ask', modelsByAgent: { mock: 'mock-opus', claude: 'claude-sonnet' }, cwd: null, pinnedCwd: null },
          sessions: [{ sessionId: 's-mock', acpSessionId: 'acp-1', agentId: 'mock', cwd: '/tmp/ws', title: 'Mock session', modelId: 'mock-opus', modeId: 'ask', createdAt: 1, updatedAt: 1, lastSource: 'user' }],
          activeSession: { sessionId: 's-mock', acpSessionId: 'acp-1', agentId: 'mock', cwd: '/tmp/ws', title: 'Mock session', modelId: 'mock-opus', modeId: 'ask', createdAt: 1, updatedAt: 1, lastSource: 'user' },
          transcript: [{ id: 'u1', kind: 'user', text: 'hi' }],
          pendingPermissions: [],
          backgroundRuns: [],
          seq: 1,
        },
      };
    }
    if (name === 'acp_agent_probe') {
      if (args.agentId === 'mock') {
        return {
          structuredContent: {
            agentId: 'mock',
            status: 'available',
            models: agents[0].capabilities.models,
            modes: agents[0].capabilities.modes,
            commands: agents[0].capabilities.commands,
          },
        };
      }
      const d = deferred();
      probeDeferred[args.agentId] = d;
      return d.promise;
    }
    if (name === 'acp_session_create') {
      const d = deferred();
      createDeferred.push({ agentId: args.agentId, d });
      return d.promise;
    }
    if (name === 'acp_poll') {
      return new Promise(() => {});
    }
    return { structuredContent: {} };
  });

  try {
    app.render();
    await flushMicrotasks();
    app.render();
    await flushMicrotasks();

    let composer = app.getComposerProps();
    assert.equal(composer.selectedAgentId, 'mock');
    assert.deepEqual(composer.models.map((m) => m.id), ['mock-sonnet', 'mock-opus']);
    assert.deepEqual(composer.commands.map((c) => c.name), ['mock-cmd']);
    assert.equal(composer.selectedModelId, 'mock-opus');

    // Start slow switch from mock -> claude (not yet probed)
    const switchToClaude = composer.onSelectAgent('claude');
    app.render();

    composer = app.getComposerProps();
    assert.equal(composer.selectedAgentId, 'claude', 'selectedAgentId must optimistically switch to claude');
    assert.deepEqual(composer.models, [], 'stale mock models must be cleared while claude probes');
    assert.deepEqual(composer.commands, [], 'stale mock commands must be cleared while claude probes');
    assert.equal(composer.selectedModelId, 'claude-sonnet', 'selectedModelId must not retain mock-opus');
    assert.ok(probeDeferred.claude, 'probeAgentCaps must be kicked off promptly on switch');

    // Probe completes before acp_session_create finishes -> claude models populate immediately
    probeDeferred.claude.resolve({
      structuredContent: {
        agentId: 'claude',
        status: 'available',
        models: [{ id: 'claude-sonnet', name: 'Claude Sonnet' }],
        modes: [{ id: 'ask', name: 'Ask' }],
        commands: [{ name: 'compact', description: 'Compact' }],
      },
    });
    await flushMicrotasks();
    app.render();

    composer = app.getComposerProps();
    assert.equal(composer.selectedAgentId, 'claude');
    assert.deepEqual(composer.models.map((m) => m.id), ['claude-sonnet']);
    assert.deepEqual(composer.commands.map((c) => c.name), ['compact']);

    // Rapid out-of-order switch to codex (which already has cached models) while claude session creation is still pending
    const switchToCodex = composer.onSelectAgent('codex');
    app.render();

    composer = app.getComposerProps();
    assert.equal(composer.selectedAgentId, 'codex');
    assert.deepEqual(composer.models.map((m) => m.id), ['gpt-5-codex'], 'cached models for newly selected agent are preserved');
    assert.deepEqual(composer.commands.map((c) => c.name), ['codex-cmd']);

    // Resolve codex first, then resolve stale claude late
    const codexCreate = createDeferred.find((x) => x.agentId === 'codex');
    const claudeCreate = createDeferred.find((x) => x.agentId === 'claude');
    assert.ok(codexCreate && claudeCreate);

    codexCreate.d.resolve({
      structuredContent: {
        session: { sessionId: 's-codex', acpSessionId: 'acp-codex', agentId: 'codex', cwd: '/tmp/ws', title: 'New session', modelId: 'gpt-5-codex', modeId: 'ask', createdAt: 2, updatedAt: 2, lastSource: 'user' },
        capabilities: agents[2].capabilities,
      },
    });
    await switchToCodex;
    app.render();

    composer = app.getComposerProps();
    assert.equal(composer.selectedAgentId, 'codex');

    // Now stale claude finishes late — must NOT clobber codex
    claudeCreate.d.resolve({
      structuredContent: {
        session: { sessionId: 's-claude', acpSessionId: 'acp-claude', agentId: 'claude', cwd: '/tmp/ws', title: 'New session', modelId: 'claude-sonnet', modeId: 'ask', createdAt: 3, updatedAt: 3, lastSource: 'user' },
        capabilities: { models: [{ id: 'claude-sonnet', name: 'Claude Sonnet' }], modes: [], commands: [] },
      },
    });
    await switchToClaude;
    app.render();

    composer = app.getComposerProps();
    assert.equal(composer.selectedAgentId, 'codex', 'stale out-of-order switch must not overwrite newer agent');
    assert.deepEqual(composer.models.map((m) => m.id), ['gpt-5-codex']);
  } finally {
    app.unmount();
  }
});

test('App reverts optimistic switch cleanly and shows error banner if session creation fails (#41)', async () => {
  const agents = [
    {
      id: 'mock',
      name: 'Mock ACP',
      builtIn: false,
      status: 'available',
      capabilities: { models: [{ id: 'mock-sonnet', name: 'Mock Sonnet' }], modes: [], commands: [] },
    },
    { id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' },
  ];

  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') {
      return {
        structuredContent: {
          workspace: { cwd: '/tmp/ws', workspacePaths: ['/tmp/ws'], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
          agents,
          prefs: { agent: 'mock', mode: 'ask', modelsByAgent: {}, cwd: null, pinnedCwd: null },
          sessions: [{ sessionId: 's-mock', acpSessionId: 'acp-1', agentId: 'mock', cwd: '/tmp/ws', title: 'Mock session', modelId: 'mock-sonnet', modeId: 'ask', createdAt: 1, updatedAt: 1, lastSource: 'user' }],
          activeSession: { sessionId: 's-mock', acpSessionId: 'acp-1', agentId: 'mock', cwd: '/tmp/ws', title: 'Mock session', modelId: 'mock-sonnet', modeId: 'ask', createdAt: 1, updatedAt: 1, lastSource: 'user' },
          transcript: [{ id: 'u1', kind: 'user', text: 'hi' }],
          pendingPermissions: [],
          backgroundRuns: [],
          seq: 1,
        },
      };
    }
    if (name === 'acp_agent_probe') {
      if (args.agentId === 'mock') {
        return {
          structuredContent: {
            agentId: 'mock',
            status: 'available',
            models: agents[0].capabilities.models,
            modes: [],
            commands: [],
          },
        };
      }
      return { structuredContent: { agentId: args.agentId, status: 'available', models: [], modes: [], commands: [] } };
    }
    if (name === 'acp_session_create') {
      return { isError: true, structuredContent: { error: 'Claude binary exited' } };
    }
    if (name === 'acp_poll') {
      return new Promise(() => {});
    }
    return { structuredContent: {} };
  });

  try {
    app.render();
    await flushMicrotasks();
    app.render();
    await flushMicrotasks();

    let composer = app.getComposerProps();
    await composer.onSelectAgent('claude');
    app.render();

    composer = app.getComposerProps();
    assert.equal(composer.selectedAgentId, 'mock', 'failed switch clears switchingAgentId and reverts to active session agent');
    assert.deepEqual(composer.models.map((m) => m.id), ['mock-sonnet']);
    assert.equal(app.getErrorBannerText(), 'Claude binary exited');
  } finally {
    app.unmount();
  }
});

test('App surfaces probed effort after cold-start bootstrap and syncs opened capabilities in handleSend (#43 review)', async () => {
  const probedEffort = {
    configId: 'thought_level',
    name: 'Effort',
    currentValue: 'low',
    options: [
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
    ],
  };
  const openedEffort = {
    configId: 'thought_level',
    name: 'Effort',
    currentValue: 'max',
    options: [
      { id: 'medium', name: 'Medium' },
      { id: 'max', name: 'Max' },
    ],
  };

  // Part 1: cold-start bootstrap returns existing activeSession with null activeCapabilities, then probe returns effort
  const coldApp = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') {
      return {
        structuredContent: {
          workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'c1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 1 },
          agents: [{ id: 'opencode', name: 'OpenCode', builtIn: true, status: 'available', capabilities: null }],
          prefs: { agent: 'opencode', mode: 'auto', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
          sessions: [{ sessionId: 's_cold', acpSessionId: null, agentId: 'opencode', cwd: '/repo', conversationId: 'c1', title: 'Cold', modelId: 'm1', modeId: 'auto', effortConfigId: 'thought_level', effortValue: 'high', createdAt: 1, updatedAt: 1, lastSource: 'user' }],
          activeSession: { sessionId: 's_cold', acpSessionId: null, agentId: 'opencode', cwd: '/repo', conversationId: 'c1', title: 'Cold', modelId: 'm1', modeId: 'auto', effortConfigId: 'thought_level', effortValue: 'high', createdAt: 1, updatedAt: 1, lastSource: 'user' },
          activeCapabilities: null,
          transcript: [],
          pendingPermissions: [],
          backgroundRuns: [],
          seq: 1,
        },
      };
    }
    if (name === 'acp_agent_probe') {
      return {
        structuredContent: {
          agentId: args.agentId,
          status: 'available',
          models: [{ id: 'm1', name: 'M1' }],
          modes: [{ id: 'auto', name: 'Auto' }],
          commands: [],
          configOptions: [],
          effort: probedEffort,
        },
      };
    }
    if (name === 'acp_poll') return new Promise(() => {});
    return { structuredContent: {} };
  });

  try {
    coldApp.render();
    await flushMicrotasks();
    coldApp.render();
    await flushMicrotasks();
    coldApp.render();

    const composer = coldApp.getComposerProps();
    assert.ok(composer.effort, 'Effort pill must receive probed effort on cold start with existing activeSession');
    assert.equal(composer.effort.currentValue, 'high', 'Probed effort should reflect persisted session.effortValue');
  } finally {
    coldApp.unmount();
  }

  // Part 2: handleSend from sessionless state syncs opened.capabilities.effort into Composer
  const sendApp = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') {
      return {
        structuredContent: {
          workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'c2', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 1 },
          agents: [{ id: 'opencode', name: 'OpenCode', builtIn: true, status: 'available', capabilities: null }],
          prefs: { agent: 'opencode', mode: 'auto', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
          sessions: [],
          activeSession: null,
          activeCapabilities: null,
          transcript: [],
          pendingPermissions: [],
          backgroundRuns: [],
          seq: 1,
        },
      };
    }
    if (name === 'acp_agent_probe') {
      return {
        structuredContent: {
          agentId: args.agentId,
          status: 'available',
          models: [{ id: 'm1', name: 'M1' }],
          modes: [{ id: 'auto', name: 'Auto' }],
          commands: [],
          configOptions: [],
          effort: probedEffort,
        },
      };
    }
    if (name === 'acp_prompt_send') {
      return { structuredContent: { sessionId: 's_new', turnId: 't_1' } };
    }
    if (name === 'acp_session_open') {
      return {
        structuredContent: {
          session: { sessionId: 's_new', acpSessionId: 'acp_1', agentId: 'opencode', cwd: '/repo', conversationId: 'c2', title: 'hi', modelId: 'm2', modeId: 'auto', createdAt: 2, updatedAt: 2, lastSource: 'user' },
          transcript: [],
          capabilities: { models: [{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }], modes: [{ id: 'auto', name: 'Auto' }], commands: [], configOptions: [], effort: openedEffort },
        },
      };
    }
    if (name === 'acp_poll') return new Promise(() => {});
    return { structuredContent: {} };
  });

  try {
    sendApp.render();
    await flushMicrotasks();
    sendApp.render();
    await flushMicrotasks();
    sendApp.render();

    await sendApp.getComposerProps().onSend('hello', []);
    sendApp.render();
    assert.equal(sendApp.getComposerProps().effort?.currentValue, 'max', 'handleSend must sync opened.capabilities.effort');
  } finally {
    sendApp.unmount();
  }
});

test('App renders a neutral loading shell instead of the hardcoded Claude UI before bootstrap completes (#54)', async () => {
  const pendingBootstrap = deferred();
  const bootstrapPayload = {
    workspace: { cwd: '/tmp/ws', workspacePaths: ['/tmp/ws'], conversationId: 'conv-1', pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
    agents: [{ id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' }],
    prefs: { agent: 'claude', mode: 'ask', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
    sessions: [],
    activeSession: null,
    transcript: [],
    pendingPermissions: [],
    backgroundRuns: [],
    seq: 1,
  };
  const app = await mountAppHarness(async ({ name }) => {
    if (name === 'acp_bootstrap') return pendingBootstrap.promise;
    if (name === 'acp_agent_probe') return { structuredContent: { agentId: 'claude', status: 'available', models: [], modes: [], commands: [] } };
    if (name === 'acp_poll') return new Promise(() => {});
    return { structuredContent: {} };
  });

  try {
    app.render();
    const loading = app.findAll((n) => n.props?.className === 'acp-boot-loading');
    assert.equal(loading.length, 1, 'boot loading shell must render while !bootstrapped');
    assert.equal(loading[0].props.role, 'status');
    assert.equal(loading[0].props['aria-label'], 'Loading ACP');
    assert.equal(app.getComponentProps('Composer'), null, 'Composer must not render before bootstrap');
    assert.equal(app.getComponentProps('TopBar'), null, 'TopBar must not render before bootstrap');
    assert.doesNotMatch(JSON.stringify(app.getTree()), /Claude Code/, 'no hardcoded Claude flash before bootstrap');

    pendingBootstrap.resolve({ structuredContent: bootstrapPayload });
    await flushMicrotasks(12);
    app.render();
    await flushMicrotasks(4);
    app.render();

    assert.equal(app.findAll((n) => n.props?.className === 'acp-boot-loading').length, 0, 'loading shell clears after bootstrap');
    assert.ok(app.getComposerProps(), 'real shell renders after bootstrap');
  } finally {
    app.unmount();
  }
});

test('App bootstrap sequence guard ignores a stale bootstrap that resolves after a user session switch (#54)', async () => {
  const agents = [
    { id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' },
    { id: 'codex', name: 'Codex', builtIn: true, status: 'available' },
  ];
  const s1 = { sessionId: 's1', acpSessionId: 'acp-1', conversationId: 'conv-1', agentId: 'claude', cwd: '/tmp/ws', title: 'Claude tab', modelId: 'opus', modeId: 'ask', createdAt: 1, updatedAt: 1, lastSource: 'user' };
  const s2 = { sessionId: 's2', acpSessionId: 'acp-2', conversationId: 'conv-1', agentId: 'codex', cwd: '/tmp/ws', title: 'Codex tab', modelId: 'gpt-6', modeId: 'ask', createdAt: 2, updatedAt: 2, lastSource: 'user' };
  const baseWorkspace = { cwd: '/tmp/ws', workspacePaths: ['/tmp/ws'], conversationId: 'conv-1', pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null };
  const payloadFor = (session) => ({ structuredContent: {
    workspace: baseWorkspace,
    agents,
    prefs: { agent: 'claude', mode: 'ask', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
    sessions: [s1, s2],
    activeSession: session,
    transcript: [],
    pendingPermissions: [],
    backgroundRuns: [],
    seq: 1,
  } });
  let bootstrapCount = 0;
  const staleBootstrap = deferred();

  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') {
      bootstrapCount += 1;
      if (bootstrapCount === 1) return payloadFor(s1);
      return staleBootstrap.promise;
    }
    if (name === 'acp_session_open') {
      const session = args.sessionId === 's2' ? s2 : s1;
      return { structuredContent: { session, transcript: [{ id: `${session.sessionId}-u1`, kind: 'user', text: 'hi' }], capabilities: { models: [], modes: [], commands: [] } } };
    }
    if (name === 'acp_agent_probe') return { structuredContent: { agentId: args.agentId, status: 'available', models: [], modes: [], commands: [] } };
    if (name === 'acp_poll') return new Promise(() => {});
    return { structuredContent: {} };
  });

  try {
    app.render();
    await flushMicrotasks(12);
    app.render();
    assert.equal(app.getComponentProps('TopBar').activeSession.sessionId, 's1');

    // Kick off a second bootstrap (workspace switch) that will resolve late.
    app.getComponentProps('StatusStrip').onSwitchWorkspaceNow();
    app.render();

    // User switches to the codex tab while the stale bootstrap is still pending.
    await app.getComponentProps('TopBar').onSelectSession('s2');
    app.render();
    assert.equal(app.getComponentProps('TopBar').activeSession.sessionId, 's2');
    assert.equal(app.getComposerProps().selectedAgentId, 'codex');

    // A stale bootstrap resolving afterwards must not clobber the newer user selection.
    staleBootstrap.resolve(payloadFor(s1));
    await flushMicrotasks(12);
    app.render();

    assert.equal(app.getComponentProps('TopBar').activeSession.sessionId, 's2', 'stale bootstrap must not restore the old tab');
    assert.equal(app.getComposerProps().selectedAgentId, 'codex', 'stale bootstrap must not drift back to Claude');
  } finally {
    app.unmount();
  }
});

test('App auto-selects the next remaining tab when the active session is deleted (#54)', async () => {
  const agents = [
    { id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' },
    { id: 'codex', name: 'Codex', builtIn: true, status: 'available' },
  ];
  const s1 = { sessionId: 's1', acpSessionId: 'acp-1', conversationId: 'conv-1', agentId: 'claude', cwd: '/tmp/ws', title: 'Claude tab', modelId: 'opus', modeId: 'ask', createdAt: 1, updatedAt: 1, lastSource: 'user' };
  const s2 = { sessionId: 's2', acpSessionId: 'acp-2', conversationId: 'conv-1', agentId: 'codex', cwd: '/tmp/ws', title: 'Codex tab', modelId: 'gpt-6', modeId: 'ask', createdAt: 2, updatedAt: 2, lastSource: 'user' };
  const deleted = [];

  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') {
      return { structuredContent: {
        workspace: { cwd: '/tmp/ws', workspacePaths: ['/tmp/ws'], conversationId: 'conv-1', pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
        agents,
        prefs: { agent: 'claude', mode: 'ask', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
        sessions: [s1, s2],
        activeSession: s1,
        transcript: [{ id: 's1-u1', kind: 'user', text: 'first tab' }],
        pendingPermissions: [],
        backgroundRuns: [],
        seq: 1,
      } };
    }
    if (name === 'acp_session_delete') {
      deleted.push(args.sessionId);
      return { structuredContent: { ok: true } };
    }
    if (name === 'acp_session_open') {
      const session = args.sessionId === 's2' ? s2 : s1;
      return { structuredContent: { session, transcript: [{ id: `${session.sessionId}-u1`, kind: 'user', text: 'next tab' }], capabilities: { models: [], modes: [], commands: [] } } };
    }
    if (name === 'acp_agent_probe') return { structuredContent: { agentId: args.agentId, status: 'available', models: [], modes: [], commands: [] } };
    if (name === 'acp_poll') return new Promise(() => {});
    return { structuredContent: {} };
  });

  try {
    app.render();
    await flushMicrotasks(12);
    app.render();

    await app.getComponentProps('TopBar').onDeleteSession('s1');
    app.render();

    assert.deepEqual(deleted, ['s1']);
    assert.deepEqual(app.getComponentProps('TopBar').sessions.map((s) => s.sessionId), ['s2']);
    assert.equal(app.getComponentProps('TopBar').activeSession.sessionId, 's2', 'next tab must become active');
    assert.equal(app.getComposerProps().selectedAgentId, 'codex', 'composer follows the auto-selected tab');
    assert.equal(app.getComponentProps('TopBar').activeSession.agentId, 'codex');

    await app.getComponentProps('TopBar').onDeleteSession('s2');
    app.render();
    assert.equal(app.getComponentProps('TopBar').activeSession, null, 'only clear when no tabs remain');
  } finally {
    app.unmount();
  }
});

test('App suppresses deferred workspace banners for same-cwd conversation switches while streaming (#55)', async () => {
  const pollQueue = [];
  let pollWaiter = null;
  const pushPoll = (res) => {
    if (pollWaiter) {
      const resolve = pollWaiter;
      pollWaiter = null;
      resolve(res);
    } else {
      pollQueue.push(res);
    }
  };
  let seq = 1;
  const session = { sessionId: 's1', acpSessionId: 'acp-1', conversationId: 'conv-1', agentId: 'claude', cwd: '/tmp/ws', title: 'Streaming tab', modelId: 'opus', modeId: 'ask', createdAt: 1, updatedAt: 1, lastSource: 'user' };
  const workspace = { cwd: '/tmp/ws', workspacePaths: ['/tmp/ws'], conversationId: 'conv-1', pinned: false, autoSynced: true, hookCwd: '/tmp/ws', recentWorkspaces: ['/tmp/ws'], updatedAt: 1 };

  const app = await mountAppHarness(async ({ name }) => {
    if (name === 'acp_bootstrap') {
      return { structuredContent: {
        workspace,
        agents: [{ id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' }],
        prefs: { agent: 'claude', mode: 'ask', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
        sessions: [session],
        activeSession: session,
        transcript: [{ id: 'u1', kind: 'user', text: 'hi' }],
        pendingPermissions: [],
        backgroundRuns: [{ sessionId: 's1', turnId: 't1', agentId: 'claude', source: 'user', title: 'Streaming tab', startedAt: 1 }],
        seq: 1,
      } };
    }
    if (name === 'acp_agent_probe') return { structuredContent: { agentId: 'claude', status: 'available', models: [], modes: [], commands: [] } };
    if (name === 'acp_poll') {
      if (pollQueue.length > 0) return pollQueue.shift();
      return new Promise((resolve) => {
        pollWaiter = resolve;
      });
    }
    return { structuredContent: {} };
  });

  try {
    app.render();
    await flushMicrotasks(12);
    app.render();
    await flushMicrotasks(4);
    app.render();
    assert.equal(app.getComponentProps('StatusStrip').deferredWorkspaceCwd, null);

    // Same project, different conversation: never show the redundant Switch banner.
    pushPoll({
      structuredContent: {
        seq: ++seq,
        events: [{
          type: 'workspace/changed',
          payload: {
            cwd: '/tmp/ws',
            conversationId: 'conv-2',
            workspace: { ...workspace, conversationId: 'conv-2', updatedAt: 2 },
            cwdChanged: false,
            conversationChanged: true,
          },
        }],
      },
    });
    await flushMicrotasks(12);
    app.render();
    assert.equal(app.getComponentProps('StatusStrip').deferredWorkspaceCwd, null, 'same-cwd switch must not defer a banner');
    assert.equal(app.getComponentProps('TopBar').workspace.cwd, '/tmp/ws', 'active stream workspace must stay put');

    // Real cross-project switch while streaming still defers the prompt to switch.
    pushPoll({
      structuredContent: {
        seq: ++seq,
        events: [{
          type: 'workspace/changed',
          payload: {
            cwd: '/tmp/other',
            conversationId: 'conv-3',
            workspace: { ...workspace, cwd: '/tmp/other', conversationId: 'conv-3', updatedAt: 3 },
            cwdChanged: true,
            conversationChanged: true,
          },
        }],
      },
    });
    await flushMicrotasks(12);
    app.render();
    assert.equal(app.getComponentProps('StatusStrip').deferredWorkspaceCwd, '/tmp/other');
    assert.equal(app.getComponentProps('TopBar').workspace.cwd, '/tmp/ws');

    // Returning to the active cwd clears any stale deferred banner.
    pushPoll({
      structuredContent: {
        seq: ++seq,
        events: [{
          type: 'workspace/changed',
          payload: {
            cwd: '/tmp/ws',
            conversationId: 'conv-4',
            workspace: { ...workspace, conversationId: 'conv-4', updatedAt: 4 },
            cwdChanged: false,
            conversationChanged: true,
          },
        }],
      },
    });
    await flushMicrotasks(12);
    app.render();
    assert.equal(app.getComponentProps('StatusStrip').deferredWorkspaceCwd, null, 'same cwd must clear stale deferred state');
  } finally {
    app.unmount();
  }

  // #80: the workspace/changed branch moved into sessionEventReducer; App keeps
  // the workspaceCwdRef mirror that feeds it.
  const appSrc =
    readFileSync(path.resolve('src/ui/App.tsx'), 'utf8') +
    '\n' +
    readFileSync(path.resolve('src/ui/sessionEventReducer.ts'), 'utf8');
  assert.match(appSrc, /workspaceCwdRef/);
  assert.match(appSrc, /const isDifferentCwd =\s*typeof evt\.payload\.cwdChanged === 'boolean'/);
  assert.match(appSrc, /if \(isDifferentCwd\) \{\s*st\.deferredWorkspaceCwd = nextWs\.cwd;/);
});

test('#76 session/meta usage without agentId hydrates the composer meter; agentId-only meta still works', async () => {
  const pollQueue = [];
  let pollWaiter = null;
  const pushPoll = (res) => {
    if (pollWaiter) {
      const resolve = pollWaiter;
      pollWaiter = null;
      resolve(res);
    } else {
      pollQueue.push(res);
    }
  };
  let seq = 1;
  const usageA = { used: 12000, size: 200000, costAmount: 0.1, costCurrency: 'USD' };
  const session = {
    sessionId: 's-usage',
    acpSessionId: 'acp-1',
    agentId: 'mock',
    cwd: '/tmp/ws',
    conversationId: null,
    title: 'Usage session',
    modelId: null,
    modeId: 'ask',
    createdAt: 1,
    updatedAt: 1,
    lastSource: 'user',
    usage: usageA,
  };

  const app = await mountAppHarness(async ({ name }) => {
    if (name === 'acp_bootstrap') {
      return {
        structuredContent: {
          workspace: { cwd: '/tmp/ws', workspacePaths: ['/tmp/ws'], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
          agents: [{ id: 'mock', name: 'Mock ACP', builtIn: false, status: 'available', capabilities: { models: [], modes: [], commands: [] } }],
          prefs: { agent: 'mock', mode: 'ask', modelsByAgent: {}, cwd: null, pinnedCwd: null },
          sessions: [session],
          activeSession: session,
          transcript: [],
          pendingPermissions: [],
          backgroundRuns: [],
          seq: 1,
        },
      };
    }
    if (name === 'acp_agent_probe') {
      return { structuredContent: { agentId: 'mock', status: 'available', models: [], modes: [], commands: [] } };
    }
    if (name === 'acp_poll') {
      if (pollQueue.length > 0) return pollQueue.shift();
      return new Promise((resolve) => {
        pollWaiter = resolve;
      });
    }
    return { structuredContent: {} };
  });

  try {
    app.render();
    await flushMicrotasks();
    app.render();
    await flushMicrotasks();

    // Bootstrap hydration: the meter reads the persisted usage off activeSession.
    assert.deepEqual(app.getComposerProps().usage, usageA);

    // session/meta carrying only { sessionId, usage } must NOT be swallowed by the
    // agentId guard (the server emits usage updates without agentId).
    const usageB = { used: 170000, size: 200000, costAmount: null, costCurrency: null };
    pushPoll({
      structuredContent: { seq: ++seq, events: [{ type: 'session/meta', payload: { sessionId: 's-usage', usage: usageB } }] },
    });
    await flushMicrotasks();
    app.render();
    assert.deepEqual(app.getComposerProps().usage, usageB);

    // agentId-only meta (config options) still updates caps and must not clear usage.
    pushPoll({
      structuredContent: {
        seq: ++seq,
        events: [{ type: 'session/meta', payload: { sessionId: 's-usage', agentId: 'mock', models: [{ id: 'm1', name: 'M1' }] } }],
      },
    });
    await flushMicrotasks();
    app.render();
    assert.deepEqual(app.getComposerProps().usage, usageB);

    // usage meta for a background tab must not disturb the active composer.
    pushPoll({
      structuredContent: { seq: ++seq, events: [{ type: 'session/meta', payload: { sessionId: 's-other', usage: { used: 1, size: 2 } } }] },
    });
    await flushMicrotasks();
    app.render();
    assert.deepEqual(app.getComposerProps().usage, usageB);

    // current_mode_update-style meta (no agentId, no usage) leaves the meter untouched.
    pushPoll({
      structuredContent: { seq: ++seq, events: [{ type: 'session/meta', payload: { sessionId: 's-usage', currentModeId: 'plan' } }] },
    });
    await flushMicrotasks();
    app.render();
    assert.deepEqual(app.getComposerProps().usage, usageB);
  } finally {
    app.unmount();
  }

  const appSrc = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(appSrc, /usage=\{activeSession\?\.usage/);
});
