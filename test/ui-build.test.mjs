import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';

test('build.mjs produces a CSP-clean self-contained dist/app.html under 1 MiB', () => {
  execFileSync(process.execPath, [path.resolve('build.mjs')], { stdio: 'pipe' });
  const htmlPath = path.resolve('dist/app.html');
  const size = statSync(htmlPath).size;
  assert.ok(size > 5_000 && size < 1_000_000, `Expected 5KB..1MB, got ${size}`);
  const html = readFileSync(htmlPath, 'utf8');
  assert.match(html, /<!DOCTYPE html>/i);
  assert.match(html, /--color-background-primary/);
  assert.doesNotMatch(html, /<script[^>]+src=/i);
  assert.doesNotMatch(html, /<link[^>]+href=["']https?:/i);
});
