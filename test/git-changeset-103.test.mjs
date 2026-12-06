import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getGitChangeset, getGitChangesetSummary } from '../src/server/git-changeset.mjs';
import { buildTurnSummary } from '../src/server/turn-summary.mjs';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function makeTempDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initRepo(dir) {
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test User']);
}

test('getGitChangeset handles non-git directories gracefully (#103)', () => {
  const dir = makeTempDir('acp-nongit-');
  try {
    const res = getGitChangeset(dir);
    assert.deepEqual(res, {
      isGitRepo: false,
      branch: null,
      files: [],
      totalAdded: 0,
      totalRemoved: 0,
      patch: '',
      truncated: false,
    });
    const summary = getGitChangesetSummary(dir);
    assert.equal(summary.isGitRepo, false);
    assert.equal('patch' in summary, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getGitChangeset handles repo with no initial commit (#103)', () => {
  const dir = makeTempDir('acp-nohead-');
  try {
    initRepo(dir);
    writeFileSync(path.join(dir, 'staged.txt'), 'line 1\nline 2\n');
    git(dir, ['add', 'staged.txt']);
    writeFileSync(path.join(dir, 'untracked.txt'), 'hello\nworld\nthree\n');

    const res = getGitChangeset(dir);
    assert.equal(res.isGitRepo, true);
    assert.equal(res.branch, 'main');
    const byPath = new Map(res.files.map((f) => [f.path, f]));
    assert.equal(byPath.get('staged.txt')?.status, 'added');
    assert.equal(byPath.get('staged.txt')?.added, 2);
    assert.equal(byPath.get('untracked.txt')?.status, 'untracked');
    assert.equal(byPath.get('untracked.txt')?.untracked, true);
    assert.equal(byPath.get('untracked.txt')?.added, 3);
    assert.equal(res.totalAdded, 5);
    assert.equal(res.totalRemoved, 0);
    assert.match(res.patch, /\+line 1/);
    assert.match(res.patch, /\+hello/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getGitChangeset collects modified, added, deleted, renamed, untracked, and binary files (#103)', () => {
  const dir = makeTempDir('acp-fullgit-');
  try {
    initRepo(dir);
    writeFileSync(path.join(dir, 'mod.txt'), 'a\nb\nc\n');
    writeFileSync(path.join(dir, 'del.txt'), 'bye1\nbye2\n');
    writeFileSync(path.join(dir, 'old.txt'), 'keep1\nkeep2\nkeep3\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-m', 'init']);

    // Modify tracked file
    writeFileSync(path.join(dir, 'mod.txt'), 'a\nB-changed\nc\nd-added\n');
    // Delete tracked file
    unlinkSync(path.join(dir, 'del.txt'));
    // Rename tracked file
    git(dir, ['mv', 'old.txt', 'renamed.txt']);
    // Stage a new file
    writeFileSync(path.join(dir, 'added.txt'), 'new1\n');
    git(dir, ['add', 'added.txt']);
    // Untracked text file
    writeFileSync(path.join(dir, 'fresh.txt'), 'u1\nu2\n');
    // Untracked binary file
    writeFileSync(path.join(dir, 'blob.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));

    const res = getGitChangeset(dir);
    assert.equal(res.isGitRepo, true);
    assert.equal(res.branch, 'main');
    const byPath = new Map(res.files.map((f) => [f.path, f]));

    assert.equal(byPath.get('mod.txt')?.status, 'modified');
    assert.equal(byPath.get('mod.txt')?.added, 2);
    assert.equal(byPath.get('mod.txt')?.removed, 1);

    assert.equal(byPath.get('del.txt')?.status, 'deleted');
    assert.equal(byPath.get('del.txt')?.removed, 2);

    assert.equal(byPath.get('renamed.txt')?.status, 'renamed');
    assert.equal(byPath.get('renamed.txt')?.oldPath, 'old.txt');

    assert.equal(byPath.get('added.txt')?.status, 'added');
    assert.equal(byPath.get('added.txt')?.added, 1);

    assert.equal(byPath.get('fresh.txt')?.status, 'untracked');
    assert.equal(byPath.get('fresh.txt')?.untracked, true);
    assert.equal(byPath.get('fresh.txt')?.added, 2);
    assert.equal(byPath.get('fresh.txt')?.binary, false);

    assert.equal(byPath.get('blob.bin')?.status, 'untracked');
    assert.equal(byPath.get('blob.bin')?.binary, true);
    assert.equal(byPath.get('blob.bin')?.added, 0);

    assert.match(res.patch, /\+B-changed/);
    assert.match(res.patch, /\+u1/);
    assert.doesNotMatch(res.patch, /blob\.bin/);

    // Compact summary omits patch and plugs into buildTurnSummary
    const summary = getGitChangesetSummary(dir);
    assert.equal('patch' in summary, false);
    const turnSummary = buildTurnSummary({ responseText: 'done' }, { gitChangeset: summary });
    assert.equal(turnSummary.gitChangeset?.branch, 'main');
    assert.equal(turnSummary.gitChangeset?.files.length, res.files.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getGitChangeset enforces patch truncation cap (#103)', () => {
  const dir = makeTempDir('acp-trunc-');
  try {
    initRepo(dir);
    writeFileSync(path.join(dir, 'big.txt'), Array.from({ length: 120 }, (_, i) => `line-${i}-${'x'.repeat(40)}`).join('\n') + '\n');
    const res = getGitChangeset(dir, { maxPatchLines: 20, maxPatchBytes: 4096 });
    assert.equal(res.truncated, true);
    assert.ok(res.patch.split('\n').length <= 20);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
