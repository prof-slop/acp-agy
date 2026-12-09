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

test('reply actions sit below the last line instead of on top of it (#146)', () => {
  const mt = block('.hover-actions').match(/margin-top:\s*(-?\d+)px/);
  assert.ok(mt && Number(mt[1]) >= 2, `chips need a clear gap under the reply, got ${mt?.[1]}`);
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
  assert.equal((transcriptSrc.match(/<ActionIcon d=/g) || []).length, 3, 'send, attach and copy each get an icon');
});
