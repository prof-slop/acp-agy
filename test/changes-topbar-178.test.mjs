import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';
import { mountComponentHarness } from './helpers/component-harness.mjs';

// #178: the composer's bottom row was crowded (agent, model, effort, mode, ±, send).
// The Changes (±) button moves to the top bar, just left of History. It opens its
// drawer downward, shows +added/−removed once it knows about changes, and refreshes
// once each time a turn finishes (refreshSeq bumps), never by polling.
const CSS = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
const workspace = { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'c1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 };
const s1 = { sessionId: 's1', conversationId: 'c1', createdAt: 100, updatedAt: 500, agentId: 'claude', modelId: null, title: 'First task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };

const DIRTY = {
  isGitRepo: true,
  branch: 'main',
  files: [{ path: 'src/a.ts', status: 'modified', added: 12, removed: 3 }],
  totalAdded: 12,
  totalRemoved: 3,
  patch: '',
  truncated: false,
};
const CLEAN = { ...DIRTY, files: [], totalAdded: 0, totalRemoved: 0 };

function ruleBody(selector) {
  const idx = CSS.indexOf(`\n${selector} {`);
  if (idx === -1) return '';
  const start = CSS.indexOf('{', idx);
  return CSS.slice(start + 1, CSS.indexOf('}', start));
}

test('Composer no longer renders the Changes button (#178)', () => {
  const src = readFileSync(path.resolve('src/ui/components/Composer.tsx'), 'utf8');
  assert.equal(src.includes('ChangesDrawer'), false, 'Composer must not import or render ChangesDrawer');
});

test('TopBar renders the Changes button just left of History (#178)', async () => {
  const onFetchChangeset = async () => DIRTY;
  const h = await mountTopBarHarness({
    sessions: [s1],
    activeSession: s1,
    workspace,
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
    changes: { sessionKey: 's1', onFetchChangeset, refreshSeq: 2 },
  });
  try {
    const tree = h.render();
    const right = h.findAll(tree, (n) => n.props?.className === 'topbar-right')[0];
    assert.ok(right, 'topbar-right must render');
    const kids = [].concat(right.props.children).filter(Boolean);
    const drawerIdx = kids.findIndex((n) => n.props?.onFetchChangeset === onFetchChangeset);
    const historyIdx = kids.findIndex((n) => h.findAll(n, (c) => String(c.props?.className || '').includes('history-trigger')).length > 0);
    assert.ok(drawerIdx !== -1, 'ChangesDrawer must be a direct child of .topbar-right');
    assert.ok(historyIdx !== -1, 'History anchor must be in .topbar-right');
    assert.ok(drawerIdx < historyIdx, 'Changes sits just left of History');
    assert.equal(kids[drawerIdx].props.refreshSeq, 2, 'refreshSeq is passed through');
  } finally {
    h.cleanup();
  }
});

test('TopBar omits the Changes button without a workspace changeset source (#178)', async () => {
  const h = await mountTopBarHarness({
    sessions: [s1],
    activeSession: s1,
    workspace,
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });
  try {
    const tree = h.render();
    assert.equal(h.findAll(tree, (n) => typeof n.props?.onFetchChangeset === 'function').length, 0);
  } finally {
    h.cleanup();
  }
});

test('Changes button fetches only when a turn finishes and shows line counts (#178)', async () => {
  let fetchCount = 0;
  let next = DIRTY;
  const h = await mountComponentHarness('components/ChangesDrawer', 'ChangesDrawer', {
    sessionKey: 's1',
    refreshSeq: 0,
    onFetchChangeset: async () => {
      fetchCount += 1;
      return next;
    },
  });
  const trigger = () => h.findOne((n) => n.props?.['aria-label'] === 'Workspace changes');
  const text = (node) => {
    if (node == null || typeof node === 'boolean') return '';
    if (Array.isArray(node)) return node.map(text).join('');
    if (typeof node !== 'object') return String(node);
    return text(node.props?.children);
  };
  try {
    h.render();
    assert.equal(fetchCount, 0, 'no git call on mount');
    assert.equal(h.findOne((n) => n.props?.className === 'changes-pill-stat'), null, 'no counts before any data');

    h.render({ refreshSeq: 1 });
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    h.render();
    assert.equal(fetchCount, 1, 'one fetch when a turn finishes');
    const stat = h.findOne((n) => n.props?.className === 'changes-pill-stat');
    assert.ok(stat, 'dirty tree shows a line-count stat');
    assert.match(text(stat), /\+12/);
    assert.match(text(stat), /−3/);
    assert.match(trigger().props.title, /12 added, 3 removed/);

    h.render();
    assert.equal(fetchCount, 1, 're-render without a new turn does not fetch');

    next = CLEAN;
    h.render({ refreshSeq: 2 });
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    h.render();
    assert.equal(fetchCount, 2);
    assert.equal(h.findOne((n) => n.props?.className === 'changes-pill-stat'), null, 'clean tree falls back to the quiet ± icon');
  } finally {
    h.cleanup();
  }
});

test('Changes drawer drops down from the top bar (#178)', () => {
  const drawer = ruleBody('.changes-drawer');
  assert.match(drawer, /top:\s*calc\(100% \+ 6px\);/, 'drawer opens below the top bar');
  assert.doesNotMatch(drawer, /bottom:/, 'drawer no longer opens upward');
  assert.match(drawer, /right:\s*10px;/, 'drawer lines up with the top bar padding');
  assert.match(drawer, /width:\s*min\(380px,\s*calc\(100vw - 20px\)\);/, 'drawer never overflows a narrow pane');
});
