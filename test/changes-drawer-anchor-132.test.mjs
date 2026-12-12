import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// #132 (moved to the top bar in #178): the Changes drawer was anchored `right: 0` to the ± button wrapper. That button
// sits ~55px in from the pane's right edge (Send is beside it), so the 380px drawer
// hung past the left edge of narrow panes. The drawer must position against the
// full-width composer card instead and never be wider than it.
const CSS = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

function ruleBodies(selector) {
  const out = [];
  let idx = CSS.indexOf(`\n${selector} {`);
  while (idx !== -1) {
    const start = CSS.indexOf('{', idx);
    out.push(CSS.slice(start + 1, CSS.indexOf('}', start)));
    idx = CSS.indexOf(`\n${selector} {`, start);
  }
  return out.join('\n');
}

test('changes drawer anchors to the top bar, not the ± button (#132, #178)', () => {
  const anchor = ruleBodies('.changes-drawer-anchor');
  assert.ok(anchor, '.changes-drawer-anchor rule must exist');
  assert.doesNotMatch(anchor, /position:\s*(relative|absolute|fixed|sticky)/,
    'the ± wrapper must not be the drawer containing block');
  assert.match(ruleBodies('.topbar'), /position:\s*relative;/,
    '.topbar must be the drawer containing block');
});

test('changes drawer lines up with the top bar edge and never overflows the pane (#132, #178)', () => {
  const drawer = ruleBodies('.changes-drawer');
  assert.match(drawer, /right:\s*10px;/, 'drawer outer edge aligns with the top bar padding');
  assert.match(drawer, /width:\s*min\(380px,\s*calc\(100vw - 20px\)\);/,
    'drawer width is capped to the pane');
});
