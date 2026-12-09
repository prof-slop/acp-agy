import test from 'node:test';
import assert from 'node:assert/strict';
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

test('stripWorkspacePrefix strips workspace root from absolute paths (#111)', async () => {
  const { stripWorkspacePrefix, splitToolTitle, toolDisplayTitle } = await loadToolFormat();
  const cwd = '/workspace/acp-agy/';

  assert.equal(
    stripWorkspacePrefix('/workspace/acp-agy/package.json', cwd),
    'package.json',
  );
  assert.equal(
    stripWorkspacePrefix('read /workspace/acp-agy/src/ui/components/TopBar.tsx', cwd),
    'read src/ui/components/TopBar.tsx',
  );
  // Outside workspace stays untouched.
  assert.equal(
    stripWorkspacePrefix('read /etc/hosts', cwd),
    'read /etc/hosts',
  );

  const parts = splitToolTitle('read /workspace/acp-agy/src/ui/components/TopBar.tsx', [], cwd);
  assert.equal(parts.path?.dir, 'src/ui/components/');
  assert.equal(parts.path?.base, 'TopBar.tsx');

  assert.equal(
    toolDisplayTitle({ title: 'read', toolKind: 'read', files: ['/workspace/acp-agy/package.json'] }, cwd),
    'read package.json',
  );
});

test('toolDisplayTitle enriches bare grep/search titles from rawInput (#111)', async () => {
  const { toolDisplayTitle } = await loadToolFormat();
  const cwd = '/workspace/acp-agy';

  assert.equal(
    toolDisplayTitle({
      title: 'grep',
      toolKind: 'search',
      rawInput: { pattern: 'aria-label', path: '/workspace/acp-agy/src/ui/components/TopBar.tsx' },
    }, cwd),
    'grep "aria-label" in src/ui/components/TopBar.tsx',
  );

  assert.equal(
    toolDisplayTitle({
      title: 'search',
      toolKind: 'search',
      input: { query: 'toolGroupSummary' },
    }, cwd),
    'search "toolGroupSummary"',
  );
});

test('toolDisplayTitle surfaces compact read line ranges (#111)', async () => {
  const { toolDisplayTitle } = await loadToolFormat();
  const cwd = '/workspace/acp-agy';

  assert.equal(
    toolDisplayTitle({
      title: 'read /workspace/acp-agy/src/ui/components/TopBar.tsx',
      toolKind: 'read',
      rawInput: { offset: 1, limit: 38 },
    }, cwd),
    'read src/ui/components/TopBar.tsx L1–38',
  );

  assert.equal(
    toolDisplayTitle({
      title: 'read src/ui/components/TopBar.tsx',
      toolKind: 'read',
      output: 'Read file src/ui/components/TopBar.tsx, lines 40-85\n...',
    }, cwd),
    'read src/ui/components/TopBar.tsx L40–85',
  );
});

test('toolGroupSummary deduplicates repeated filenames with (×N) (#111)', async () => {
  const { toolGroupSummary } = await loadToolFormat();

  assert.equal(
    toolGroupSummary([
      { title: 'read TopBar.tsx', toolKind: 'read', files: ['src/ui/components/TopBar.tsx'] },
      { title: 'read TopBar.tsx', toolKind: 'read', files: ['src/ui/components/TopBar.tsx'] },
      { title: 'read TopBar.tsx', toolKind: 'read', files: ['src/ui/components/TopBar.tsx'] },
      { title: 'read TopBar.tsx', toolKind: 'read', files: ['src/ui/components/TopBar.tsx'] },
    ]),
    '4 tools · TopBar.tsx (×4)',
  );

  assert.equal(
    toolGroupSummary([
      { title: 'read TopBar.tsx', toolKind: 'read', files: ['src/ui/components/TopBar.tsx'] },
      { title: 'read TopBar.tsx', toolKind: 'read', files: ['src/ui/components/TopBar.tsx'] },
      { title: 'read TopBar.tsx', toolKind: 'read', files: ['src/ui/components/TopBar.tsx'] },
      { title: 'read package.json', toolKind: 'read', files: ['package.json'] },
    ]),
    '4 tools · TopBar.tsx (×3), package.json',
  );
});

test('collapsed searches show the reported match count with the query (#131)', async () => {
  const { toolDisplayTitle } = await loadToolFormat();
  assert.equal(toolDisplayTitle({
    title: 'grep', rawInput: { pattern: 'emit' }, output: 'Found 9 matches\nsrc/events.ts:12',
  }), 'grep "emit" · 9 matches');
});
