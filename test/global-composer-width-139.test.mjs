import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// #139: in the Global surface the transcript is a centered 760px column but the
// composer stretched edge to edge. The composer rows share the same column.
const CSS = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
const body = (sel) => CSS.match(new RegExp(`\\n${sel.replace(/[.>*]/g, '\\$&')} \\{([^}]*)\\}`))?.[1] || '';

test('composer rows use the transcript reading column (#139)', () => {
  const col = body('.transcript > *').match(/max-width:\s*(\d+px);/)?.[1];
  assert.equal(col, '760px');
  const composer = body('.composer-wrap > *');
  assert.ok(composer, '.composer-wrap > * rule must exist');
  assert.match(composer, new RegExp(`max-width:\\s*${col};`), 'composer column matches transcript column');
  assert.match(composer, /margin-inline:\s*auto;/);
});
