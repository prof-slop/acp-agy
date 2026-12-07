import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

test('#110 reply reserves room for hover chips when another row follows it', () => {
  // The chips overlay the gap below the reply (#96), so a row that follows
  // (tool calls, thought, next reply) needs space or the chips cover its text.
  const rule = css.match(/\.assistant-block:has\(\.hover-actions\):has\(\+ :not\(\.user-row\)\)\s*\{([^}]*)\}/);
  assert.ok(rule, 'rule for an assistant block followed by a non-user row exists');
  const mb = rule[1].match(/margin-bottom:\s*(\d+)px/);
  assert.ok(mb, 'rule sets margin-bottom');
  // chip height ~23px, minus the -2px overlay offset, minus the 7px transcript gap = ~14px needed.
  assert.ok(Number(mb[1]) >= 16, `margin-bottom ${mb[1]}px must cover the chip overlap`);
});

test('#110 the last reply keeps the compact overlay layout from #96', () => {
  assert.match(css, /\.hover-actions\s*\{[^}]*position:\s*absolute;[^}]*top:\s*100%/);
  assert.doesNotMatch(css, /\.assistant-block\s*\{[^}]*margin-bottom/);
});
