import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildResumeCommand, shellQuoteArg } from '../src/server/resume-command.mjs';
import {
  headlessRunsDir,
  resolveLocalSessionReadOnly,
  writeHeadlessRunDrop,
} from '../src/server/headless-runs.mjs';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { runHeadlessTurn } from '../scripts/acp-run.mjs';
import { mountTopBarHarness } from './helpers/topbar-harness.mjs';

const MOCK_AGENT_PATH = path.resolve('test/mock-acp-agent.mjs');

function makeTempEnv() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-101-test-'));
  const workDir = path.join(dir, 'repo');
  const dataDir = path.join(dir, 'data');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({
      agents: [
        {
          id: 'mock',
          name: 'Mock Agent',
          command: process.execPath,
          args: [MOCK_AGENT_PATH],
        },
      ],
    }),
    'utf8',
  );
  return { dir, workDir, dataDir };
}

test('#101 buildResumeCommand generates shell-safe native TUI resume commands', () => {
  assert.equal(buildResumeCommand('claude', 'uuid-1'), 'claude --resume uuid-1');
  assert.equal(buildResumeCommand('codex', 'thread-2'), 'codex resume thread-2');
  assert.equal(buildResumeCommand('opencode', 'oc-3'), 'opencode -s oc-3');
  assert.equal(buildResumeCommand('gemini', 'gem-4'), 'gemini --resume gem-4');

  // Shell metacharacters are safely single-quoted
  assert.equal(shellQuoteArg("a b; rm -rf /"), "'a b; rm -rf /'");
  assert.equal(buildResumeCommand('claude', "id'$(whoami)"), "claude --resume 'id'\\''$(whoami)'");

  // Control characters, empty IDs, and unsupported agents return null
  assert.equal(buildResumeCommand('claude', 'bad\nid'), null);
  assert.equal(buildResumeCommand('claude', 'bad\0id'), null);
  assert.equal(buildResumeCommand('claude', '   '), null);
  assert.equal(buildResumeCommand('unknown-agent', 'abc'), null);
});

test('#101 runHeadlessTurn writes atomic 0600 drop file without touching sessions.json, and hub ingests it', async () => {
  const { dir, workDir, dataDir } = makeTempEnv();
  try {
    const res = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      mode: 'auto',
      prompt: 'summarize headless bridge',
      dataDir,
    });

    assert.equal(res.status, 'completed');
    assert.ok(res.localSessionId?.startsWith('sess_'), 'returns local sess_* ID');
    assert.ok(res.sessionId, 'returns native acpSessionId');

    // Critical #15 invariant: acp-run MUST NOT write sessions.json
    assert.equal(existsSync(path.join(dataDir, 'sessions.json')), false, 'acp-run must not write sessions.json');

    // Drop file exists in headless-runs/ with mode 0600
    const dropDir = headlessRunsDir(dataDir);
    const dropFiles = readdirSync(dropDir).filter((f) => f.endsWith('.json'));
    assert.equal(dropFiles.length, 1);
    const mode = statSync(path.join(dropDir, dropFiles[0])).mode & 0o777;
    assert.equal(mode, 0o600, 'drop file must have mode 0600');

    // Single-writer hub ingests drop file on startup / bootstrap
    const prefsStore = createPrefsStore(dataDir);
    const workspaceStore = createWorkspaceStore(dataDir, prefsStore, workDir);
    const sessionStore = createSessionStore(dataDir);
    const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
    const eventBus = createEventBus();
    const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus, dataDir });

    try {
      // Drop file was ingested and removed on hub startup
      assert.equal(readdirSync(dropDir).filter((f) => f.endsWith('.json')).length, 0);

      const boot = hub.bootstrap({ cwd: workDir });
      const imported = boot.sessions.find((s) => s.sessionId === res.localSessionId);
      assert.ok(imported, 'imported headless session appears in bootstrap');
      assert.equal(imported.source, 'headless');
      assert.equal(imported.acpSessionId, res.sessionId);

      // acp_read_session returns the imported session + transcript
      const read = hub.readSession({ sessionId: res.localSessionId });
      assert.equal(read.session?.sessionId, res.localSessionId);
      assert.equal(read.session?.source, 'headless');
      assert.ok(read.turns.some((t) => t.kind === 'user' && t.text === 'summarize headless bridge'));
      assert.ok(read.turns.some((t) => t.kind === 'assistant' && t.text?.includes('summarize headless bridge')));

      // openSession opens the imported headless session as a normal tab
      const opened = await hub.openSession(res.localSessionId, { focus: true, backgroundBind: false });
      assert.equal(opened.session.sessionId, res.localSessionId);
      assert.ok(opened.transcript.length >= 2);
    } finally {
      await hub.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#101 runHeadlessTurn --session resolves sess_* IDs read-only from sessions.json and uningested drops', async () => {
  const { dir, workDir, dataDir } = makeTempEnv();
  try {
    // 1. First run creates an uningested drop file
    const first = await runHeadlessTurn({
      agentId: 'mock',
      cwd: workDir,
      mode: 'auto',
      prompt: 'first headless turn',
      dataDir,
    });
    assert.equal(first.status, 'completed');

    // Read-only lookup finds uningested drop
    const resolvedDrop = resolveLocalSessionReadOnly(dataDir, first.localSessionId);
    assert.equal(resolvedDrop?.acpSessionId, first.sessionId);
    assert.equal(resolvedDrop?.agentId, 'mock');
    assert.equal(resolvedDrop?.cwd, workDir);

    // 2. Follow-up run with --session sess_* omits agentId/cwd and inherits them from the resolved session
    const second = await runHeadlessTurn({
      sessionId: first.localSessionId,
      prompt: 'follow-up turn via sess id',
      dataDir,
    });
    assert.equal(second.status, 'completed');
    assert.equal(second.localSessionId, first.localSessionId);
    assert.equal(second.agent, 'mock');
    assert.equal(second.cwd, workDir);
    assert.match(second.responseText, /follow-up turn via sess id/);

    // Still no direct sessions.json write
    assert.equal(existsSync(path.join(dataDir, 'sessions.json')), false);

    // 3. Hub ingests both drop files and merges them into a single session
    const sessionStore = createSessionStore(dataDir);
    const count = sessionStore.ingestHeadlessRuns();
    assert.equal(count, 2);
    const all = sessionStore.list(workDir);
    assert.equal(all.length, 1);
    assert.equal(all[0].sessionId, first.localSessionId);
    const transcript = sessionStore.readTranscript(first.localSessionId);
    assert.ok(transcript.some((t) => t.kind === 'user' && t.text === 'first headless turn'));
    assert.ok(transcript.some((t) => t.kind === 'user' && t.text === 'follow-up turn via sess id'));

    // 4. Unknown sess_* throws a clear error
    await assert.rejects(
      () => runHeadlessTurn({ sessionId: 'sess_doesnotexist', prompt: 'hi', dataDir }),
      /not found/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a headless follow-up preserves chat classification and cannot replay deleted headless history (#186)', () => {
  const { dir, workDir, dataDir } = makeTempEnv();
  try {
    const store = createSessionStore(dataDir);
    const chat = store.create({ sessionId: 'sess_chat', cwd: workDir, agentId: 'mock', acpSessionId: 'mock-chat' });
    const drop = (sessionId, acpSessionId) => writeHeadlessRunDrop(dataDir, {
      sessionId, acpSessionId, cwd: workDir, agentId: 'mock', items: [],
    });
    drop(chat.sessionId, chat.acpSessionId);
    drop('sess_headless', 'mock-headless');
    assert.equal(store.ingestHeadlessRuns(), 2);
    assert.equal(store.get(chat.sessionId).source, undefined);
    assert.equal(store.get(chat.sessionId).lastSource, 'headless');
    assert.equal(store.get('sess_headless').source, 'headless');

    store.delete('sess_headless');
    drop('sess_headless', 'mock-headless');
    const reloaded = createSessionStore(dataDir);
    assert.equal(reloaded.ingestHeadlessRuns(), 0);
    assert.equal(reloaded.get('sess_headless'), null);
    assert.deepEqual(reloaded.readTranscript('sess_headless'), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#101 hub attaches resumeCommand on bootstrap and readSession for supported agents', async () => {
  const { dir, workDir, dataDir } = makeTempEnv();
  try {
    writeHeadlessRunDrop(dataDir, {
      sessionId: 'sess_claude_bg',
      acpSessionId: 'claude-native-99',
      agentId: 'claude',
      modelId: 'sonnet',
      modeId: 'auto',
      cwd: workDir,
      title: 'Background Claude run',
      createdAt: Date.now() - 1000,
      updatedAt: Date.now(),
      items: [{ id: 'u1', kind: 'user', source: 'headless', text: 'check', ts: Date.now() }],
    });

    const prefsStore = createPrefsStore(dataDir);
    const workspaceStore = createWorkspaceStore(dataDir, prefsStore, workDir);
    const sessionStore = createSessionStore(dataDir);
    const agentRegistry = createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir });
    const eventBus = createEventBus();
    const hub = createAcpHub({ prefsStore, workspaceStore, sessionStore, agentRegistry, eventBus, dataDir });

    try {
      const boot = hub.bootstrap({ cwd: workDir });
      const sess = boot.sessions.find((s) => s.sessionId === 'sess_claude_bg');
      assert.equal(sess?.resumeCommand, 'claude --resume claude-native-99');

      const read = hub.readSession({ sessionId: 'sess_claude_bg' });
      assert.equal(read.resumeCommand, 'claude --resume claude-native-99');
      assert.equal(read.session?.resumeCommand, 'claude --resume claude-native-99');
    } finally {
      await hub.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#101 TopBar History renders bg badge for headless sessions and copies resume command', async () => {
  let copiedText = null;
  const origNav = globalThis.navigator;
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (text) => {
          copiedText = text;
        },
      },
    },
  });

  const sessions = [
    {
      sessionId: 'sess_bg',
      acpSessionId: 'claude-bg-1',
      agentId: 'claude',
      cwd: '/repo',
      title: 'Headless audit',
      modelId: 'sonnet',
      modeId: 'auto',
      createdAt: 100,
      updatedAt: 200,
      source: 'headless',
      resumeCommand: 'claude --resume claude-bg-1',
      lastSource: 'headless',
    },
    {
      sessionId: 'sess_pane',
      acpSessionId: 'codex-pane-2',
      agentId: 'codex',
      cwd: '/repo',
      title: 'Pane session',
      modelId: 'gpt-5',
      modeId: 'ask',
      createdAt: 150,
      updatedAt: 250,
      resumeCommand: 'codex resume codex-pane-2',
      lastSource: 'user',
    },
  ];

  const h = await mountTopBarHarness({
    sessions,
    activeSession: sessions[1],
    workspace: {
      cwd: '/repo',
      workspacePaths: ['/repo'],
      conversationId: null,
      pinned: false,
      autoSynced: false,
      hookCwd: null,
      recentWorkspaces: ['/repo'],
      updatedAt: null,
    },
    backgroundRuns: [],
    onSelectSession: () => {},
    onNewSession: () => {},
    onDeleteSession: () => {},
    onPinWorkspace: () => {},
    onFollowActiveWorkspace: () => {},
  });

  try {
    // Open History popover
    let tree = h.render();
    const historyBtn = h.findAll(tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('history-trigger'))[0];
    assert.ok(historyBtn, 'history trigger button rendered');
    historyBtn.props.onClick();
    tree = h.render();

    // #186: the default Chats view shows only the pane session — the headless
    // run lives in the Agents History tab, badge and all.
    let badges = h.findAll(tree, (n) => String(n.props?.className || '').includes('popover-badge-bg') && h.textOf(n).trim() === 'bg');
    assert.equal(badges.length, 0, 'headless bg session stays out of the Chats History view (#186)');

    h.findAll(tree, (n) => n.props?.id === 'history-tab-agents')[0].props.onClick();
    tree = h.render();

    badges = h.findAll(tree, (n) => String(n.props?.className || '').includes('popover-badge-bg') && h.textOf(n).trim() === 'bg');
    assert.equal(badges.length, 1, 'only headless session shows bg badge');
    assert.equal(h.textOf(badges[0]).trim(), 'bg');

    const copyBtns = h.findAll(tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('popover-copy-resume'));
    assert.equal(copyBtns.length, 1, 'the headless session renders its copy-resume action in the Agents view (#186)');
    copyBtns[0].props.onClick();
    await Promise.resolve();
    assert.equal(copiedText, 'claude --resume claude-bg-1');
  } finally {
    h.cleanup();
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: origNav });
  }
});
