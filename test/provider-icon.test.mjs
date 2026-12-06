import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';

async function load() {
  const { build } = await import('esbuild');
  const dir = mkdtempSync(path.join(tmpdir(), 'provider-icon-'));
  const outfile = path.join(dir, 'out.mjs');
  await build({
    entryPoints: [path.resolve('src/ui/components/ProviderIcon.tsx')],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
  });
  const mod = await import(pathToFileURL(outfile).href);
  return { mod, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('provider icons map Anthropic, OpenAI and OpenCode variants; others stay text', async () => {
  const { mod, cleanup } = await load();
  try {
    assert.equal(mod.providerIconKey('Anthropic'), 'anthropic');
    assert.equal(mod.providerIconKey('OpenAI'), 'openai');
    assert.equal(mod.providerIconKey('OpenCode Go'), 'opencode');
    assert.equal(mod.providerIconKey('OpenCode API'), 'opencode');
    assert.equal(mod.providerIconKey('Google'), null);
    assert.deepEqual(mod.splitModelName('OpenAI / GPT-6.2 Sol'), { provider: 'OpenAI', model: 'GPT-6.2 Sol' });
    assert.deepEqual(mod.splitModelName('Default'), { provider: null, model: 'Default' });
  } finally {
    cleanup();
  }
});
