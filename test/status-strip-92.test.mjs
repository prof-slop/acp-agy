// #92: the status strip must only report genuine Gemini-delegated background
// runs from another session of the *current* workspace/conversation.
//
// Before the fix the strip rendered a blue `✦ ... running in <Agent>` banner
// for every background run in another tab — including the user's own
// side-pane turns — and background runs from unrelated workspaces leaked in
// because `listBackgroundRuns()` was unscoped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { createAcpServer } from '../src/server/mcp-server.mjs';
import { deferred, flushMicrotasks, mountAppHarness } from './helpers/app-harness.mjs';

const AGENTS = [
  { id: 'claude', name: 'Claude Code', builtIn: true, status: 'available' },
  { id: 'mock', name: 'Mock ACP', builtIn: false, status: 'available' },
];

// ---------------------------------------------------------------------------
// StatusStrip unit harness
// ---------------------------------------------------------------------------

async function loadStatusStrip() {
  const { build } = await import('esbuild');
  const reactStub = {
    name: 'status-strip-react-stub',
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
              export function jsx(type, props, key) { return { type, props: props || {}, key }; }
              export const jsxs = jsx;
            `,
          };
        }
        return { loader: 'js', contents: `export default {};` };
      });
    },
  };
  const out = await build({
    entryPoints: [path.resolve('src/ui/components/StatusStrip.tsx')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    write: false,
    plugins: [reactStub],
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, pred, out);
    return out;
  }
  if (pred(node)) out.push(node);
  const children = node.props?.children;
  if (children !== undefined) findAll(children, pred, out);
  return out;
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (typeof node === 'object' && node.props?.children !== undefined) return textOf(node.props.children);
  return '';
}

function isStrip(node) {
  return (
    typeof node?.props?.className === 'string' &&
    node.props.className.split(/\s+/).includes('status-strip')
  );
}

/** Renders the real StatusStrip component and reports its banners. */
function renderStrip(mod, props) {
  const tree = mod.StatusStrip({
    agents: AGENTS,
    deferredWorkspaceCwd: null,
    onJumpToSession: () => {},
    onSwitchWorkspaceNow: () => {},
    ...props,
  });
  const strips = findAll(tree, isStrip);
  return { tree, strips, text: textOf(tree) };
}

function geminiRun(overrides = {}) {
  return {
    sessionId: 's-gemini',
    turnId: 't-gemini',
    agentId: 'claude',
    source: 'gemini',
    title: 'Delegated work',
    startedAt: 10,
    cwd: '/tmp/ws',
    conversationId: 'conv-1',
    ...overrides,
  };
}

test('#92 StatusStrip hides user-initiated background runs in other tabs and never shows the Gemini sparkle', async () => {
  const mod = await loadStatusStrip();

  const { strips, text } = renderStrip(mod, {
    backgroundRuns: [
      {
        sessionId: 's-other',
        turnId: 't-user',
        agentId: 'claude',
        source: 'user',
        title: 'My own background tab',
        startedAt: 5,
        cwd: '/tmp/ws',
        conversationId: 'conv-1',
      },
    ],
    activeSessionId: 's-active',
    workspaceCwd: '/tmp/ws',
    conversationId: 'conv-1',
  });

  assert.equal(strips.length, 0, 'a user-initiated run must not raise a banner');
  assert.doesNotMatch(text, /✦/, 'the Gemini sparkle must never appear for a user run');
  assert.doesNotMatch(text, /Running in/, 'no "Running in" label for a user run');

  // The same holds when the run carries no scope metadata at all.
  const bare = renderStrip(mod, {
    backgroundRuns: [
      {
        sessionId: 's-other',
        turnId: 't-user',
        agentId: 'claude',
        source: 'user',
        title: 'My own background tab',
        startedAt: 5,
      },
    ],
    activeSessionId: 's-active',
  });
  assert.equal(bare.strips.length, 0, 'a user-initiated run must not raise a banner');
  assert.doesNotMatch(bare.text, /✦/);
});

test('#92 StatusStrip shows "✦ Gemini running in ..." for a Gemini run in another session of the active workspace', async () => {
  const mod = await loadStatusStrip();

  const { strips, text } = renderStrip(mod, {
    backgroundRuns: [geminiRun()],
    activeSessionId: 's-active',
    workspaceCwd: '/tmp/ws',
    conversationId: 'conv-1',
  });

  assert.equal(strips.length, 1, 'a Gemini delegation in another session must raise one banner');
  assert.match(text, /✦ Gemini running in Claude Code/);
  assert.match(text, /View ↗/);

  // Viewing that very session is not a background run: the banner disappears.
  const same = renderStrip(mod, {
    backgroundRuns: [geminiRun()],
    activeSessionId: 's-gemini',
    workspaceCwd: '/tmp/ws',
    conversationId: 'conv-1',
  });
  assert.equal(same.strips.length, 0, 'the active session must not raise a banner');
});

test('#92 StatusStrip ignores Gemini runs from other workspaces or conversations', async () => {
  const mod = await loadStatusStrip();

  const otherWorkspace = renderStrip(mod, {
    backgroundRuns: [geminiRun({ cwd: '/tmp/other-workspace' })],
    activeSessionId: 's-active',
    workspaceCwd: '/tmp/ws',
    conversationId: 'conv-1',
  });
  assert.equal(otherWorkspace.strips.length, 0, 'a run from another workspace must not leak');

  const otherConversation = renderStrip(mod, {
    backgroundRuns: [geminiRun({ conversationId: 'conv-2' })],
    activeSessionId: 's-active',
    workspaceCwd: '/tmp/ws',
    conversationId: 'conv-1',
  });
  assert.equal(otherConversation.strips.length, 0, 'a run from another conversation must not leak');

  const noConversation = renderStrip(mod, {
    backgroundRuns: [geminiRun({ conversationId: null })],
    activeSessionId: 's-active',
    workspaceCwd: '/tmp/ws',
    conversationId: 'conv-1',
  });
  assert.equal(noConversation.strips.length, 0, 'an unscoped run must not leak into a scoped pane');
});

test('#92 sending a prompt from an empty pane never flashes a status-strip banner', async () => {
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
  const openDeferred = deferred();
  const workspace = {
    cwd: '/tmp/ws',
    workspacePaths: ['/tmp/ws'],
    conversationId: 'conv-1',
    pinned: false,
    autoSynced: true,
    hookCwd: '/tmp/ws',
    recentWorkspaces: ['/tmp/ws'],
    updatedAt: 1,
  };
  const newSession = {
    sessionId: 's-new',
    acpSessionId: 'acp-9',
    agentId: 'mock',
    cwd: '/tmp/ws',
    conversationId: 'conv-1',
    title: 'New session',
    modelId: null,
    modeId: 'ask',
    createdAt: 2,
    updatedAt: 2,
    lastSource: 'user',
  };

  const app = await mountAppHarness(
    async ({ name }) => {
      if (name === 'acp_bootstrap') {
        return {
          structuredContent: {
            workspace,
            agents: AGENTS,
            prefs: { agent: 'mock', mode: 'ask', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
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
      if (name === 'acp_prompt_send') {
        return { structuredContent: { sessionId: 's-new', turnId: 't-new' } };
      }
      if (name === 'acp_session_open') {
        return openDeferred.promise;
      }
      if (name === 'acp_poll') {
        if (pollQueue.length > 0) return { structuredContent: pollQueue.shift() };
        return new Promise((resolve) => {
          pollWaiter = (res) => resolve({ structuredContent: res });
        });
      }
      return { structuredContent: {} };
    },
    { realComponents: ['StatusStrip'] },
  );

  const stripBanners = () => {
    const node = app.findAll((n) => typeof n.type === 'function' && n.type.name === 'StatusStrip')[0];
    if (!node) return [];
    const out = node.type(node.props);
    return findAll(out, isStrip);
  };

  try {
    app.render();
    await flushMicrotasks(12);
    app.render();
    await flushMicrotasks(4);
    app.render();

    // The pane is empty: no active session yet.
    assert.equal(app.getComponentProps('StatusStrip').activeSessionId, null);

    // The user sends a prompt: the server creates the session and starts a turn
    // before `acp_session_open` resolves.
    const composer = app.getComposerProps();
    assert.ok(composer && typeof composer.onSend === 'function');
    void composer.onSend('hello from an empty pane', []);

    await flushMicrotasks(6);
    // The live turn/started + backgroundRuns for the freshly created session.
    pushPoll({
      seq: 2,
      events: [
        {
          type: 'turn/started',
          payload: {
            sessionId: 's-new',
            turnId: 't-new',
            agentId: 'mock',
            source: 'user',
            title: 'New session',
            cwd: '/tmp/ws',
            conversationId: 'conv-1',
          },
        },
      ],
      backgroundRuns: [
        {
          sessionId: 's-new',
          turnId: 't-new',
          agentId: 'mock',
          source: 'user',
          title: 'New session',
          startedAt: 2,
          cwd: '/tmp/ws',
          conversationId: 'conv-1',
        },
      ],
    });
    await flushMicrotasks(12);
    app.render();

    assert.equal(
      stripBanners().length,
      0,
      'the empty-pane send handoff must not flash a status-strip banner',
    );

    // Once the tab is open the run belongs to the active session: still no banner.
    openDeferred.resolve({ structuredContent: { session: newSession, transcript: [] } });
    await flushMicrotasks(12);
    app.render();
    assert.equal(app.getComponentProps('StatusStrip').activeSessionId, 's-new');
    assert.equal(stripBanners().length, 0, 'the active session must not raise a banner');
  } finally {
    app.unmount();
  }
});

// ---------------------------------------------------------------------------
// Server-side scoping
// ---------------------------------------------------------------------------

function makeScopedEnv() {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-92-'));
  const repoA = path.join(dataDir, 'repo-a');
  const repoB = path.join(dataDir, 'repo-b');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );
  // The Antigravity hook reports the active folder plus its conversation id.
  writeFileSync(
    path.join(dataDir, 'active-workspace.json'),
    JSON.stringify({ cwd: repoA, workspacePaths: [repoA], conversationId: 'conv-1', updatedAt: 1 }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repoA);
  const sessionStore = createSessionStore(dataDir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
  const eventBus = createEventBus();
  const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus });
  return {
    dataDir,
    repoA,
    repoB,
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    hub,
    cleanup: () => {
      hub.close();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test('#92 listBackgroundRuns() is scoped to the active workspace folder and carries conversationId for StatusStrip', async () => {
  const ctx = makeScopedEnv();
  try {
    const inside = await ctx.hub.delegatePrompt({ prompt: '[slow:3000]', waitSec: 0 });
    assert.equal(inside.status, 'running');

    const otherWorkspace = await ctx.hub.delegatePrompt({
      prompt: '[slow:3000]',
      cwd: ctx.repoB,
      waitSec: 0,
    });
    assert.equal(otherWorkspace.status, 'running');

    const otherConversationSession = ctx.sessionStore.create({
      agentId: 'mock-a',
      cwd: ctx.repoA,
      conversationId: 'conv-2',
      title: 'Other conversation',
    });
    const otherConversation = await ctx.hub.delegatePrompt({
      prompt: '[slow:3000]',
      sessionId: otherConversationSession.sessionId,
      waitSec: 0,
    });
    assert.equal(otherConversation.status, 'running');

    const runs = ctx.hub.bootstrap().backgroundRuns;
    const ids = runs.map((r) => r.sessionId);
    assert.ok(ids.includes(inside.sessionId), 'the active workspace run must be listed');
    assert.ok(!ids.includes(otherWorkspace.sessionId), 'a run from another workspace must not leak');
    // Same-workspace sessions from another conversation remain in `backgroundRuns`
    // so reopening them from the history popover preserves `isStreaming` and `.dot.busy`,
    // while carrying their `conversationId` so `StatusStrip` suppresses them.
    assert.ok(
      ids.includes(otherConversation.sessionId),
      'a same-workspace history session run must stay in backgroundRuns for isStreaming/dot.busy',
    );
    for (const run of runs) {
      assert.equal(run.cwd, ctx.repoA, 'every listed run carries its workspace scope');
      assert.equal(run.source, 'gemini');
    }
    const otherConvoRun = runs.find((r) => r.sessionId === otherConversation.sessionId);
    assert.equal(otherConvoRun.conversationId, 'conv-2');

    // StatusStrip still suppresses the other-conversation run even though it stays in backgroundRuns.
    const mod = await loadStatusStrip();
    const visibleInStrip = mod.selectStatusStripRuns(runs, {
      activeSessionId: 's-viewer',
      workspaceCwd: ctx.repoA,
      conversationId: 'conv-1',
    });
    assert.deepEqual(
      visibleInStrip.map((r) => r.sessionId),
      [inside.sessionId],
      'StatusStrip must only surface Gemini runs from the active conversation',
    );

    // Explicit `cwd` override in bootstrap() scopes backgroundRuns to effectiveWorkspace.
    const overrideRuns = ctx.hub.bootstrap({ cwd: ctx.repoB }).backgroundRuns;
    assert.deepEqual(
      overrideRuns.map((r) => r.sessionId),
      [otherWorkspace.sessionId],
      'bootstrap({ cwd }) must scope backgroundRuns to effectiveWorkspace',
    );

    // The live poll payload uses the same scope as the bootstrap payload.
    const polled = await ctx.hub.poll({ afterSeq: 0, timeoutMs: 50, viewId: 'scope-92' });
    const polledIds = (polled.backgroundRuns || []).map((r) => r.sessionId);
    assert.deepEqual(polledIds.sort(), ids.slice().sort(), 'bootstrap and poll must agree on the scope');
    const started = polled.events.filter((e) => e.type === 'turn/started');
    assert.ok(started.length > 0, 'expected live turn/started events');
    for (const evt of started) {
      assert.ok('cwd' in evt.payload, 'turn/started carries the workspace scope');
      assert.ok('conversationId' in evt.payload, 'turn/started carries the conversation scope');
    }
    const insideEvent = started.find((e) => e.payload.sessionId === inside.sessionId);
    assert.ok(insideEvent, 'expected the in-workspace turn/started event');
    assert.equal(insideEvent.payload.cwd, ctx.repoA);
    assert.equal(insideEvent.payload.conversationId, 'conv-1');
    assert.equal(insideEvent.payload.source, 'gemini');
  } finally {
    ctx.cleanup();
  }
});

test('#92 acp_list_agents keeps the running marker for sessions outside the active conversation', async () => {
  const ctx = makeScopedEnv();
  const dir = ctx.dataDir;
  const htmlPath = path.join(dir, 'app.html');
  writeFileSync(htmlPath, '<!DOCTYPE html><html><body>ACP</body></html>', 'utf8');
  const server = createAcpServer({
    hub: ctx.hub,
    workspaceStore: ctx.workspaceStore,
    eventBus: ctx.eventBus,
    appHtmlPath: htmlPath,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test-client', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  try {
    const otherConversationSession = ctx.sessionStore.create({
      agentId: 'mock-a',
      cwd: ctx.repoA,
      conversationId: 'conv-2',
      title: 'Other conversation',
    });
    const running = await ctx.hub.delegatePrompt({
      prompt: '[slow:3000]',
      sessionId: otherConversationSession.sessionId,
      waitSec: 0,
    });
    assert.equal(running.status, 'running');

    const res = await client.callTool({ name: 'acp_list_agents', arguments: {} });
    const text = res.content[0].text;
    assert.match(
      text,
      new RegExp(`${otherConversationSession.sessionId} \\(mock-a[^)]*, running`),
      'the running marker must survive the workspace-scoped backgroundRuns list',
    );
    assert.ok(
      res.structuredContent.runningSessionIds.includes(otherConversationSession.sessionId),
      'runningSessionIds must list every live turn',
    );
  } finally {
    await client.close();
    ctx.cleanup();
  }
});
