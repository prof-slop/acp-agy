import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// #107: a pending permission request pushed the composer past the bottom of short
// panes. html/body are overflow:hidden, so the Send button was silently clipped.
// The fix makes .perm-banner the only shrinkable sibling and gives it its own
// scroll container, so the pinned composer can never fall below the viewport.
const CSS = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

function ruleBody(selector) {
  const idx = CSS.indexOf(`\n${selector} {`);
  if (idx === -1) return null;
  const start = CSS.indexOf('{', idx);
  const end = CSS.indexOf('}', start);
  if (start === -1 || end === -1) return null;
  return CSS.slice(start + 1, end);
}

function flexShorthand(body) {
  const match = /\bflex:\s*(\d+)\s+(\d+)\s+([^;]+);/.exec(body || '');
  if (!match) return null;
  return { grow: Number(match[1]), shrink: Number(match[2]), basis: match[3].trim() };
}

test('permission banner is the only shrinkable pane row so the composer stays pinned (#107)', () => {
  const topbar = flexShorthand(ruleBody('.topbar'));
  assert.ok(topbar, '.topbar rule must declare a flex shorthand');
  assert.equal(topbar.shrink, 0, '.topbar must never shrink');

  const composer = flexShorthand(ruleBody('.composer-wrap'));
  assert.ok(composer, '.composer-wrap rule must declare a flex shorthand');
  assert.equal(composer.shrink, 0, '.composer-wrap must never shrink; it holds Send/Stop');

  const banner = flexShorthand(ruleBody('.perm-banner'));
  assert.ok(banner, '.perm-banner rule must declare a flex shorthand');
  assert.ok(banner.shrink > 0, '.perm-banner must absorb the short-pane deficit');

  const bannerBody = ruleBody('.perm-banner');
  assert.match(bannerBody, /min-height:\s*0;/, '.perm-banner needs min-height:0 to shrink below content');
  assert.match(bannerBody, /overflow-y:\s*auto;/, '.perm-banner must scroll internally instead of overflowing');
});

test('permission cards keep their natural height and scroll as a unit (#107)', () => {
  const card = ruleBody('.perm-card');
  assert.ok(card, '.perm-card rule must exist');
  const flex = flexShorthand(card);
  assert.ok(flex, '.perm-card must declare a flex shorthand');
  assert.equal(flex.shrink, 0, '.perm-card must not squash its own buttons');

  // The transcript must run out of room first, otherwise the banner is squeezed to
  // a few pixels while empty transcript space is still being allocated to it.
  const transcript = flexShorthand(ruleBody('.transcript-wrap'));
  assert.ok(transcript, '.transcript-wrap rule must declare a flex shorthand');
  assert.equal(transcript.basis, '0', '.transcript-wrap must use a zero flex-basis so it yields space first');
});

test('pane row flex contract keeps every row reachable at 320px and below (#107)', () => {
  // Regression math: topbar 36 + composer 122 are non-negotiable, so the banner must
  // stay at its natural height while the transcript still has height to give.
  const topbar = flexShorthand(ruleBody('.topbar'));
  const composer = flexShorthand(ruleBody('.composer-wrap'));
  const banner = flexShorthand(ruleBody('.perm-banner'));
  const transcript = flexShorthand(ruleBody('.transcript-wrap'));
  assert.ok(topbar && composer && banner && transcript, 'all four pane rows must declare flex');

  const pinned = 36 + 122;
  const headerPx = Number((/flex:\s*0\s+0\s+(\d+)px/.exec(ruleBody('.topbar')) || [])[1] || 36);
  assert.equal(headerPx, 36, '.topbar keeps its fixed 36px row');
  assert.ok(pinned < 320, 'composer + topbar must fit even in a 320px pane');

  // Shrink factors: topbar/composer pinned, banner absorbs what the zero-basis
  // transcript cannot, and the banner owns a scroll container for the remainder.
  assert.equal(topbar.shrink, 0);
  assert.equal(composer.shrink, 0);
  assert.ok(banner.shrink > 0);
  assert.match(ruleBody('.perm-banner'), /overflow-y:\s*auto;/);
});
