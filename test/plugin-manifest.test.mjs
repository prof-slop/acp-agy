import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('plugin.json references a valid square relative SVG logo', () => {
  const manifest = JSON.parse(readFileSync(path.join(repoRoot, 'plugin.json'), 'utf8'));
  assert.equal(manifest.logo, 'assets/logo.svg');
  assert.ok(!path.isAbsolute(manifest.logo), 'logo path must be relative');
  assert.ok(!/^https?:\/\//i.test(manifest.logo), 'logo path must not be a URL');

  const logoPath = path.join(repoRoot, manifest.logo);
  assert.ok(existsSync(logoPath), 'logo file must exist');

  const svg = readFileSync(logoPath, 'utf8');
  assert.match(svg, /^<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/, 'logo must be a valid SVG');

  const viewBoxMatch = svg.match(/viewBox="0 0 (\d+) (\d+)"/);
  assert.ok(viewBoxMatch, 'SVG logo must declare an integer viewBox');
  assert.equal(viewBoxMatch[1], viewBoxMatch[2], 'SVG logo viewBox must be square');

  const widthMatch = svg.match(/\bwidth="(\d+)"/);
  const heightMatch = svg.match(/\bheight="(\d+)"/);
  assert.ok(widthMatch && heightMatch, 'SVG logo must declare explicit width and height');
  assert.equal(widthMatch[1], heightMatch[1], 'SVG logo dimensions must be square');
  assert.ok(Number(widthMatch[1]) >= 128, 'SVG logo should be at least 128x128');
  assert.ok(!svg.includes('currentColor'), 'img-rendered plugin logo should use explicit colors');
});
