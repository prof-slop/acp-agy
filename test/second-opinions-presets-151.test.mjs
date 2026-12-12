// #151: linked second-opinion review tabs and project-scoped workspace presets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import { createAgentRegistry } from '../src/server/agent-registry.mjs';
import { createAcpHub } from '../src/server/acp-hub.mjs';
import { createEventBus } from '../src/server/event-bus.mjs';
import { createPrefsStore, createSessionStore, createWorkspaceStore } from '../src/server/stores.mjs';
import {
  normalizePresetsByCwd,
  presetsForCwd,
  removePresetForCwd,
  savePresetForCwd,
} from '../src/server/workspace-presets.mjs';
import { flushMicrotasks, mountAppHarness } from './helpers/app-harness.mjs';
import { mountComponentHarness } from './helpers/component-harness.mjs';

const CAPS = {
  models: [
    { id: 'mock-a', name: 'A' },
    { id: 'mock-b', name: 'B' },
  ],
  modes: [
    { id: 'ask', name: 'Ask' },
    { id: 'code', name: 'Code' },
  ],
  commands: [],
  effort: {
    configId: 'thought_level',
    name: 'Effort',
    currentValue: 'low',
    options: [
      { id: 'low', name: 'Low' },
      { id: 'high', name: 'High' },
    ],
  },
};

const SAMPLE_CHANGESET = {
  isGitRepo: true,
  branch: 'feat/review-tab',
  files: [
    { path: 'src/a.ts', status: 'modified', added: 2, removed: 1, binary: false },
    { path: 'src/new.ts', status: 'untracked', added: 1, removed: 0, untracked: true, binary: false },
  ],
  totalAdded: 3,
  totalRemoved: 1,
  patch: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n-old line\n+captured line\n+extra line',
  truncated: false,
};

async function loadModule(entry) {
  const out = await build({
    entryPoints: [path.resolve(entry)],
    bundle: true,
    format: 'esm',
    platform: 'node',
    write: false,
  });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
}

test('review snapshot identity follows the captured diff and draft create args persist it (#151)', async () => {
  const review = await loadModule('src/ui/reviewLink.ts');
  const draftTab = await loadModule('src/ui/draftTab.ts');
  const first = review.reviewSnapshotId(SAMPLE_CHANGESET);
  assert.match(first, /^[0-9a-f]{12}$/);
  assert.equal(first, review.reviewSnapshotId({ ...SAMPLE_CHANGESET, files: SAMPLE_CHANGESET.files.map((f) => ({ ...f })) }));
  assert.notEqual(first, review.reviewSnapshotId({ ...SAMPLE_CHANGESET, patch: `${SAMPLE_CHANGESET.patch}\n+changed` }));
  assert.notEqual(first, review.reviewSnapshotId({ ...SAMPLE_CHANGESET, branch: 'other-branch' }));

  const source = review.captureReviewSource(SAMPLE_CHANGESET, 's-source', 'Source tab', 1234);
  assert.deepEqual(
    {
      sourceSessionId: source.sourceSessionId,
      sourceTitle: source.sourceTitle,
      snapshotId: source.snapshotId,
      capturedAt: source.capturedAt,
      branch: source.branch,
      files: source.files,
      added: source.added,
      removed: source.removed,
    },
    {
      sourceSessionId: 's-source',
      sourceTitle: 'Source tab',
      snapshotId: first,
      capturedAt: 1234,
      branch: 'feat/review-tab',
      files: 2,
      added: 3,
      removed: 1,
    },
  );
  assert.match(review.reviewSourceSummary(source), new RegExp(first));

  const draft = draftTab.newDraftTab({
    agentId: 'codex',
    cwd: '/tmp/ws',
    mode: 'plan',
    modelId: 'mock-b',
    effortConfigId: 'thought_level',
    effortValue: 'high',
    reviewSource: source,
    rand: 'review',
  });
  assert.equal(draft.reviewSource.snapshotId, first);
  assert.deepEqual(draftTab.draftCreateArgs(draft, '/tmp/ws'), {
    agentId: 'codex',
    cwd: '/tmp/ws',
    mode: 'plan',
    modelId: 'mock-b',
    reviewSource: source,
  });
});

test('Changes drawer offers installed reviewer agents and stages the captured diff in a new tab (#151)', async () => {
  let fetchCount = 0;
  const stagedNew = [];
  const stagedExisting = [];
  const sentToGemini = [];
  const copied = [];
  const baseProps = {
    agents: [
      { id: 'mock', name: 'Mock ACP', status: 'available' },
      { id: 'codex', name: 'Codex', status: 'available' },
      { id: 'gone', name: 'Gone Agent', status: 'missing' },
    ],
    selectedAgentId: 'mock',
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
    sessionKey: 's-source',
    canSendToHost: true,
    canOpenFiles: true,
    siblingSessions: [{ sessionId: 's-sibling', agentId: 'codex', title: 'Sibling review' }],
    onFetchChangeset: async () => {
      fetchCount += 1;
      return SAMPLE_CHANGESET;
    },
    onSendToGemini: (text) => sentToGemini.push(text),
    onStageReviewToTab: (sid, text) => stagedExisting.push({ sid, text }),
    onStageReviewInNewTab: (agentId, prompt, source) => stagedNew.push({ agentId, prompt, source }),
    onCopyText: (text) => copied.push(text),
    onOpenFile: () => {},
  };

  const h = await mountComponentHarness('components/ChangesDrawer', 'ChangesDrawer', {
    sessionKey: 's-source',
    canSendToHost: true,
    canOpenFiles: true,
    siblingSessions: [{ sessionId: 's-sibling', agentId: 'codex', title: 'Sibling review' }],
    reviewAgents: baseProps.agents,
    onFetchChangeset: baseProps.onFetchChangeset,
    onSendToGemini: baseProps.onSendToGemini,
    onStageReviewToTab: baseProps.onStageReviewToTab,
    onStageReviewInNewTab: baseProps.onStageReviewInNewTab,
    onCopyText: baseProps.onCopyText,
    onOpenFile: baseProps.onOpenFile,
  });
  try {
    h.render();
    const trigger = h.findOne((n) => n.props?.['aria-label'] === 'Workspace changes');
    assert.ok(trigger, 'Changes trigger must render');
    trigger.props.onClick();
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
    h.render();

    assert.equal(fetchCount, 1, 'one captured fetch feeds the staged prompt');
    const optionValues = h.findAll((n) => n.type === 'option').map((n) => n.props.value);
    assert.ok(optionValues.includes('gemini'), 'existing Gemini action is preserved');
    assert.ok(optionValues.includes('s-sibling'), 'existing sibling action is preserved');
    assert.ok(optionValues.includes('new:mock'), 'available reviewer agent opens a new tab');
    assert.ok(optionValues.includes('new:codex'), 'second installed reviewer agent is selectable');
    assert.equal(optionValues.includes('new:gone'), false, 'unavailable agents are not offered');

    const select = h.findOne((n) => n.props?.['aria-label'] === 'Review target');
    select.props.onChange({ currentTarget: { value: 'new:codex' } });
    h.render();
    const reviewButton = h.findAll(
      (n) => typeof n.props?.className === 'string' && n.props.className.includes('changes-action-btn') && n.props.className.includes('primary'),
    )[0];
    assert.equal(reviewButton.props.children, 'Stage in new tab');
    reviewButton.props.onClick();

    assert.equal(stagedNew.length, 1);
    assert.equal(stagedNew[0].agentId, 'codex');
    assert.match(stagedNew[0].prompt, /captured line/);
    assert.match(stagedNew[0].prompt, /src\/new\.ts/);
    assert.equal(stagedNew[0].source.sourceSessionId, 's-source');
    assert.equal(stagedNew[0].source.branch, 'feat/review-tab');
    assert.equal(stagedExisting.length, 0, 'new-tab staging does not reuse a sibling tab');
    assert.equal(sentToGemini.length, 0, 'new-tab staging does not send to Gemini');
    assert.equal(copied.length, 0);
    assert.equal(fetchCount, 1, 'staging never re-fetches the workspace');

    const copyButton = h.findOne((n) => n.props?.title === 'Copy the captured review prompt');
    assert.ok(copyButton, 'copy action survives alongside reviewer agents');
    copyButton.props.onClick();
    assert.equal(copied.length, 1);
    assert.match(copied[0], /captured line/, 'copy uses the same captured prompt');

    select.props.onChange({ currentTarget: { value: 'gemini' } });
    h.render();
    h.findOne((n) => n.props?.['aria-label'] === 'Review target')
      .props.onChange({ currentTarget: { value: 'gemini' } });
    h.render();
    const geminiButton = h.findAll(
      (n) => typeof n.props?.className === 'string' && n.props.className.includes('changes-action-btn') && n.props.className.includes('primary'),
    )[0];
    geminiButton.props.onClick();
    assert.equal(sentToGemini.length, 1, 'existing Gemini action still sends for review');

    h.findOne((n) => n.props?.['aria-label'] === 'Review target')
      .props.onChange({ currentTarget: { value: 's-sibling' } });
    h.render();
    const siblingButton = h.findAll(
      (n) => typeof n.props?.className === 'string' && n.props.className.includes('changes-action-btn') && n.props.className.includes('primary'),
    )[0];
    siblingButton.props.onClick();
    assert.equal(stagedExisting.length, 1, 'existing sibling staging still works');
    assert.equal(stagedExisting[0].sid, 's-sibling');
  } finally {
    h.cleanup();
  }
});

function appFixture(overrides = {}) {
  const source = {
    sessionId: 's-source',
    acpSessionId: 'acp-source',
    agentId: 'mock',
    cwd: '/tmp/ws',
    title: 'Source tab',
    modelId: 'mock-a',
    modeId: 'ask',
    createdAt: 1,
    updatedAt: 1,
    lastSource: 'user',
    ...overrides.source,
  };
  const sessions = overrides.sessions || [source];
  return {
    workspace: {
      cwd: '/tmp/ws',
      workspacePaths: ['/tmp/ws'],
      conversationId: null,
      pinned: false,
      autoSynced: false,
      hookCwd: null,
      recentWorkspaces: ['/tmp/ws'],
      updatedAt: null,
      ...overrides.workspace,
    },
    agents: [
      { id: 'mock', name: 'Mock ACP', builtIn: false, status: 'available', capabilities: CAPS },
      { id: 'codex', name: 'Codex', builtIn: true, status: 'available', capabilities: CAPS },
      { id: 'gone', name: 'Gone Agent', builtIn: true, status: 'missing' },
    ],
    prefs: {
      agent: 'mock',
      mode: 'ask',
      modelsByAgent: { mock: 'mock-a', codex: 'mock-b' },
      effortByKey: {},
      cwd: null,
      pinnedCwd: null,
      presetsByCwd: {},
      ...overrides.prefs,
    },
    sessions,
    activeSession: overrides.activeSession === undefined ? source : overrides.activeSession,
    transcript: overrides.transcript || [{ id: 'u1', kind: 'user', text: 'start' }],
  };
}

async function mountApp(server, fixture = appFixture()) {
  const app = await mountAppHarness(async ({ name, arguments: args }) => {
    const result = await server({ name, args });
    if (name === 'acp_bootstrap' && (!result || !result.workspace)) {
      return { structuredContent: fixture };
    }
    return { structuredContent: result };
  });
  app.render();
  await flushMicrotasks();
  app.render();
  await flushMicrotasks();
  return app;
}

test('staging a review creates a draft that only sends after the user presses Send and keeps its source link (#151)', async () => {
  const calls = [];
  const reviewSession = {
    sessionId: 's-review',
    acpSessionId: 'acp-review',
    agentId: 'codex',
    cwd: '/tmp/ws',
    title: 'New session',
    modelId: 'mock-b',
    modeId: 'ask',
    createdAt: 5,
    updatedAt: 5,
    lastSource: 'user',
  };
  const app = await mountApp(async ({ name, args }) => {
    calls.push({ name, args });
    if (name === 'acp_agent_probe') return { agentId: args.agentId, status: 'available', ...CAPS };
    if (name === 'acp_session_create') {
      return { session: { ...reviewSession, reviewSource: args.reviewSource }, capabilities: CAPS };
    }
    if (name === 'acp_session_open') {
      const hit = [appFixture().activeSession, reviewSession].find((s) => s.sessionId === args.sessionId);
      return { session: hit, transcript: [] };
    }
    if (name === 'acp_prompt_send') return { sessionId: args.sessionId, turnId: 't1' };
    if (name === 'acp_poll') return new Promise(() => {});
    return {};
  });
  try {
    const link = {
      sourceSessionId: 's-source',
      sourceTitle: null,
      snapshotId: 'abc123def456',
      capturedAt: 1234,
      branch: 'feat/review-tab',
      files: 2,
      added: 3,
      removed: 1,
      truncated: false,
    };
    const prompt = 'Please review the captured diff:\n```diff\n+captured line\n```';
    await app.getComponentProps('TopBar').changes.onStageReviewInNewTab('codex', prompt, link);
    app.render();
    await flushMicrotasks();
    app.render();

    const afterStage = calls.filter((c) => ['acp_session_create', 'acp_prompt_send'].includes(c.name));
    assert.deepEqual(afterStage, [], 'staging alone must not create a session or start a turn');
    const bar = app.getComponentProps('TopBar');
    assert.match(bar.draftSession.sessionId, /^draft_/);
    assert.equal(bar.draftSession.agentId, 'codex');
    assert.equal(bar.draftSession.reviewSource.sourceSessionId, 's-source');
    assert.equal(app.getComposerProps().insert.text, prompt, 'the captured prompt fills the draft composer');
    const linkBar = app.getComponentProps('ReviewLinkBar');
    assert.equal(linkBar.source.snapshotId, 'abc123def456');
    assert.equal(linkBar.sourceTitle, 'Source tab');
    assert.equal(linkBar.sourceAvailable, true);

    await app.getComposerProps().onSend(prompt, []);
    app.render();
    await flushMicrotasks();
    app.render();

    const create = calls.find((c) => c.name === 'acp_session_create');
    assert.ok(create, 'Send materializes the draft');
    assert.equal(create.args.agentId, 'codex');
    assert.deepEqual(create.args.reviewSource, { ...link, sourceTitle: 'Source tab' });
    const sends = calls.filter((c) => c.name === 'acp_prompt_send');
    assert.equal(sends.length, 1, 'exactly one turn starts after Send');
    assert.equal(sends[0].args.sessionId, 's-review');

    const afterSendBar = app.getComponentProps('ReviewLinkBar');
    assert.equal(afterSendBar.source.sourceSessionId, 's-source');
    assert.equal(afterSendBar.source.snapshotId, 'abc123def456');
    assert.equal(app.getComponentProps('TopBar').activeSession.sessionId, 's-review');

    afterSendBar.onOpenSource();
    app.render();
    await flushMicrotasks();
    app.render();
    assert.equal(app.getComponentProps('TopBar').activeSession.sessionId, 's-source', 'the review link jumps back to its source');
  } finally {
    app.unmount();
  }
});

test('a reloaded review tab keeps its source link and snapshot identity (#151)', async () => {
  const source = {
    sessionId: 's-source',
    acpSessionId: 'acp-source',
    agentId: 'mock',
    cwd: '/tmp/ws',
    title: 'Source tab',
    modelId: 'mock-a',
    modeId: 'ask',
    createdAt: 1,
    updatedAt: 1,
    lastSource: 'user',
  };
  const review = {
    sessionId: 's-review',
    acpSessionId: 'acp-review',
    agentId: 'codex',
    cwd: '/tmp/ws',
    title: 'Review tab',
    modelId: 'mock-b',
    modeId: 'ask',
    createdAt: 2,
    updatedAt: 2,
    lastSource: 'user',
    reviewSource: {
      sourceSessionId: 's-source',
      sourceTitle: 'Source tab',
      snapshotId: 'snap-reload',
      capturedAt: 2000,
      branch: 'feat/review-tab',
      files: 2,
      added: 3,
      removed: 1,
      truncated: false,
    },
  };
  const fixture = appFixture({ sessions: [review, source], activeSession: review });
  const app = await mountApp(async ({ name, args }) => {
    if (name === 'acp_agent_probe') return { agentId: args.agentId, status: 'available', ...CAPS };
    if (name === 'acp_session_open') return { session: args.sessionId === 's-source' ? source : review, transcript: [] };
    if (name === 'acp_poll') return new Promise(() => {});
    return {};
  }, fixture);
  try {
    const bar = app.getComponentProps('ReviewLinkBar');
    assert.equal(bar.source.sourceSessionId, 's-source');
    assert.equal(bar.source.snapshotId, 'snap-reload');
    assert.equal(bar.sourceTitle, 'Source tab');
    assert.equal(bar.sourceAvailable, true);
    bar.onOpenSource();
    app.render();
    await flushMicrotasks();
    app.render();
    assert.equal(app.getComponentProps('TopBar').activeSession.sessionId, 's-source');
  } finally {
    app.unmount();
  }
});

test('workspace presets apply only to a fresh local draft and unavailable agents are ignored (#151)', async () => {
  const preset = {
    name: 'Deep review',
    agentId: 'codex',
    modelId: 'mock-b',
    modeId: 'code',
    effortConfigId: 'thought_level',
    effortValue: 'high',
    updatedAt: 10,
  };
  const fixture = appFixture({ prefs: { presetsByCwd: { '/tmp/ws': [preset] } } });
  const calls = [];
  const app = await mountApp(async ({ name, args }) => {
    calls.push({ name, args });
    if (name === 'acp_agent_probe') return { agentId: args.agentId, status: 'available', ...CAPS };
    if (name === 'acp_session_open') return { session: fixture.activeSession, transcript: fixture.transcript };
    if (name === 'acp_poll') return new Promise(() => {});
    return {};
  }, fixture);
  try {
    const bar = app.getComponentProps('TopBar');
    assert.deepEqual(bar.presets, [preset]);
    const sessionCount = bar.sessions.length;
    const before = calls.filter((c) => ['acp_session_create', 'acp_session_configure', 'acp_prompt_send'].includes(c.name)).length;
    bar.onApplyPreset(preset);
    app.render();
    await flushMicrotasks();
    app.render();

    const nextBar = app.getComponentProps('TopBar');
    assert.equal(nextBar.draftSession.agentId, 'codex');
    assert.equal(nextBar.draftSession.modelId, 'mock-b');
    assert.equal(nextBar.draftSession.modeId, 'code');
    assert.equal(nextBar.draftSession.effortConfigId, 'thought_level');
    assert.equal(nextBar.draftSession.effortValue, 'high');
    assert.equal(nextBar.activeSession.sessionId, nextBar.draftSession.sessionId);
    assert.equal(nextBar.sessions.length, sessionCount, 'applying a preset does not create a server session');
    const composer = app.getComposerProps();
    assert.equal(composer.selectedAgentId, 'codex');
    assert.equal(composer.selectedModelId, 'mock-b');
    assert.equal(composer.selectedMode, 'code');
    assert.equal(composer.effort.currentValue, 'high');
    const after = calls.filter((c) => ['acp_session_create', 'acp_session_configure', 'acp_prompt_send'].includes(c.name)).length;
    assert.equal(after, before, 'applying a preset never configures a real session');

    const draftId = nextBar.draftSession.sessionId;
    nextBar.onApplyPreset({ ...preset, name: 'Missing', agentId: 'gone' });
    app.render();
    assert.equal(app.getComponentProps('TopBar').draftSession.sessionId, draftId, 'unavailable presets leave the draft untouched');

    await app.getComponentProps('TopBar').onSelectSession('s-source');
    app.render();
    await flushMicrotasks();
    app.render();
    assert.equal(app.getComponentProps('TopBar').activeSession.sessionId, 's-source');
    await app.getComponentProps('TopBar').onSelectSession(draftId);
    app.render();
    const restored = app.getComponentProps('TopBar').draftSession;
    assert.equal(restored.sessionId, draftId, 'the preset draft stays local and isolated per tab');
    assert.equal(restored.agentId, 'codex');
    assert.equal(restored.modelId, 'mock-b');
    assert.equal(restored.effortValue, 'high');
  } finally {
    app.unmount();
  }
});

test('saving the current draft configuration persists a named project preset (#151)', async () => {
  const calls = [];
  const saved = [];
  const app = await mountApp(async ({ name, args }) => {
    calls.push({ name, args });
    if (name === 'acp_agent_probe') return { agentId: args.agentId, status: 'available', ...CAPS };
    if (name === 'acp_workspace_presets') {
      saved.push(args.preset);
      return { cwd: args.cwd, presets: [args.preset] };
    }
    if (name === 'acp_poll') return new Promise(() => {});
    return {};
  });
  try {
    await app.getComponentProps('TopBar').onNewSession();
    app.render();
    await app.getComposerProps().onSelectModel('mock-b');
    await app.getComposerProps().onSelectMode('code');
    await app.getComposerProps().onSelectEffort('thought_level', 'high');
    app.render();
    const ok = await app.getComponentProps('TopBar').onSavePreset('  Fast review  ');
    app.render();
    await flushMicrotasks();
    app.render();
    assert.equal(ok, true);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].name, 'Fast review');
    assert.equal(saved[0].agentId, 'mock');
    assert.equal(saved[0].modelId, 'mock-b');
    assert.equal(saved[0].modeId, 'code');
    assert.equal(saved[0].effortConfigId, 'thought_level');
    assert.equal(saved[0].effortValue, 'high');
    assert.equal(calls.find((c) => c.name === 'acp_workspace_presets').args.cwd, '/tmp/ws');
    assert.equal(app.getComponentProps('TopBar').presets[0].name, 'Fast review');
  } finally {
    app.unmount();
  }
});

test('saving a preset without an explicit model pick captures the displayed model (#152)', async () => {
  const saved = [];
  const app = await mountApp(
    async ({ name, args }) => {
      if (name === 'acp_agent_probe') return { agentId: args.agentId, status: 'available', ...CAPS };
      if (name === 'acp_workspace_presets') {
        saved.push(args.preset);
        return { cwd: args.cwd, presets: [args.preset] };
      }
      if (name === 'acp_poll') return new Promise(() => {});
      return {};
    },
    appFixture({ prefs: { modelsByAgent: {} }, source: { modelId: null } }),
  );
  try {
    await app.getComponentProps('TopBar').onNewSession();
    app.render();
    const ok = await app.getComponentProps('TopBar').onSavePreset('Default model');
    app.render();
    await flushMicrotasks();
    assert.equal(ok, true);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].modelId, 'mock-a', 'the composer displays the first model, so the preset must capture it');
  } finally {
    app.unmount();
  }
});

test('preset rows and the review link bar keep their meta readable at narrow widths (#152)', () => {
  const topbar = readFileSync(path.resolve('src/ui/components/TopBar.tsx'), 'utf8');
  const styles = readFileSync(path.resolve('src/ui/styles.css'), 'utf8');
  assert.match(topbar, /presetModel\?\.name/, 'preset meta resolves the model display name');
  assert.match(topbar, /popover-item-sub preset-sub/, 'preset meta uses the wrapping sub class');
  assert.match(styles, /\.preset-row \.preset-sub \{[^}]*white-space: normal/s, 'preset meta wraps instead of truncating');
  assert.match(styles, /@media \(max-width: 640px\) \{\s*\.review-link-text \{\s*flex-wrap: wrap;/s, 'review meta wraps below the title at narrow pane widths');
  assert.match(styles, /\.review-link-meta \{\s*flex-basis: 100%;/s, 'review meta gets its own row when wrapped');
});

test('server presets are project-scoped, sanitized, capped, and leave global defaults alone (#151)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-presets-'));
  const projectA = path.join(dir, 'project-a');
  const projectB = path.join(dir, 'project-b');
  try {
    const store = createPrefsStore(dir);
    store.save({ agent: 'claude', mode: 'ask', modelsByAgent: { claude: 'opus' } });
    const many = Array.from({ length: 20 }, (_, i) => ({
      name: i === 0 ? '  Spaced   out  ' : `Preset ${i}`,
      agentId: i === 3 ? '' : 'codex',
      modelId: i === 4 ? 'x'.repeat(300) : 'gpt-5',
      modeId: 'plan',
      effortConfigId: 'thought_level',
      effortValue: 'high',
      updatedAt: 100 + i,
    }));
    store.save({ presetsByCwd: { [projectA]: many, [projectB]: [{ name: 'Other', agentId: 'claude', modeId: 'ask' }] } });

    const loaded = createPrefsStore(dir).load();
    assert.equal(loaded.agent, 'claude', 'global default agent is untouched');
    assert.equal(loaded.mode, 'ask', 'global default mode is untouched');
    assert.deepEqual(loaded.modelsByAgent, { claude: 'opus' }, 'global model defaults are untouched');
    const listA = loaded.presetsByCwd[projectA];
    assert.equal(listA.length, 12, 'per-project preset records are capped');
    assert.equal(listA[0].name, 'Spaced out');
    assert.equal(listA.some((p) => p.agentId === ''), false, 'records without an agent are dropped');
    assert.ok(listA.find((p) => p.modelId).modelId.length <= 160, 'long model ids are bounded');
    assert.equal(loaded.presetsByCwd[projectB][0].name, 'Other');
    assert.equal(presetsForCwd(loaded.presetsByCwd, projectA).length, 12);

    const saved = savePresetForCwd(loaded.presetsByCwd, projectA, {
      name: 'spaced OUT',
      agentId: 'codex',
      modelId: 'gpt-5',
      mode: 'code',
    });
    const upserted = presetsForCwd(saved, projectA);
    assert.equal(upserted.filter((p) => p.name.toLowerCase() === 'spaced out').length, 1, 'names upsert case-insensitively');
    assert.equal(upserted.find((p) => p.name === 'spaced OUT').modeId, 'code');
    assert.equal(presetsForCwd(saved, projectB)[0].name, 'Other', 'other projects are isolated');

    const removed = removePresetForCwd(saved, projectA, 'spaced out');
    assert.equal(presetsForCwd(removed, projectA).some((p) => p.name.toLowerCase() === 'spaced out'), false);
    assert.equal(presetsForCwd(removed, projectB).length, 1);

    const bounded = normalizePresetsByCwd({
      [projectA]: [{ name: 'x'.repeat(100), agentId: 'a', mode: 'ask' }],
    });
    assert.equal(Object.keys(bounded).length, 1);
    assert.ok(presetsForCwd(bounded, projectA)[0].name.length <= 40);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session records persist review provenance across reloads without losing it on unrelated updates (#151)', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'acp-review-source-'));
  try {
    const sessions = createSessionStore(dir);
    const created = sessions.create({
      agentId: 'codex',
      cwd: '/tmp/ws',
      title: 'Second opinion',
      reviewSource: {
        sourceSessionId: 's-source',
        sourceTitle: 'Source tab',
        snapshotId: 'snap-123',
        capturedAt: 1234,
        branch: 'feat/review-tab',
        files: 2,
        added: 3,
        removed: 1,
      },
    });
    assert.equal(created.reviewSource.snapshotId, 'snap-123');
    sessions.update(created.sessionId, { title: 'Renamed' });
    assert.equal(sessions.get(created.sessionId).reviewSource.sourceSessionId, 's-source');
    const reloaded = createSessionStore(dir).get(created.sessionId);
    assert.deepEqual(
      {
        sourceSessionId: reloaded.reviewSource.sourceSessionId,
        sourceTitle: reloaded.reviewSource.sourceTitle,
        snapshotId: reloaded.reviewSource.snapshotId,
        capturedAt: reloaded.reviewSource.capturedAt,
        files: reloaded.reviewSource.files,
      },
      {
        sourceSessionId: 's-source',
        sourceTitle: 'Source tab',
        snapshotId: 'snap-123',
        capturedAt: 1234,
        files: 2,
      },
    );
    sessions.update(created.sessionId, { reviewSource: null });
    assert.equal(sessions.get(created.sessionId).reviewSource, undefined, 'review provenance can be cleared');
    assert.equal(
      sessions.create({
        agentId: 'codex',
        cwd: '/tmp/ws',
        reviewSource: { snapshotId: 'missing-source', sourceSessionId: '' },
      }).reviewSource,
      undefined,
      'malformed review provenance is rejected',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hub workspacePresets saves per project without touching pane defaults (#151)', async () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), 'acp-preset-hub-'));
  const repoA = path.join(dataDir, 'proj-a');
  const repoB = path.join(dataDir, 'proj-b');
  mkdirSync(repoA, { recursive: true });
  mkdirSync(repoB, { recursive: true });
  writeFileSync(
    path.join(dataDir, 'agents.json'),
    JSON.stringify({ agents: [{ id: 'mock-a', name: 'Mock A', command: process.execPath, args: [path.resolve('test/mock-acp-agent.mjs')] }] }),
  );
  writeFileSync(
    path.join(dataDir, 'active-workspace.json'),
    JSON.stringify({ cwd: repoA, workspacePaths: [repoA], conversationId: 'conv-a', updatedAt: 100, recentWorkspaces: [repoA, repoB] }),
  );
  const prefsStore = createPrefsStore(dataDir);
  prefsStore.save({ agent: 'mock-a', mode: 'auto' });
  const workspaceStore = createWorkspaceStore(dataDir, prefsStore, repoA);
  const sessionStore = createSessionStore(dataDir);
  const hub = createAcpHub({
    prefsStore,
    workspaceStore,
    sessionStore,
    agentRegistry: createAgentRegistry({ pluginRoot: path.resolve('.'), dataDir }),
    eventBus: createEventBus(),
    dataDir,
  });
  try {
    const saved = hub.workspacePresets({
      action: 'save',
      cwd: repoA,
      preset: { name: 'Review', agentId: 'mock-a', modelId: 'mock-b', mode: 'plan', effortConfigId: 'e', effortValue: 'high' },
    });
    assert.equal(saved.presets.length, 1);
    assert.equal(saved.presets[0].modeId, 'plan');
    assert.deepEqual(presetsForCwd(prefsStore.load().presetsByCwd, repoB), []);
    assert.equal(prefsStore.load().agent, 'mock-a', 'global agent default is preserved');
    assert.equal(prefsStore.load().mode, 'auto', 'global mode default is preserved');

    const listedB = hub.workspacePresets({ action: 'list', cwd: repoB });
    assert.deepEqual(listedB.presets, [], 'presets are project-scoped');

    const removed = hub.workspacePresets({ action: 'delete', cwd: repoA, name: 'Review' });
    assert.equal(removed.presets.length, 0);
    assert.equal(prefsStore.load().agent, 'mock-a');
  } finally {
    await hub.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
