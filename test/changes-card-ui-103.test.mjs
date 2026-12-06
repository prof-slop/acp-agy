import test from 'node:test';
import assert from 'node:assert/strict';
import { mountTranscriptExportHarness } from './helpers/transcript-harness.mjs';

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

test('ChangesCard stays lazy while collapsed, loads on expand, and sends review prompts (#103)', async () => {
  const h = await mountTranscriptExportHarness('ChangesCard');
  try {
    let fetchCount = 0;
    const sentToGemini = [];
    const stagedToTab = [];
    const copied = [];

    const props = {
      sessionKey: 'sess-1',
      canSendToHost: true,
      canOpenFiles: true,
      siblingSessions: [{ sessionId: 'sess-2', agentId: 'codex', title: 'Codex Review' }],
      onFetchChangeset: async () => {
        fetchCount += 1;
        return SAMPLE_CHANGESET;
      },
      onSendToGemini: (text) => sentToGemini.push(text),
      onStageReviewToTab: (sid, text) => stagedToTab.push({ sid, text }),
      onCopyText: (text) => copied.push(text),
      onOpenFile: () => {},
    };

    // 1. Collapsed by default: zero fetches
    let tree = h.render(props);
    assert.equal(fetchCount, 0, 'collapsed ChangesCard must never fetch');
    assert.equal(h.findAll(tree, (n) => n.props?.className === 'changes-body').length, 0);

    // 2. Expand the <details> card -> triggers lazy fetch
    const details = h.findAll(tree, (n) => n.type === 'details')[0];
    assert.ok(details?.props?.onToggle, 'ChangesCard must wire onToggle');
    details.props.onToggle({ currentTarget: { open: true } });
    await new Promise((r) => setTimeout(r, 0));
    tree = h.render(props);

    assert.equal(fetchCount, 1, 'expanding ChangesCard must fetch once');
    const summaryText = h.textOf(h.findAll(tree, (n) => n.props?.className === 'changes-summary')[0]);
    assert.match(summaryText, /feat\/issue-103/);
    assert.match(summaryText, /4 files/);
    assert.match(summaryText, /\+5/);
    assert.match(summaryText, /-1/);

    const fileRows = h.findAll(tree, (n) => n.props?.className === 'changes-file-row');
    assert.equal(fileRows.length, 4);
    assert.match(h.textOf(fileRows[2]), /src\/old\.ts → src\/moved\.ts/);
    assert.match(h.textOf(fileRows[3]), /bin/);

    // Reuses existing .diff-view / .diff-line renderer
    const diffViews = h.findAll(tree, (n) => n.props?.className === 'diff-view');
    assert.equal(diffViews.length, 1);
    const diffLines = h.findAll(diffViews[0], (n) => typeof n.props?.className === 'string' && n.props.className.startsWith('diff-line'));
    assert.ok(diffLines.length >= 4);

    // 3. Send for review -> Gemini by default
    const reviewBtn = h.findAll(tree, (n) => n.type === 'button' && h.textOf(n) === 'Send for review')[0];
    assert.ok(reviewBtn, 'Send for review button must be rendered');
    reviewBtn.props.onClick();
    assert.equal(sentToGemini.length, 1);
    assert.match(sentToGemini[0], /feat\/issue-103/);
    assert.match(sentToGemini[0], /src\/a\.ts/);

    // 4. Switch target to sibling ACP tab and stage review prompt
    const select = h.findAll(tree, (n) => n.type === 'select')[0];
    assert.ok(select, 'target selector must appear when multiple review targets exist');
    select.props.onChange({ currentTarget: { value: 'sess-2' } });
    tree = h.render(props);
    const reviewBtn2 = h.findAll(tree, (n) => n.type === 'button' && h.textOf(n) === 'Send for review')[0];
    reviewBtn2.props.onClick();
    assert.equal(stagedToTab.length, 1);
    assert.equal(stagedToTab[0].sid, 'sess-2');
    assert.match(stagedToTab[0].text, /Please review the current workspace changes/);

    // 5. Refresh button re-fetches
    const refreshBtn = h.findAll(tree, (n) => n.type === 'button' && h.textOf(n) === 'Refresh')[0];
    refreshBtn.props.onClick();
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(fetchCount, 2);
  } finally {
    h.cleanup();
  }
});
