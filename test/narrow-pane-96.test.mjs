import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

async function loadToolFormat() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/toolFormat.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
const transcriptSrc = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');

function rule(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches = [...css.matchAll(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'g'))];
  return matches.map((m) => m[1]).join('\n');
}

test('clampToolTitle keeps both ends of a long tool title (#96)', async () => {
  const { clampToolTitle } = await loadToolFormat();
  const title = 'Search "turn.acceptingUpdates" in src/server/some/very/long/directory/name';
  const clamped = clampToolTitle(title);
  assert.ok(clamped.length <= 52, `got ${clamped.length}`);
  assert.ok(clamped.startsWith('Search "turn.'), 'keeps the verb and start of the query');
  assert.ok(clamped.endsWith('directory/name'), 'keeps the tail');
  assert.ok(clamped.includes('…'));
  assert.equal(clampToolTitle('Read README.md'), 'Read README.md', 'short titles are untouched');
  assert.equal(clampToolTitle('a\nb'), 'a b', 'line breaks are flattened');
});

test('thoughtPreview gives a one-line peek at a collapsed thought (#96)', async () => {
  const { thoughtPreview } = await loadToolFormat();
  assert.equal(thoughtPreview('Analyzing request...\nSecond line'), 'Analyzing request...');
  assert.equal(thoughtPreview('\n\n  **Plan** the   fix first  '), 'Plan the fix first');
  const long = thoughtPreview('x'.repeat(200));
  assert.ok(long.length <= 60 && long.endsWith('…'), `got ${long.length}`);
  // #174: when a word boundary is near the cut, ellipsize there, not mid-word.
  assert.equal(thoughtPreview('hello world this is a long thought indeed yes', 20), 'hello world this…');
  assert.equal(thoughtPreview(''), '');
  assert.equal(thoughtPreview(undefined), '');
});

test('ThoughtRow renders a preview and a full-width 32px+ toggle (#96)', () => {
  assert.match(transcriptSrc, /thoughtPreview\(/, 'ThoughtRow uses thoughtPreview');
  assert.match(transcriptSrc, /className="thought-preview"/);
  const head = rule('.thought-head');
  assert.match(head, /flex:\s*1 1 auto/, 'toggle spans the row');
  assert.match(head, /min-height:\s*(3[2-9]|[4-9]\d)px/, 'hit area is at least 32px tall');
  assert.match(rule('.thought-preview'), /text-overflow:\s*ellipsis/);
});

test('hidden hover actions no longer reserve a blank row between turns (#96)', () => {
  assert.match(rule('.assistant-block'), /position:\s*relative/);
  const actions = css.match(/\.hover-actions\s*\{[^}]*position:\s*absolute[^}]*\}/);
  assert.ok(actions, '.hover-actions must be absolutely positioned so it takes no layout space');
});

test('narrow panes may wrap the composer bar, but only at <=400px (#129, superseded by #145)', () => {
  const m = css.match(/@media \(max-width: 400px\)\s*\{(\s*\.composer-bar[\s\S]*?)\n\}/);
  assert.ok(m, 'expected a ≤400px media block');
  assert.match(m[1], /\.composer-pills\s*\{[^}]*flex-wrap:\s*wrap/);
});

test('ToolTitle clamps non-path titles and long path prefixes with clampToolTitle (#96)', () => {
  assert.match(transcriptSrc, /clampToolTitle\(title\)/);
  assert.match(transcriptSrc, /clampToolTitle\(parts\.pre/, 'a long prefix before the path is middle-elided so the path stays visible');
});
