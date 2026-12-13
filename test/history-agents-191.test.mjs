// #191: History Agents counts include Run-Sets without double-counting child sessions,
// singular/plural cross-tab hint, search-aware Clear finished, and Escape on confirm bar.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';

const sess = (id, extra = {}) => ({
  sessionId: id,
  acpSessionId: null,
  agentId: 'claude',
  modelId: 'opus',
  modeId: 'auto',
  cwd: '/repo',
  conversationId: 'conv-1',
  title: id,
  createdAt: 100,
  updatedAt: 100,
  lastSource: 'user',
  origin: 'user',
  ...extra,
});

const runSet = (batchId, tasks) => ({
  batchId,
  conversationId: 'conv-1',
  createdAt: 100,
  updatedAt: 200,
  tasks: tasks.map((t, i) => ({
    sessionId: t.sessionId,
    agentId: 'claude',
    title: t.title || `Task ${i + 1}`,
    status: t.status || 'done',
    updatedAt: 200,
    ...t,
  })),
  counts: {
    needsPermission: tasks.filter((t) => t.status === 'needs_permission' || t.status === 'needs_approval').length,
    running: tasks.filter((t) => t.status === 'running').length,
    done: tasks.filter((t) => !t.status || t.status === 'done').length,
    error: tasks.filter((t) => t.status === 'error').length,
  },
  attention: tasks.some((t) => t.status === 'needs_permission' || t.status === 'needs_approval')
    ? 'needs_permission'
    : tasks.some((t) => t.status === 'running')
      ? 'running'
      : 'done',
});

const hasClass = (node, cls) => String(node?.props?.className || '').split(/\s+/).includes(cls);

test('History Agents count includes matching Run-Sets without double-counting child sessions and fixes singular/plural hint (#191)', async () => {
  const { render, findAll, textOf, cleanup } = await mountTopBarHarness();
  try {
    const props = {
      workspace: { cwd: '/repo', recent: [] },
      runningIds: [],
      waitingSessionIds: [],
      runs: [],
      backgroundRuns: [],
      queues: {},
      agents: [],
      presets: [],
      sessions: [
        sess('chat-1', { title: 'Alpha chat' }),
        sess('rs-child-1', { title: 'Child 1', origin: 'gemini' }),
        sess('rs-child-2', { title: 'Child 2', origin: 'gemini' }),
      ],
      activeSession: sess('chat-1', { title: 'Alpha chat' }),
      runSets: [
        runSet('129be1', [
          { sessionId: 'rs-child-1', title: 'Child 1', status: 'done' },
          { sessionId: 'rs-child-2', title: 'Child 2', status: 'done' },
        ]),
      ],
      onDeleteSessions: async () => {},
      onDeleteRunSet: async () => {},
    };

    let tree = render(props);
    const historyBtn = findAll(tree, (n) => hasClass(n, 'history-trigger'))[0];
    historyBtn.props.onClick();
    tree = render(props);

    // Agents tab count should be 1 (the Run-Set), not 2 (child sessions) or 3.
    const agentsTab = findAll(tree, (n) => n.props?.id === 'history-tab-agents')[0];
    const agentsCount = findAll(agentsTab, (n) => hasClass(n, 'history-tab-count'))[0];
    assert.equal(textOf(agentsCount).trim(), '1');

    // Search for the Run-Set ID while on Chats tab -> cross-tab hint says "Show 1 matching agent" (singular).
    const search = findAll(tree, (n) => hasClass(n, 'popover-search'))[0];
    search.props.onChange({ currentTarget: { value: '129be1' } });
    tree = render(props);
    const hint = findAll(tree, (n) => hasClass(n, 'history-cross-tab-hint'))[0];
    assert.equal(textOf(hint).trim(), 'Show 1 matching agent');

    // Switch to Agents tab, search for chat -> cross-tab hint says "Show 1 matching chat" (singular).
    findAll(tree, (n) => n.props?.id === 'history-tab-agents')[0].props.onClick();
    tree = render(props);
    findAll(tree, (n) => hasClass(n, 'popover-search'))[0].props.onChange({ currentTarget: { value: 'Alpha' } });
    tree = render(props);
    const chatHint = findAll(tree, (n) => hasClass(n, 'history-cross-tab-hint'))[0];
    assert.equal(textOf(chatHint).trim(), 'Show 1 matching chat');
  } finally {
    cleanup();
  }
});

test('Clear finished is hidden when non-empty search matches 0 items in Agents tab (#191)', async () => {
  const { render, findAll, cleanup } = await mountTopBarHarness();
  try {
    const props = {
      workspace: { cwd: '/repo', recent: [] },
      runningIds: [],
      waitingSessionIds: [],
      runs: [],
      backgroundRuns: [],
      queues: {},
      agents: [],
      presets: [],
      sessions: [sess('agent-1', { title: 'Worker Alpha', origin: 'gemini' })],
      activeSession: null,
      onDeleteSessions: async () => {},
    };
    let tree = render(props);
    findAll(tree, (n) => hasClass(n, 'history-trigger'))[0].props.onClick();
    tree = render(props);
    findAll(tree, (n) => n.props?.id === 'history-tab-agents')[0].props.onClick();
    tree = render(props);
    assert.equal(findAll(tree, (n) => hasClass(n, 'history-clear-btn')).length, 1);

    findAll(tree, (n) => hasClass(n, 'popover-search'))[0].props.onChange({ currentTarget: { value: 'zzz-no-match' } });
    tree = render(props);
    assert.equal(findAll(tree, (n) => hasClass(n, 'history-clear-btn')).length, 0);
  } finally {
    cleanup();
  }
});

test('Pressing Escape while Clear finished confirmation bar is open dismisses only the bar (#191)', async () => {
  const { render, findAll, cleanup } = await mountTopBarHarness();
  try {
    const props = {
      workspace: { cwd: '/repo', recent: [] },
      runningIds: [],
      waitingSessionIds: [],
      runs: [],
      backgroundRuns: [],
      queues: {},
      agents: [],
      presets: [],
      sessions: [sess('agent-1', { title: 'Worker Alpha', origin: 'gemini' })],
      activeSession: null,
      onDeleteSessions: async () => {},
    };
    let tree = render(props);
    findAll(tree, (n) => hasClass(n, 'history-trigger'))[0].props.onClick();
    tree = render(props);
    findAll(tree, (n) => n.props?.id === 'history-tab-agents')[0].props.onClick();
    tree = render(props);
    findAll(tree, (n) => hasClass(n, 'history-clear-btn'))[0].props.onClick();
    tree = render(props);
    assert.equal(findAll(tree, (n) => hasClass(n, 'history-clear-confirm')).length, 1);

    const popover = findAll(tree, (n) => hasClass(n, 'history-popover'))[0];
    let prevented = false;
    let stopped = false;
    popover.props.onKeyDown({
      key: 'Escape',
      preventDefault: () => { prevented = true; },
      stopPropagation: () => { stopped = true; },
    });
    tree = render(props);
    assert.equal(prevented, true);
    assert.equal(stopped, true);
    assert.equal(findAll(tree, (n) => hasClass(n, 'history-clear-confirm')).length, 0, 'confirm bar dismissed');
    assert.equal(findAll(tree, (n) => hasClass(n, 'history-popover')).length, 1, 'History popover stays open');
  } finally {
    cleanup();
  }
});
