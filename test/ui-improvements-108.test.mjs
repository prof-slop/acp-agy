import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';

async function bundleCjs(contents) {
  const { build } = await import('esbuild');
  const out = await build({
    stdin: { contents, resolveDir: path.resolve('src/ui'), loader: 'tsx' },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    jsx: 'automatic',
    write: false,
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', out.outputFiles[0].text)(createRequire(import.meta.url), mod, mod.exports);
  return mod.exports;
}

const css = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
const composerSrc = readFileSync(path.resolve('src/ui/components/Composer.tsx'), 'utf8');
const transcriptSrc = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');

test('toolDisplayTitle appends the touched file when the title has no path (#108)', async () => {
  const { toolDisplayTitle, splitToolTitle } = await bundleCjs(`export * from './toolFormat';`);
  assert.equal(toolDisplayTitle({ title: 'read', files: ['/repo/package.json'] }), 'read /repo/package.json');
  // Titles that already carry the path are left alone.
  assert.equal(toolDisplayTitle({ title: 'Read src/ui/App.tsx', files: ['/repo/src/ui/App.tsx'] }), 'Read src/ui/App.tsx');
  assert.equal(toolDisplayTitle({ title: 'read', files: [] }), 'read');
  // The appended path is recognised as a path by the title splitter.
  const parts = splitToolTitle(toolDisplayTitle({ title: 'read', files: ['/repo/package.json'] }), ['/repo/package.json']);
  assert.equal(parts.path?.base, 'package.json');
  // A bare search can use its reported location when query arguments are absent.
  assert.equal(toolDisplayTitle({ title: 'grep', toolKind: 'search', files: ['/repo/a.ts'] }), 'grep in /repo/a.ts');
});

test('usage ring track is drawn from the foreground so the full circle reads as a gauge, not a spinner (#108)', () => {
  const track = css.match(/\.usage-ring-track\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(track, /color-mix\(in srgb, var\(--fg\)/);
  assert.doesNotMatch(composerSrc, /usage-meter-label/, 'ring stays text-free per #76/#87');
});

test('composer reserves the model picker slot while agent capabilities load (#108)', async () => {
  const { mountComposerHarness } = await import('./helpers/composer-harness.mjs');
  const base = {
    agents: [{ id: 'opencode', name: 'OpenCode', status: 'available' }],
    selectedAgentId: 'opencode',
    models: [],
    selectedModelId: null,
    modes: [],
    selectedMode: 'ask',
    commands: [],
    isStreaming: false,
    onSend: () => {},
    onStop: () => {},
    onSelectAgent: () => {},
    onSelectModel: () => {},
    onSelectMode: () => {},
    onSearchFiles: async () => [],
    modelsLoading: true,
  };
  const h = await mountComposerHarness(base);
  try {
    const skeleton = () => h.findOne((n) => String(n.props?.className || '').includes('ctrl-pill--skeleton'));
    assert.ok(skeleton(), 'a placeholder holds the model slot while loading');
    assert.equal(skeleton().props['aria-hidden'], true, 'placeholder is hidden from assistive tech');

    h.render({ ...base, modelsLoading: false, models: [{ id: 'a/b', name: 'A / B' }], selectedModelId: 'a/b' });
    assert.ok(!skeleton(), 'placeholder is replaced by the real picker');
    assert.ok(h.findOne((n) => n.type === 'button' && String(n.props?.title || '') === 'A / B'), 'real model picker renders');

    h.render({ ...base, modelsLoading: false, models: [] });
    assert.ok(!skeleton(), 'no placeholder once loading finished with no models');
  } finally {
    h.cleanup();
  }
});

test('styles give the model skeleton a fixed footprint (#108)', () => {
  assert.match(css, /\.ctrl-pill--skeleton\s*\{[^}]*width:\s*\d+px/);
});

test('Changes drawer toolbar is inset like the header and body so Refresh lines up (#108)', () => {
  const rule = css.match(/\.changes-drawer\s*>\s*\.changes-toolbar\s*\{([^}]*)\}/)?.[1] || '';
  assert.match(rule, /padding:\s*8px 10px 0/, 'toolbar gets the same 10px horizontal inset as .changes-drawer-header');
});

test('dogfood host seeds its temp workspace with sample files so agents have something to read (#108)', async () => {
  const { mkdtempSync, writeFileSync, existsSync, rmSync } = await import('node:fs');
  const os = await import('node:os');
  const { startDogfoodHost } = await import('../scripts/dogfood-ui.mjs');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-seed-app-'));
  const appHtmlPath = path.join(dir, 'app.html');
  writeFileSync(appHtmlPath, '<!DOCTYPE html><html><body></body></html>', 'utf8');

  const host = await startDogfoodHost({ port: 0, includeMock: true, enableSse: false, appHtmlPath });
  try {
    for (const rel of ['README.md', 'package.json', 'src/server/hello.mjs']) {
      assert.equal(existsSync(path.join(host.cwd, rel)), true, `${rel} is seeded`);
    }
  } finally {
    await host.close();
  }

  // An explicit --cwd is the user's directory: never seed into it.
  const explicit = mkdtempSync(path.join(os.tmpdir(), 'acp-seed-explicit-'));
  const host2 = await startDogfoodHost({ port: 0, includeMock: true, enableSse: false, appHtmlPath, cwd: explicit });
  try {
    assert.equal(existsSync(path.join(explicit, 'README.md')), false, 'explicit cwd is left untouched');
  } finally {
    await host2.close();
    rmSync(explicit, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});
