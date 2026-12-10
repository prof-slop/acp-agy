import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// #139 and #162: transcript rows and the composer share the Global column.
const CSS = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
const body = (sel) => CSS.match(new RegExp(`(?:^|\\n)${sel.replace(/[.>*]/g, '\\$&')} \\{([^}]*)\\}`))?.[1] || '';

test('transcript and composer share a centered reading column; widgets keep the 1120px Global width (#162, #165)', () => {
  assert.match(body(':root'), /--conversation-max-width:\s*1120px;/);
  assert.match(body(':root'), /--reading-max-width:\s*760px;/);
  for (const selector of ['.transcript > *', '.composer-wrap > *']) {
    const rule = body(selector);
    assert.match(rule, /max-width:\s*var\(--reading-max-width\);/);
    assert.match(rule, /margin-inline:\s*auto;/);
  }
  assert.match(body('.transcript > .widget-card'), /max-width:\s*var\(--conversation-max-width\);/);
});
