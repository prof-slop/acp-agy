import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { flushMicrotasks, mountAppHarness } from './helpers/app-harness.mjs';

function makeHubEnv() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-ws-123-'));
  const repoA = path.join(dataDir, 'proj-a');
  const repoB = path.join(dataDir, 'proj-b');
  const repoC = path.join(dataDir, 'proj-c');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  mkdirSync(repoC, { recursive: true });

  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [
        { id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] },
      ],
    }),
  );
  writeFileSync(
    path.join(dataDir, 'active-workspace.json'),
    JSON.stringify({
      cwd: repoA,
      workspacePaths: [repoA],
      conversationId: 'conv-a',
      updatedAt: 100,
      recentWorkspaces: [repoA, repoB],
    }),
  );

  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'auto' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repoA);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    dataDir,
  });

  return {
    dataDir,
    repoA,
    repoB,
    repoC,
    prefsStore,
    workspaceStore,
    sessionStore,
    eventBus,
    hub,
    writeActive(cwd, conversationId) {
      writeFileSync(
        path.join(dataDir, 'active-workspace.json'),
        JSON.stringify({
          cwd,
          workspacePaths: [cwd],
          conversationId,
          updatedAt: Date.now(),
          recentWorkspaces: [cwd, repoA, repoB],
        }),
      );
    },
    async cleanup() {
      await hub.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('temporary workspace switch (pin: false) does not persist pinnedCwd and yields on conversation/project change (#123)', async () => {
  const env = makeHubEnv();
  try {
    // Switching via Recent workspaces (pin: false) must not lock prefs.pinnedCwd.
    const switched = env.hub.setWorkspaceOverride({ cwd: env.repoB, pin: false });
    assert.equal(switched.workspace.cwd, env.repoB);
    assert.equal(switched.workspace.pinned, false);
    assert.equal(env.prefsStore.load().pinnedCwd, null, 'temporary switch must not persist pinnedCwd');

    // While still in the same Antigravity conversation, poll keeps the temporary view.
    const seqAfterSwitch = env.eventBus.getSeq();
    const stillHere = await env.hub.poll({ afterSeq: seqAfterSwitch, timeoutMs: 40, viewId: 'v-temp' });
    assert.equal(stillHere.workspace.cwd, env.repoB);
    assert.equal(stillHere.events.some((e) => e.type === 'workspace/changed'), false);

    // Moving Antigravity to another project clears the temporary override and emits workspace/changed.
    env.writeActive(env.repoC, 'conv-c');
    const moved = await env.hub.poll({ afterSeq: stillHere.seq, timeoutMs: 500, viewId: 'v-temp' });
    const evt = moved.events.find((e) => e.type === 'workspace/changed');
    assert.ok(evt, 'switching Antigravity project must clear temporary override and emit workspace/changed');
    assert.equal(evt.payload.cwd, env.repoC);
    assert.equal(evt.payload.workspace.autoSynced, true);
    assert.equal(evt.payload.workspace.conversationId, 'conv-c');

    // Clicking the active hook workspace with pin: false unpins even if manually pinned earlier.
    env.hub.setWorkspaceOverride({ cwd: env.repoB, pin: true });
    assert.equal(env.workspaceStore.getActiveState().pinned, true);
    const backToActive = env.hub.setWorkspaceOverride({ cwd: env.repoC, pin: false });
    assert.equal(backToActive.workspace.pinned, false);
    assert.equal(backToActive.workspace.autoSynced, true);
    assert.equal(backToActive.workspace.cwd, env.repoC);
  } finally {
    await env.cleanup();
  }
});

test('fs.watch wakes an in-flight hub.poll immediately when active-workspace.json changes (#123)', async () => {
  const env = makeHubEnv();
  try {
    const startSeq = env.eventBus.getSeq();
    const t0 = Date.now();
    const pollPromise = env.hub.poll({ afterSeq: startSeq, timeoutMs: 4000, viewId: 'v-watch' });

    setTimeout(() => {
      env.writeActive(env.repoB, 'conv-b');
    }, 60);

    const res = await pollPromise;
    const elapsed = Date.now() - t0;
    const evt = res.events.find((e) => e.type === 'workspace/changed');
    assert.ok(evt, 'in-flight poll must receive workspace/changed');
    assert.equal(evt.payload.cwd, env.repoB);
    assert.ok(elapsed < 1500, `expected fs.watch fast wakeup (<1500ms), got ${elapsed}ms`);
  } finally {
    await env.cleanup();
  }
});

test('explicitly pinned workspace emits workspace/hook (not workspace/changed) when Antigravity moves (#123)', async () => {
  const env = makeHubEnv();
  try {
    env.hub.setWorkspaceOverride({ cwd: env.repoA, pin: true });
    const seqAfterPin = env.eventBus.getSeq();

    env.writeActive(env.repoB, 'conv-b');
    const polled = await env.hub.poll({ afterSeq: seqAfterPin, timeoutMs: 500, viewId: 'v-pin' });
    assert.equal(
      polled.events.some((e) => e.type === 'workspace/changed'),
      false,
      'explicit pin must not auto-switch away',
    );
    const hookEvt = polled.events.find((e) => e.type === 'workspace/hook');
    assert.ok(hookEvt, 'explicit pin must emit workspace/hook with updated hookCwd');
    assert.equal(hookEvt.payload.workspace.pinned, true);
    assert.equal(hookEvt.payload.workspace.cwd, env.repoA);
    assert.equal(hookEvt.payload.workspace.hookCwd, env.repoB);
  } finally {
    await env.cleanup();
  }
});

test('App switches cross-project to blank session or directory agent, and offers Follow when pinned (#123)', async () => {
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
    { id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' },
    { id: 'agy', name: 'Antigravity', builtIn: true, status: 'available' },
  ];
  const larpSession = {
    sessionId: 's-larp',
    acpSessionId: 'acp-larp',
    conversationId: 'conv-larp',
    agentId: 'claude',
    cwd: '/workspace/larp',
    title: 'Larp task',
    modelId: 'opus',
    modeId: 'auto',
    createdAt: 1,
    updatedAt: 10,
    lastSource: 'user',
  };
  const acpAgySession = {
    sessionId: 's-agy',
    acpSessionId: 'acp-agy',
    conversationId: null,
    agentId: 'agy',
    cwd: '/workspace/acp-agy',
    title: 'Prior agy task',
    modelId: 'gemini-4-hydrogen',
    modeId: 'auto',
    createdAt: 2,
    updatedAt: 20,
    lastSource: 'user',
  };

  let currentBootstrap = {
    workspace: {
      cwd: '/workspace/larp',
      workspacePaths: ['/workspace/larp'],
      conversationId: 'conv-larp',
      pinned: false,
      autoSynced: true,
      hookCwd: '/workspace/larp',
      recentWorkspaces: ['/workspace/larp', '/workspace/acp-agy'],
      updatedAt: 1,
    },
    agents,
    prefs: { agent: 'claude', mode: 'auto', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
    sessions: [larpSession],
    activeSession: larpSession,
    transcript: [{ id: 'u1', kind: 'user', text: 'in larp' }],
    pendingPermissions: [],
    backgroundRuns: [],
    seq: 1,
  };

  const sentPrompts = [];
  const workspaceSetCalls = [];

  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') {
      return { structuredContent: currentBootstrap };
    }
    if (name === 'acp_agent_probe') {
      return { structuredContent: { agentId: args.agentId, status: 'available', models: [], modes: [], commands: [] } };
    }
    if (name === 'acp_workspace_set') {
      workspaceSetCalls.push(args);
      return { structuredContent: { workspace: currentBootstrap.workspace, sessions: currentBootstrap.sessions } };
    }
    if (name === 'acp_prompt_send') {
      sentPrompts.push(args);
      return { structuredContent: { sessionId: 's-new', turnId: 't-new' } };
    }
    if (name === 'acp_session_open') {
      return {
        structuredContent: {
          session: { ...acpAgySession, sessionId: args.sessionId, conversationId: 'conv-acp' },
          transcript: [],
          capabilities: { models: [], modes: [], commands: [] },
        },
      };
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
    await flushMicrotasks(12);
    app.render();
    assert.equal(app.getComponentProps('TopBar').workspace.cwd, '/workspace/larp');
    assert.equal(app.getComponentProps('TopBar').activeSession.sessionId, 's-larp');
    assert.equal(app.getComposerProps().selectedAgentId, 'claude');

    // 1. Switch conversation to a brand-new project with NO sessions -> blank session in that directory.
    const emptyWs = {
      cwd: '/workspace/empty-proj',
      workspacePaths: ['/workspace/empty-proj'],
      conversationId: 'conv-empty',
      pinned: false,
      autoSynced: true,
      hookCwd: '/workspace/empty-proj',
      recentWorkspaces: ['/workspace/empty-proj', '/workspace/larp'],
      updatedAt: 2,
    };
    currentBootstrap = {
      ...currentBootstrap,
      workspace: emptyWs,
      sessions: [],
      activeSession: null,
      transcript: [],
      seq: ++seq,
    };
    pushPoll({
      structuredContent: {
        seq,
        events: [{ type: 'workspace/changed', payload: { cwd: emptyWs.cwd, cwdChanged: true, conversationChanged: true, workspace: emptyWs } }],
      },
    });
    await flushMicrotasks(16);
    app.render();
    assert.equal(app.getComponentProps('TopBar').workspace.cwd, '/workspace/empty-proj');
    assert.equal(app.getComponentProps('TopBar').activeSession, null, 'must switch to a blank session in new project');
    assert.deepEqual(app.getComponentProps('Transcript').items, [], 'previous project transcript must clear');

    // 2. Switch conversation to a project that previously used `agy` -> blank session defaults composer to `agy`.
    const acpWs = {
      cwd: '/workspace/acp-agy',
      workspacePaths: ['/workspace/acp-agy'],
      conversationId: 'conv-acp',
      pinned: false,
      autoSynced: true,
      hookCwd: '/workspace/acp-agy',
      recentWorkspaces: ['/workspace/acp-agy', '/workspace/larp'],
      updatedAt: 3,
    };
    currentBootstrap = {
      ...currentBootstrap,
      workspace: acpWs,
      sessions: [acpAgySession],
      activeSession: null,
      transcript: [],
      seq: ++seq,
    };
    pushPoll({
      structuredContent: {
        seq,
        events: [{ type: 'workspace/changed', payload: { cwd: acpWs.cwd, cwdChanged: true, conversationChanged: true, workspace: acpWs } }],
      },
    });
    await flushMicrotasks(16);
    app.render();
    assert.equal(app.getComponentProps('TopBar').workspace.cwd, '/workspace/acp-agy');
    assert.equal(app.getComponentProps('TopBar').activeSession, null);
    assert.equal(app.getComposerProps().selectedAgentId, 'agy', 'blank session must default to the agent used in this directory');

    // Sending from that blank session uses the directory agent (`agy`), not stale global `claude`.
    await app.getComposerProps().onSend('hello in acp-agy', []);
    assert.equal(sentPrompts[0].agentId, 'agy');
    assert.equal(sentPrompts[0].cwd, '/workspace/acp-agy');

    // 3. Recent workspace switch calls acp_workspace_set with pin: false.
    await app.getComponentProps('TopBar').onSwitchWorkspace('/workspace/larp');
    assert.deepEqual(workspaceSetCalls[workspaceSetCalls.length - 1], { cwd: '/workspace/larp', pin: false });

    // 4. Pinned drift via workspace/hook surfaces pinned + hookCwd on StatusStrip without resyncing.
    const pinnedWs = {
      ...acpWs,
      cwd: '/workspace/larp',
      pinned: true,
      autoSynced: false,
      hookCwd: '/workspace/empty-proj',
    };
    pushPoll({
      structuredContent: {
        seq: ++seq,
        events: [{ type: 'workspace/hook', payload: { workspace: pinnedWs } }],
      },
    });
    await flushMicrotasks(12);
    app.render();
    const strip = app.getComponentProps('StatusStrip');
    assert.equal(strip.pinned, true);
    assert.equal(strip.hookCwd, '/workspace/empty-proj');
    assert.equal(typeof strip.onFollowActiveWorkspace, 'function');
  } finally {
    app.unmount();
  }
});

test('StatusStrip renders Follow banner only when pinned workspace differs from active hookCwd (#123)', async () => {
  const { build } = await import('esbuild');
  const reactStub = {
    name: 'ws-123-react-stub',
    setup(b) {
      b.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, (args) => ({
        path: args.path,
        namespace: 'react-stub',
      }));
      b.onLoad({ filter: /.*/, namespace: 'react-stub' }, (args) => {
        if (args.path === 'react/jsx-runtime') {
          return {
            loader: 'js',
            contents: `
              export const Fragment = Symbol.for('react.fragment');
              export function jsx(type, props) { return { type, props }; }
              export const jsxs = jsx;
            `,
          };
        }
        return { loader: 'js', contents: 'export default {}; export const memo = (fn) => fn;' };
      });
    },
  };
  const out = await build({
    entryPoints: [path.resolve('src/ui/components/StatusStrip.tsx')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    plugins: [reactStub],
    write: false,
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
  const { StatusStrip } = mod;
  const followed = [];
  const tree = StatusStrip({
    backgroundRuns: [],
    activeSessionId: null,
    agents: [],
    deferredWorkspaceCwd: null,
    workspaceCwd: '/workspace/larp',
    conversationId: null,
    pinned: true,
    hookCwd: '/workspace/acp-agy',
    onJumpToSession: () => {},
    onSwitchWorkspaceNow: () => {},
    onFollowActiveWorkspace: () => followed.push(true),
  });
  assert.ok(tree, 'StatusStrip must render when pinned workspace drifts from hookCwd');
  const strip = tree.props.children.find((c) => c && c.type === 'div');
  assert.ok(strip, 'pinned drift status-strip div must exist');
  const text = strip.props.children[0].props.children.join('');
  assert.equal(text, 'Pinned · Active project is acp-agy');
  const btn = strip.props.children[1];
  assert.equal(btn.props.children, 'Follow');
  btn.props.onClick();
  assert.equal(followed.length, 1);

  // Same cwd when pinned must not show drift banner.
  const same = StatusStrip({
    backgroundRuns: [],
    activeSessionId: null,
    agents: [],
    deferredWorkspaceCwd: null,
    workspaceCwd: '/workspace/acp-agy',
    conversationId: null,
    pinned: true,
    hookCwd: '/workspace/acp-agy',
    onJumpToSession: () => {},
    onSwitchWorkspaceNow: () => {},
    onFollowActiveWorkspace: () => {},
  });
  assert.equal(same, null);
});
