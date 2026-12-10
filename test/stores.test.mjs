import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrefsStore, createWorkspaceStore, createSessionStore } from '../src/server/stores.mjs';

test('PrefsStore defaults to ask mode, persists mode globally across reloads, and survives corrupt JSON', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-stores-'));
  try {
    const store = createPrefsStore(dir);
    assert.equal(store.load().mode, 'ask');
    store.save({ mode: 'auto', agent: 'codex', modelsByAgent: { codex: 'gpt-5.4' } });
    const reloaded = createPrefsStore(dir).load();
    assert.equal(reloaded.mode, 'auto');
    assert.equal(reloaded.agent, 'codex');
    assert.equal(reloaded.modelsByAgent.codex, 'gpt-5.4');

    writeFileSync(path.join(dir, 'prefs.json'), '{broken-json', 'utf8');
    assert.equal(store.load().mode, 'ask');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkspaceStore resolves pinned > hook > saved > fallback and filters ignored dirs in searchFiles', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-ws-'));
  const repo = path.join(dir, 'repo');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  mkdirSync(path.join(repo, 'node_modules', 'pkg'), { recursive: true });
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  writeFileSync(path.join(repo, 'src', 'index.ts'), 'export {};');
  writeFileSync(path.join(repo, 'node_modules', 'pkg', 'index.js'), '');
  writeFileSync(path.join(repo, '.git', 'HEAD'), '');
  try {
    const prefs = createPrefsStore(dir);
    const ws = createWorkspaceStore(dir, prefs, '/fallback');
    assert.equal(ws.getActiveState().cwd, '/fallback');

    writeFileSync(path.join(dir, 'active-workspace.json'), JSON.stringify({
      cwd: repo, workspacePaths: [repo], conversationId: 'c1', updatedAt: 100, recentWorkspaces: [repo],
    }));
    assert.equal(ws.getActiveState().cwd, repo);
    assert.equal(ws.getActiveState().autoSynced, true);

    ws.setManualPin('/pinned');
    assert.equal(ws.getActiveState().cwd, '/pinned');
    assert.equal(ws.getActiveState().pinned, true);

    ws.clearManualPin();
    assert.equal(ws.getActiveState().cwd, repo);

    const files = await ws.searchFiles(repo, 'index', 20);
    assert.deepEqual(files, ['src/index.ts']);

    writeFileSync(path.join(dir, 'active-workspace.json'), 'not json');
    assert.equal(ws.getActiveState().cwd, '/fallback');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionStore persists metadata + transcripts per workspace and handles corrupt sessions.json', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-sess-'));
  try {
    const sessions = createSessionStore(dir);
    const s1 = sessions.create({ agentId: 'claude', cwd: '/repo-a', title: 'First', modeId: 'ask' });
    sessions.create({ agentId: 'codex', cwd: '/repo-b', title: 'Other', modeId: 'auto' });
    sessions.appendItem(s1.sessionId, { id: 'm1', kind: 'user', text: 'hello', source: 'user' });

    assert.equal(sessions.list('/repo-a').length, 1);
    assert.equal(sessions.readTranscript(s1.sessionId).length, 1);

    sessions.delete(s1.sessionId);
    assert.equal(sessions.get(s1.sessionId), null);

    // Coalesced streaming writes: flush:false keeps live cache updated without immediate disk rewrite until flushTranscript()
    const s2 = sessions.create({ agentId: 'claude', cwd: '/repo-c', title: 'Stream', modeId: 'ask' });
    const initialUpdatedAt = s2.updatedAt;
    for (let i = 0; i < 20; i++) {
      sessions.appendItem(
        s2.sessionId,
        { id: 'asst-1', kind: 'assistant', text: 'x'.repeat(i + 1), streaming: true },
        { flush: false, touchIndex: false },
      );
    }
    assert.equal(sessions.readTranscript(s2.sessionId)[0].text.length, 20);
    assert.equal(sessions.get(s2.sessionId).updatedAt, initialUpdatedAt);
    sessions.flushTranscript(s2.sessionId);
    const reloaded = createSessionStore(dir).readTranscript(s2.sessionId);
    assert.equal(reloaded[0].text.length, 20);
    sessions.flushAll();

    writeFileSync(path.join(dir, 'sessions.json'), '{corrupt');
    assert.deepEqual(sessions.list(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionStore persists and clears process isolation metadata', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-session-isolation-'));
  try {
    const sessions = createSessionStore(dir);
    const session = sessions.create({ agentId: 'opencode', cwd: '/repo', isolateProcess: true });
    assert.equal(sessions.get(session.sessionId).isolateProcess, true);
    sessions.update(session.sessionId, { isolateProcess: false });
    assert.equal(sessions.get(session.sessionId).isolateProcess, undefined);
    assert.equal(createSessionStore(dir).get(session.sessionId).isolateProcess, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PrefsStore and SessionStore cache in memory and invalidate on external mtime/size changes (#15)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-cache-'));
  try {
    let prefsReads = 0;
    const prefs = createPrefsStore(dir, { onDiskRead: () => { prefsReads += 1; } });
    prefs.save({ mode: 'auto', agent: 'codex' });
    const readsAfterSave = prefsReads;
    for (let i = 0; i < 10; i++) {
      assert.equal(prefs.load().mode, 'auto');
    }
    assert.equal(prefsReads, readsAfterSave, 'Repeated prefs.load() must hit memory cache without disk reads');

    // External modification invalidates cache
    writeFileSync(path.join(dir, 'prefs.json'), JSON.stringify({ agent: 'claude', mode: 'plan', modelsByAgent: {} }));
    assert.equal(prefs.load().mode, 'plan');
    assert.equal(prefsReads, readsAfterSave + 1);

    let indexReads = 0;
    const sessions = createSessionStore(dir, { onDiskRead: () => { indexReads += 1; } });
    const created = sessions.create({ agentId: 'claude', cwd: '/repo-x', title: 'Cached' });
    const indexReadsAfterCreate = indexReads;
    for (let i = 0; i < 10; i++) {
      assert.equal(sessions.get(created.sessionId)?.title, 'Cached');
      assert.equal(sessions.list('/repo-x').length, 1);
    }
    assert.equal(indexReads, indexReadsAfterCreate, 'Repeated session get/list must hit memory cache without disk reads');

    // External modification invalidates session index cache
    writeFileSync(path.join(dir, 'sessions.json'), JSON.stringify({ sessions: [] }));
    assert.equal(sessions.list().length, 0);
    assert.equal(indexReads, indexReadsAfterCreate + 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionStore.appendItem updates in place via id map, returns stored item, and avoids index rewrites when touchIndex=false (#16)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-append-'));
  try {
    const sessions = createSessionStore(dir, { flushDelayMs: 50 });
    const s = sessions.create({ agentId: 'claude', cwd: '/repo-z', title: 'AppendTest' });
    const indexBefore = s.updatedAt;

    const r1 = sessions.appendItem(s.sessionId, { id: 'a1', kind: 'assistant', text: 'he', streaming: true }, { flush: false, touchIndex: false });
    assert.equal(Array.isArray(r1), false, 'appendItem should return the stored item, not a full transcript array copy');
    assert.equal(r1.text, 'he');

    const r2 = sessions.appendItem(s.sessionId, { id: 'a1', kind: 'assistant', text: 'hello', streaming: false }, { flush: false, touchIndex: false });
    assert.equal(r2.text, 'hello');
    assert.equal(r2.streaming, false);

    sessions.appendItem(s.sessionId, { id: 't1', kind: 'tool', title: 'Read', status: 'in_progress' }, { flush: false, touchIndex: false });
    sessions.appendItem(s.sessionId, { id: 't1', kind: 'tool', title: 'Read', status: 'completed' }, { flush: false, touchIndex: false });

    const transcript = sessions.readTranscript(s.sessionId);
    assert.equal(transcript.length, 2);
    assert.equal(transcript[0].text, 'hello');
    assert.equal(transcript[1].status, 'completed');
    assert.equal(sessions.get(s.sessionId).updatedAt, indexBefore, 'sessions.json index must not be touched when touchIndex=false');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkspaceStore.searchFiles is async, honors .gitignore patterns + negation, and caches per-cwd (#7)', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-gi-'));
  const repo = path.join(dir, 'repo');
  mkdirSync(path.join(repo, 'src'), { recursive: true });
  mkdirSync(path.join(repo, 'ignored-dir'), { recursive: true });
  mkdirSync(path.join(repo, 'sub'), { recursive: true });
  writeFileSync(
    path.join(repo, '.gitignore'),
    [
      '# comment line',
      '',
      '*.log',
      '!keep.log',
      'ignored-dir/',
      '/root-only.txt',
    ].join('\n'),
  );
  writeFileSync(path.join(repo, 'src', 'app.ts'), 'export {};');
  writeFileSync(path.join(repo, 'debug.log'), 'ignored');
  writeFileSync(path.join(repo, 'keep.log'), 'kept');
  writeFileSync(path.join(repo, 'ignored-dir', 'secret.ts'), 'ignored');
  writeFileSync(path.join(repo, 'root-only.txt'), 'ignored');
  writeFileSync(path.join(repo, 'sub', 'root-only.txt'), 'kept');

  try {
    let scans = 0;
    const prefs = createPrefsStore(dir);
    const ws = createWorkspaceStore(dir, prefs, repo, {
      fileCacheTtlMs: 120,
      onFileScan: () => { scans += 1; },
    });

    const p = ws.searchFiles(repo, '', 50);
    assert.equal(typeof p?.then, 'function', 'searchFiles must return a Promise');
    const all = await p;
    assert.equal(scans, 1);

    assert.ok(all.includes('src/app.ts'));
    assert.ok(all.includes('keep.log'), 'negated !keep.log should be included');
    assert.ok(all.includes('sub/root-only.txt'), 'anchored /root-only.txt should not ignore nested file');
    assert.ok(!all.includes('debug.log'), '*.log should be ignored');
    assert.ok(!all.includes('ignored-dir/secret.ts'), 'ignored-dir/ should be ignored');
    assert.ok(!all.includes('root-only.txt'), '/root-only.txt should be ignored');

    // Cached query within TTL should not rescan disk
    const filtered = await ws.searchFiles(repo, 'app', 10);
    assert.deepEqual(filtered, ['src/app.ts']);
    assert.equal(scans, 1);

    // After TTL expires, rescan happens
    await new Promise((r) => setTimeout(r, 150));
    await ws.searchFiles(repo, 'keep', 10);
    assert.equal(scans, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkspaceStore ignores stale ephemeral subagent worktrees but honors manual pins (#31)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-ws-sub-'));
  const worktree = '/home/u/.gemini/antigravity/worktrees/de2d4a9e/subagent-Model-Worker-self-913e26cf';
  const other = '/repo/.claude/worktrees/agent-1';
  try {
    const prefs = createPrefsStore(dir);
    prefs.save({ cwd: '/saved' });
    const ws = createWorkspaceStore(dir, prefs, '/fallback');
    writeFileSync(path.join(dir, 'active-workspace.json'), JSON.stringify({
      cwd: worktree, workspacePaths: [worktree], conversationId: 'sub', updatedAt: 100,
      recentWorkspaces: [worktree, '/repo', other],
    }));
    const state = ws.getActiveState();
    assert.equal(state.cwd, '/saved');
    assert.equal(state.hookCwd, null);
    assert.equal(state.autoSynced, false);
    assert.equal(state.conversationId, null);
    assert.deepEqual(state.workspacePaths, ['/saved']);
    assert.deepEqual(state.recentWorkspaces, ['/repo', '/saved']);

    const pinned = ws.setManualPin(worktree);
    assert.equal(pinned.cwd, path.resolve(worktree));
    assert.equal(pinned.pinned, true);
    assert.deepEqual(pinned.recentWorkspaces, [path.resolve(worktree), '/repo', '/saved']);
    assert.equal(ws.clearManualPin().cwd, '/saved');

    writeFileSync(path.join(dir, 'active-workspace.json'), JSON.stringify({
      cwd: '/repo', workspacePaths: ['/repo', other], conversationId: 'main', updatedAt: 200,
      recentWorkspaces: ['/repo', worktree],
    }));
    const synced = ws.getActiveState();
    assert.equal(synced.cwd, '/repo');
    assert.deepEqual(synced.workspacePaths, ['/repo']);
    assert.deepEqual(synced.recentWorkspaces, ['/repo', '/saved']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('PrefsStore persists effortByKey and deletes cleared keys (#43)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-prefs-effort-'));
  try {
    const store = createPrefsStore(dir);
    assert.deepEqual(store.load().effortByKey, {});

    store.save({ effortByKey: { 'opencode:deepseek': 'high', claude: 'max' } });
    const reloaded = createPrefsStore(dir).load();
    assert.deepEqual(reloaded.effortByKey, { 'opencode:deepseek': 'high', claude: 'max' });

    store.save({ effortByKey: { 'opencode:deepseek': null } });
    const afterDelete = createPrefsStore(dir).load();
    assert.deepEqual(afterDelete.effortByKey, { claude: 'max' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WorkspaceStore clears conversationId when workspace is manually pinned (#43)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-ws-pin-convo-'));
  try {
    const prefs = createPrefsStore(dir);
    const ws = createWorkspaceStore(dir, prefs, '/fallback');
    writeFileSync(
      path.join(dir, 'active-workspace.json'),
      JSON.stringify({ cwd: '/repoA', workspacePaths: ['/repoA'], conversationId: 'conv_1', updatedAt: 100 }),
    );
    assert.equal(ws.getActiveState().conversationId, 'conv_1');

    const pinned = ws.setManualPin('/repoB');
    assert.equal(pinned.pinned, true);
    assert.equal(pinned.cwd, path.resolve('/repoB'));
    assert.equal(pinned.conversationId, null);

    const unpinned = ws.clearManualPin();
    assert.equal(unpinned.pinned, false);
    assert.equal(unpinned.conversationId, 'conv_1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionStore persists conversationId, effortConfigId, and effortValue with legacy fallback (#43)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-sess-convo-effort-'));
  try {
    const sessions = createSessionStore(dir);
    const created = sessions.create({
      agentId: 'opencode',
      cwd: '/repo',
      title: 'Effort session',
      conversationId: 'conv_1',
      effortConfigId: 'thought_level',
      effortValue: 'high',
    });
    assert.equal(created.conversationId, 'conv_1');
    assert.equal(created.effortConfigId, 'thought_level');
    assert.equal(created.effortValue, 'high');

    const reloaded = createSessionStore(dir).get(created.sessionId);
    assert.equal(reloaded.conversationId, 'conv_1');
    assert.equal(reloaded.effortConfigId, 'thought_level');
    assert.equal(reloaded.effortValue, 'high');

    const updated = sessions.update(created.sessionId, { effortValue: 'low' });
    assert.equal(updated.effortValue, 'low');
    assert.equal(updated.effortConfigId, 'thought_level');
    assert.equal(updated.conversationId, 'conv_1');

    const cleared = sessions.update(created.sessionId, { effortValue: null, effortConfigId: null });
    assert.equal(cleared.effortValue, null);
    assert.equal(cleared.effortConfigId, null);

    // Legacy record lacking new fields loads cleanly
    writeFileSync(
      path.join(dir, 'sessions.json'),
      JSON.stringify({
        sessions: [
          {
            sessionId: 'sess_legacy',
            acpSessionId: null,
            agentId: 'claude',
            cwd: path.resolve('/repo'),
            title: 'Legacy',
            modelId: null,
            modeId: 'ask',
            createdAt: 1,
            updatedAt: 1,
            lastSource: 'user',
          },
        ],
      }),
    );
    const legacy = createSessionStore(dir).get('sess_legacy');
    assert.equal(legacy.sessionId, 'sess_legacy');
    assert.equal(legacy.conversationId ?? null, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
