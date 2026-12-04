import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

async function loadBanner() {
  const { build } = await import('esbuild');
  const out = await build({
    entryPoints: [path.resolve('src/ui/components/PermissionBanner.tsx')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('pickPrimaryOptionId chooses exactly one primary option (#21)', async () => {
  const { pickPrimaryOptionId } = await loadBanner();
  assert.equal(
    pickPrimaryOptionId([
      { optionId: 'a', name: 'Always', kind: 'allow_always' },
      { optionId: 'o', name: 'Once', kind: 'allow_once' },
    ]),
    'o',
  );
  assert.equal(
    pickPrimaryOptionId([
      { optionId: 'r1', name: 'Reject', kind: 'reject_once' },
      { optionId: 'r2', name: 'Reject always', kind: 'reject_always' },
    ]),
    null,
  );
  assert.equal(
    pickPrimaryOptionId([
      { optionId: 'a', name: 'Always', kind: 'allow_always' },
      { optionId: 'r', name: 'Reject', kind: 'reject_once' },
    ]),
    'a',
  );
  assert.equal(pickPrimaryOptionId([]), null);
});

test('PermissionBanner wires onJumpToSession and drops inline styles (#21)', () => {
  const src = readFileSync(path.resolve('src/ui/components/PermissionBanner.tsx'), 'utf8');
  assert.match(src, /onJumpToSession/);
  assert.doesNotMatch(src, /style=\{\{/);
  const app = readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
  assert.match(app, /onJumpToSession=\{handleSelectSession\}/);
});
