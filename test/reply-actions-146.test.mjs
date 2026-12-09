import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
const transcriptSrc = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');

function block(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = css.match(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`));
  return m ? m[1] : '';
}

test('prompt and reply actions include the gap below the message in their hover area (#148)', () => {
  const actions = block('.hover-actions');
  assert.match(actions, /top:\s*100%;/);
  assert.match(actions, /padding-top:\s*4px;/, 'the visual gap must receive pointer events while the row is hovered');
  assert.doesNotMatch(actions, /margin-top:/, 'an external margin breaks the hover path to Copy');
});

test('reply actions never cover a following user message (#146)', () => {
  const mb = block('.assistant-block:has(.hover-actions):has(+ .user-row)').match(/margin-bottom:\s*(\d+)px/);
  assert.ok(mb, 'a reply followed by a user row reserves room for the chips');
  // 4px offset + 22px chips must fit in 7px gap + 12px user-row margin + this margin.
  assert.ok(7 + 12 + Number(mb[1]) >= 4 + 22 + 2, `margin-bottom ${mb[1]}px leaves no gutter`);
});

test('reply actions are quiet borderless buttons with one icon set (#146)', () => {
  const chip = block('.action-chip');
  assert.match(chip, /border:\s*0/);
  assert.match(chip, /background:\s*transparent/);
  assert.match(chip, /height:\s*22px/);
  assert.doesNotMatch(transcriptSrc, /↗ Send to Gemini|\+ Attach/, 'text glyphs replaced by icons');
  assert.ok((transcriptSrc.match(/<ActionIcon d=/g) || []).length >= 3, 'send, attach and copy each get an icon');
});
