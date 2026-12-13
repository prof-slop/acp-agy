import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';

const sessions = [
  'Review onboarding flow for keyboard users',
  'Review onboarding flow for returning users',
  'Polish the account settings navigation',
  'Compare density in the activity feed',
].map((title, i) => ({
  sessionId: String(i), title, agentId: 'codex', conversationId: 'project', cwd: '/workspace/acp-agy',
  createdAt: i + 1, updatedAt: i + 1,
}));
const workspace = {
  cwd: '/workspace/acp-agy', conversationId: 'project', recentWorkspaces: [],
};
const noop = () => {};
const mount = (overrides = {}) => mountTopBarHarness({
  sessions, workspace, activeSession: sessions[0], backgroundRuns: [],
  onSelectSession: noop, onNewSession: noop, onCloseTab: noop, onDeleteSession: noop,
  onPinWorkspace: noop, onFollowActiveWorkspace: noop, ...overrides,
});
const byClass = (h, tree, name) => h.findAll(tree, (n) => String(n.props?.className || '').split(' ').includes(name));

test('similar tab titles have distinct compact labels and full accessible names (#150)', async () => {
  const h = await mount();
  try {
    const tree = h.render();
    const labels = byClass(h, tree, 'tab-pill-label').map(h.textOf);
    assert.match(labels[0], /keyboard/);
    assert.match(labels[1], /returning/);
    const tabs = h.findAll(tree, (n) => n.props?.role === 'tab');
    assert.deepEqual(tabs.map((tab) => tab.props['aria-label']), sessions.map((s) => s.title));
    assert.deepEqual(tabs.map((tab) => tab.props.tabIndex), [0, -1, -1, -1]);
    assert.ok(byClass(h, tree, 'tab-close-btn').every((button) => button.props.tabIndex === -1));
    const identical = sessions.slice(0, 2).map((s) => ({ ...s, title: sessions[0].title }));
    assert.match(h.mod.formatTabLabel(identical[0], identical.toReversed()), /^1 · /);
    assert.match(h.mod.formatTabLabel(identical[1], identical.toReversed()), /^2 · /);
  } finally {
    h.cleanup();
  }
});

test('the narrow strip caps the whole pill while its label shrinks around an unmasked close button (#150)', () => {
  const css = readFileSync('src/ui/styles.css', 'utf8');
  assert.match(css, /\.tab-pill-wrap\s*\{[^}]*\bmax-width:\s*100%/);
  assert.match(css, /\.tab-pill-wrap > \.tab-pill\s*\{[^}]*\bmin-width:\s*0/);
  assert.match(css, /\.tab-close-btn\s*\{[^}]*\bflex:\s*0 0 auto/);
  // #174: the base strip stays unmasked; only overflowed edges fade (#81 arrows mark them).
  assert.doesNotMatch(css, /\.tab-strip\s*\{[^}]*mask-image:/);
  assert.match(css, /\.tab-strip\.has-overflow-left\s*\{[^}]*mask-image:/);
});

test('Delete after drag reorder focuses the next tab, or the previous tab from the end (#150)', async () => {
  const closed = [];
  const focused = [];
  const h = await mount({ activeSession: sessions[2], onCloseTab: (...args) => closed.push(args) });
  try {
    const stripOf = (tree) => h.findAll(tree, (n) => n.props?.role === 'tablist')[0];
    let strip = stripOf(h.render());
    const fakeTabs = sessions.map((s) => ({ id: s.sessionId, focus: () => focused.push(s.sessionId) }));
    const wraps = sessions.map((s, index) => ({
      getBoundingClientRect: () => ({ left: index * 84, right: index * 84 + 80 }),
      getAttribute: () => s.sessionId,
    }));
    let tabElements = fakeTabs;
    const element = {
      scrollLeft: 0, scrollWidth: 332, clientWidth: 400,
      getBoundingClientRect: () => ({ left: 0, right: 400 }),
      querySelectorAll: (selector) => selector === '[role="tab"]' ? tabElements : wraps,
      addEventListener: noop,
      removeEventListener: noop,
    };
    strip.props.ref.current = element;
    strip.props.onPointerDown({
      button: 0, isPrimary: true, clientX: 205, currentTarget: element,
      target: { closest: (selector) => selector === '.tab-pill-wrap' ? wraps[2] : null },
    });
    strip.props.onPointerMove({ buttons: 1, pointerId: 1, clientX: 110, currentTarget: element });
    strip.props.onPointerUp();
    const tree = h.render();
    assert.deepEqual(byClass(h, tree, 'tab-pill-wrap').map((tab) => tab.props['data-session-id']), ['0', '2', '1', '3']);
    tabElements = [fakeTabs[0], fakeTabs[2], fakeTabs[1], fakeTabs[3]];

    strip = stripOf(tree);
    assert.equal(strip.props.onKeyDown({ key: 'Delete', target: fakeTabs[2], preventDefault: noop }), undefined);
    assert.deepEqual(closed[0], ['2', { nextId: '1', focusComposer: false }]);
    assert.deepEqual(focused, ['1']);

    strip = stripOf(h.render({ activeSession: sessions[3], closedIds: ['2'] }));
    tabElements = [fakeTabs[0], fakeTabs[1], fakeTabs[3]];
    strip.props.onKeyDown({ key: 'Delete', target: fakeTabs[3], preventDefault: noop });
    assert.deepEqual(closed[1], ['3', { nextId: '1', focusComposer: false }]);
    assert.deepEqual(focused, ['1', '1']);
  } finally {
    h.cleanup();
  }
});

test('History searches open tabs by full title and keeps closed sessions in saved History (#150)', async () => {
  const selected = [];
  const draftSession = { ...sessions[0], sessionId: 'draft_local', title: 'New session' };
  const h = await mount({ draftSession, closedIds: ['1'], onSelectSession: (id) => selected.push(id) });
  try {
    let tree = h.render();
    byClass(h, tree, 'history-trigger')[0].props.onClick();
    tree = h.render();
    assert.ok(h.findAll(tree, (n) => n.props?.role === 'dialog' && n.props['aria-label'] === 'Sessions').length);
    const openTabsOf = (tree) => h.findAll(tree, (n) => n.props?.['aria-label'] === 'Open tabs')[0];
    assert.match(h.textOf(openTabsOf(tree)), /Draft · Codex/);
    assert.ok(byClass(h, tree, 'popover-item-hit').every((item) => !h.textOf(item).includes('Draft')));
    const input = h.findAll(tree, (n) => n.props?.['aria-label'] === 'Search sessions')[0];
    input.props.onChange({ currentTarget: { value: 'KEYBOARD' } });
    tree = h.render();
    const openTabs = openTabsOf(tree);
    const results = h.findAll(openTabs, (n) => n.type === 'button' && String(n.props?.className || '').includes('history-tab-result'));
    assert.equal(results.length, 1);
    assert.ok(h.textOf(results[0]).includes(sessions[0].title), 'the matching open tab row shows its title (#153 rich row)');
    results[0].props.onClick();
    assert.deepEqual(selected, ['0']);

    tree = h.render();
    byClass(h, tree, 'history-trigger')[0].props.onClick();
    tree = h.render();
    assert.ok(byClass(h, tree, 'popover-item-hit').some((item) => h.textOf(item).includes(sessions[1].title)));
  } finally {
    h.cleanup();
  }
});
