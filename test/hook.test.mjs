import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HOOK_SCRIPT = path.resolve('scripts/sync-workspace-hook.mjs');

test('sync-workspace-hook writes active-workspace.json atomically and deduplicates recentWorkspaces (cap 10)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-hook-'));
  try {
    for (let i = 0; i < 12; i++) {
      const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
        input: JSON.stringify({
          conversationId: `conv-${i}`,
          cwd: `/tmp/repo-${i % 11}`,
          workspacePaths: [`/tmp/repo-${i % 11}`],
        }),
        env: { ...process.env, PLUGIN_DATA: dir },
        encoding: 'utf8',
      });
      assert.equal(res.status, 0);
      assert.equal(res.stdout.trim(), '{}');
    }
    const saved = JSON.parse(readFileSync(path.join(dir, 'active-workspace.json'), 'utf8'));
    assert.equal(saved.cwd, '/tmp/repo-0');
    assert.equal(saved.conversationId, 'conv-11');
    assert.equal(saved.recentWorkspaces.length, 10);
    assert.equal(saved.recentWorkspaces[0], '/tmp/repo-0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sync-workspace-hook exits 0 with {} on malformed stdin, empty stdin, or missing PLUGIN_DATA', () => {
  for (const [input, env] of [
    ['{not-json', { ...process.env, PLUGIN_DATA: '/nonexistent/readonly/path' }],
    ['', { ...process.env, PLUGIN_DATA: '' }],
    [JSON.stringify({ conversationId: 'c1' }), { ...process.env, PLUGIN_DATA: '' }],
  ]) {
    const res = spawnSync(process.execPath, [HOOK_SCRIPT], { input, env, encoding: 'utf8' });
    assert.equal(res.status, 0);
    assert.equal(res.stdout.trim(), '{}');
  }
});

test('sync-workspace-hook runs normally when invoked through a symlinked plugin directory', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-hook-sym-'));
  const linkedRepo = path.join(dir, 'linked-plugin');
  symlinkSync(path.resolve('.'), linkedRepo, 'dir');
  try {
    const res = spawnSync(process.execPath, [path.join(linkedRepo, 'scripts', 'sync-workspace-hook.mjs')], {
      input: JSON.stringify({ conversationId: 'sym-1', cwd: '/tmp/sym-repo' }),
      env: { ...process.env, PLUGIN_DATA: dir },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0);
    assert.equal(res.stdout.trim(), '{}');
    const saved = JSON.parse(readFileSync(path.join(dir, 'active-workspace.json'), 'utf8'));
    assert.equal(saved.cwd, '/tmp/sym-repo');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
