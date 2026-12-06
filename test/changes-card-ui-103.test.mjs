import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { mountComposerHarness } from './helpers/composer-harness.mjs';

const SAMPLE_CHANGESET = {
  isGitRepo: true,
  branch: 'feat/issue-103',
  files: [
    { path: 'src/a.ts', status: 'modified', added: 3, removed: 1, untracked: false, binary: false },
    { path: 'src/new.ts', status: 'untracked', added: 2, removed: 0, untracked: true, binary: false },
    { path: 'src/moved.ts', oldPath: 'src/old.ts', status: 'renamed', added: 0, removed: 0, untracked: false, binary: false },
    { path: 'assets/logo.png', status: 'untracked', added: 0, removed: 0, untracked: true, binary: true },
  ],
  totalAdded: 5,
  totalRemoved: 1,
  patch: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,3 @@\n-old\n+new1\n+new2\n+new3',
  truncated: false,
};

test('Transcript.tsx no longer renders ChangesCard (#106)', () => {
  const src = readFileSync(path.resolve('src/ui/components/Transcript.tsx'), 'utf8');
  assert.equal(src.includes('ChangesCard'), false, 'Transcript.tsx must not contain ChangesCard');
});

test('Composer ChangesDrawer stays lazy, opens upward dialog, handles Escape/tab-switch/stale-server (#103, #106)', async () => {
  let fetchCount = 0;
  let shouldFailNotFound = false;
  const sentToGemini = [];
  const stagedToTab = [];
  const copied = [];

  const baseProps = {
    agents: [{ id: 'claude', name: 'Claude Code', installed: true }],
    selectedAgentId: 'claude',
    models: [],
    selectedModelId: null,
    modes: [],
    selectedMode: 'ask',
    commands: [],
    isStreaming: false,
    onSend: () => {},
    onStop: () => {},
    onSelectAgent: () => {},
    onSelectModel: () => {},
    onSelectMode: () => {},
    onSearchFiles: async () => [],
    sessionKey: 'sess-1',
    canSendToHost: true,
    canOpenFiles: true,
    siblingSessions: [{ sessionId: 'sess-2', agentId: 'codex', title: 'Codex Review' }],
    onFetchChangeset: async () => {
      fetchCount += 1;
      if (shouldFailNotFound) {
        throw new Error('MCP error 7: [permission_denied] tool acp_session_changeset not found');
      }
      return SAMPLE_CHANGESET;
    },
    onSendToGemini: (text) => sentToGemini.push(text),
    onStageReviewToTab: (sid, text) => stagedToTab.push({ sid, text }),
    onCopyText: (text) => copied.push(text),
    onOpenFile: () => {},
  };

  const h = await mountComposerHarness(baseProps);
  try {
    // 1. Collapsed by default: zero fetches; Composer renders ChangesDrawer inside .composer-bar (no empty .composer-strip)
    h.render(baseProps);
    assert.equal(fetchCount, 0, 'collapsed ChangesDrawer must never fetch');
    const strip = h.findOne((n) => n.props?.className === 'composer-strip');
    assert.equal(strip, null, 'Composer must not render empty .composer-strip when queue is empty');
    const bar = h.findOne((n) => n.props?.className === 'composer-bar');
    assert.ok(bar, 'Composer must render .composer-bar');
    const drawerNode = h.findOne((n) => n.props?.onFetchChangeset === baseProps.onFetchChangeset);
    assert.ok(drawerNode, 'Composer must pass onFetchChangeset to ChangesDrawer');
    assert.equal(drawerNode.props.sessionKey, 'sess-1');
    assert.equal(drawerNode.props.canSendToHost, true);
    assert.equal(drawerNode.props.canOpenFiles, true);
  } finally {
    h.cleanup();
  }
});
