import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

test('menu keyboard navigation helper skips disabled items and wraps (#22)', async () => {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/hooks/menuNav.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  const { nextIndex } = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
  const none = [false, false, false];
  assert.equal(nextIndex(0, 'ArrowDown', 3, none), 1);
  assert.equal(nextIndex(2, 'ArrowDown', 3, none), 0, 'ArrowDown wraps');
  assert.equal(nextIndex(0, 'ArrowUp', 3, none), 2, 'ArrowUp wraps');
  assert.equal(nextIndex(-1, 'ArrowDown', 3, none), 0);
  assert.equal(nextIndex(-1, 'ArrowUp', 3, none), 2);
  assert.equal(nextIndex(0, 'ArrowDown', 3, [false, true, false]), 2, 'skips disabled');
  assert.equal(nextIndex(2, 'ArrowUp', 3, [false, true, false]), 0, 'skips disabled upward');
  assert.equal(nextIndex(1, 'Home', 3, [true, false, false]), 1, 'Home goes to first enabled');
  assert.equal(nextIndex(0, 'End', 3, [false, false, true]), 1, 'End goes to last enabled');
  assert.equal(nextIndex(0, 'ArrowDown', 2, [false, true]), 0, 'single enabled item stays');
  assert.equal(nextIndex(0, 'ArrowDown', 2, [true, true]), -1, 'all disabled yields -1');
  assert.equal(nextIndex(0, 'ArrowDown', 0, []), -1);
  assert.equal(nextIndex(1, 'x', 3, none), 1, 'unrelated keys keep position');
});

test('popovers expose menu ARIA roles and keyboard handling; session rows ignore nested key events (#22)', () => {
  const hook = readFileSync(path.resolve('src/ui/hooks/useMenuKeyboard.ts'), 'utf8');
  assert.match(hook, /aria-haspopup/);
  assert.match(hook, /aria-expanded/);
  assert.match(hook, /kind = 'menu'/, 'menu is the default popover kind');
  assert.match(hook, /role: kind/);
  assert.match(hook, /Escape/);
  assert.match(hook, /Tab/);
  assert.match(hook, /isTextEntry/, 'must not hijack typing in text inputs');
  const top = readFileSync(path.resolve('src/ui/components/TopBar.tsx'), 'utf8');
  const comp = readFileSync(path.resolve('src/ui/components/Composer.tsx'), 'utf8');
  assert.match(top, /useMenuKeyboard/);
  assert.match(comp, /useMenuKeyboard/);
  const historyCall = top.match(/const sessionsMenu = useMenuKeyboard\(\{[\s\S]*?\}\);/);
  assert.match(historyCall?.[0] || '', /kind: 'dialog'/, 'History includes a search field');
  assert.match(comp, /role="menuitemradio"/);
  assert.match(comp, /aria-checked/);
  assert.doesNotMatch(top, /role="button"/, 'session rows must not be div role=button with nested buttons');
  // Delete controls must be siblings of the row's activation button, never descendants.
  const row = top.match(/<button[^>]*popover-item-hit[\s\S]*?<\/button>/);
  assert.ok(row, 'session row activation button exists');
  assert.doesNotMatch(row[0], /popover-delete/, 'delete controls must not be nested in the row button');
});

test('workspace popover is a dialog, not a menu, because it contains a form (#22 follow-up)', () => {
  const hook = readFileSync(path.resolve('src/ui/hooks/useMenuKeyboard.ts'), 'utf8');
  const top = readFileSync(path.resolve('src/ui/components/TopBar.tsx'), 'utf8');
  assert.match(hook, /kind\?: 'menu' \| 'dialog'/, 'hook supports a dialog kind');
  assert.match(hook, /'aria-haspopup': kind/);
  const wsCall = top.match(/const workspaceMenu = useMenuKeyboard\(\{[\s\S]*?\}\);/);
  assert.ok(wsCall, 'workspace menu hook call exists');
  assert.match(wsCall[0], /kind: 'dialog'/);
  // Recent-workspace buttons sit inside a dialog: no menuitem role, and they stay in the Tab order.
  const recent = top.slice(top.indexOf('Recent workspaces'));
  const recentBtn = recent.match(/<button[\s\S]*?>/)[0];
  assert.doesNotMatch(recentBtn, /role="menuitem"/);
  assert.doesNotMatch(recentBtn, /tabIndex=\{-1\}/);
  assert.match(recentBtn, /data-nav-item/);
});
