import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { createAcpServer } from '../src/server/mcp-server.mjs';
import { AcpConnection } from '../src/server/acp-connection.mjs';
import {
  createSessionWorktree,
  pruneStaleWorktrees,
  removeSessionWorktree,
} from '../src/server/worktrees.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(repoDir) {
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', 'main']);
  git(repoDir, ['config', 'user.email', 'test@example.com']);
  git(repoDir, ['config', 'user.name', 'Test User']);
  writeFileSync(path.join(repoDir, 'README.md'), '# Repo v1\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'initial commit']);
  const firstSha = git(repoDir, ['rev-parse', 'HEAD']);

  writeFileSync(path.join(repoDir, 'README.md'), '# Repo v2\n', 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'second commit']);
  const secondSha = git(repoDir, ['rev-parse', 'HEAD']);

  return { firstSha, secondSha };
}

async function setupEnv({ initGit = true, trackConnections = false } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-wt-25-'));
  const repo = path.join(dir, 'repo');
  const commits = initGit ? initGitRepo(repo) : (mkdirSync(repo, { recursive: true }), null);

  const htmlPath = path.join(dir, 'app.html');
  writeFileSync(htmlPath, '<!DOCTYPE html><html><body>ACP</body></html>', 'utf8');
  writeFileSync(
    path.join(dir, 'agents.json'),
    JSON.stringify({
      agents: [{ id: 'mock', name: 'Mock', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }],
    }),
  );

  const prefsStore = createPrefsStore(dir);
  prefsStore.save({ agent: 'mock', mode: 'ask' });
  const workspaceStore = createWorkspaceStore(dir, prefsStore, repo);
  const sessionStore = createSessionStore(dir);
  const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: dir });
  const eventBus = createEventBus();
  const connections = [];
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    dataDir: dir,
    ...(trackConnections
      ? {
          connectionFactory: (opts) => {
            const conn = new AcpConnection(opts);
            connections.push({ connectionKey: opts.connectionKey, conn });
            return conn;
          },
        }
      : {}),
  });
  const server = createAcpServer({ hub, workspaceStore, eventBus, appHtmlPath: htmlPath });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'wt-test-client', version: '0.1.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    dir,
    repo,
    commits,
    hub,
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry,
    eventBus,
    client,
    connections,
    async cleanup() {
      await client.close();
      await hub.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('#25 Phase 1: acp_delegate isolate:"worktree" creates isolated worktree, acp/<sessionId> branch, and dedicated process', async () => {
  const ctx = await setupEnv({ initGit: true, trackConnections: true });
  try {
    const res = await ctx.client.callTool({
      name: 'acp_delegate',
      arguments: {
        prompt: 'hello worktree',
        isolate: 'worktree',
        baseRef: ctx.commits.firstSha,
        waitSec: 10,
      },
    });
    assert.equal(res.isError, undefined);
    const sc = res.structuredContent;
    assert.equal(sc.status, 'completed');
    assert.ok(sc.sessionId);
    assert.equal(sc.branch, `acp/${sc.sessionId}`);
    assert.equal(sc.worktreePath, path.join(ctx.dir, 'worktrees', sc.sessionId));
    assert.ok(existsSync(sc.worktreePath));

    // Worktree is checked out at baseRef (first commit) while main repo stays at second commit
    assert.equal(readFileSync(path.join(sc.worktreePath, 'README.md'), 'utf8'), '# Repo v1\n');
    assert.equal(readFileSync(path.join(ctx.repo, 'README.md'), 'utf8'), '# Repo v2\n');
    assert.equal(git(sc.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']), `acp/${sc.sessionId}`);

    // Session metadata persisted with isolateProcess: true and worktree fields
    const session = ctx.sessionStore.get(sc.sessionId);
    assert.equal(session.isolateProcess, true);
    assert.equal(session.cwd, sc.worktreePath);
    assert.equal(session.worktreePath, sc.worktreePath);
    assert.equal(session.worktreeBranch, sc.branch);
    assert.ok(session.worktreeRepoRoot);

    // Dedicated isolated agent process (#102)
    assert.equal(ctx.connections.length, 1);
    assert.equal(ctx.connections[0].connectionKey, `mock:${sc.sessionId}`);

    // Worktree session shows up when listing sessions for the parent repo workspace
    const repoSessions = ctx.sessionStore.list(ctx.repo);
    assert.ok(repoSessions.some((s) => s.sessionId === sc.sessionId));
  } finally {
    await ctx.cleanup();
  }
});

test('#25 Phase 1: isolate:"worktree" fails cleanly for non-git repo and invalid baseRef without stray sessions', async () => {
  const nonGit = await setupEnv({ initGit: false });
  try {
    const res = await nonGit.client.callTool({
      name: 'acp_delegate',
      arguments: { prompt: 'try worktree', isolate: 'worktree', waitSec: 5 },
    });
    assert.equal(res.isError, true);
    assert.equal(res.structuredContent.status, 'error');
    assert.match(res.structuredContent.error, /not a git repository/i);
    assert.equal(nonGit.sessionStore.list().length, 0);
  } finally {
    await nonGit.cleanup();
  }

  const gitCtx = await setupEnv({ initGit: true });
  try {
    const badRef = await gitCtx.client.callTool({
      name: 'acp_delegate',
      arguments: { prompt: 'bad ref', isolate: 'worktree', baseRef: 'nonexistent-ref-xyz', waitSec: 5 },
    });
    assert.equal(badRef.isError, true);
    assert.equal(badRef.structuredContent.status, 'error');
    assert.match(badRef.structuredContent.error, /Invalid baseRef/i);
    assert.equal(gitCtx.sessionStore.list().length, 0);

    const optInject = await gitCtx.client.callTool({
      name: 'acp_delegate',
      arguments: { prompt: 'opt inject', isolate: 'worktree', baseRef: '--detach', waitSec: 5 },
    });
    assert.equal(optInject.isError, true);
    assert.match(optInject.structuredContent.error, /Invalid baseRef/i);
  } finally {
    await gitCtx.cleanup();
  }
});

test('#25 Phase 1: Ask-mode worktree boundary allows writes inside worktreePath and blocks writes to main repo or escaping symlinks', async () => {
  const ctx = await setupEnv({ initGit: true });
  try {
    // 1. Provision an isolated worktree session in Ask mode (headless — no UI poller)
    const init = await ctx.hub.delegatePrompt({
      prompt: 'initialize isolated worktree',
      isolate: 'worktree',
      mode: 'ask',
      waitSec: 10,
    });
    assert.equal(init.status, 'completed');
    const { sessionId, worktreePath } = init;

    // 2. Write INSIDE worktreePath succeeds in Ask mode without any permission prompt
    const insideTarget = path.join(worktreePath, 'inside-wt.txt');
    const insideRes = await ctx.hub.delegatePrompt({
      sessionId,
      prompt: `[write:${insideTarget}]`,
      mode: 'ask',
      waitSec: 10,
    });
    assert.equal(insideRes.status, 'completed');
    assert.equal(readFileSync(insideTarget, 'utf8'), 'written by mock agent\n');
    assert.equal(existsSync(path.join(ctx.repo, 'inside-wt.txt')), false, 'main repo must stay untouched');
    assert.equal(ctx.eventBus.listPendingPermissions().length, 0);

    // 3. Write OUTSIDE worktreePath into the main repo fails fast in headless Ask mode
    const mainRepoTarget = path.join(ctx.repo, 'escaped-to-main.txt');
    const mainRes = await ctx.hub.delegatePrompt({
      sessionId,
      prompt: `[write:${mainRepoTarget}]`,
      mode: 'ask',
      waitSec: 10,
    });
    assert.equal(mainRes.status, 'needs_permission');
    assert.equal(existsSync(mainRepoTarget), false, 'write into main repo must be denied');

    // 4. Write via a symlink inside worktreePath pointing to the main repo is also blocked
    const escapeLink = path.join(worktreePath, 'escape-link');
    symlinkSync(ctx.repo, escapeLink, 'dir');
    const symlinkTarget = path.join(escapeLink, 'symlink-escape.txt');
    const symRes = await ctx.hub.delegatePrompt({
      sessionId,
      prompt: `[write:${symlinkTarget}]`,
      mode: 'ask',
      waitSec: 10,
    });
    assert.equal(symRes.status, 'needs_permission');
    assert.equal(existsSync(path.join(ctx.repo, 'symlink-escape.txt')), false, 'symlink escape write must be denied');

    // 5. With an active UI poller in Ask mode, writing to main repo requires interactive permission confirmation
    ctx.eventBus.markPollerSeen('ui-pane');
    const interactivePromise = ctx.hub.delegatePrompt({
      sessionId,
      prompt: `[write:${mainRepoTarget}]`,
      mode: 'ask',
      waitSec: 10,
    });
    let pending = null;
    for (let i = 0; i < 60 && !pending; i += 1) {
      pending = ctx.eventBus.listPendingPermissions()[0] || null;
      if (!pending) await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(pending, 'write outside worktree must trigger a permission prompt when pane is open');
    assert.equal(pending.sessionId, sessionId);
    // Deny the write and verify main repo stays untouched
    ctx.eventBus.respondPermission(pending.permissionId, { outcome: 'selected', optionId: 'reject_once' });
    const interactiveRes = await interactivePromise;
    assert.equal(interactiveRes.status, 'error');
    assert.equal(existsSync(mainRepoTarget), false);
  } finally {
    await ctx.cleanup();
  }
});

test('#25 Phase 1: startup pruning removes orphaned worktrees while preserving active sessions and retaining branches', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-wt-prune-'));
  const repo = path.join(dir, 'repo');
  initGitRepo(repo);

  try {
    const sessionStore = createSessionStore(dir);
    // Create active session + its worktree
    const activeWt = createSessionWorktree({ repoCwd: repo, dataDir: dir, sessionId: 'sess_active_1' });
    sessionStore.create({
      sessionId: 'sess_active_1',
      agentId: 'mock',
      cwd: activeWt.worktreePath,
      worktreePath: activeWt.worktreePath,
      worktreeBranch: activeWt.branch,
      worktreeRepoRoot: activeWt.repoRoot,
      isolateProcess: true,
    });

    // Create orphaned worktree (session deleted / missing from sessions.json)
    const staleWt = createSessionWorktree({ repoCwd: repo, dataDir: dir, sessionId: 'sess_stale_2' });
    // Commit something on stale branch to confirm branch is retained after worktree pruning
    writeFileSync(path.join(staleWt.worktreePath, 'kept-on-branch.txt'), 'branch data\n', 'utf8');
    git(staleWt.worktreePath, ['add', 'kept-on-branch.txt']);
    git(staleWt.worktreePath, ['commit', '-m', 'work on stale branch']);

    // Also create an untracked orphan directory under <dataDir>/worktrees/
    const orphanDir = path.join(dir, 'worktrees', 'sess_orphan_dir');
    mkdirSync(orphanDir, { recursive: true });
    writeFileSync(path.join(orphanDir, 'junk.txt'), 'junk\n', 'utf8');

    assert.ok(existsSync(activeWt.worktreePath));
    assert.ok(existsSync(staleWt.worktreePath));
    assert.ok(existsSync(orphanDir));

    // Startup hub creation runs pruneStaleWorktrees automatically
    const prefsStore = createPrefsStore(dir);
    const workspaceStore = createWorkspaceStore(dir, prefsStore, repo);
    const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir: dir });
    const eventBus = createEventBus();
    const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus, dataDir: dir });
    try {
      assert.ok(existsSync(activeWt.worktreePath), 'active session worktree must NEVER be pruned');
      assert.equal(existsSync(staleWt.worktreePath), false, 'stale tracked worktree must be pruned on startup');
      assert.equal(existsSync(orphanDir), false, 'untracked orphan directory must be pruned on startup');

      // Branch from pruned worktree is preserved in git so commits are not lost
      const branches = git(repo, ['branch', '--list', 'acp/sess_stale_2']);
      assert.match(branches, /acp\/sess_stale_2/);

      // Direct removeSessionWorktree cleans up active worktree while retaining its branch by default
      const rmRes = removeSessionWorktree(activeWt.worktreePath, activeWt.repoRoot, {
        dataDir: dir,
        sessionId: 'sess_active_1',
      });
      assert.equal(rmRes.ok, true);
      assert.equal(rmRes.removed, true);
      assert.equal(existsSync(activeWt.worktreePath), false);
      assert.match(git(repo, ['branch', '--list', 'acp/sess_active_1']), /acp\/sess_active_1/);

      // Standalone pruneStaleWorktrees(dataDir) without options also works safely
      const again = pruneStaleWorktrees(dir);
      assert.deepEqual(again.pruned, []);
    } finally {
      await hub.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#189: canonicalizes symlinked workspace and worktree paths so worktree sessions stay in UI scope', async () => {
  const { createWorkspaceStore, createSessionStore, createPrefsStore } = await import('../src/server/stores.mjs');
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'acp-symlink-ws-')));
  const realRepo = path.join(dir, 'real-repo');
  const linkRepo = path.join(dir, 'link-repo');
  mkdirSync(realRepo, { recursive: true });
  symlinkSync(realRepo, linkRepo);

  try {
    const prefsStore = createPrefsStore(path.join(dir, 'prefs.json'));
    const wsStore = createWorkspaceStore(dir, prefsStore, { fallbackCwd: linkRepo });
    wsStore.setManualPin(linkRepo);
    const ws = wsStore.getActiveState();
    assert.equal(ws.canonicalCwd, realRepo, 'workspace.canonicalCwd should be canonicalized');

    const sessionStore = createSessionStore(path.join(dir, 'sessions.json'));
    const wtSession = sessionStore.create({
      agentId: 'claude',
      cwd: path.join(dir, 'worktrees', 'sess_wt1'),
      worktreePath: path.join(dir, 'worktrees', 'sess_wt1'),
      worktreeRepoRoot: realRepo,
      title: 'Symlink worktree task',
      origin: 'gemini',
    });
    assert.equal(wtSession.worktreeRepoRoot, ws.canonicalCwd, 'worktreeRepoRoot and workspace.canonicalCwd should match canonically');

    // Verify UI scope matching and session/created reducer keep the worktree session in state
    // so Agents space, TopBar, and permission cards resolve the session title instead of raw sessionId.
    const { build } = await import('esbuild');
    const out = await build({
      stdin: {
        contents: `
          export { sessionInScope } from './keptTabs.ts';
          export { reduceEventBatch } from './sessionEventReducer.ts';
        `,
        resolveDir: path.resolve('src/ui'),
        loader: 'ts',
      },
      bundle: true,
      format: 'esm',
      platform: 'node',
      write: false,
    });
    const uiMod = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
    assert.equal(uiMod.sessionInScope(wtSession, { cwd: ws.cwd, canonicalCwd: ws.canonicalCwd }), true);
    const reduced = uiMod.reduceEventBatch(
      {
        workspace: { cwd: ws.cwd, canonicalCwd: ws.canonicalCwd, workspacePaths: [ws.cwd], conversationId: null, pinned: true, autoSynced: false, hookCwd: null, recentWorkspaces: [], updatedAt: null },
        sessions: [],
        activeSession: null,
        transcript: [],
        backgroundRuns: [],
        pendingPermissions: [],
        pendingElicitations: [],
        tabAttention: {},
        queues: {},
        queueItems: {},
      },
      { events: [{ type: 'session/created', payload: { session: wtSession } }] },
    );
    assert.equal(reduced.state.sessions.find((s) => s.sessionId === wtSession.sessionId)?.title, 'Symlink worktree task');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
