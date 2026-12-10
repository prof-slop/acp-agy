import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';

test('selectVisibleTabs filters by conversationId, sorts by createdAt asc, and falls back when conversationId is null (#43)', async () => {
  const h = await mountTopBarHarness({
    sessions: [],
    activeSession: null,
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });
  try {
    assert.equal(typeof h.mod.selectVisibleTabs, 'function');
    const s1 = { sessionId: 's1', conversationId: 'conv_1', createdAt: 100, updatedAt: 500, agentId: 'claude', modelId: 'opus', title: 'First' };
    const s2 = { sessionId: 's2', conversationId: 'conv_1', createdAt: 200, updatedAt: 300, agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: 'Second' };
    const sOther = { sessionId: 's3', conversationId: 'conv_2', createdAt: 150, updatedAt: 900, agentId: 'codex', modelId: 'gpt-6-luna', title: 'Other' };
    const sLegacy = { sessionId: 's4', conversationId: null, createdAt: 50, updatedAt: 600, agentId: 'claude', modelId: 'sonnet', title: 'Legacy' };

    // 1. Filters to conv_1 and sorts by createdAt asc (ignoring updatedAt order)
    const tabs1 = h.mod.selectVisibleTabs([sOther, s2, s1, sLegacy], s1, 'conv_1');
    assert.deepEqual(tabs1.map((s) => s.sessionId), ['s1', 's2']);

    // 2. Active session from another/legacy convo appears temporarily at end without mutating its conversationId
    const tabsWithLegacy = h.mod.selectVisibleTabs([sOther, s2, s1, sLegacy], sLegacy, 'conv_1');
    assert.deepEqual(tabsWithLegacy.map((s) => s.sessionId), ['s1', 's2', 's4']);
    assert.equal(sLegacy.conversationId, null);

    // 3. When conversationId is null (pinned/standalone), all workspace sessions appear sorted by createdAt asc
    const tabsNull = h.mod.selectVisibleTabs([sOther, s2, s1, sLegacy], s1, null);
    assert.deepEqual(tabsNull.map((s) => s.sessionId), ['s4', 's1', 's3', 's2']);
  } finally {
    h.cleanup();
  }
});

test('opening a new tab keeps the previously active out-of-conversation tab in the strip (#124)', async () => {
  const ws = { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv_1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 };
  const s1 = { sessionId: 's1', conversationId: 'conv_1', createdAt: 100, updatedAt: 500, agentId: 'claude', modelId: 'opus', title: 'In convo', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const sLegacy = { sessionId: 's4', conversationId: null, createdAt: 200, updatedAt: 600, agentId: 'claude', modelId: 'opus', title: 'Current chat', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const draft = { sessionId: 'draft_1', conversationId: 'conv_1', createdAt: 300, updatedAt: 300, agentId: 'claude', modelId: 'opus', title: 'New session', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const h = await mountTopBarHarness({
    sessions: [s1, sLegacy],
    activeSession: sLegacy,
    workspace: ws,
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });
  try {
    let tree = h.render();
    assert.equal(h.findAll(tree, (n) => n.props?.role === 'tab').length, 2);

    // Click "+": the draft becomes the visible tab and no real session is active.
    // #125: App tracks kept tabs per scope and passes them in as keepIds.
    tree = h.render({ activeSession: null, draftSession: draft, keepIds: ['s4'] });
    const titles = h.findAll(tree, (n) => n.props?.role === 'tab').map((t) => h.textOf(t));
    assert.equal(titles.length, 3, `current chat must stay as a tab next to the new draft, got: ${JSON.stringify(titles)}`);
    assert.ok(titles.some((t) => t.includes('Current chat')));

    // A conversation switch resets the kept tabs (App sends an empty list for the new scope).
    tree = h.render({ activeSession: null, draftSession: null, keepIds: [], workspace: { ...ws, conversationId: 'conv_2' } });
    assert.equal(h.findAll(tree, (n) => n.props?.role === 'tab').length, 0);
  } finally {
    h.cleanup();
  }
});

test('formatTabLabel derives concise model/agent labels and disambiguates duplicates (#43)', async () => {
  const h = await mountTopBarHarness({
    sessions: [],
    activeSession: null,
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });
  try {
    assert.equal(typeof h.mod.formatTabLabel, 'function');
    const opus = { sessionId: 's1', agentId: 'claude', modelId: 'anthropic/claude-opus-5-5', title: 'New session' };
    const ds1 = { sessionId: 's2', agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: 'New chat' };
    const ds2 = { sessionId: 's3', agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: '' };
    const fallback = { sessionId: 's4', agentId: 'codex', modelId: null, title: 'New session' };
    const all = [opus, ds1, ds2, fallback];

    assert.equal(h.mod.formatTabLabel(opus, all), 'Opus');
    assert.equal(h.mod.formatTabLabel(ds1, all), 'DeepSeek');
    assert.equal(h.mod.formatTabLabel(ds2, all), 'DeepSeek · 2');
    assert.equal(h.mod.formatTabLabel(fallback, all), 'Codex');
  } finally {
    h.cleanup();
  }
});

test('formatTabLabel prefers distinct session titles and keeps untitled tabs on the model label (#71)', async () => {
  const h = await mountTopBarHarness({
    sessions: [],
    activeSession: null,
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: null, pinned: false, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });
  try {
    assert.equal(typeof h.mod.formatTabLabel, 'function');
    const titled1 = { sessionId: 's1', agentId: 'mock-a', modelId: 'mock-model', title: 'Refactor the login flow' };
    const titled2 = { sessionId: 's2', agentId: 'mock-a', modelId: 'mock-model', title: 'Fix flaky search test' };
    const untitled1 = { sessionId: 's3', agentId: 'mock-a', modelId: 'mock-model', title: 'New session' };
    const untitled2 = { sessionId: 's4', agentId: 'mock-a', modelId: 'mock-model', title: 'New chat' };
    const all = [titled1, titled2, untitled1, untitled2];

    // Titled sessions show their own title instead of "Mock · 2" (#71).
    assert.equal(h.mod.formatTabLabel(titled1, all), 'Refactor the logi…');
    assert.equal(h.mod.formatTabLabel(titled2, all), 'Fix flaky search …');

    // Untitled sessions keep the compact model label and are only numbered among themselves.
    assert.equal(h.mod.formatTabLabel(untitled1, all), 'mock-model');
    assert.equal(h.mod.formatTabLabel(untitled2, all), 'mock-model · 2');

    // A title that only differs in case from the default title is still "untitled".
    const defaultish = { sessionId: 's5', agentId: 'mock-a', modelId: 'mock-model', title: 'new session' };
    assert.equal(h.mod.formatTabLabel(defaultish, [untitled1, untitled2, defaultish]), 'mock-model · 3');

    // A titled session never inherits the untitled counter.
    assert.equal(h.mod.formatTabLabel(titled1, [untitled1, untitled2, titled1]), 'Refactor the logi…');
  } finally {
    h.cleanup();
  }
});

test('the active tab is scrolled into view when it changes (#71)', async () => {
  const s1 = { sessionId: 's1', conversationId: 'conv_1', createdAt: 100, updatedAt: 500, agentId: 'claude', modelId: 'opus', title: 'First task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const s2 = { sessionId: 's2', conversationId: 'conv_1', createdAt: 200, updatedAt: 400, agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: 'Second task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const h = await mountTopBarHarness({
    sessions: [s1, s2],
    activeSession: s1,
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv_1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 },
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });

  const byClass = (node, name) => h.findAll(node, (n) => String(n.props?.className || '').split(' ').includes(name));

  try {
    let tree = h.render();
    const activeWrap = byClass(tree, 'tab-pill-wrap').find((w) => String(w.props?.className || '').split(' ').includes('active'));
    assert.ok(activeWrap, 'the active tab must render a pill wrapper');
    assert.ok(activeWrap.props.ref, 'the active pill wrapper must carry a ref');

    const calls = [];
    activeWrap.props.ref.current = { scrollIntoView: (opts) => calls.push(opts) };

    // Switching tabs scrolls the newly active pill into view (#71).
    tree = h.render({ activeSession: s2 });
    assert.equal(calls.length, 1, 'the active tab must be scrolled into view');
    assert.deepEqual(calls[0], { behavior: 'smooth', block: 'nearest', inline: 'nearest' });

    // Re-rendering with the same active tab must not scroll again.
    tree = h.render();
    assert.equal(calls.length, 1, 'scrollIntoView must not repeat for an unchanged active tab');

    // The tab button itself is also reachable as a scroll target.
    const activeTab = h.findAll(tree, (n) => n.props?.role === 'tab' && n.props?.['aria-selected'] === true)[0];
    assert.ok(activeTab, 'the active tab button must exist');
    assert.ok(activeTab.props.ref, 'the active tab button must carry a ref');
  } finally {
    h.cleanup();
  }
});

test('TopBar renders role="tablist" with tabs, busy dots, + button, and preserves history popover with 2-step delete (#43)', async () => {
  const selected = [];
  let createdCount = 0;
  const deleted = [];
  const s1 = { sessionId: 's1', conversationId: 'conv_1', createdAt: 100, updatedAt: 500, agentId: 'claude', modelId: 'opus', title: 'First task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const s2 = { sessionId: 's2', conversationId: 'conv_1', createdAt: 200, updatedAt: 400, agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: 'Second task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const sOther = { sessionId: 's3', conversationId: 'conv_2', createdAt: 150, updatedAt: 900, agentId: 'codex', modelId: 'gpt-6-luna', title: 'Other convo', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };

  const h = await mountTopBarHarness({
    sessions: [sOther, s1, s2],
    activeSession: s1,
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv_1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 },
    backgroundRuns: [{ sessionId: 's2', turnId: 't1', agentId: 'opencode', source: 'user', title: 'Second task', startedAt: 1 }],
    onSelectSession: (id) => selected.push(id),
    onNewSession: () => { createdCount += 1; },
    onDeleteSession: (id) => deleted.push(id),
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });

  try {
    let tree = h.render();
    const tablists = h.findAll(tree, (n) => n.props?.role === 'tablist');
    assert.equal(tablists.length, 1, 'TopBar must render a role="tablist"');

    const tabs = h.findAll(tree, (n) => n.props?.role === 'tab');
    assert.equal(tabs.length, 2, 'Only conv_1 sessions should appear as tabs');
    assert.equal(tabs[0].props['aria-selected'], true);
    assert.equal(tabs[1].props['aria-selected'], false);

    // Tab 2 (s2) is in backgroundRuns -> must show pulsing .dot.busy
    const busyDots = h.findAll(tabs[1], (n) => typeof n.props?.className === 'string' && n.props.className.includes('busy'));
    assert.equal(busyDots.length, 1);

    // Click inactive tab -> calls onSelectSession('s2')
    tabs[1].props.onClick();
    assert.deepEqual(selected, ['s2']);

    // Click + button -> calls onNewSession
    const addBtn = h.findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === 'New session')[0];
    assert.ok(addBtn, '+ new session button must exist');
    addBtn.props.onClick();
    assert.equal(createdCount, 1);

    // Open history popover -> lists all 3 workspace sessions including conv_2
    const histTrigger = h.findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === 'All workspace sessions')[0];
    assert.ok(histTrigger, 'compact history trigger must exist');
    histTrigger.props.onClick();
    tree = h.render();

    const rows = h.findAll(tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('popover-item-hit'));
    assert.equal(rows.length, 3, 'each session appears once across Open tabs (open) and Sessions (not open) (#153)');
    assert.ok(rows.some((r) => h.textOf(r).includes('Other convo')));
    const dialog = h.findAll(tree, (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'Sessions')[0];
    assert.ok(dialog, 'history popover dialog must exist');
    for (const title of ['First task', 'Second task', 'Other convo']) {
      assert.equal(h.textOf(dialog).split(title).length - 1, 1, `${title} appears exactly once in the popover (#153)`);
    }

    // Two-step delete confirmation still works
    const delBtn = h.findAll(tree, (n) => n.type === 'button' && n.props?.className === 'popover-delete')[0];
    delBtn.props.onClick();
    tree = h.render();
    const confirmBtn = h.findAll(tree, (n) => n.type === 'button' && n.props?.className === 'popover-delete-confirm')[0];
    assert.ok(confirmBtn, 'Delete? confirm button must appear');
    confirmBtn.props.onClick();
    assert.equal(deleted.length, 1);
  } finally {
    h.cleanup();
  }
});

test('closed finished sessions fall through to Sessions, closed running stay in Runs (#154)', async () => {
  const now = Date.now();
  const ws = { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv_1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 };
  const base = { conversationId: 'conv_1', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const s1 = { ...base, sessionId: 's1', createdAt: 100, updatedAt: 500, agentId: 'claude', modelId: 'opus', title: 'Open task' };
  const s2 = { ...base, sessionId: 's2', createdAt: 200, updatedAt: 600, agentId: 'claude', modelId: 'opus', title: 'Closed done' };
  const s3 = { ...base, sessionId: 's3', createdAt: 300, updatedAt: 700, agentId: 'claude', modelId: 'opus', title: 'Closed running' };
  const h = await mountTopBarHarness({
    sessions: [s1, s2, s3],
    activeSession: s1,
    workspace: ws,
    backgroundRuns: [],
    runs: [
      { sessionId: 's2', agentId: 'claude', title: 'Closed done', status: 'completed', updatedAt: now },
      { sessionId: 's3', agentId: 'claude', title: 'Closed running', status: 'running', updatedAt: now },
    ],
    runSets: [],
    closedIds: ['s2', 's3'],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onCloseTab: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });
  try {
    let tree = h.render();
    const histTrigger = h.findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === 'All workspace sessions')[0];
    assert.ok(histTrigger, 'compact history trigger must exist');
    histTrigger.props.onClick();
    tree = h.render();

    const dialog = h.findAll(tree, (n) => n.props?.role === 'dialog' && n.props?.['aria-label'] === 'Sessions')[0];
    assert.ok(dialog, 'history popover dialog must exist');
    const text = h.textOf(dialog);
    assert.equal(text.split('Closed done').length - 1, 1, 'closed finished session is listed exactly once');
    const sessionsAt = text.indexOf('Sessions in');
    assert.ok(sessionsAt >= 0, 'Sessions heading renders');
    assert.ok(text.indexOf('Closed done') > sessionsAt, 'finished closed session falls through to Sessions (#154)');

    const openTabs = h.findAll(tree, (n) => n.props?.['aria-label'] === 'Open tabs')[0];
    assert.ok(openTabs && !h.textOf(openTabs).includes('Closed done'), 'finished closed session is not an Open tab');

    // RunsInbox is a child component in this tree; render it with the props
    // TopBar computed (its deduped standalone runs) and inspect the section.
    const inboxEl = h.findAll(tree, (n) => n.props && Array.isArray(n.props.runs) && 'expandedId' in n.props && 'workspaceName' in n.props)[0];
    assert.ok(inboxEl, 'TopBar must render the Runs inbox with deduped runs');
    assert.deepEqual(inboxEl.props.runs.map((r) => r.sessionId), ['s3'], 'only the still-running closed session keeps a Runs row');
    const inboxTree = h.mod.RunsInbox(inboxEl.props);
    const runsSection = h.findAll(inboxTree, (n) => n.props?.['aria-label'] === 'Runs')[0];
    assert.ok(runsSection, 'Runs section renders for the still-running closed session');
    const runsText = h.textOf(runsSection);
    assert.ok(runsText.includes('Closed running'), 'still-running closed session stays under Runs');
    assert.ok(!runsText.includes('Closed done'), 'finished closed session must not claim Runs → Finished (#154)');
  } finally {
    h.cleanup();
  }
});

test('tab close button sits inside the pill and closes the tab without a confirm (#56, #136)', async () => {
  const deleted = [];
  const closed = [];
  const s1 = { sessionId: 's1', conversationId: 'conv_1', createdAt: 100, updatedAt: 500, agentId: 'claude', modelId: 'opus', title: 'First task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const s2 = { sessionId: 's2', conversationId: 'conv_1', createdAt: 200, updatedAt: 400, agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: 'Second task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const h = await mountTopBarHarness({
    sessions: [s1, s2],
    activeSession: s1,
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv_1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 },
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: (id) => deleted.push(id),
    onCloseTab: (id) => closed.push(id),
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });

  const byClass = (node, name) => h.findAll(node, (n) => String(n.props?.className || '').split(' ').includes(name));

  try {
    let tree = h.render();
    const wraps = byClass(tree, 'tab-pill-wrap');
    assert.equal(wraps.length, 2, 'each tab is wrapped in .tab-pill-wrap');

    // Tab and close button are siblings inside the pill; no button contains another.
    for (const wrap of wraps) {
      const buttons = h.findAll(wrap, (n) => n.type === 'button');
      assert.deepEqual(buttons.map((b) => b.props.role || b.props.className), ['tab', 'tab-close-btn']);
      for (const button of buttons) {
        assert.equal(h.findAll(button.props.children, (n) => n.type === 'button').length, 0, 'no nested buttons');
      }
    }

    const closeBtn = byClass(tree, 'tab-close-btn')[0];
    assert.equal(closeBtn.props.title, 'Close tab');
    assert.equal(closeBtn.props['aria-label'], 'Close tab First task');
    assert.equal(h.textOf(closeBtn), '×');

    // #136: one click closes; nothing is deleted and no dialog opens.
    closeBtn.props.onClick();
    tree = h.render();
    assert.deepEqual(closed, ['s1']);
    assert.deepEqual(deleted, []);
    assert.equal(byClass(tree, 'tab-delete-popover').length, 0);
  } finally {
    h.cleanup();
  }
});

test('tab pill is one rounded surface with an in-pill close button (#59, #136)', () => {
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const rule = (selector) => {
    const escaped = selector.replace(/[.>:]/g, '\\$&');
    const body = css.match(new RegExp(`\\n${escaped} \\{([^}]*)\\}`))?.[1];
    assert.ok(body, `${selector} rule must exist`);
    return body.split(';').map((d) => d.trim()).filter(Boolean);
  };
  const has = (selector, ...decls) => {
    const actual = rule(selector);
    for (const decl of decls) assert.ok(actual.includes(decl), `${selector} must declare "${decl}"`);
  };

  has('.tab-pill-wrap', 'border-radius: 6px', 'border: 1px solid var(--border-subtle)', 'background: transparent', 'gap: 2px', 'padding-right: 3px');
  has('.tab-pill-wrap:hover', 'background: var(--bg-3)', 'border-color: var(--border-card)');
  has('.tab-pill-wrap.active', 'background: var(--surface-subtle)', 'border-color: var(--border-card)');
  // The inner tab button must not paint a second pill; this override has to follow .tab-pill.active.
  has('.tab-pill-wrap > .tab-pill', 'border: 0', 'background: transparent');
  assert.ok(css.indexOf('\n.tab-pill-wrap > .tab-pill {') > css.indexOf('\n.tab-pill.active {'));
  has('.tab-close-btn', 'margin-left: 0', 'opacity: 0');
  // #136: the × closes (not deletes), so it has a neutral hover and no confirm popover.
  has('.tab-close-btn:hover', 'background: var(--bg-3)', 'color: var(--fg)');
  assert.doesNotMatch(css, /\.tab-delete-popover/);
  assert.doesNotMatch(css, /\.tab-confirm-group/);
});

test('history popover uses a dedicated delete action slot and full-row confirmation bar (#56)', async () => {
  const deleted = [];
  const s1 = { sessionId: 's1', conversationId: 'conv_1', createdAt: 100, updatedAt: 500, agentId: 'claude', modelId: 'opus', title: 'First task with a very long title', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const s2 = { sessionId: 's2', conversationId: 'conv_1', createdAt: 200, updatedAt: 400, agentId: 'opencode', modelId: 'opencode-go/deepseek-v4.1-flash', title: 'Second task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' };
  const h = await mountTopBarHarness({
    sessions: [s1, s2],
    activeSession: s1,
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv_1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 },
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: (id) => deleted.push(id),
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });

  try {
    let tree = h.render();
    h.findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === 'All workspace sessions')[0].props.onClick();
    tree = h.render();
    assert.equal(h.findAll(tree, (n) => n.props?.className === 'popover-delete').length, 2);

    h.findAll(tree, (n) => n.props?.className === 'popover-delete')[0].props.onClick();
    tree = h.render();

    const bars = h.findAll(tree, (n) => n.props?.className === 'popover-confirm-bar');
    assert.equal(bars.length, 1, 'confirmation renders as one full-row bar');
    assert.match(h.textOf(bars[0]), /First task with a very long title/);
    assert.equal(h.findAll(bars[0], (n) => n.props?.className === 'popover-confirm-title').length, 1);

    const confirm = h.findAll(bars[0], (n) => n.type === 'button' && n.props?.className === 'popover-delete-confirm')[0];
    const cancel = h.findAll(bars[0], (n) => n.type === 'button' && n.props?.className === 'popover-delete-cancel')[0];
    assert.ok(confirm && cancel, 'full-row bar has Delete? and Cancel controls');
    assert.equal(h.textOf(confirm), 'Delete?');
    assert.equal(h.textOf(cancel), 'Cancel');
    assert.equal(confirm.props['data-nav-item'], true, 'keeps dialog arrow navigation');
    assert.equal(cancel.props['data-nav-item'], true);

    cancel.props.onClick();
    tree = h.render();
    assert.equal(h.findAll(tree, (n) => n.props?.className === 'popover-confirm-bar').length, 0);
    assert.equal(h.findAll(tree, (n) => n.props?.className === 'popover-delete').length, 2);

    h.findAll(tree, (n) => n.props?.className === 'popover-delete')[0].props.onClick();
    tree = h.render();
    h.findAll(tree, (n) => n.props?.className === 'popover-delete-confirm')[0].props.onClick();
    assert.deepEqual(deleted, ['s1']);
  } finally {
    h.cleanup();
  }

  const src = readFileSync(path.resolve('src/ui/components/TopBar.tsx'), 'utf8');
  const row = src.match(/<button[^>]*popover-item-hit[\s\S]*?<\/button>/);
  assert.ok(row, 'session row activation button exists');
  assert.doesNotMatch(row[0], /popover-delete/, '#22: delete controls stay outside the row hit button');
  assert.match(src, /className="popover-confirm-bar"/);

  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const slot = css.match(/\.popover-delete\s*\{[^}]*\}/)?.[0] || '';
  assert.match(slot, /width:\s*22px;/);
  assert.match(slot, /flex:\s*0 0 22px;/);
  assert.match(slot, /opacity:\s*0\.45;/);
  assert.match(css, /\.popover-delete:hover[^{]*\{[^}]*var\(--danger\)/);
  assert.match(css, /\.popover-confirm-bar\s*\{[^}]*display:\s*flex;[^}]*align-items:\s*center;[^}]*gap:/s);
});

test('+ button is a sibling of .tab-strip inside .topbar-left and .topbar-right never shrinks (#60)', async () => {
  let created = 0;
  const h = await mountTopBarHarness({
    sessions: [{ sessionId: 's1', conversationId: 'conv_1', createdAt: 100, updatedAt: 500, agentId: 'claude', modelId: 'opus', title: 'First task', cwd: '/repo', modeId: 'auto', acpSessionId: null, lastSource: 'user' }],
    activeSession: null,
    workspace: { cwd: '/repo', workspacePaths: ['/repo'], conversationId: 'conv_1', pinned: false, autoSynced: true, hookCwd: '/repo', recentWorkspaces: ['/repo'], updatedAt: 900 },
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => { created += 1; },
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });

  const byClass = (node, name) => h.findAll(node, (n) => String(n.props?.className || '').split(' ').includes(name));

  try {
    const tree = h.render();

    // DOM: .tab-add-btn sits in .topbar-left as a direct sibling after .tab-strip.
    const left = byClass(tree, 'topbar-left')[0];
    assert.ok(left, '.topbar-left must exist');
    const leftChildren = [left.props.children].flat().filter(Boolean);
    const stripIndex = leftChildren.findIndex((n) => String(n.props?.className || '').split(' ').includes('tab-strip'));
    const addIndex = leftChildren.findIndex((n) => String(n.props?.className || '').split(' ').includes('tab-add-btn'));
    assert.ok(stripIndex !== -1, '.tab-strip is a direct child of .topbar-left');
    assert.ok(addIndex !== -1, '.tab-add-btn is a direct child of .topbar-left');
    assert.ok(addIndex === stripIndex + 1, '.tab-add-btn comes immediately after .tab-strip');
    const strip = leftChildren[stripIndex];
    assert.equal(byClass(strip, 'tab-add-btn').length, 0, '.tab-add-btn is not inside .tab-strip');
    assert.equal(byClass(strip, 'tab-pill-wrap').length, 1, 'tabs still render inside .tab-strip');

    // The + button keeps its accessibility attributes and handler.
    const addBtn = h.findAll(tree, (n) => n.type === 'button' && n.props?.['aria-label'] === 'New session')[0];
    assert.ok(addBtn, '+ new session button must exist');
    assert.equal(addBtn.props.title, 'New session');
    addBtn.props.onClick();
    assert.equal(created, 1);  } finally {
    h.cleanup();
  }

  // CSS: .topbar-right must never shrink (clipping .ws-chip), .tab-strip must stay shrinkable+scrollable,
  // and .tab-add-btn must stay fixed-size outside the scroll container.
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const rule = (selector) => {
    const escaped = selector.replace(/[.>:]/g, '\\$&');
    const body = css.match(new RegExp(`\\n${escaped} \\{([^}]*)\\}`))?.[1];
    assert.ok(body, `${selector} rule must exist`);
    return body.split(';').map((d) => d.trim()).filter(Boolean);
  };
  const has = (selector, ...decls) => {
    const actual = rule(selector);
    for (const decl of decls) assert.ok(actual.includes(decl), `${selector} must declare "${decl}"`);
  };

  const rightRule = rule('.topbar-right');
  assert.ok(
    rightRule.includes('flex: 0 0 auto') || rightRule.includes('flex-shrink: 0'),
    '.topbar-right must not shrink (flex: 0 0 auto or flex-shrink: 0)',
  );
  has('.topbar-left', 'flex: 1 1 auto', 'min-width: 0');
  has('.tab-strip', 'flex: 0 1 auto', 'min-width: 0', 'overflow-x: auto');
  has('.tab-add-btn', 'flex: 0 0 auto');
});
