// #192: History popover height/sticky header, RunsInbox Run-Sets heading,
// hidden 0-count sub-groups, amber Needs approval color, and Agents deduplication.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';

const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
const hasClass = (node, cls) => String(node?.props?.className || '').split(/\s+/).includes(cls);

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
  lastSource: 'gemini',
  origin: 'gemini',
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

test('RunsInbox renders Run-Sets heading and hides 0-count status sub-groups when expanded (#192)', async () => {
  const { renderRunsInbox, findAll, textOf, cleanup } = await mountTopBarHarness();
  try {
    const tree = renderRunsInbox({
      runSets: [
        runSet('rs-192', [
          { sessionId: 'c1', title: 'Done task', status: 'done' },
        ]),
      ],
      runs: [],
      query: '',
      expandedId: 'rs-192',
      onToggle: () => {},
      onJump: () => {},
    });

    const headings = findAll(tree, (n) => hasClass(n, 'runs-group-heading')).map((n) => textOf(n).trim());
    assert.ok(headings.includes('Run-Sets'), 'Run-Sets heading is rendered');
    assert.ok(headings.some((h) => h !== 'Run-Sets' && h.endsWith('1')), 'non-empty sub-group is rendered');
    assert.equal(headings.some((h) => h.startsWith('Needs approval')), false, '0-count Needs approval hidden');
    assert.equal(headings.some((h) => h.startsWith('Running')), false, '0-count Running hidden');
  } finally {
    cleanup();
  }
});

test('History Agents deduplicates active standalone runs already shown in RunsInbox (#192)', async () => {
  const { render, findAll, textOf, cleanup } = await mountTopBarHarness();
  try {
    const props = {
      workspace: { cwd: '/repo', recent: [] },
      runningIds: ['run-1'],
      waitingSessionIds: [],
      agents: [],
      presets: [],
      sessions: [
        sess('run-1', { title: 'Active Standalone Run' }),
        sess('idle-1', { title: 'Idle Agent' }),
      ],
      activeSession: null,
      runs: [
        { sessionId: 'run-1', agentId: 'claude', title: 'Active Standalone Run', status: 'running', updatedAt: 200 },
      ],
      runSets: [],
      backgroundRuns: [],
      queues: {},
      onDeleteSessions: async () => {},
    };

    let tree = render(props);
    findAll(tree, (n) => hasClass(n, 'history-trigger'))[0].props.onClick();
    tree = render(props);
    findAll(tree, (n) => n.props?.id === 'history-tab-agents')[0].props.onClick();
    tree = render(props);

    // Count should still be 2 (1 active run + 1 idle agent).
    const agentsTab = findAll(tree, (n) => n.props?.id === 'history-tab-agents')[0];
    assert.equal(textOf(findAll(agentsTab, (n) => hasClass(n, 'history-tab-count'))[0]).trim(), '2');

    // Bottom list (.popover-row outside RunsInbox) should only contain 'Idle Agent', not 'Active Standalone Run'.
    const historyRows = findAll(tree, (n) => hasClass(n, 'popover-row') && !hasClass(n, 'runs-run-row') && !hasClass(n, 'runs-set-wrap')).map((n) => textOf(n));
    assert.equal(historyRows.some((t) => t.includes('Idle Agent')), true);
    assert.equal(historyRows.some((t) => t.includes('Active Standalone Run')), false);
  } finally {
    cleanup();
  }
});

test('CSS uses responsive history-popover height, sticky header, and amber warning color (#192)', () => {
  assert.match(css, /\.popover\.right\.history-popover\s*\{[^}]*max-height:\s*min\(540px,\s*calc\(100vh\s*-\s*110px\)\)/);
  assert.match(css, /\.history-popover-header\s*\{[^}]*position:\s*sticky;[^}]*top:\s*0;/);
  assert.match(css, /\.runs-summary-count\.needs_approval\.has-items\s*\{\s*color:\s*var\(--warning\)/);
  assert.match(css, /\.runs-badge\.needs_permission\s*\{\s*color:\s*var\(--warning\)/);
  assert.match(css, /\.runs-badge\.error,\s*\.runs-badge\.failed\s*\{\s*color:\s*var\(--danger\)/);
  assert.match(css, /\.runs-task-status\.needs_permission\s*\{\s*color:\s*var\(--warning\)/);
});
