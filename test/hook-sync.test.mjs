import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncWorkspacePayload } from '../scripts/sync-workspace-hook.mjs';

const HOOK_SCRIPT = path.resolve('scripts/sync-workspace-hook.mjs');
const SUBAGENT_WT = '/home/u/.gemini/antigravity/worktrees/de2d4a9e/subagent-Scroll-Worker-self-0fc8d0ef';

const EPHEMERAL = [
  SUBAGENT_WT,
  '/home/u/.gemini/antigravity-cli/worktrees/abc/branch',
  '/repo/.claude/worktrees/agent-a32a971c',
  '/home/u/.codex/worktrees/1234/repo',
  '/home/u/.opencode/worktrees/x',
  '/data/worktrees/conv/subagent-Worker-self-1',
  'C:\\Users\\u\\.gemini\\antigravity\\worktrees\\abc\\subagent-x',
  'C:\\repo\\.claude\\worktrees\\agent-1\\src',
];

function withHookDir(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-hook-sub-'));
  try {
    fn(dir, path.join(dir, 'active-workspace.json'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('hook leaves active-workspace.json untouched for ephemeral worktree cwd or workspacePaths (#31)', () => {
  withHookDir((dir, file) => {
    assert.equal(syncWorkspacePayload({ conversationId: 'main', cwd: '/repo' }, dir), true);
    const before = readFileSync(file, 'utf8');
    for (const wt of EPHEMERAL) {
      assert.equal(syncWorkspacePayload({ conversationId: 'sub', cwd: wt }, dir), false, wt);
      assert.equal(syncWorkspacePayload({ conversationId: 'sub', workspacePaths: [wt] }, dir), false, wt);
      assert.equal(syncWorkspacePayload({ conversationId: 'sub', cwd: '/repo', workspacePaths: [wt] }, dir), false, wt);
    }
    assert.equal(readFileSync(file, 'utf8'), before);

    const res = spawnSync(process.execPath, [HOOK_SCRIPT], {
      input: JSON.stringify({ conversationId: 'sub', cwd: SUBAGENT_WT }),
      env: { ...process.env, PLUGIN_DATA: dir },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0);
    assert.equal(res.stdout.trim(), '{}');
    assert.equal(readFileSync(file, 'utf8'), before);
  });
});

test('hook skips payloads carrying subagent metadata (#31)', () => {
  withHookDir((dir, file) => {
    for (const meta of [
      { isSubagent: true },
      { parentConversationId: 'parent-1' },
      { subagentRole: 'Worker' },
      { subagentType: 'self' },
    ]) {
      assert.equal(syncWorkspacePayload({ cwd: '/repo', ...meta }, dir), false, JSON.stringify(meta));
    }
    assert.equal(existsSync(file), false);
    assert.equal(
      syncWorkspacePayload({ cwd: '/repo', isSubagent: false, parentConversationId: '', subagentRole: null }, dir),
      true,
    );
  });
});

test('hook syncs ordinary paths, dropping ephemeral entries from workspacePaths and recentWorkspaces (#31)', () => {
  withHookDir((dir, file) => {
    writeFileSync(file, JSON.stringify({ cwd: SUBAGENT_WT, recentWorkspaces: [...EPHEMERAL, '/old-repo'] }));
    const lookalikes = ['/repo/worktrees/feature-x', '/repo/subagent-tools', '/home/u/.claude/projects/x'];
    for (const cwd of lookalikes) {
      assert.equal(syncWorkspacePayload({ cwd }, dir), true, cwd);
    }
    assert.equal(syncWorkspacePayload({ workspacePaths: [SUBAGENT_WT, '/repo'] }, dir), true);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.cwd, '/repo');
    assert.deepEqual(saved.workspacePaths, ['/repo']);
    assert.deepEqual(saved.recentWorkspaces, ['/repo', ...[...lookalikes].reverse(), '/old-repo']);
  });
});

test('hook ignores snake_case subagent/headless payloads and headless env (#105)', () => {
  withHookDir((dir, file) => {
    assert.equal(syncWorkspacePayload({ conversationId: 'main', cwd: '/repo' }, dir), true);
    const before = readFileSync(file, 'utf8');

    for (const meta of [
      { is_subagent: true },
      { parent_conversation_id: 'parent-1' },
      { subagent_role: 'Worker' },
      { subagent_type: 'self' },
      { parent_session_id: 'sess-1' },
      { agent_role: 'reviewer' },
      { subagent: true },
      { nonInteractive: true },
      { non_interactive: true },
      { headless: true },
    ]) {
      assert.equal(syncWorkspacePayload({ cwd: '/repo', ...meta }, dir), false, JSON.stringify(meta));
    }

    assert.equal(
      syncWorkspacePayload({ cwd: '/repo', conversationId: 'sub' }, dir, { env: { AGY_SUBAGENT: '1' } }),
      false,
    );
    assert.equal(
      syncWorkspacePayload({ cwd: '/repo', conversationId: 'sub' }, dir, { env: { AGY_HEADLESS: 'true' } }),
      false,
    );
    assert.equal(readFileSync(file, 'utf8'), before);
  });
});

test('hook ignores linked git worktrees while syncing main repo (#105)', () => {
  withHookDir((dir, file) => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'acp-git-wt-'));
    try {
      const mainRepo = path.join(tmpRoot, 'main-repo');
      const linkedWt = path.join(tmpRoot, 'linked-feature');
      spawnSync('git', ['init', mainRepo], { encoding: 'utf8' });
      spawnSync('git', ['-C', mainRepo, 'config', 'user.email', 'test@example.com'], { encoding: 'utf8' });
      spawnSync('git', ['-C', mainRepo, 'config', 'user.name', 'Test'], { encoding: 'utf8' });
      writeFileSync(path.join(mainRepo, 'README.md'), 'hi\n');
      spawnSync('git', ['-C', mainRepo, 'add', 'README.md'], { encoding: 'utf8' });
      spawnSync('git', ['-C', mainRepo, 'commit', '-m', 'init'], { encoding: 'utf8' });
      const wtRes = spawnSync('git', ['-C', mainRepo, 'worktree', 'add', linkedWt, '-b', 'feat-105'], { encoding: 'utf8' });
      assert.equal(wtRes.status, 0, wtRes.stderr);

      assert.equal(syncWorkspacePayload({ conversationId: 'main-c1', cwd: mainRepo }, dir), true);
      const before = readFileSync(file, 'utf8');

      assert.equal(syncWorkspacePayload({ conversationId: 'wt-c2', cwd: linkedWt }, dir), false);
      assert.equal(syncWorkspacePayload({ conversationId: 'wt-c2', workspace_roots: [linkedWt] }, dir), false);
      assert.equal(readFileSync(file, 'utf8'), before);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

test('hook preserves existing conversationId on same cwd when payload omits it (#105)', () => {
  withHookDir((dir, file) => {
    assert.equal(syncWorkspacePayload({ conversation_id: 'c-105', workspace_paths: ['/repo'] }, dir), true);
    assert.equal(syncWorkspacePayload({ cwd: '/repo' }, dir), true);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.conversationId, 'c-105');
  });
});
