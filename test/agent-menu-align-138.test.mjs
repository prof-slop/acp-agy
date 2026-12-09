import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// #138: agents without a logo show a 6px dot, while logo agents use a 1em icon plus a
// 0.45em gap, so dot rows started their label ~11px further left. The dot is centered
// in the same 1em slot so every label lines up.
const CSS = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');

test('menu dot reserves the provider icon slot (#138)', () => {
  const icon = CSS.match(/\n\.provider-icon \{([^}]*)\}/)?.[1] || '';
  assert.match(icon, /margin-right:\s*0\.45em;/, 'icon slot is 1em + 0.45em');
  const dot = CSS.match(/\n\.composer-popover \.popover-item-main > \.dot \{([^}]*)\}/)?.[1];
  assert.ok(dot, '.composer-popover .popover-item-main > .dot rule must exist');
  // left + 6px + right must equal 1em + 0.45em
  assert.match(dot, /margin:\s*0 calc\(0\.95em - 3px\) 0 calc\(0\.5em - 3px\);/);
});
