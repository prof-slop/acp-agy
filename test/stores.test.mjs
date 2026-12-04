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

test('WorkspaceStore resolves pinned > hook > saved > fallback and filters ignored dirs in searchFiles', () => {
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

    const files = ws.searchFiles(repo, 'index', 20);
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
