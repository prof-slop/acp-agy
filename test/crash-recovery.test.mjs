import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function mountAppHarness(callServerToolImpl) {
  const { build } = await import('esbuild');
  const harnessPlugin = {
    name: 'app-test-harness',
    setup(b) {
      b.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, (args) => ({
        path: args.path,
        namespace: 'react-harness',
      }));
      b.onResolve({ filter: /^@modelcontextprotocol\// }, (args) => ({
        path: args.path,
        namespace: 'mcp-stub',
      }));
      b.onResolve({ filter: /^\.\/components\// }, (args) => ({
        path: args.path.replace('./components/', ''),
        namespace: 'comp-stub',
      }));

      b.onLoad({ filter: /.*/, namespace: 'react-harness' }, (args) => {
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
        return {
          loader: 'js',
          contents: `
            let H = null;
            export function __setHarness(h) { H = h; }
            export function useRef(init) { return H.useRef(init); }
            export function useState(init) { return H.useState(init); }
            export function useCallback(fn, deps) { return H.useCallback(fn, deps); }
            export function useMemo(fn, deps) { return H.useMemo(fn, deps); }
            export function useEffect(fn, deps) { return H.useEffect(fn, deps); }
            export default { useRef, useState, useCallback, useMemo, useEffect };
          `,
        };
      });

      b.onLoad({ filter: /.*/, namespace: 'mcp-stub' }, (args) => {
        if (args.path === '@modelcontextprotocol/sdk/types.js') {
          return { loader: 'js', contents: `export const ResultSchema = {};` };
        }
        return {
          loader: 'js',
          contents: `
            let appRef = null;
            export function __setMockApp(app) { appRef = app; }
            export function useApp() { return { app: appRef, isConnected: true, error: null }; }
            export function useHostStyles() {}
          `,
        };
      });

      b.onLoad({ filter: /.*/, namespace: 'comp-stub' }, (args) => {
        const name = args.path;
        const extra =
          name === 'WidgetRow'
            ? `
              export function WidgetOverlay(props) {
                return { type: 'WidgetOverlay', props };
              }
              export function buildWidgetIframeUrl() { return null; }
              export function parseWidgetBridgeMessage() { return null; }
              export function clampWidgetHeight() { return 380; }
            `
            : name === 'TopBar'
            ? `
              export function selectVisibleTabs(sessions, activeSession, conversationId) {
                const list = Array.isArray(sessions) ? sessions : [];
                const filtered = conversationId
                  ? list.filter((s) => s.conversationId === conversationId)
                  : list.slice();
                filtered.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || a.sessionId.localeCompare(b.sessionId));
                if (activeSession && !filtered.some((s) => s.sessionId === activeSession.sessionId)) {
                  filtered.push(activeSession);
                }
                return filtered;
              }
            `
            : '';
        return {
          loader: 'js',
          contents: `
            export function ${name}(props) {
              return { type: '${name}', props };
            }
            ${extra}
          `,
        };
      });
    },
  };

  const out = await build({
    stdin: {
      contents: `
        export { App } from './App';
        export { __setHarness } from 'react';
        export { __setMockApp } from '@modelcontextprotocol/ext-apps/react';
      `,
      resolveDir: path.resolve('src/ui'),
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    write: false,
    plugins: [harnessPlugin],
  });

  const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);

  const refs = [];
  const states = [];
  const callbacks = [];
  const memos = [];
  const effects = [];
  const prevEffectDeps = [];
  const cleanups = [];
  let cursor = { ref: 0, state: 0, callback: 0, memo: 0, effect: 0 };
  let lastTree = null;

  const depsChanged = (prev, next) => {
    if (!prev || !next || prev.length !== next.length) return true;
    return next.some((d, idx) => !Object.is(d, prev[idx]));
  };

  const harness = {
    useRef(init) {
      const i = cursor.ref++;
      if (!(i in refs)) refs[i] = { current: init };
      return refs[i];
    },
    useState(init) {
      const i = cursor.state++;
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
      const setState = (val) => {
        states[i] = typeof val === 'function' ? val(states[i]) : val;
      };
      return [states[i], setState];
    },
    useCallback(fn, deps) {
      const i = cursor.callback++;
      const entry = callbacks[i];
      if (!entry || depsChanged(entry.deps, deps)) {
        callbacks[i] = { fn, deps };
      }
      return callbacks[i].fn;
    },
    useMemo(fn, deps) {
      const i = cursor.memo++;
      const entry = memos[i];
      if (!entry || depsChanged(entry.deps, deps)) {
        memos[i] = { value: fn(), deps };
      }
      return memos[i].value;
    },
    useEffect(fn, deps) {
      const i = cursor.effect++;
      effects[i] = { fn, deps };
    },
  };

  mod.__setHarness(harness);
  mod.__setMockApp({
    getHostContext: () => ({}),
    getHostCapabilities: () => ({}),
    callServerTool: callServerToolImpl,
  });

  function render() {
    cursor = { ref: 0, state: 0, callback: 0, memo: 0, effect: 0 };
    lastTree = mod.App();
    for (let i = 0; i < effects.length; i += 1) {
      const eff = effects[i];
      if (!eff) continue;
      if (!prevEffectDeps[i] || depsChanged(prevEffectDeps[i], eff.deps)) {
        if (typeof cleanups[i] === 'function') cleanups[i]();
        prevEffectDeps[i] = eff.deps;
        cleanups[i] = eff.fn();
      }
    }
    return lastTree;
  }

  function findAllNodes(node, pred, outList = []) {
    if (!node || typeof node !== 'object') return outList;
    if (Array.isArray(node)) {
      for (const child of node) findAllNodes(child, pred, outList);
      return outList;
    }
    if (pred(node)) outList.push(node);
    const children = node.props?.children;
    if (children !== undefined) findAllNodes(children, pred, outList);
    return outList;
  }

  function getErrorBannerText() {
    const banner = findAllNodes(
      lastTree,
      (n) => typeof n.props?.className === 'string' && n.props.className.split(/\s+/).includes('error-banner'),
    )[0];
    if (!banner) return null;
    const children = Array.isArray(banner.props?.children) ? banner.props.children : [banner.props?.children];
    const span = children.find((c) => c && typeof c === 'object' && c.type === 'span');
    return span ? span.props?.children ?? null : null;
  }

  function getComponentProps(name) {
    const node = findAllNodes(
      lastTree,
      (n) => n.type === name || (typeof n.type === 'function' && n.type.name === name),
    )[0];
    return node?.props || null;
  }

  function getButtonsByClass(className) {
    return findAllNodes(lastTree, (n) => n.props?.className === className && n.type === 'button');
  }

  function unmount() {
    for (const c of cleanups) {
      if (typeof c === 'function') c();
    }
  }

  return {
    render,
    getErrorBannerText,
    getComponentProps,
    getButtonsByClass,
    getToastText: () => findAllNodes(lastTree, (n) => n.props?.className === 'toast')[0]?.props.children,
    unmount,
  };
}

const AGENTS = [{ id: 'mock', name: 'Mock ACP', builtIn: false, status: 'available' }];

function baseBootstrap({ transcript, backgroundRuns = [], sessions, activeSession }) {
  return {
    structuredContent: {
      workspace: { cwd: '/tmp/ws', workspacePaths: ['/tmp/ws'], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
      agents: AGENTS,
      prefs: { agent: 'mock', mode: 'ask', modelsByAgent: {}, effortByKey: {}, cwd: null, pinnedCwd: null },
      sessions,
      activeSession,
      transcript,
      pendingPermissions: [],
      backgroundRuns,
      seq: 1,
    },
  };
}

const s1 = { sessionId: 's1', acpSessionId: 'acp-1', agentId: 'mock', cwd: '/tmp/ws', title: 'Mock session', modelId: null, modeId: 'ask', createdAt: 1, updatedAt: 1, lastSource: 'user' };
const s2 = { sessionId: 's2', acpSessionId: 'acp-2', agentId: 'mock', cwd: '/tmp/ws', title: 'Second tab', modelId: null, modeId: 'ask', createdAt: 2, updatedAt: 2, lastSource: 'user' };

const CRASH_STATUS_EVENT = {
  type: 'agent/status',
  payload: { agentId: 'mock', state: 'error', error: 'ACP agent "mock" exited (stream closed)' },
};

function pollServer({ pollQueue = [], toolCalls = [], probeResult = null } = {}) {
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
  const impl = async ({ name, arguments: args }) => {
    toolCalls.push({ name, args });
    if (name === 'acp_bootstrap') return baseBootstrap({ transcript: [], sessions: [], activeSession: null });
    if (name === 'acp_agent_probe') {
      return probeResult || { structuredContent: { agentId: args.agentId, status: 'available', models: [], modes: [], commands: [] } };
    }
    if (name === 'acp_poll') {
      if (pollQueue.length > 0) return pollQueue.shift();
      return new Promise((resolve) => {
        pollWaiter = resolve;
      });
    }
    return { structuredContent: {} };
  };
  return { impl, pushPoll, toolCalls };
}

test('#73 mid-turn crash: inline error row and agent/status banner are deduplicated into one surface', async () => {
  const { impl, pushPoll, toolCalls } = pollServer();
  // Active session whose crashed turn already produced an inline transcript error.
  const bootstrapped = baseBootstrap({
    transcript: [
      { id: 'u1', kind: 'user', text: 'hello', files: ['/tmp/x.txt'] },
      { id: 'e1', kind: 'error', text: 'ACP connection closed' },
    ],
    sessions: [s1],
    activeSession: s1,
  });
  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') return bootstrapped;
    if (name === 'acp_prompt_send') {
      toolCalls.push({ name, args });
      return { structuredContent: { sessionId: 's1', turnId: 't2' } };
    }
    return impl({ name, arguments: args });
  });

  try {
    app.render();
    await flushMicrotasks(12);
    app.render();
    await flushMicrotasks(4);
    app.render();
    assert.equal(app.getErrorBannerText(), null, 'no banner before the crash event');

    // Crash event arrives in a later poll than the transcript error item.
    pushPoll({ structuredContent: { seq: 2, events: [CRASH_STATUS_EVENT] } });
    await flushMicrotasks(12);
    app.render();

    assert.equal(
      app.getErrorBannerText(),
      null,
      'top banner must be suppressed when the transcript already ends with the crashed turn error',
    );

    // The inline error row is the single surface; Transcript receives recovery callbacks.
    const tProps = app.getComponentProps('Transcript');
    assert.equal(typeof tProps.onRetry, 'function', 'Transcript must receive onRetry for prior user prompt');
    assert.equal(typeof tProps.onRestart, 'function');

    // Restart agent triggers a forced reconnect probe and stays banner-free.
    const restarting = tProps.onRestart();
    app.render();
    assert.equal(app.getComponentProps('Transcript').restartPending, true);
    await restarting;
    await flushMicrotasks(12);
    app.render();
    const probeCall = toolCalls.find((c) => c.name === 'acp_agent_probe' && c.args.force === true);
    assert.ok(probeCall, 'Restart agent must force a fresh agent probe');
    assert.equal(probeCall.args.agentId, 'mock');
    assert.equal(app.getErrorBannerText(), null);
    assert.equal(app.getComponentProps('Transcript').restartPending, false);
    assert.equal(app.getToastText(), 'Agent ready');

    // Retry re-sends the last user prompt (text + attached files) via handleSend.
    await app.getComponentProps('Transcript').onRetry();
    await flushMicrotasks(12);
    app.render();
    const sendCall = toolCalls.find((c) => c.name === 'acp_prompt_send');
    assert.ok(sendCall, 'Retry must re-send the last user prompt');
    assert.equal(sendCall.args.text, 'hello');
    assert.deepEqual(sendCall.args.files, ['/tmp/x.txt']);
    assert.equal(sendCall.args.agentId, 'mock');
  } finally {
    app.unmount();
  }
});

test('#73 crash events and inline transcript error in the same poll batch are deduplicated', async () => {
  const { impl, pushPoll, toolCalls } = pollServer();
  const bootstrapped = baseBootstrap({
    transcript: [{ id: 'u1', kind: 'user', text: 'hello' }],
    sessions: [s1],
    activeSession: s1,
  });
  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') return bootstrapped;
    return impl({ name, arguments: args });
  });

  try {
    app.render();
    await flushMicrotasks(12);
    app.render();
    await flushMicrotasks(4);
    app.render();
    assert.equal(app.getErrorBannerText(), null);

    // One batch carries both the inline error item and the agent/status crash.
    pushPoll({
      structuredContent: {
        seq: 2,
        events: [
          CRASH_STATUS_EVENT,
          { type: 'session/item', payload: { sessionId: 's1', item: { id: 'e1', kind: 'error', text: 'ACP connection closed' } } },
        ],
      },
    });
    await flushMicrotasks(12);
    app.render();

    assert.equal(app.getErrorBannerText(), null, 'same-batch crash must not double up as a top banner');
    const tProps = app.getComponentProps('Transcript');
    assert.equal(typeof tProps.onRetry, 'function');
    assert.equal(tProps.items[tProps.items.length - 1]?.kind, 'error');
  } finally {
    app.unmount();
    void toolCalls;
  }
});

test('#73 idle crash keeps the top banner with Retry / Restart agent actions that recover (#73)', async () => {
  const { impl, pushPoll, toolCalls } = pollServer();
  // Transcript ends with an assistant reply — no inline error, so the banner is the surface.
  const bootstrapped = baseBootstrap({
    transcript: [
      { id: 'u1', kind: 'user', text: 'hello' },
      { id: 'a1', kind: 'assistant', text: 'done' },
    ],
    sessions: [s1],
    activeSession: s1,
  });
  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') return bootstrapped;
    if (name === 'acp_prompt_send') {
      toolCalls.push({ name, args });
      return { structuredContent: { sessionId: 's1', turnId: 't2' } };
    }
    return impl({ name, arguments: args });
  });

  try {
    app.render();
    await flushMicrotasks(12);
    app.render();
    await flushMicrotasks(4);
    app.render();

    pushPoll({ structuredContent: { seq: 2, events: [CRASH_STATUS_EVENT] } });
    await flushMicrotasks(12);
    app.render();

    assert.match(app.getErrorBannerText(), /ACP agent "mock" exited \(stream closed\)/);
    const bannerActions = app.getButtonsByClass('error-banner-action');
    assert.deepEqual(
      bannerActions.map((b) => b.props.children),
      ['Retry', 'Restart agent'],
      'crash banner must offer Retry and Restart agent',
    );

    // Restart agent: clears the banner and forces a reconnect probe.
    const restartBtn = bannerActions.find((b) => b.props.children === 'Restart agent');
    await restartBtn.props.onClick();
    await flushMicrotasks(12);
    app.render();
    const probeCall = toolCalls.find((c) => c.name === 'acp_agent_probe' && c.args.force === true);
    assert.ok(probeCall, 'Restart agent must force a fresh agent probe');
    assert.equal(app.getErrorBannerText(), null, 'Restart agent clears the error banner');

    // Retry: re-sends the last user prompt and clears the banner.
    pushPoll({ structuredContent: { seq: 3, events: [CRASH_STATUS_EVENT] } });
    await flushMicrotasks(12);
    app.render();
    assert.ok(app.getErrorBannerText(), 'banner re-appears for the second idle crash');
    const retryBtn = app.getButtonsByClass('error-banner-action').find((b) => b.props.children === 'Retry');
    await retryBtn.props.onClick();
    await flushMicrotasks(12);
    app.render();
    const sendCall = toolCalls.find((c) => c.name === 'acp_prompt_send');
    assert.ok(sendCall, 'Retry must re-send the last user prompt');
    assert.equal(sendCall.args.text, 'hello');
    assert.deepEqual(sendCall.args.files, []);
    assert.equal(app.getErrorBannerText(), null, 'Retry clears the error banner');
  } finally {
    app.unmount();
  }
});

test('#73 switching sessions clears a stale crash banner', async () => {
  const { impl, pushPoll } = pollServer();
  const bootstrapped = baseBootstrap({
    transcript: [{ id: 'u1', kind: 'user', text: 'hello' }],
    sessions: [s1, s2],
    activeSession: s1,
  });
  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') return bootstrapped;
    if (name === 'acp_session_open') {
      return {
        structuredContent: {
          session: args.sessionId === 's2' ? s2 : s1,
          transcript: [{ id: `${args.sessionId}-a1`, kind: 'assistant', text: 'history' }],
          capabilities: { models: [], modes: [], commands: [] },
        },
      };
    }
    return impl({ name, arguments: args });
  });

  try {
    app.render();
    await flushMicrotasks(12);
    app.render();
    await flushMicrotasks(4);
    app.render();

    pushPoll({ structuredContent: { seq: 2, events: [CRASH_STATUS_EVENT] } });
    await flushMicrotasks(12);
    app.render();
    assert.match(app.getErrorBannerText(), /exited \(stream closed\)/);

    await app.getComponentProps('TopBar').onSelectSession('s2');
    await flushMicrotasks(12);
    app.render();
    assert.equal(app.getErrorBannerText(), null, 'switching tabs must clear the stale crash banner');
  } finally {
    app.unmount();
  }
});

test('crash recovery actions stay unavailable while a turn is streaming (#129)', async () => {
  const { impl, toolCalls } = pollServer();
  const bootstrapped = baseBootstrap({
    transcript: [
      { id: 'u1', kind: 'user', text: 'hello' },
      { id: 'e1', kind: 'error', text: 'ACP connection closed' },
    ],
    sessions: [s1],
    activeSession: s1,
    backgroundRuns: [{ sessionId: 's1', turnId: 't1', agentId: 'mock', source: 'user', title: 'Mock session', startedAt: 1 }],
  });
  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    if (name === 'acp_bootstrap') return bootstrapped;
    return impl({ name, arguments: args });
  });

  try {
    app.render();
    await flushMicrotasks(12);
    app.render();
    await flushMicrotasks(4);
    app.render();

    const tProps = app.getComponentProps('Transcript');
    assert.equal(tProps.onRetry, undefined, 'streaming turns must not allow Retry');
    assert.equal(tProps.onRestart, undefined, 'streaming turns must not allow Restart agent');
  } finally {
    app.unmount();
    void toolCalls;
  }
});

test('#73 Transcript renders Retry / Restart agent on the latest ErrorRow only and omits Retry when unavailable', async () => {
  const { build } = await import('esbuild');
  const harnessPlugin = {
    name: 'transcript-error-harness',
    setup(b) {
      b.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, (args) => ({
        path: args.path,
        namespace: 'react-harness',
      }));
      b.onLoad({ filter: /.*/, namespace: 'react-harness' }, (args) => {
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
        return {
          loader: 'js',
          contents: `
            export const memo = (fn) => fn;
            export function useRef(init) { return { current: init }; }
            export function useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; }
            export function useCallback(fn) { return fn; }
            export function useMemo(fn) { return fn(); }
            export function useEffect() {}
            export default { memo, useRef, useState, useCallback, useMemo, useEffect };
          `,
        };
      });
    },
  };

  const out = await build({
    stdin: {
      contents: `export { Transcript, ErrorRow } from './components/Transcript';`,
      resolveDir: path.resolve('src/ui'),
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    write: false,
    plugins: [harnessPlugin],
  });

  const mod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);

  let retried = 0;
  let restarted = 0;
  const tree = mod.Transcript({
    items: [
      { id: 'u1', kind: 'user', text: 'first' },
      { id: 'e1', kind: 'error', text: 'older error' },
      { id: 'u2', kind: 'user', text: 'second' },
      { id: 'e2', kind: 'error', text: 'latest crash' },
    ],
    activeAgentName: 'Mock ACP',
    workspaceName: 'ws',
    canSendToHost: false,
    canAttachToHost: false,
    canOpenFiles: false,
    onSendToGemini: () => {},
    onAttachToGemini: () => {},
    onCopyText: () => {},
    onOpenFile: () => {},
    onOpenLink: () => {},
    onRetry: () => { retried += 1; },
    onRestart: (...args) => {
      assert.deepEqual(args, [], 'the browser click event must not reach the MCP probe');
      restarted += 1;
    },
  });

  function walk(node, pred, acc = []) {
    if (!node || typeof node !== 'object') return acc;
    if (Array.isArray(node)) {
      for (const c of node) walk(c, pred, acc);
      return acc;
    }
    if (pred(node)) acc.push(node);
    if (node.props?.children !== undefined) walk(node.props.children, pred, acc);
    return acc;
  }

  const errorRowCalls = walk(tree, (n) => n.type === mod.ErrorRow);
  assert.equal(errorRowCalls.length, 2);
  assert.equal(errorRowCalls[0].props.onRetry, undefined, 'older error row must not receive onRetry');
  assert.equal(errorRowCalls[0].props.onRestart, undefined, 'older error row must not receive onRestart');
  assert.equal(typeof errorRowCalls[1].props.onRetry, 'function', 'latest error row must receive onRetry');
  assert.equal(typeof errorRowCalls[1].props.onRestart, 'function', 'latest error row must receive onRestart');

  const renderedLatest = mod.ErrorRow(errorRowCalls[1].props);
  const buttons = walk(renderedLatest, (n) => n.type === 'button' && n.props?.className === 'error-recovery-btn');
  assert.deepEqual(buttons.map((b) => b.props.children), ['Retry', 'Restart agent']);
  buttons[0].props.onClick();
  buttons[1].props.onClick({ type: 'click' });
  assert.equal(retried, 1);
  assert.equal(restarted, 1);

  const noRetryRendered = mod.ErrorRow({ ...errorRowCalls[1].props, onRetry: undefined });
  const noRetryButtons = walk(noRetryRendered, (n) => n.type === 'button' && n.props?.className === 'error-recovery-btn');
  assert.deepEqual(noRetryButtons.map((b) => b.props.children), ['Restart agent']);
});
