import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

// #140: the workspace chip cut long folder names from the end ("acp-d…"), hiding the
// suffix that tells similar folders apart. Long names now keep a fixed tail and only
// the head shrinks, giving a middle ellipsis ("acp-dogf…r1SfPi").
async function loadTruncate() {
  const { build } = await import('esbuild');
  const out = await build({ entryPoints: [path.resolve('src/ui/truncate.ts')], bundle: true, format: 'esm', platform: 'node', write: false });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('splitChipName keeps a 6-char tail for long names only (#140)', async () => {
  const { splitChipName } = await loadTruncate();
  assert.deepEqual(splitChipName('acp-agy'), { head: 'acp-agy', tail: '' });
  assert.deepEqual(splitChipName('twelve-chars'), { head: 'twelve-chars', tail: '' });
  assert.deepEqual(splitChipName('acp-dogfood-ws-r1SfPi'), { head: 'acp-dogfood-ws-', tail: 'r1SfPi' });
  assert.deepEqual(splitChipName(''), { head: '', tail: '' });
});

test('chip renders head and tail so only the head ellipsizes (#140)', () => {
  const src = readFileSync(path.resolve('src/ui/components/TopBar.tsx'), 'utf8');
  assert.match(src, /<span className="ws-chip-head">\{chipName\.head\}<\/span>/);
  assert.match(src, /chipName\.tail && <span className="ws-chip-tail">\{chipName\.tail\}<\/span>/);
  const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  const rule = (sel) => css.match(new RegExp(`\\n${sel.replace(/[.]/g, '\\.')} \\{([^}]*)\\}`))?.[1] || '';
  assert.match(rule('.ws-chip-name'), /display:\s*flex;/);
  assert.match(rule('.ws-chip-head'), /text-overflow:\s*ellipsis;/);
  assert.match(rule('.ws-chip-tail'), /flex:\s*none;/);
  assert.match(css, /@media \(min-width: 600px\) \{\s*\.ws-chip \{ max-width: 240px; \}/, 'chip can grow on wide panes');
});
